import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BrokerClient } from '../src/broker-client.ts';
import { groupMembers, processesUnder, readJson, sameProcess, signal, stopStaleGroup } from '../src/processes.ts';

import { testTemp } from './test-temp.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pi = process.argv[2] ? resolve(process.argv[2]) : join(root, 'node_modules', '.bin', 'pi');
const tmp = testTemp('pabi-', 'home', '.cache', 'pi-acp-bridge', 'broker-v1', 'broker.sock');
const agentDir = join(realpathSync(tmp), 'agent');
const pkgDir = join(agentDir, 'npm', 'node_modules', 'pi-acp-bridge');
const home = join(tmp, 'home');
const cwd = join(realpathSync(tmp), 'repo');
const brokerDir = join(home, '.cache', 'pi-acp-bridge', 'broker-v1');
const exeDir = join(home, '.local', 'bin');
const logDir = join(cwd, 'run');
const events = join(cwd, 'events.jsonl');
const helloPath = join(cwd, 'hello.json');
const session = join(logDir, 'session.jsonl');
const fixture = name => join(root, 'test', 'fixtures', name);
const env = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir, FIXTURE_EVENTS: events, BRIDGE_HELLO_PATH: helloPath,
  NODE_OPTIONS: `--require ${JSON.stringify(fixture('no-network.cjs'))}` };
