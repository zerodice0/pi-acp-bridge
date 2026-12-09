import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { approve } from '../src/approval.ts';
import { processInfo, sameProcess, signal } from '../src/processes.ts';
import { cancelled, RpcError, selected } from '../src/protocol.ts';
import type { Data, McpServer } from '../src/protocol.ts';
import { CANCEL_DRAIN_MS, readOwnership, RECOVERY_PROMPT, Run } from '../src/run.ts';
import type { RunEvent, RunOptions } from '../src/run.ts';
import { temporary, until } from './helpers.ts';

const policy = { exposeTools: ['example'] };
const permissions = [
  { optionId: 'always', kind: 'allow_always' }, { optionId: 'never', kind: 'reject_always' },
  { optionId: 'let-once', kind: 'allow_once' }, { optionId: 'deny-once', kind: 'reject_once' },
];
const request = (kind: string, rawInput: Data = {}, options = permissions) => ({ toolCall: { kind, rawInput }, options });

test('approval policy uses one-time options and exact bridge and other MCP matching', () => {
  for (const kind of ['read', 'search', 'think', 'fetch', 'edit', 'move', 'delete', 'execute']) {
    assert.deepEqual(approve(request(kind), policy).reply, selected('let-once'), kind);
  }
  for (const kind of ['switch_mode', 'other', 'unexpected', '']) {
    assert.deepEqual(approve(request(kind), policy).reply, selected('deny-once'), kind);
  }
  assert.deepEqual(approve(request('execute'), { ...policy, agentToolKinds: { deny: ['execute'] } }).reply, selected('deny-once'));
  assert.deepEqual(approve(request('execute', {}, permissions.slice(0, 2)), policy).reply, cancelled());
  assert.deepEqual(approve(request('execute', {}, permissions.filter(option => option.kind !== 'allow_once')), policy).reply, selected('deny-once'));
  assert.deepEqual(approve(request('execute', {}, permissions.filter(option => option.kind !== 'reject_once')), { ...policy, readOnly: true }).reply, cancelled());
  const mcp = (server: string, tool: string) => request('other', { ServerName: server, ToolName: tool });
  const external = { ...policy, allowOtherMcp: [{ server: 'external', tools: ['other-tool'] }, { server: 'all-external' }] };
  assert.deepEqual(approve(mcp('bridge', 'example'), external, 'bridge').reply, selected('let-once'));
  assert.deepEqual(approve(mcp('bridge', 'unexposed'), external, 'bridge').reply, selected('deny-once'));
  assert.deepEqual(approve(mcp('bridge_fixture', 'example'), external, 'bridge').reply, selected('deny-once'));
  assert.deepEqual(approve(mcp('external', 'other-tool'), external, 'bridge').reply, selected('let-once'));
  assert.deepEqual(approve(mcp('external', 'example'), external, 'bridge').reply, selected('deny-once'));
  assert.deepEqual(approve(mcp('all-external', 'example'), external, 'bridge').reply, selected('let-once'));
  assert.deepEqual(approve(request('execute', { ServerName: 'bridge' }), external, 'bridge').reply, selected('deny-once'));
});

function createRun(env: ReturnType<typeof temporary>, options: Partial<RunOptions> = {}) {
  const events: RunEvent[] = [];
  const runDir = options.runDir ?? join(env.dir, 'run');
  const run = new Run({ runId: 'example', runDir, session: { cwd: env.dir, mcpServers: [] },
    broker: env.options, policy, onEvent: event => { events.push(event); }, ...options });
  return { run, runDir, events, idle: () => until(() => run.state === 'idle', 'idle run') };
}
const prompts = (env: ReturnType<typeof temporary>) => env.journal().filter(row => row.method === 'session/prompt').map(row => row.prompt);

test('read-only runs are rejected before logging, launching or opening a session', t => {
  const env = temporary(t);
  assert.throws(() => createRun(env, { policy: { ...policy, readOnly: true } }), /Read-only/);
  assert.ok(!env.has('run') && !env.has('broker.lock'));
});

