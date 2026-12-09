import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { BrokerClient } from '../src/broker-client.ts';
import { sameProcess } from '../src/processes.ts';
import type { Data } from '../src/protocol.ts';
import { fake, temporary, until } from './helpers.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = (name: string) => join(root, 'test', 'fixtures', name);
const hostScript = join(root, 'src', 'host.ts');
function setup(t: TestContext, install = true) {
  const env = temporary(t);
  const cwd = join(env.dir, 'work');
  const home = join(env.dir, 'home');
  const agent = join(home, '.pi', 'agent');
  const dir = join(home, '.cache', 'pi-acp-bridge', 'broker-v1');
  const exe = join(home, '.local', 'bin', 'agy');
  for (const path of [cwd, join(agent, 'extensions'), join(cwd, '.pi', 'extensions'), dirname(exe)]) mkdirSync(path, { recursive: true });
  if (install) symlinkSync(fake, exe);
  for (const path of [join(agent, 'extensions'), join(cwd, '.pi', 'extensions')]) {
    writeFileSync(join(path, 'not-loaded.mjs'), 'throw new Error("An unrequested extension was loaded");\n');
  }
  return { ...env, cwd, home, agent, brokerDir: dir, exe };
}
type Setup = ReturnType<typeof setup>;
const rows = (path: string): any[] => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
function launch(t: TestContext, env: Setup, options: { label?: string; extensions?: string[]; home?: string } = {}) {
  const logDir = join(env.cwd, options.label ?? 'run');
  const session = join(logDir, 'session.jsonl');
  const events = join(env.cwd, `${options.label ?? 'run'}-events.jsonl`);
  const runId = options.label ?? 'run';
  const child = spawn(process.execPath, ['--require', fixture('no-network.cjs'), hostScript, '-e', fixture('host-driver.mjs'),
    ...(options.extensions ?? []).flatMap(path => ['-e', path]), '--session', session, '--cwd', env.cwd], {
    cwd: root, detached: true, env: { PATH: process.env.PATH, HOME: options.home ?? env.home, PI_CODING_AGENT_DIR: env.agent, FIXTURE_EVENTS: events,
      PI_SUBAGENT_CHILD: '1', PI_TEAM_RUN_ID: runId, FIXTURE_PASS: 'fixture-value' }, stdio: 'pipe',
  });
  let stderr = '', stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const exited = new Promise<number | null>(res => child.once('close', res));
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await exited; }
    if (!existsSync(join(env.brokerDir, 'broker.sock'))) return;
    try {
      const broker = await BrokerClient.connect({ dir: env.brokerDir, start: false, timeoutMs: 150 });
      const id = (await broker.status()).broker;
      env.track(id);
      await broker.stopBroker();
      broker.disconnect();
      await until(() => !sameProcess(id), 'host fixture broker stopped');
    } catch { /* No live broker or already cleaned by the fixture harness. */ }
  });
  const send = (value: Data) => child.stdin.write(JSON.stringify(value) + '\n');
  const event = (event: string, data: Data = {}) => send({ event, data: { version: 1, ...data } });
  const run = (data: Data = {}) => event('run:start', { runId, cwd: env.cwd, agent: 'agy', logDir, prompt: 'fixture', policy: { exposeTools: [] }, ...data });
  const control = (action: string, controlId: string, text?: string) => event('run:control', { runId, action, controlId, text });
  const all = () => rows(events);
  const updates = () => all().filter(row => row.kind === 'update').map(row => row.event);
  const ready = async () => until(() => {
    if (child.exitCode !== null) assert.fail(`Host exited: ${stderr}`);
    return all().find(row => row.kind === 'host');
  }, 'host fixture startup');
  const done = async () => {
    await until(() => child.exitCode !== null || child.signalCode !== null, 'host process exit', 10_000);
    assert.equal(await exited, 0, stderr);
    assert.ok(all().some(row => row.kind === 'shutdown'));
    assert.deepEqual(all().filter(row => row.kind === 'network-attempt' || row.kind === 'pi-turn'), []);
  };
  return { session, logDir, runId, child, all, updates, send, event, run, control, ready, done, stdout: () => stdout, stderr: () => stderr };
}

