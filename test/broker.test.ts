import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { processInfo, sameProcess, signal, socketPathLimit, stopStaleGroup, tryFileLock, withFileLock } from '../src/processes.ts';
import { BrokerClient } from '../src/broker-client.ts';
import type { IncomingRequest } from '../src/broker-client.ts';
import { hashSecret, OwnerStore } from '../src/owners.ts';
import { selected } from '../src/protocol.ts';
import { temporary, until } from './helpers.ts';

const opts = (cwd: string) => ({ cwd, mcpServers: [] });

test('concurrent autostart leaves one detached broker and starts one agent lazily', async t => {
  const env = temporary(t);
  const hosts = await Promise.all(Array.from({ length: 12 }, () => env.connect()));
  const statuses = await Promise.all(hosts.map(host => host.status()));
  assert.equal(new Set(statuses.map(status => status.broker.pid)).size, 1);
  const broker = statuses[0].broker;
  assert.equal(broker.pid, broker.group);
  assert.notEqual(processInfo(process.pid)?.group, broker.group);
  assert.equal(statuses[0].agy, undefined);
  assert.equal(statSync(env.dir).mode & 0o777, 0o700);
  const handles = await Promise.all(hosts.map((host, i) => host.open(`example-${i}`, opts(env.dir))));
  const status = await hosts[0].status();
  assert.equal(status.sessions.length, handles.length);
  assert.equal(status.agy?.group, broker.group);
  assert.equal(env.journal().filter(row => row.event === 'start').length, 1);
  assert.equal(env.journal().filter(row => row.method === 'initialize').length, 1);
});

test('checks broker socket length in UTF-8 bytes without truncating the OS limit', async t => {
  const env = temporary(t);
  const space = socketPathLimit - Buffer.byteLength(join(env.dir, 'x', 'broker.sock')) + 1;
  const prefix = 'é' + 'x'.repeat(space - 2);
  const dir = join(env.dir, prefix);
  const client = await env.connect(undefined, { dir });
  await assert.rejects(env.connect(undefined, { dir: `${dir}x` }), /Broker socket path exceeds the Unix socket limit/);
  await client.stopBroker();
});

test('stale group cleanup ignores a live PID and group with a different start identity', async t => {
  const env = temporary(t);
  const child = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { cwd: env.dir, detached: true, stdio: 'ignore' });
  const identity = processInfo(child.pid!)!;
  env.track(identity);
  assert.equal(identity.pid, identity.group);
  const stale = { ...identity, start: identity.start.replace(/:\d+$/, ':0') };
  assert.equal(sameProcess(stale), false);
  await stopStaleGroup(stale);
  assert.ok(sameProcess(identity));
});

if (process.platform === 'darwin') test('stale group cleanup preserves members when the macOS leader is inaccessible', async t => {
  const env = temporary(t);
  const leader = spawn(process.execPath, ['--eval', `
    const child = require('node:child_process').spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(child.pid); setInterval(() => {}, 1000);
  `], { detached: true, cwd: env.dir, stdio: ['ignore', 'pipe', 'ignore'] });
  const recorded = processInfo(leader.pid!)!;
  env.track(recorded);
  const member = await new Promise<number>(resolve => leader.stdout!.once('data', chunk => resolve(Number(String(chunk).trim()))));
  const memberIdentity = processInfo(member)!;
  env.track(memberIdentity);
  assert.equal(memberIdentity.group, recorded.group);
  const exited = new Promise(resolve => leader.once('exit', resolve));
  leader.kill('SIGKILL');
  await exited;
  assert.equal(processInfo(recorded.pid), undefined);
  // Simulate an inaccessible replacement without launching any process as another user.
  const kill = process.kill;
  const probe = t.mock.method(process, 'kill', (pid: number, sig?: NodeJS.Signals | number) => {
    if (pid === recorded.pid && sig === 0) throw Object.assign(new Error('Permission denied'), { code: 'EPERM' });
    return kill(pid, sig);
  });
  try {
    await stopStaleGroup(recorded);
    assert.ok(probe.mock.calls.some(({ arguments: args }) => args[0] === recorded.pid && args[1] === 0));
    assert.ok(sameProcess(memberIdentity));
  } finally { probe.mock.restore(); }
  await stopStaleGroup(recorded);
  assert.equal(sameProcess(memberIdentity), false);
});