test('starting and awaiting-answer steers queue; first response is not turn completion', async t => {
  const env = temporary(t);
  const permission = Promise.withResolvers<void>();
  const { run, events, idle } = createRun(env, { prompt: 'permission', beforeApproval: () => permission.promise });
  const started = run.start();
  // The initial prompt reaches the fixture before the first start-time steer.
  await started;
  await until(() => run.state === 'awaiting_answer', 'approval wait');
  assert.equal(run.steer('queued after approval'), true);
  assert.deepEqual(prompts(env), ['permission']);
  permission.resolve();
  await until(() => prompts(env).includes('queued after approval'), 'queued steer');
  assert.equal(run.state, 'running');
  assert.equal(events.filter(event => event.type === 'usage').length, 0);
  await idle();
  assert.equal(run.message, 'queued after approval');
  assert.deepEqual(run.usage, { inputTokens: 5, outputTokens: 2, totalTokens: 7 });
  assert.equal(events.filter(event => event.type === 'usage').length, 1);
  await run.stop();

  const early = createRun(env, { runDir: join(env.dir, 'early'), prompt: 'hold' });
  const earlyStarted = early.run.start();
  assert.ok(early.run.steer('queued before opening'));
  await earlyStarted;
  await early.idle();
  assert.deepEqual(prompts(env).slice(-2), ['hold', 'queued before opening']);
  await early.run.stop();
});

test('overlapping steer replies can arrive out of order and follow-ups remain separate turns', async t => {
  const env = temporary(t);
  const { run, events, idle } = createRun(env, { prompt: 'hold' });
  await run.start();
  run.steer('reverse');
  run.followUp('first follow-up');
  run.followUp('second follow-up');
  await until(() => run.usage.inputTokens === 3, 'early steer response');
  assert.equal(run.state, 'running');
  assert.deepEqual(prompts(env), ['hold', 'reverse']);
  await idle();
  assert.deepEqual(prompts(env), ['hold', 'reverse', 'first follow-up', 'second follow-up']);
  assert.deepEqual(events.flatMap(event => event.type === 'usage' ? [event.turn.inputTokens] : []), [5, 2, 2]);
  await run.stop();
});

test('approval-wait RPC error retries steering three times and demotes it to a follow-up', async t => {
  const env = temporary(t);
  const { run, events, idle } = createRun(env, { prompt: 'hold' });
  await run.start();
  run.steer('retry-me');
  await idle();
  assert.deepEqual(prompts(env), ['hold', 'retry-me', 'retry-me', 'retry-me', 'retry-me', 'retry-me']);
  assert.equal(env.journal().filter(row => row.event === 'decision').length, 3);
  assert.ok(events.some(event => event.type === 'notice' && /refused/.test(event.message)));
  assert.equal(run.message, 'retry-me');
  await run.stop();
});

test('the fake agent rejects an overlapping prompt while approval is pending', async t => {
  const env = temporary(t);
  const seen = Promise.withResolvers<() => void>();
  const client = await env.connect({ permission: request => seen.resolve(() => request.answer(selected('deny'))) });
  const handle = await client.open('example', { cwd: env.dir, mcpServers: [] });
  const first = client.prompt(handle, 'permission');
  const allowToFinish = await seen.promise;
  await assert.rejects(client.prompt(handle, 'second'), (error: unknown) => error instanceof RpcError && error.code === -32603);
  allowToFinish();
  assert.equal((await first).stopReason, 'end_turn');
});

test('interrupt cancels pending approvals before session/cancel and discards controls', async t => {
  const env = temporary(t);
  const approval = Promise.withResolvers<void>();
  const { run, events } = createRun(env, { prompt: 'permission', beforeApproval: () => approval.promise });
  try {
    await run.start();
    await until(() => run.state === 'awaiting_answer', 'approval wait');
    run.steer('discard-steer');
    run.followUp('discard-follow-up');
    await run.interrupt();
    assert.equal(run.state, 'paused');
    const log = env.journal();
    const decision = log.findIndex(row => row.event === 'decision');
    const cancel = log.findIndex(row => row.method === 'session/cancel');
    assert.ok(decision >= 0 && decision < cancel);
    assert.deepEqual(log[decision].result, cancelled());
    assert.deepEqual(prompts(env), ['permission']);
    assert.ok(events.some(event => event.type === 'usage' && event.stopReason === 'cancelled'));
    assert.ok(events.some(event => event.type === 'notice' && /Discarded/.test(event.message)));
    assert.equal(run.followUp('ignored'), false);
  } finally { approval.resolve(); }
});