test('host loads only requested extensions, replies synchronously, and records an ACP transcript', async t => {
  const env = setup(t);
  const host = launch(t, env);
  const startup = await host.ready();
  assert.deepEqual([startup.pid, startup.cwd, startup.ctxCwd, startup.provider, startup.env], [host.child.pid, env.cwd, env.cwd, 'acp-agy', 'fixture-value']);
  host.send({ accidentalPrompt: true });
  host.event('hello', { version: 9 });
  host.event('hello');
  host.run({ policy: { readOnly: true, exposeTools: [] } });
  host.run({ model: 'fixture-model-low', effort: 'high' });
  host.run({ prompt: 'edit', model: 'fixture-model-low' });
  await host.done();
  const replies = host.all().filter(row => row.kind === 'reply').map(row => row.reply);
  assert.deepEqual(replies[0], { error: 'version', supported: [1] });
  assert.equal(replies[1].agents[0].available, true);
  assert.deepEqual(replies[1].hostCommand, [process.execPath, hostScript]);
  assert.equal(replies[1].agents[0].models, undefined);
  assert.match(replies[2].error, /read-only/i);
  assert.match(replies[3].error, /conflict/i);
  assert.deepEqual(replies[4], { accepted: true, mcpServer: host.updates().find(row => row.type === 'session').mcpServer });
  assert.equal(host.updates().filter(row => row.type === 'end').length, 1);
  assert.equal(host.updates().find(row => row.type === 'end').result, 'edit');
  assert.deepEqual(host.all().find(row => row.kind === 'late').reply, { error: 'ended' });
  const usage = host.updates().find(row => row.type === 'usage');
  assert.deepEqual(usage.response, { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 3 });
  assert.deepEqual(usage.total, usage.response);
  assert.equal(usage.responses, 1);
  const journal = rows(join(env.brokerDir, 'fake.jsonl'));
  assert.deepEqual(journal.filter(row => row.method === 'session/set_config_option').map(row => [row.configId, row.value]),
    [['model', 'fixture-model'], ['thought_level', 'low']]);
  assert.ok(journal.some(row => row.method === 'session/close'));
  assert.ok(!journal.find(row => row.event === 'start').env.includes('FIXTURE_PASS'));
  const entries = SessionManager.open(host.session).getEntries();
  assert.ok(entries.some(row => row.type === 'model_change' && row.provider === 'acp-agy' && row.modelId === 'fixture-model'));
  const messages = entries.flatMap(entry => entry.type === 'message' ? [entry.message] : []);
  assert.deepEqual(messages.map(msg => msg.role), ['user', 'assistant', 'toolResult', 'assistant']);
  const last = messages.at(-1)!;
  assert.ok(last.role === 'assistant' && last.usage.cost.total === 0 && last.usage.totalTokens === 3 && last.provider === 'acp-agy');
  assert.ok(!JSON.stringify(rows(join(host.logDir, 'acp-events.jsonl'))).includes('PI_ACP_BRIDGE_TOKEN'));
  assert.ok(!existsSync(JSON.parse(readFileSync(join(host.logDir, 'gateway.json'), 'utf8')).path));
  const observer = launch(t, env, { label: 'observer' });
  await observer.ready();
  observer.event('hello');
  const reply = await until(() => observer.all().find(row => row.kind === 'reply')?.reply);
  assert.deepEqual(reply.agents[0].models, [{ id: 'model-fixture', efforts: ['low', 'high'] }, { id: 'fixture-model', efforts: ['low', 'high'] }]);
  assert.ok(Number.isFinite(Date.parse(reply.agents[0].modelsAt)));
  observer.send({ command: 'status' });
  await until(() => observer.stdout().includes('"protocol":1'), 'status command');
  observer.send({ command: 'stop' });
  await until(() => observer.stdout().includes('ACP bridge stop requested'), 'stop command');
  observer.send({ shutdown: true });
  await observer.done();
});

test('gateway enforces the filtered list at both ACP approval and MCP calls, and preserves text and images', async t => {
  const env = setup(t);
  for (const [label, target] of [['allowed', 'example'], ['denied', 'model_only_fixture']]) {
    const host = launch(t, env, { label });
    await host.ready();
    host.run({ prompt: `gateway:${target}:approval`, policy: { exposeTools: ['example', 'hidden_fixture', 'model_only_fixture', 'nested_fixture', 'inactive_fixture', 'read', 'missing'] } });
    await host.done();
    const journal = rows(join(env.brokerDir, 'fake.jsonl'));
    assert.deepEqual(journal.findLast(row => row.event === 'relay-list').names, ['example']);
    assert.equal(journal.findLast(row => row.event === 'decision').result.outcome.optionId, label === 'allowed' ? 'allow' : 'deny');
    const reply = journal.findLast(row => row.event === 'relay-result').result;
    const gateway = host.updates().filter(row => row.type === 'tool' && row.source === 'gateway');
    if (label === 'allowed') {
      assert.deepEqual(reply.result.content, [{ type: 'text', text: 'hooked' }, { type: 'image', mimeType: 'image/png', data: 'AA==' }]);
      assert.deepEqual(gateway.map(row => [row.piTool, row.status]), [['example', 'in_progress'], ['example', 'completed']]);
    } else {
      assert.match(reply.error.message, /not exposed/i);
      assert.deepEqual(gateway, []);
    }
  }
});

