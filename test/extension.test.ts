import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { agentPath, executableFile } from '../src/agy-executable.ts';
import { agyNeedsSignIn } from '../src/agy-signin.ts';
import type { BrokerStatus } from '../src/broker.ts';
import { BrokerClient, brokerDirectory } from '../src/broker-client.ts';
import bridge, { HELLO, QUOTA_REFRESH } from '../src/extension.ts';
import { atomicJson, readJson, sameProcess } from '../src/processes.ts';
import { fake, temporary, until } from './helpers.ts';

function setup(t: TestContext) {
  const env = temporary(t);
  const home = join(env.dir, 'home');
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
  const exe = agentPath();
  const dir = brokerDirectory();
  mkdirSync(dirname(exe), { recursive: true });
  symlinkSync(fake, exe);
  const token = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const createToken = () => {
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, '');
  };
  const versions = join(home, 'fake-agy-versions.jsonl');
  writeFileSync(versions, '');
  const versionCalls = () => readFileSync(versions, 'utf8').split('\n').filter(Boolean).length;
  const emit = () => {
    const events = new EventEmitter();
    bridge({ events, on() {}, registerCommand() {}, getActiveTools: () => [], getAllTools: () => [] } as unknown as ExtensionAPI);
    return (event: string, version = 1) => {
      const request: { version: number; reply?: any } = { version };
      events.emit(event, request);
      return request.reply;
    };
  };
  return { ...env, home, exe, dir, token, createToken, emit, versionCalls, state: () => readJson<BrokerStatus>(join(dir, 'broker.json')) };
}

test('hello uses a matching broker version or probes once per executable identity', t => {
  const env = setup(t);
  env.createToken();
  const emit = env.emit();
  const hello = () => emit(HELLO).agents[0];
  mkdirSync(env.dir, { recursive: true });
  const status = { protocol: 1, executableVersion: '9.8.7', executableIdentity: executableFile(env.exe).identity };
  assert.ok(status.executableIdentity);
  atomicJson(env.dir, 'broker.json', status);
  assert.deepEqual(hello(), { id: 'agy', available: true, agentVersion: '9.8.7' });
  assert.equal(hello().agentVersion, '9.8.7');
  assert.equal(env.versionCalls(), 0);

  // The target is the same real file, but the broker was configured with a different path.
  atomicJson(env.dir, 'broker.json', { ...status, executableIdentity: executableFile(fake).identity });
  assert.deepEqual(hello(), { id: 'agy', available: true, agentVersion: '1.0.0' });
  assert.equal(hello().agentVersion, '1.0.0');
  assert.equal(env.versionCalls(), 1);

  atomicJson(env.dir, 'broker.json', status);
  unlinkSync(env.exe);
  copyFileSync(fake, env.exe);
  chmodSync(env.exe, 0o700);
  assert.equal(hello().agentVersion, '1.0.0');
  assert.equal(env.emit()(HELLO).agents[0].agentVersion, '1.0.0');
  assert.equal(env.versionCalls(), 2);

  unlinkSync(env.exe);
  assert.deepEqual(hello(), { id: 'agy', available: false, reason: 'agy executable not found' });
  assert.equal(env.versionCalls(), 2);
});

const signedIn = { id: 'agy', available: true, agentVersion: '1.0.0' };
const signedOut = { ...signedIn, available: false, reason: 'agy is not signed in; run agy and sign in' };
const linuxLoginRequired = process.platform === 'linux' ? signedOut : signedIn;

test('hello retries a timed-out version probe before applying the login check', t => {
  const env = setup(t);
  const emit = env.emit();
  const hang = join(env.home, 'hang-version');
  writeFileSync(hang, '');
  const { identity } = executableFile(env.exe);
  assert.deepEqual(emit(HELLO).agents[0], { id: 'agy', available: false, reason: 'agy --version failed' });
  assert.equal(env.versionCalls(), 1);

  unlinkSync(hang);
  assert.deepEqual(executableFile(env.exe).identity, identity);
  assert.deepEqual(emit(HELLO).agents[0], linuxLoginRequired);
  env.createToken();
  assert.deepEqual(emit(HELLO).agents[0], signedIn);
  assert.equal(env.versionCalls(), 2);
});