test('stop closes the session but leaves the shared agent and fake MCP child until agent EOF', async t => {
  const env = temporary(t);
  const client = await env.connect();
  const server: McpServer = { name: 'bridge', command: process.execPath,
    args: ['--eval', 'process.stdin.resume()'], env: [] };
  const { run } = createRun(env, { prompt: 'hold', session: { cwd: env.dir, mcpServers: [server] } });
  await run.start();
  const status = await client.status();
  const child = processInfo(env.journal().find(row => row.event === 'mcp-start')?.child);
  env.track(child);
  assert.ok(child);
  await run.stop();
  assert.equal(run.state, 'stopped');
  assert.ok(sameProcess(status.agy) && sameProcess(child));
  assert.equal((await client.status()).sessions.length, 0);
  await client.stopBroker();
  await until(() => !sameProcess(status.agy) && !sameProcess(child), 'agent and MCP EOF');
  assert.ok(env.journal().some(row => row.event === 'eof'));
});

test('agy crash resumes the saved session and sends exactly one interruption follow-up', async t => {
  const env = temporary(t);
  const { run, runDir, events, idle } = createRun(env, { prompt: 'crash' });
  await run.start();
  const ownership = readOwnership(runDir);
  assert.ok(ownership);
  assert.equal(statSync(join(runDir, 'acp-session.json')).mode & 0o777, 0o600);
  await until(() => prompts(env).includes(RECOVERY_PROMPT), 'recovery prompt');
  await idle();
  assert.equal(run.session?.sessionId, ownership.sessionId);
  assert.equal(run.session?.ownerSecret, ownership.ownerSecret);
  assert.ok(run.message.startsWith('partial'));
  assert.equal(prompts(env).filter(prompt => prompt === RECOVERY_PROMPT).length, 1);
  assert.equal(env.journal().filter(row => row.method === 'session/resume').length, 1);
  assert.ok(events.some(event => event.type === 'state' && event.state === 'reconnecting'));
  await run.stop();
});

test('a killed broker is relaunched and the interrupted run keeps its ownership', async t => {
  const env = temporary(t);
  const watcher = await env.connect();
  const { run, idle } = createRun(env, { prompt: 'hold' });
  await run.start();
  const old = await watcher.status();
  const sessionId = run.session?.sessionId;
  signal(old.broker.pid, 'SIGKILL');
  await until(() => prompts(env).includes(RECOVERY_PROMPT), 'broker restart recovery');
  await idle();
  assert.equal(run.session?.sessionId, sessionId);
  assert.ok(!sameProcess(old.agy));
  assert.equal(prompts(env).filter(prompt => prompt === RECOVERY_PROMPT).length, 1);
  assert.notEqual((await (await env.connect()).status()).broker.pid, old.broker.pid);
  await run.stop();
});

test('two consecutive failed reconnects fail the run and keep the last message and session', async t => {
  const env = temporary(t);
  const { run, runDir } = createRun(env, { prompt: 'crash-then-fail' });
  await run.start();
  await until(() => run.state === 'failed', 'failed run');
  assert.equal(run.message, 'partial');
  assert.equal(readOwnership(runDir)?.sessionId, run.session?.sessionId);
  assert.equal(env.journal().filter(row => row.method === 'session/resume').length, 2);
  assert.deepEqual(prompts(env), ['crash-then-fail']);
});

test('explicit resume falls back to load, then to a new session with the previous result', async t => {
  const env = temporary(t);
  const original = createRun(env);
  await original.run.start();
  const ownership = readOwnership(original.runDir);
  assert.ok(ownership);
  await original.run.stop();
  writeFileSync(join(env.dir, 'fail-resume'), '');
  const load = createRun(env, { runDir: join(env.dir, 'load'), resume: ownership });
  await load.run.start();
  assert.equal(load.run.session?.sessionId, ownership.sessionId);
  assert.equal(load.run.message, 'replayed history');
  await load.run.stop();
  writeFileSync(join(env.dir, 'fail-load'), '');
  const fresh = createRun(env, { runDir: join(env.dir, 'fresh'), resume: ownership, previousResult: 'Previous answer', prompt: 'New task' });
  await fresh.run.start();
  await fresh.idle();
  assert.notEqual(fresh.run.session?.sessionId, ownership.sessionId);
  assert.deepEqual(prompts(env), ['Previous result:\nPrevious answer\n\nNew task']);
  assert.ok(fresh.events.some(event => event.type === 'notice' && /starting a new session/.test(event.message)));
  await fresh.run.stop();
});