const children = new Map();
function start(bin, args, childEnv = env) {
  const child = spawn(bin, args, { cwd, env: childEnv, stdio: 'pipe' });
  const record = { child, stderr: '', error: undefined };
  children.set(child, record);
  child.on('error', error => { record.error = error; });
  child.stdin.on('error', () => {});
  child.stdout.resume();
  child.stderr.on('data', data => { record.stderr += data; });
  record.closed = new Promise(resolve => child.once('close', resolve));
  return record;
}
async function until(fn, description, child) {
  for (const end = performance.now() + 12_000; performance.now() < end;) {
    const result = fn();
    if (result) return result;
    if (child && (child.error || child.child.exitCode !== null || child.child.signalCode !== null)) {
      throw Error(`${description}: ${child.error ?? child.stderr}`);
    }
    await sleep(25);
  }
  throw Error(`Timed out waiting for ${description}: ${child?.stderr ?? ''}`);
}
const rows = file => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const exited = async record => {
  await until(() => record.child.exitCode !== null || record.child.signalCode !== null, 'process exit');
  assert.equal(await record.closed, 0, record.stderr);
};
try {
  for (const dir of [pkgDir, exeDir, cwd]) mkdirSync(dir, { recursive: true });
  for (const name of ['package.json', 'package-lock.json', 'src']) cpSync(join(root, name), join(pkgDir, name), { recursive: true });
  symlinkSync(fixture('fake-agy.mjs'), join(exeDir, 'agy'));
  const tokenDir = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(tokenDir, { recursive: true });
  writeFileSync(join(tokenDir, 'antigravity-oauth-token'), '');
  const installed = spawnSync(pi, ['install', pkgDir], { cwd, env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(installed.status, 0, installed.stderr || String(installed.error ?? ''));
  assert.match(readFileSync(join(agentDir, 'settings.json'), 'utf8'), /pi-acp-bridge/);
  const modules = join(pkgDir, 'node_modules');
  assert.equal(existsSync(modules), false, 'pi local install should only register the path');
  // Use the same npm flags as pi's Git installer; the host must still borrow pi from the installed CLI.
  const dependencies = spawnSync('npm', ['install', '--omit=dev', '--legacy-peer-deps', '--no-audit', '--no-fund'], {
    cwd: pkgDir, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(dependencies.status, 0, dependencies.stderr || String(dependencies.error ?? ''));
  for (const name of Object.keys(readJson(join(pkgDir, 'package.json')).peerDependencies)) {
    assert.ok(!existsSync(join(modules, name)), `Unexpected peer installed: ${name}`);
  }
  const probe = join(tmp, 'probe.mjs');
  writeFileSync(probe, `import { writeFileSync } from 'node:fs';
  export default pi => pi.on('session_start', () => {
    const hello = { version: 1 };
    pi.events.emit('pi-acp-bridge:hello:v1', hello);
    writeFileSync(process.env.BRIDGE_HELLO_PATH, JSON.stringify(hello.reply ?? {}));
  });\n`);
  const cli = start(pi, ['--offline', '--mode', 'rpc', '--no-session', '-e', probe]);
  await until(() => existsSync(helloPath), 'installed extension hello', cli);
  const { version, hostCommand, agents } = readJson(helloPath);
  assert.equal(version, 1);
  assert.equal(agents?.[0]?.available, true, cli.stderr);
  assert.equal(hostCommand?.[1], join(pkgDir, 'src', 'launch.mjs'));
  cli.child.stdin.end();
  await exited(cli);

  const prebuilt = join(modules, '@koromix');
  const parked = join(modules, 'parked-koffi-prebuild');
  renameSync(prebuilt, parked);
  try {
    const unavailablePath = join(cwd, 'unavailable.json');
    const unavailable = start(pi, ['--offline', '--mode', 'rpc', '--no-session', '-e', join(pkgDir, 'src', 'extension.ts'), '-e', probe],
      { ...env, PI_CODING_AGENT_DIR: join(tmp, 'isolated-agent'), BRIDGE_HELLO_PATH: unavailablePath });
    await until(() => existsSync(unavailablePath), 'hello with the Koffi prebuild removed', unavailable);
    const reply = readJson(unavailablePath);
    assert.equal(reply.version, 1);
    assert.equal(reply.agents?.[0]?.available, false);
    assert.match(reply.agents?.[0]?.reason, /Cannot load the Koffi native runtime/);
    assert.deepEqual(reply.hostCommand, []);
    unavailable.child.stdin.end();
    await exited(unavailable);

    const brokerOptions = Buffer.from(JSON.stringify({ dir: brokerDir, command: fixture('fake-agy.mjs'), args: [] })).toString('base64url');
    for (const args of [hostCommand.slice(1), [hostCommand[1], 'broker', brokerOptions]]) {
      const failed = spawnSync(hostCommand[0], args, { cwd, env, encoding: 'utf8', timeout: 5_000 });
      assert.equal(failed.status, 1, failed.stderr || String(failed.error ?? ''));
      assert.match(failed.stderr, /Cannot load the Koffi native runtime/);
    }
    console.log('Missing Koffi prebuild: pi stayed usable, hello reported unavailable, and broker and host failed clearly');
  } finally { renameSync(parked, prebuilt); }

  const host = start(hostCommand[0], [...hostCommand.slice(1), '-e', fixture('host-driver.mjs'), '--cwd', cwd, '--session', session]);
  await until(() => rows(events).some(row => row.kind === 'host'), 'installed host startup', host);
  host.child.stdin.write(JSON.stringify({ event: 'run:start', data: { version: 1, runId: 'installed-fixture', agent: 'agy', cwd, logDir,
    prompt: 'gateway:example:direct', policy: { exposeTools: ['example'] } } }) + '\n');
  await exited(host);
  assert.equal(rows(events).find(row => row.kind === 'update' && row.event.type === 'end')?.event.stopReason, 'end_turn');
  assert.ok(rows(events).some(row => row.kind === 'shutdown'));
  const journal = join(brokerDir, 'fake.jsonl');
  assert.ok(rows(journal).some(row => row.method === 'session/close'));
  assert.deepEqual(rows(journal).find(row => row.event === 'relay-list')?.names, ['example']);
  assert.ok(rows(journal).find(row => row.event === 'relay-result')?.result?.result);
  await until(() => rows(journal).some(row => row.event === 'relay-exit'), 'installed relay exit');
  assert.equal(existsSync(readJson(join(logDir, 'gateway.json')).path), false);
  assert.ok(existsSync(session));
  assert.ok(!rows(events).some(row => row.kind === 'pi-turn' || row.kind === 'network-attempt'));
  console.log('Installed pi package: hello, host, broker, MCP relay, fake ACP run and session close succeeded');
} finally {
  try {
    for (const { child, closed } of children.values()) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
    const state = readJson(join(brokerDir, 'broker.json'));
    if (state?.broker) {
      try {
        const client = await BrokerClient.connect({ dir: brokerDir, start: false, timeoutMs: 250 });
        try { await Promise.race([client.stopBroker(), sleep(3_000, undefined, { ref: false })]); }
        finally { client.disconnect(); }
      } catch { /* Already stopped. */ }
      await stopStaleGroup(state.broker);
      assert.equal(groupMembers(state.broker.group).length, 0);
    }
  } finally {
    try {
      for (const id of processesUnder(tmp)) if (sameProcess(id)) signal(id.pid, 'SIGKILL');
      await until(() => !processesUnder(tmp).length, 'installed fixture processes to exit');
    } finally { rmSync(tmp, { force: true, recursive: true }); }
  }
}