test('hello reuses a version probe ENOENT until the executable identity changes', t => {
  const env = setup(t);
  env.createToken();
  const emit = env.emit();
  const interpreter = join(env.home, 'fixture-node');
  const script = `#!${interpreter}\nconsole.log('3.4.5');\n`;
  unlinkSync(env.exe);
  writeFileSync(env.exe, script, { mode: 0o700 });
  const notFound = { id: 'agy', available: false, reason: 'agy executable not found' };
  assert.deepEqual(emit(HELLO).agents[0], notFound);

  symlinkSync(process.execPath, interpreter);
  assert.deepEqual(emit(HELLO).agents[0], notFound);
  writeFileSync(env.exe, `${script}\n`);
  assert.deepEqual(emit(HELLO).agents[0], { id: 'agy', available: true, agentVersion: '3.4.5' });
});

test('Linux hello checks token presence and fails open on filesystem errors', { skip: process.platform !== 'linux' }, t => {
  const env = setup(t);
  const emit = env.emit();
  const hello = () => emit(HELLO).agents[0];
  assert.deepEqual(hello(), signedOut);
  env.createToken();
  assert.deepEqual(hello(), signedIn);

  unlinkSync(env.token);
  mkdirSync(env.dir, { recursive: true });
  writeFileSync(join(env.dir, 'broker.json'), 'not JSON');
  assert.deepEqual(hello(), signedOut);
  symlinkSync(env.token, env.token); // statSync throws ELOOP, not ENOENT.
  assert.deepEqual(hello(), signedIn);
  assert.equal(env.versionCalls(), 1);
});

test('macOS skips the login check even when the Linux token is absent and ACP required authentication', t => {
  setup(t);
  assert.equal(agyNeedsSignIn(undefined, 'darwin'), false);
  const failure = { status: 'required', at: Date.now() } as const;
  assert.equal(agyNeedsSignIn(failure, 'linux'), true);
  assert.equal(agyNeedsSignIn(failure, 'darwin'), false);
});

test('hello follows auth failures and later ACP success across broker restarts', async t => {
  const env = setup(t);
  env.createToken();
  utimesSync(env.token, 1, 1);
  const emit = env.emit();
  const hello = () => emit(HELLO).agents[0];
  const signIn = () => env.state()?.agySignIn;
  const failOpen = join(env.dir, 'fail-open');
  const requireSignIn = join(env.dir, 'require-sign-in');
  const options = { dir: env.dir, command: env.exe };
  const connect = () => env.connect(undefined, options);
  const stop = (broker: BrokerClient) => broker.stopBroker().finally(() => broker.disconnect());
  const open = (broker: BrokerClient) => broker.open('auth-fixture', { cwd: env.home, mcpServers: [] });

  const first = await connect();
  try {
    writeFileSync(failOpen, '');
    await assert.rejects(open(first), { code: -32000, message: 'Fixture rejected open' });
    assert.equal(signIn(), undefined);
    assert.equal(hello().available, true);
    unlinkSync(failOpen);

    writeFileSync(requireSignIn, '');
    await assert.rejects(open(first), { code: -32000, message: 'Authentication required' });
    assert.equal(signIn()?.status, 'required');
    assert.ok(signIn()!.at > 1000);
    assert.deepEqual(hello(), linuxLoginRequired);
  } finally { await stop(first); }

  const second = await connect();
  try {
    assert.equal(signIn()?.status, 'required');
    assert.deepEqual(hello(), linuxLoginRequired);
    if (process.platform === 'linux') {
      const newer = signIn()!.at / 1000 + 1;
      utimesSync(env.token, newer, newer);
      assert.equal(hello().available, true);
    }
    unlinkSync(env.token);
    unlinkSync(requireSignIn);
    await second.close(await open(second));
    assert.equal(signIn()?.status, 'signed-in');
    assert.equal(hello().available, true);
  } finally { await stop(second); }
  assert.equal(hello().available, true);
  assert.doesNotMatch(readFileSync(join(env.dir, 'fake.jsonl'), 'utf8'), /session\/prompt|"event":"quota"/);
});

test('hello considers initialize authentication errors only on Linux', async t => {
  const env = setup(t);
  env.createToken();
  utimesSync(env.token, 1, 1);
  const broker = await env.connect(undefined, { dir: env.dir, command: env.exe });
  try {
    writeFileSync(join(env.dir, 'fail-initialize-auth'), '');
    await assert.rejects(broker.open('auth-initialize', { cwd: env.home, mcpServers: [] }), { code: -32000, message: 'Authentication required' });
    assert.equal(env.state()?.agySignIn?.status, 'required');
    assert.deepEqual(env.emit()(HELLO).agents[0], linuxLoginRequired);
  } finally { await broker.stopBroker().finally(() => broker.disconnect()); }
});

test('quota refresh replies synchronously to unsupported versions and does not start a broker', t => {
  const env = setup(t);
  const emit = env.emit();
  assert.deepEqual(emit(QUOTA_REFRESH, 9), { error: 'version', supported: [1] });
  assert.deepEqual(emit(QUOTA_REFRESH), { version: 1, accepted: false, reason: 'broker not running' });
  assert.equal(existsSync(env.dir), false);
  assert.equal(env.versionCalls(), 0);
});