test('declines elicitation, observes unprompted workspace edits, and denies renamed bridge MCP', async t => {
  const env = temporary(t);
  const server: McpServer = { name: 'bridge', command: 'fixture-no-spawn', args: [], env: [] };
  const raw = await env.connect();
  const first = await raw.open('first', { cwd: env.dir, mcpServers: [server] });
  const run = createRun(env, { prompt: 'question', bridgeMcpServer: server.name, session: { cwd: env.dir, mcpServers: [server] },
    model: 'model-fixture', effort: 'low', systemPromptAppend: 'Fixture system instructions' });
  await run.run.start();
  run.run.followUp('edit');
  run.run.followUp('mcp');
  await run.idle();
  assert.ok(run.events.some(event => event.type === 'question' && !event.answered));
  assert.ok(run.events.some(event => event.type === 'update' && (event.params.update as Data).kind === 'edit'));
  assert.equal(readFileSync(join(env.dir, 'fixture-edit.txt'), 'utf8'), 'fixture edit');
  assert.deepEqual(env.journal().find(row => row.event === 'decline')?.result, { action: 'decline' });
  assert.deepEqual(env.journal().filter(row => row.event === 'decision').map(row => row.result), [selected('deny')]);
  assert.ok(run.events.some(event => event.type === 'permission' && event.reason === 'Other MCP tool not allowed'));
  assert.equal(env.journal().filter(row => row.method === 'session/set_config_option').length, 2);
  assert.equal(env.journal().filter(row => row.method === 'session/new').at(-1)?.meta.antigravity.systemPrompt.append, 'Fixture system instructions');
  await raw.close(first);
  await run.run.stop();
});

test('event and broker state logs omit secrets even when MCP environment values are echoed', async t => {
  const env = temporary(t);
  const relayValue = randomBytes(20).toString('hex');
  const otherValue = randomBytes(20).toString('hex');
  const { run, idle, runDir } = createRun(env, { prompt: 'echo-env', session: { cwd: env.dir, mcpServers: [
    { name: 'bridge', command: 'fixture-no-spawn', args: [], env: [{ name: 'PI_ACP_BRIDGE_TOKEN', value: relayValue }, { name: 'EXAMPLE_ENV', value: otherValue }] },
  ] } });
  await run.start();
  await idle();
  assert.ok(run.message.includes(relayValue));
  const secret = run.session?.ownerSecret;
  assert.ok(secret);
  for (const file of [join(runDir, 'acp-events.jsonl'), join(env.dir, 'broker.json'), join(env.dir, 'owners.json')]) {
    const content = readFileSync(file, 'utf8');
    for (const value of [relayValue, otherValue, secret]) assert.ok(!content.includes(value));
  }
  assert.ok(existsSync(join(runDir, 'acp-session.json')));
  assert.ok(readFileSync(run.log.path, 'utf8').includes('[redacted]'));
  await run.stop();
});

test('broker stop command closes active runs without triggering an automatic resume', async t => {
  const env = temporary(t);
  const { run } = createRun(env, { prompt: 'hold' });
  await run.start();
  const client = await env.connect();
  const status = await client.status();
  await client.stopBroker();
  await until(() => run.state === 'stopped' && !sameProcess(status.broker), 'operator stop');
  await sleep(80);
  assert.deepEqual(prompts(env), ['hold']);
  assert.equal(env.has('broker.lock'), false);
});

