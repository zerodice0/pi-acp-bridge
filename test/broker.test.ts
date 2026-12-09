import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { minimalEnv, processInfo, sameProcess, signal } from '../src/processes.ts';
import { BrokerClient } from '../src/broker-client.ts';
import type { IncomingRequest } from '../src/broker-client.ts';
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
  assert.equal(env.has('broker.json'), false);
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
  assert.equal(env.has('broker.json'), false);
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

test('status can see coexisting protocol versions and the old broker drains existing sessions', async t => {
  const env = temporary(t);
  const v1 = join(env.dir, 'broker-v1');
  const v2 = join(env.dir, 'broker-v2');
  const client = await env.connect(undefined, { dir: v1 });
  const open = await client.open('before-upgrade', opts(env.dir));
  mkdirSync(v2);
  const before = await client.status();
  // Use the live private broker identity to model the state file of a newer protocol.
  writeFileSync(join(v2, 'broker.json'), JSON.stringify({ ...before, protocol: 2 }));
  assert.deepEqual(BrokerClient.statuses(env.dir).map(status => status.protocol), [1, 2]);
  await assert.rejects(client.open('after-upgrade', opts(env.dir)), /draining/);
  assert.equal((await client.prompt(open, 'existing session')).stopReason, 'end_turn');
  await client.close(open);
  await client.stopBroker();
  await until(() => !sameProcess(before.broker), 'old broker shutdown');
});

test('broker passes only the allowlisted environment to the agent', async t => {
  const env = temporary(t);
  process.env.PI_TEAM_TEST = 'ignored';
  process.env.HERDR_TEST = 'ignored';
  process.env.BRIDGE_UNLISTED = 'ignored';
  process.env.XDG_TEST_BRIDGE = 'kept';
  try {
    const client = await env.connect();
    await client.open('example', opts(env.dir));
    const startup = env.journal().find(row => row.event === 'start');
    assert.ok(startup);
    assert.deepEqual(startup.env.sort(), Object.keys(minimalEnv(process.env)).sort());
    assert.equal(startup.cwd, env.dir);
  } finally {
    for (const key of ['PI_TEAM_TEST', 'HERDR_TEST', 'BRIDGE_UNLISTED', 'XDG_TEST_BRIDGE']) delete process.env[key];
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