test('a pi session without a host requests quota refresh and hello shows persisted results and errors', async t => {
  const env = setup(t);
  env.createToken();
  const emit = env.emit();
  const agent = () => emit(HELLO).agents[0];
  const failureMarker = join(env.dir, 'fail-quota');
  const journal = () => readFileSync(join(env.dir, 'fake.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const refresh = () => assert.deepEqual(emit(QUOTA_REFRESH), { version: 1, accepted: true });
  const options = { dir: env.dir, command: env.exe, quotaFreshMs: 0, quotaIntervalMs: 10 };
  const broker = await env.connect(undefined, options);
  try {
    writeFileSync(failureMarker, '');
    refresh();
    const firstError = await until(() => env.state()?.quotaError, 'first quota failure persisted');
    assert.deepEqual(firstError, { message: 'agy usage failed', at: firstError.at });
    assert.ok(Number.isFinite(firstError.at));
    assert.equal(env.state()?.quota, undefined);
    assert.equal(Object.hasOwn(agent(), 'quota'), false);

    unlinkSync(failureMarker);
    const usage = { groups: [{ name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', remaining_fraction: 0.4, reset_time: '2030-05-06T07:08:09Z' },
      { remaining_fraction: 0, reset_time: 'invalid' }, { remaining_fraction: 1 },
    ] }], account: 'fixture account' };
    writeFileSync(join(env.dir, 'quota-response.json'), JSON.stringify({ command: { data: usage } }));
    refresh();
    const snapshot = await until(() => env.state()?.quota, 'successful quota persisted');
    assert.equal(env.state()?.quotaError, undefined);
    assert.deepEqual(env.state()?.executableIdentity, executableFile(env.exe).identity);
    const versionCalls = env.versionCalls();
    const initial = agent();
    assert.equal(initial.agentVersion, '1.0.0');
    assert.deepEqual(initial.quota, { fetchedAt: snapshot.at, groups: [
      { id: 'gemini-weekly', label: 'Gemini Models', remainingFraction: 0.4, resetAt: Date.parse('2030-05-06T07:08:09Z') },
      { id: 'group:Gemini Models:1', label: 'Gemini Models', remainingFraction: 0 },
      { id: 'group:Gemini Models:2', label: 'Gemini Models', remainingFraction: 1 },
    ] });
    assert.equal(env.versionCalls(), versionCalls);

    writeFileSync(failureMarker, '');
    refresh();
    const failure = await until(() => env.state()?.quotaError, 'next quota failure persisted');
    assert.ok(failure.at > snapshot.at);
    assert.deepEqual(agent().quota, { ...initial.quota, error: 'agy usage failed' });
    assert.deepEqual(env.state()?.quota, snapshot);
    assert.doesNotMatch(readFileSync(join(env.dir, 'broker.json'), 'utf8'), /fixture (stderr|account)/);

    unlinkSync(failureMarker);
    refresh();
    const updated = await until(() => {
      const state = env.state();
      return state?.quota && !state.quotaError ? state.quota : undefined;
    }, 'successful retry clears quota failure');
    assert.ok(updated.at > snapshot.at);
    assert.deepEqual(agent().quota, { ...initial.quota, fetchedAt: updated.at });
    await sleep(75);
    assert.deepEqual(journal().map(row => row.event), ['quota', 'quota', 'quota', 'quota']);
  } finally {
    await broker.stopBroker().finally(() => broker.disconnect());
  }
});

test('repeated refresh uses the freshness window without postponing broker idle exit', async t => {
  const env = setup(t);
  const emit = env.emit();
  const idleMs = 500;
  const broker = await env.connect(undefined, { dir: env.dir, command: env.exe, idleMs });
  const { broker: identity } = (await broker.status());
  try { assert.ok(await broker.quota()); }
  finally { broker.disconnect(); }
  let accepted = 0;
  await until(async () => {
    if (!sameProcess(identity)) return true;
    if (emit(QUOTA_REFRESH).accepted) accepted++;
    await sleep(50);
    return false;
  }, 'idle broker exits while refresh requests are still being sent', 4 * idleMs);
  assert.ok(accepted >= 2);
  assert.equal(readFileSync(join(env.dir, 'fake.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.deepEqual(emit(QUOTA_REFRESH), { version: 1, accepted: false, reason: 'broker not running' });
  await assert.rejects(BrokerClient.connect({ dir: env.dir, start: false }));
});