test('ownership lock serializes independent processes and releases on SIGKILL', async t => {
  const env = temporary(t);
  const module = new URL('../src/processes.ts', import.meta.url).href;
  const file = join(env.dir, 'owners.lock');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { tryFileLock } from ${JSON.stringify(module)};
    if (!tryFileLock(${JSON.stringify(file)})) process.exit(1);
    console.log('locked'); setInterval(() => {}, 1000);
  `], { cwd: env.dir, stdio: ['ignore', 'pipe', 'inherit'] });
  // This child shares the test runner's group; clean it directly rather than tracking its group.
  t.after(() => child.kill('SIGKILL'));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('exit', code => reject(new Error(`Lock fixture exited with code ${code}`)));
    child.once('error', reject);
  });
  assert.equal(tryFileLock(file), undefined);
  let entered = false;
  const waiting = withFileLock(file, () => { entered = true; return 'acquired'; });
  await sleep(50);
  assert.equal(entered, false);
  child.kill('SIGKILL');
  assert.equal(await waiting, 'acquired');
});

test('stale lock and socket are replaced and previous ACP group is stopped before new sessions', async t => {
  const env = temporary(t);
  const old = spawn(process.execPath, ['--eval', `
    const child = require('node:child_process').spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)']);
    console.log(child.pid); setInterval(() => {}, 1000);
  `], { detached: true, cwd: env.dir, stdio: ['ignore', 'pipe', 'ignore'] });
  const oldProcess = processInfo(old.pid!)!;
  env.track(oldProcess);
  const childPid = await new Promise<number>(resolve => old.stdout!.once('data', chunk => resolve(Number(String(chunk).trim()))));
  const descendant = processInfo(childPid);
  env.track(descendant);
  assert.equal(descendant?.group, oldProcess.group);
  writeFileSync(join(env.dir, 'broker.lock'), JSON.stringify({ ...oldProcess, start: 'stale' }));
  writeFileSync(join(env.dir, 'broker.json'), JSON.stringify({ agy: oldProcess }));
  // A dead Unix listener leaves its pathname behind after a process crash.
  const server = spawn(process.execPath, ['--eval', `require('node:net').createServer().listen('broker.sock')`], {
    cwd: env.dir, detached: true, stdio: 'ignore',
  });
  const staleListener = processInfo(server.pid!)!;
  env.track(staleListener);
  await until(() => env.has('broker.sock'), 'stale socket');
  signal(staleListener.pid, 'SIGKILL');
  await until(() => !sameProcess(staleListener), 'stale listener exit');
  const client = await env.connect();
  assert.equal(sameProcess(oldProcess), false);
  assert.equal(sameProcess(descendant), false);
  const next = await client.open('new', opts(env.dir));
  assert.ok(next.sessionId);
  assert.equal(JSON.parse(readFileSync(join(env.dir, 'broker.lock'), 'utf8')).pid, (await client.status()).broker.pid);
});

test('ownership is connection-bound and survives broker restart and orderly shutdown', async t => {
  const env = temporary(t);
  const a = await env.connect();
  const b = await env.connect();
  const original = await a.open('first', opts(env.dir));
  await assert.rejects(b.prompt(original, 'not owned'), /ownership/);
  await assert.rejects(b.load('second', original, opts(env.dir)), /ownership/);
  const status = await a.status();
  const disk = readFileSync(join(env.dir, 'broker.json'), 'utf8');
  assert.ok(!disk.includes(original.ownerSecret));
  assert.ok(!JSON.stringify(status).includes(original.ownerSecret));
  signal(status.broker.pid, 'SIGKILL');
  await until(() => !sameProcess(status.broker), 'killed broker');
  const next = await env.connect();
  assert.notEqual((await next.status()).broker.pid, status.broker.pid);
  assert.ok(!sameProcess(status.agy));
  const fake = { ...original, ownerSecret: 'incorrect' };
  await assert.rejects(next.resume('first', fake, opts(env.dir)), /ownership/);
  const resumed = await next.resume('first', original, opts(env.dir));
  assert.equal(resumed.ownerSecret, original.ownerSecret);
  await next.close(resumed);
  const secondBroker = (await next.status()).broker;
  await next.stopBroker();
  await until(() => !sameProcess(secondBroker), 'orderly broker shutdown');
  assert.ok(env.has('broker.json'));
  assert.deepEqual(BrokerClient.statuses(env.dir), []);
  const third = await env.connect();
  assert.equal((await third.resume('third', original, opts(env.dir))).sessionId, original.sessionId);
});

test('routes approvals and updates to each owner and rejects unanswered or persistent approvals', async t => {
  const env = temporary(t);
  const updatesA: unknown[] = [];
  const updatesB: unknown[] = [];
  const expired: unknown[] = [];
  let requestA: IncomingRequest | undefined;
  let requestB: IncomingRequest | undefined;
  const a = await env.connect({ update: p => updatesA.push(p.sessionId), permission: r => { requestA = r; },
    expired: (sessionId, id) => expired.push([sessionId, id]) }, { permissionMs: 120 });
  const b = await env.connect({ update: p => updatesB.push(p.sessionId), permission: r => { requestB = r; r.answer(selected('always')); } });
  const ha = await a.open('first', opts(env.dir));
  const hb = await b.open('second', opts(env.dir));
  await Promise.all([a.prompt(ha, 'permission'), b.prompt(hb, 'permission')]);
  assert.equal(requestA?.params.sessionId, ha.sessionId);
  assert.equal(requestB?.params.sessionId, hb.sessionId);
  assert.deepEqual(expired, [[ha.sessionId, requestA?.requestId]]);
  assert.ok(updatesA.length >= 3 && updatesA.every(id => id === ha.sessionId));
  assert.ok(updatesB.length >= 3 && updatesB.every(id => id === hb.sessionId));
  assert.deepEqual(env.journal().filter(row => row.event === 'decision').map(row => row.result), [selected('deny'), selected('deny')]);
});

test('idle timeout holds while connected, then a racing host retries after the socket is removed', async t => {
  const env = temporary(t);
  const options = { idleMs: 60, idleRaceMs: 120 };
  const first = await env.connect(undefined, options);
  const handle = await first.open('first', opts(env.dir));
  await first.close(handle);
  const status = await first.status();
  await sleep(140);
  assert.ok(sameProcess(status.broker));
  first.disconnect();
  await until(() => !env.has('broker.sock') && sameProcess(status.broker), 'socket unlink before shutdown');
  const next = await env.connect(undefined, options);
  assert.notEqual((await next.status()).broker.pid, status.broker.pid);
  assert.equal(sameProcess(status.agy), false);
  next.disconnect();
  await until(() => !env.has('broker.lock'), 'idle shutdown removes lock');
  assert.ok(env.has('broker.json'));
  assert.deepEqual(BrokerClient.statuses(env.dir), []);
});

test('an accept during the idle drain cancels shutdown and restores the socket', async t => {
  const env = temporary(t);
  const primary = join(env.dir, 'broker.sock');
  const alias = join(env.dir, 'backlog.sock');
  const first = await env.connect(undefined, { idleMs: 60, idleRaceMs: 250 });
  const pid = (await first.status()).broker.pid;
  // An alias keeps the listening inode reachable long enough to deterministically exercise a late accept.
  linkSync(primary, alias);
  first.disconnect();
  await until(() => !env.has('broker.sock'), 'idle drain');
  const socket = createConnection(alias);
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      socket.once('connect', () => socket.write('{"hello":{"protocol":1}}\n'));
      socket.once('data', data => resolve(String(data)));
      socket.once('error', reject);
    });
    assert.deepEqual(JSON.parse(reply), { hello: { protocol: 1 } });
    await until(() => env.has('broker.sock'), 'restored socket');
    const next = await env.connect(undefined, { start: false });
    assert.equal((await next.status()).broker.pid, pid);
  } finally {
    socket.destroy();
    unlinkSync(alias);
  }
});

test('rejects an incompatible broker protocol without replacing its socket', async t => {
  const env = temporary(t);
  const unrelated = createServer(socket => {
    socket.resume();
    socket.end('{"hello":{"protocol":99}}\n');
  });
  await new Promise<void>(resolve => unrelated.listen(join(env.dir, 'broker.sock'), resolve));
  try { await assert.rejects(env.connect(), /Incompatible broker protocol/); }
  finally { await new Promise<void>(resolve => unrelated.close(() => resolve())); }
  assert.equal(env.has('broker.lock'), false);
});

test('two protocol versions share owners, drain only new, and refuse overlapping resume and load', async t => {
  const env = temporary(t);
  const v1 = join(env.dir, 'broker-v1');
  const v2 = join(env.dir, 'broker-v2');
  const nextCode = join(env.dir, 'next');
  cpSync(fileURLToPath(new URL('../src/', import.meta.url)), nextCode, { recursive: true });
  symlinkSync(fileURLToPath(new URL('../node_modules/', import.meta.url)), join(nextCode, 'node_modules'));
  const protocol = join(nextCode, 'protocol.ts');
  writeFileSync(protocol, readFileSync(protocol, 'utf8').replace('export const PROTOCOL = 1;', 'export const PROTOCOL = 2;'));
  const { BrokerClient: Next } = await import(pathToFileURL(join(nextCode, 'broker-client.ts')).href) as typeof import('../src/broker-client.ts');
  const current = await env.connect(undefined, { dir: v1 });
  const first = await current.open('original', opts(env.dir));
  const second = await current.open('another', opts(env.dir));
  await current.close(second);
  const ownersFile = join(env.dir, 'owners.json');
  const ownership = () => JSON.parse(readFileSync(ownersFile, 'utf8'));
  const initial = ownership();
  assert.equal(initial.schemaVersion, 1);
  assert.equal(initial.entries[first.sessionId].hash, hashSecret(first.ownerSecret));
  assert.equal(initial.entries[first.sessionId].runId, 'original');
  assert.equal(initial.entries[first.sessionId].createdAt, initial.entries[first.sessionId].lastUsedAt);
  assert.equal(statSync(ownersFile).mode & 0o777, 0o600);
  assert.equal(env.has('broker-v1/owners.json'), false);
  const next = await Next.connect({ ...env.options, dir: v2 });
  const nextStatus = await next.status();
  env.track(nextStatus.broker);
  try {
    assert.deepEqual(BrokerClient.statuses(env.dir).map(status => status.protocol), [1, 2]);
    assert.ok(!readFileSync(join(v1, 'broker.json'), 'utf8').includes(initial.entries[first.sessionId].hash));
    await assert.rejects(current.open('after-upgrade', opts(env.dir)), /draining/);
    await assert.rejects(next.resume('next', first, opts(env.dir)), /open on another broker/);
    await assert.rejects(next.load('next', first, opts(env.dir)), /open on another broker/);
    const resumedOnOld = await current.resume('original broker', second, opts(env.dir));
    await current.close(resumedOnOld);
    const loadedOnOld = await current.load('original broker', second, opts(env.dir));
    await current.close(loadedOnOld);
    assert.equal((await current.prompt(first, 'existing session')).stopReason, 'end_turn');
    await current.close(first);

    const rival = await Promise.allSettled([
      current.resume('old', first, opts(env.dir)), next.load('new', first, opts(env.dir)),
    ]);
    assert.equal(rival.filter(result => result.status === 'fulfilled').length, 1);
    const denied = rival.find(result => result.status === 'rejected');
    assert.match(denied?.reason?.message, /open on another broker/);
    await (rival[0].status === 'fulfilled' ? current : next).close(first);
    const [loaded, newHandle] = await Promise.all([next.load('transferred', first, opts(env.dir)), next.open('next', opts(env.dir))]);
    const afterLoad = ownership();
    const resumed = await current.resume('original broker', second, opts(env.dir));
    const afterResume = ownership();
    assert.equal(loaded.sessionId, first.sessionId);
    assert.equal(resumed.sessionId, second.sessionId);
    for (const handle of [first, second]) {
      const entry = afterResume.entries[handle.sessionId];
      assert.equal(entry.createdAt, initial.entries[handle.sessionId].createdAt);
      assert.equal(entry.hash, initial.entries[handle.sessionId].hash);
      assert.ok(entry.lastUsedAt > initial.entries[handle.sessionId].lastUsedAt);
    }
    assert.ok(afterResume.entries[second.sessionId].lastUsedAt > afterLoad.entries[second.sessionId].lastUsedAt);
    assert.equal(Object.keys(afterResume.entries).length, 3);
    assert.ok(!JSON.stringify(afterResume).includes(first.ownerSecret));
    assert.ok(!readFileSync(join(v2, 'broker.json'), 'utf8').includes(afterResume.entries[newHandle.sessionId].hash));
    assert.equal(env.has('broker-v2/owners.json'), false);
  } finally {
    for (const client of [current, next]) { try { await client.stopBroker(); } finally { client.disconnect(); } }
  }
});

test('imports legacy ownership and supports explicit pruning', async t => {
  const env = temporary(t);
  const dir = join(env.dir, 'broker-v1');
  mkdirSync(dir);
  const legacy = { sessionId: 'legacy-session', ownerSecret: 'legacy-fixture' };
  writeFileSync(join(dir, 'owners.json'), JSON.stringify({ [legacy.sessionId]: hashSecret(legacy.ownerSecret) }));
  const client = await env.connect(undefined, { dir });
  const resumed = await client.resume('legacy run', legacy, opts(env.dir));
  assert.equal(resumed.sessionId, legacy.sessionId);
  await client.close(resumed);
  const store = new OwnerStore(dir, undefined, () => 1_000);
  const old = 1;
  await store.transaction((entries, save) => {
    const owner = entries.get(legacy.sessionId)!;
    assert.equal(owner.runId, 'legacy run');
    entries.set(legacy.sessionId, { ...owner, createdAt: old, lastUsedAt: old });
    save();
  });
  await assert.doesNotReject(client.status());
  assert.ok(store.authorizes(legacy.sessionId, legacy.ownerSecret));
  assert.equal(await store.prune(1_000, 1_000), 0);
  assert.equal(await store.prune(1_000, 1_001), 1);
  await store.initialize();
  await assert.rejects(client.resume('legacy run', legacy, opts(env.dir)), /ownership/);
  await client.stopBroker();
});

test('broker passes only the allowlisted environment to the agent', async t => {
  const env = temporary(t);
  const original = { ...process.env };
  const allowed = { PATH: original.PATH!, HOME: original.HOME!, LANG: 'C', LANGUAGE: 'en', LC_ALL: 'C', TZ: 'UTC',
    USER: 'fixture', LOGNAME: 'fixture', SHELL: '/bin/sh', XDG_TEST_BRIDGE: 'kept' };
  try {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, allowed, { PI_TEAM_TEST: 'ignored', HERDR_TEST: 'ignored', BRIDGE_UNLISTED: 'ignored',
      TMPDIR: env.dir, NODE_OPTIONS: '--no-warnings', API_TOKEN: 'fixture-only' });
    const client = await env.connect();
    await client.open('example', opts(env.dir));
    const startup = env.journal().find(row => row.event === 'start');
    assert.ok(startup);
    // macOS can add a Core Foundation locale setting during process startup.
    const names = (startup.env as string[]).filter(name => process.platform !== 'darwin' || name !== '__CF_USER_TEXT_ENCODING');
    assert.deepEqual(names.sort(), Object.keys(allowed).sort());
    assert.equal(startup.cwd, realpathSync(env.dir));
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, original);
  }
});

test('quota reads are shared, stop polling without active prompts, and defer version rotation until sessions close', async t => {
  const env = temporary(t);
  const a = await env.connect(undefined, { quotaIntervalMs: 150, quotaFreshMs: 40 });
  const b = await env.connect();
  const handle = await a.open('example', opts(env.dir));
  await until(async () => (await a.status()).executableVersion === '1.0.0', 'initial executable version');
  const [one, two] = await Promise.all([a.quota(), b.quota()]);
  assert.deepEqual(one, two);
  const count = () => env.journal().filter(row => row.event === 'quota').length;
  assert.equal(count(), 1);
  await sleep(200);
  assert.equal(count(), 1);
  writeFileSync(join(env.dir, 'new-version'), '');
  const prompt = a.prompt(handle, 'hold');
  await until(() => count() >= 2, 'periodic quota poll');
  const state = await a.status();
  assert.equal(state.running, 1);
  assert.equal(state.agentVersion, '1.0.0');
  await a.cancel(handle);
  await prompt;
  await a.close(handle);
  await until(async () => (await a.status()).agentVersion === '2.0.0', 'new agent version after close');
  assert.ok(!sameProcess(state.agy));
  const idleCount = count();
  await sleep(200);
  assert.equal(count(), idleCount);
});

test('startup cleans remaining descendants even after the recorded ACP process has exited', async t => {
  const env = temporary(t);
  const old = spawn(process.execPath, ['--eval', `
    const child = require('node:child_process').spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(child.pid); setInterval(() => {}, 1000);
  `], { detached: true, cwd: env.dir, stdio: ['ignore', 'pipe', 'ignore'] });
  const agy = processInfo(old.pid!)!;
  env.track(agy);
  const pid = await new Promise<number>(resolve => old.stdout!.once('data', chunk => resolve(Number(String(chunk).trim()))));
  const descendant = processInfo(pid);
  env.track(descendant);
  assert.equal(descendant?.group, agy.group);
  writeFileSync(join(env.dir, 'broker.json'), JSON.stringify({ agy }));
  signal(agy.pid, 'SIGKILL');
  await until(() => !sameProcess(agy), 'recorded agent exit');
  assert.ok(sameProcess(descendant));
  const client = await env.connect();
  assert.equal(sameProcess(descendant), false);
  await client.stopBroker();
});

test('failed idle probe and state persistence are logged without killing the broker', async t => {
  const env = temporary(t);
  const socket = join(env.dir, 'broker.sock');
  const backup = join(env.dir, 'parked.sock');
  const state = join(env.dir, 'broker.json');
  const client = await env.connect(undefined, { idleMs: 500 });
  const handle = await client.open('fixture', opts(env.dir));
  const before = await client.status();
  const logged = (operation: string) => env.has('broker.log') && readFileSync(join(env.dir, 'broker.log'), 'utf8').includes(operation);
  unlinkSync(state);
  mkdirSync(state);
  try {
    await client.prompt(handle, 'still working');
    assert.equal((await client.status()).broker.pid, before.broker.pid);
    assert.ok(logged('Persist broker state'));
  } finally { rmdirSync(state); }
  await client.close(handle);
  renameSync(socket, backup);
  mkdirSync(socket);
  try {
    client.disconnect();
    await until(() => logged('Probe broker idle state'), 'logged idle unlink failure');
    assert.ok(sameProcess(before.broker));
  } finally { rmdirSync(socket); renameSync(backup, socket); }
  const again = await env.connect(undefined, { start: false });
  assert.equal((await again.status()).broker.pid, before.broker.pid);
});

test('a failed idle rebind is logged and retried without closing accepted connections', async t => {
  const env = temporary(t);
  const socket = join(env.dir, 'broker.sock');
  const alias = join(env.dir, 'backlog.sock');
  const first = await env.connect(undefined, { idleMs: 60, idleRaceMs: 500 });
  const before = await first.status();
  linkSync(socket, alias);
  first.disconnect();
  await until(() => !env.has('broker.sock'), 'idle drain');
  mkdirSync(socket);
  const accepted = createConnection(alias);
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      accepted.once('connect', () => accepted.write('{"hello":{"protocol":1}}\n'));
      accepted.once('data', data => resolve(String(data)));
      accepted.once('error', reject);
    });
    assert.equal(JSON.parse(reply).hello.protocol, 1);
    await until(() => env.has('broker.log') && readFileSync(join(env.dir, 'broker.log'), 'utf8').includes('Rebind broker socket'), 'logged rebind failure');
    assert.ok(sameProcess(before.broker));
    assert.equal(accepted.destroyed, false);
    rmdirSync(socket);
    await until(() => env.has('broker.sock'), 'listener retry');
    const next = await env.connect(undefined, { start: false });
    assert.equal((await next.status()).broker.pid, before.broker.pid);
  } finally {
    accepted.destroy();
    if (env.has('broker.sock') && statSync(socket).isDirectory()) rmdirSync(socket);
    unlinkSync(alias);
  }
});

test('owners expire at the 365-day boundary on startup and before records are saved', async t => {
  const env = temporary(t);
  const { OWNER_RETENTION_MS } = await import('../src/owners.ts');
  let now = OWNER_RETENTION_MS + 20;
  const hash = hashSecret('fixture-value');
  const owner = (lastUsedAt: number) => ({ hash, createdAt: 1, lastUsedAt, runId: 'fixture' });
  const file = join(env.dir, 'owners.json');
  const entries = () => Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries);
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, entries: { expired: owner(20), recent: owner(21) } }));
  const store = new OwnerStore(env.dir, undefined, () => now);
  await store.initialize();
  assert.deepEqual(entries(), ['recent']);
  ++now;
  await store.transaction((owners, save) => {
    owners.set('new', owner(now));
    save();
  });
  assert.deepEqual(entries(), ['new']);
});

for (const [name, bad, code] of [
  ['future schema', '{"schemaVersion":2,"entries":{}}', 'OWNERS_SCHEMA'],
  ['invalid JSON', 'not-json', 'OWNERS_READ'],
] as const) test(`broker can open new sessions with ${name} without replacing ownership data`, async t => {
  const env = temporary(t);
  writeFileSync(join(env.dir, 'owners.json'), bad);
  const client = await env.connect();
  const handle = await client.open('fixture', opts(env.dir));
  await client.close(handle);
  await assert.rejects(client.resume('fixture', handle, opts(env.dir)), /ownership/);
  assert.equal(readFileSync(join(env.dir, 'owners.json'), 'utf8'), bad);
  assert.match(readFileSync(join(env.dir, 'broker.log'), 'utf8'), new RegExp(code));
});

test('invalid owner entries are skipped without losing valid entries', async t => {
  const env = temporary(t);
  const now = Date.now();
  const ownerSecret = 'legacy-fixture';
  const sessionId = 'legacy-session';
  const row = { hash: hashSecret(ownerSecret), runId: 'example', createdAt: now, lastUsedAt: now };
  const file = join(env.dir, 'owners.json');
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, entries: { [sessionId]: row, broken: { ...row, hash: 'invalid' } } }));
  const client = await env.connect();
  await client.resume('example', { sessionId, ownerSecret }, opts(env.dir));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries), [sessionId]);
  assert.match(readFileSync(join(env.dir, 'broker.log'), 'utf8'), /OWNERS_ENTRY/);
});

test('versioned brokers guard unpublished state and an orphaned agent reservation', async t => {
  const env = temporary(t);
  const current = await env.connect(undefined, { dir: join(env.dir, 'broker-v1') });
  const handle = await current.open('fixture', opts(env.dir));
  await current.close(handle);
  const other = join(env.dir, 'broker-v2');
  mkdirSync(other);
  const isolated = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], { cwd: env.dir, detached: true, stdio: 'ignore' });
  const identity = processInfo(isolated.pid!)!;
  env.track(identity);
  assert.equal(identity.group, identity.pid);
  writeFileSync(join(other, 'broker.lock'), JSON.stringify(identity));
  await assert.rejects(current.resume('fixture', handle, opts(env.dir)), /has not published/);
  unlinkSync(join(other, 'broker.lock'));
  writeFileSync(join(other, 'broker.json'), JSON.stringify({ protocol: 2, agy: identity, sessions: [{ sessionId: handle.sessionId }] }));
  await assert.rejects(current.resume('fixture', handle, opts(env.dir)), /open on another broker/);
  await assert.rejects(current.load('fixture', handle, opts(env.dir)), /open on another broker/);
  unlinkSync(join(other, 'broker.json'));
  assert.equal((await current.resume('fixture', handle, opts(env.dir))).sessionId, handle.sessionId);
  await current.stopBroker();
});