test('first prompt survives first config disconnect and waits for both options after resume', async t => {
  const env = temporary(t);
  writeFileSync(join(env.dir, 'crash-config'), '');
  const { run, events, idle } = createRun(env, { prompt: 'first task', model: 'fixture-model', effort: 'high' });
  await run.start();
  await until(() => prompts(env).includes('first task'), 'first prompt after config loss');
  await idle();
  assert.deepEqual(prompts(env), ['first task']);
  assert.equal(events.filter(event => event.type === 'state' && event.state === 'reconnecting').length, 1);
  const journal = env.journal();
  const first = journal.find(row => row.method === 'session/set_config_option');
  const resume = journal.find(row => row.method === 'session/resume');
  assert.ok(first && resume && first.pid !== resume.pid);
  assert.deepEqual(journal.filter(row => row.pid === resume.pid && row.method?.startsWith('session/'))
    .map(row => [row.method, row.configId, row.value]), [
    ['session/resume', undefined, undefined], ['session/set_config_option', 'model', 'fixture-model'],
    ['session/set_config_option', 'thought_level', 'high'], ['session/prompt', undefined, undefined],
  ]);
  await run.stop();
});

test('a second consecutive agent loss fails without an unbounded recovery loop', async t => {
  const env = temporary(t);
  writeFileSync(join(env.dir, 'crash-every-prompt'), '');
  const { run, events } = createRun(env, { prompt: 'first task' });
  await run.start();
  await until(() => run.state === 'failed', 'failed after two losses');
  assert.equal(env.journal().filter(row => row.method === 'session/resume').length, 1);
  assert.equal(events.filter(event => event.type === 'state' && event.state === 'reconnecting').length, 1);
  assert.deepEqual(prompts(env), ['first task', RECOVERY_PROMPT]);
  assert.equal(run.message, 'partialpartial');
});

test('a successful prompt resets the connection loss count', async t => {
  const env = temporary(t);
  const { run, idle } = createRun(env, { prompt: 'crash' });
  await run.start();
  await idle();
  assert.equal(run.followUp('crash'), true);
  await until(() => prompts(env).filter(prompt => prompt === RECOVERY_PROMPT).length === 2, 'second recovery after success');
  await idle();
  assert.equal(env.journal().filter(row => row.method === 'session/resume').length, 2);
  await run.stop();
});

for (const action of ['interrupt', 'stop'] as const) {
  test(`${action} closes a session whose pending prompt never answers cancellation`, { timeout: 12_000 }, async t => {
    const env = temporary(t);
    writeFileSync(join(env.dir, 'ignore-cancel'), '');
    const { run, events } = createRun(env, { prompt: 'ignore-cancel' });
    await run.start();
    await until(() => prompts(env).includes('ignore-cancel'), 'unresponsive prompt');
    const client = await env.connect();
    const before = await client.status();
    const startedAt = performance.now();
    await run[action]();
    assert.ok(performance.now() - startedAt >= CANCEL_DRAIN_MS - 10);
    assert.equal(run.state, action === 'interrupt' ? 'paused' : 'stopped');
    assert.ok(events.some(event => event.type === 'notice' && /cancel deadline/.test(event.message)));
    assert.deepEqual((await client.status()).sessions, []);
    assert.ok(sameProcess(before.agy));
    const journal = env.journal().map(row => row.method);
    const cancel = journal.indexOf('session/cancel');
    assert.ok(cancel >= 0 && cancel < journal.indexOf('session/close'));
    const next = await client.open('still available', { cwd: env.dir, mcpServers: [] });
    assert.equal((await client.prompt(next, 'next task')).stopReason, 'end_turn');
  });
}

test('separate idle disconnects recover and reapply the requested configuration', async t => {
  const env = temporary(t);
  const { run, idle } = createRun(env, { prompt: 'fixture', model: 'fixture-model', effort: 'high' });
  await run.start();
  await idle();
  const configured = () => env.journal().filter(row => row.method === 'session/set_config_option').map(row => [row.configId, row.value]);
  for (let i = 1; i <= 2; i++) {
    const client = await env.connect();
    const { agy } = await client.status();
    assert.ok(agy && sameProcess(agy));
    signal(agy.pid, 'SIGKILL');
    client.disconnect();
    await until(() => configured().length === (i + 1) * 2, 'reapplied model and effort');
    await idle();
  }
  assert.deepEqual(configured(), Array.from({ length: 3 }, () => [['model', 'fixture-model'], ['thought_level', 'high']]).flat());
  assert.deepEqual(prompts(env), ['fixture']);
  await run.stop();
});