for (const action of ['interrupt', 'stop', 'cancel', 'shutdown']) test(`gateway cancels an active tool on ${action}`, async t => {
  const env = setup(t);
  const host = launch(t, env);
  await host.ready();
  host.run({ prompt: `gateway:long_fixture:${action}`, policy: { exposeTools: ['long_fixture'] } });
  await until(() => host.all().some(row => row.kind === 'tool-running'), 'gateway tool running');
  const { path } = JSON.parse(readFileSync(join(host.logDir, 'gateway.json'), 'utf8'));
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  if (action === 'stop') {
    const peer = createConnection(path);
    peer.on('error', () => {});
    let reply = '';
    peer.on('data', chunk => { reply += chunk; });
    await new Promise<void>(resolve => {
      peer.once('close', resolve);
      peer.once('connect', () => peer.write('{"token":"wrong"}\n{"jsonrpc":"2.0","method":"tools/list","id":9}\n'));
    });
    assert.equal(reply, '');
  }
  if (action === 'shutdown') host.send({ shutdown: true });
  else if (action !== 'cancel') {
    host.control('followUp', 'not-sent', 'not sent');
    host.control(action, 'abort');
  }
  await host.done();
  assert.ok(host.all().some(row => row.kind === 'tool-aborted'));
  if (action === 'interrupt' || action === 'stop') {
    const controls = host.updates().filter(row => row.type === 'control');
    assert.deepEqual(controls.map(row => [row.controlId, row.outcome]), [['not-sent', 'deferred'], ['abort', 'sent'], ['not-sent', 'dropped']]);
    assert.equal(host.updates().find(row => row.type === 'end').cancelledBy, action);
  }
  assert.equal(existsSync(dirname(path)), false);
  await until(() => rows(join(env.brokerDir, 'fake.jsonl')).some(row => row.event === 'relay-exit'), 'relay self exit');
});

for (const [label, expected] of [['resume', 'resume'], ['load', 'load'], ['fresh', 'new_after_resume_failed']]) test(`host restores ownership and opens through ${label}`, async t => {
  const env = setup(t);
  const first = launch(t, env, { label: 'before' });
  await first.ready();
  first.run();
  await first.done();
  const previous = JSON.parse(readFileSync(join(first.logDir, 'acp-session.json'), 'utf8'));
  if (label !== 'resume') writeFileSync(join(env.brokerDir, 'fail-resume'), '');
  if (label === 'fresh') writeFileSync(join(env.brokerDir, 'fail-load'), '');
  writeFileSync(join(first.logDir, 'result.md'), 'Fixture earlier result');
  const host = launch(t, env, { label });
  await host.ready();
  host.run({ resume: { agentSessionId: previous.sessionId, previousLogDir: first.logDir } });
  await host.done();
  assert.equal(host.updates().find(row => row.type === 'session').opened, expected);
  const current = JSON.parse(readFileSync(join(host.logDir, 'acp-session.json'), 'utf8'));
  assert.equal(current.sessionId === previous.sessionId, label !== 'fresh');
  assert.equal(current.ownerSecret === previous.ownerSecret, label !== 'fresh');
  assert.equal(rows(join(env.brokerDir, 'fake.jsonl')).findLast(row => row.method === 'session/prompt').prompt.includes('Fixture earlier result'), label === 'fresh');
});

for (const mistake of ['model', 'effort', 'missing-agy', 'broker-start', 'socket-path']) test(`host reports ${mistake} without dispatching a prompt`, async t => {
  const env = setup(t, mistake !== 'missing-agy');
  const home = mistake === 'socket-path' ? join(env.home, 'x'.repeat(100)) : env.home;
  if (mistake === 'broker-start') {
    const brokerPath = env.brokerDir;
    mkdirSync(dirname(brokerPath), { recursive: true });
    writeFileSync(brokerPath, 'not a directory');
  }
  const host = launch(t, env, { home });
  await host.ready();
  host.run(mistake === 'model' ? { model: 'not-a-model' } : mistake === 'effort' ? { effort: 'medium' } : {});
  if (mistake === 'socket-path') {
    const reply = await until(() => host.all().find(row => row.kind === 'reply')?.reply);
    assert.match(reply.error, /socket limit/);
    host.send({ shutdown: true });
  }
  await host.done();
  if (mistake !== 'socket-path') {
    const end = host.updates().filter(row => row.type === 'end');
    assert.equal(end.length, 1);
    assert.equal(end[0].stopReason, 'error');
    if (mistake === 'model' || mistake === 'effort') assert.match(end[0].error, /available values:/);
  }
  const journal = rows(join(env.brokerDir, 'fake.jsonl'));
  assert.equal(journal.some(row => row.method === 'session/prompt'), false);
  if (mistake === 'model' || mistake === 'effort') assert.ok(journal.some(row => row.method === 'session/close'));
});

test('the checked-in session example is readable by pi', () => {
  const graph = SessionManager.open(fixture('acp-session.example.jsonl')).getEntries();
  assert.equal(graph.at(0)?.type, 'model_change');
  assert.deepEqual(graph.flatMap(entry => entry.type === 'message' ? [entry.message.role] : []), ['user', 'assistant', 'toolResult', 'assistant']);
});
