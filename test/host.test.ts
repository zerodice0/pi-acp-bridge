import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { getPackageDir, SessionManager } from '@earendil-works/pi-coding-agent';
import { BrokerClient } from '../src/broker-client.ts';
import { processInfo, sameProcess, socketPathLimit } from '../src/processes.ts';
import type { Data } from '../src/protocol.ts';
import { fake, temporary, until } from './helpers.ts';
import { normalizeSession } from './fixtures/normalize-session.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = (name: string) => join(root, 'test', 'fixtures', name);
const hostCommand = [process.execPath, join(root, 'src', 'launch.mjs'), 'host', getPackageDir()];
function setup(t: TestContext, install = true) {
  const env = temporary(t);
  const work = join(env.dir, 'work');
  const home = join(env.dir, 'home');
  const agent = join(home, '.pi', 'agent');
  const dir = join(home, '.cache', 'pi-acp-bridge', 'broker-v1');
  const exe = join(home, '.local', 'bin', 'agy');
  for (const path of [work, join(agent, 'extensions'), join(work, '.pi', 'extensions'), dirname(exe)]) mkdirSync(path, { recursive: true });
  const cwd = realpathSync(work);
  if (install) {
    symlinkSync(fake, exe);
    const tokenDir = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(join(tokenDir, 'antigravity-oauth-token'), '');
  }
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
  const child = spawn(process.execPath, ['--require', fixture('no-network.cjs'), ...hostCommand.slice(1), '-e', fixture('host-driver.mjs'),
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
  const done = async (code = 0) => {
    await until(() => child.exitCode !== null || child.signalCode !== null, 'host process exit', 10_000);
    assert.equal(await exited, code, stderr);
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
  assert.deepEqual(replies[1].hostCommand, hostCommand);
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
  assert.deepEqual(normalizeSession(rows(host.session)), rows(fixture('acp-session.example.jsonl')));
  const entries = SessionManager.open(host.session).getEntries();
  assert.ok(entries.some(row => row.type === 'model_change' && row.provider === 'acp-agy' && row.modelId === 'fixture-model'));
  const messages = entries.flatMap(entry => entry.type === 'message' ? [entry.message] : []);
  assert.deepEqual(messages.map(msg => msg.role), ['user', 'assistant', 'toolResult', 'assistant']);
  assert.ok(!entries.some(entry => entry.type === 'custom_message'));
  assert.deepEqual(host.updates().filter(row => row.type === 'tool' && row.source === 'agent').map(row => row.status),
    ['in_progress', 'in_progress', 'completed']);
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
    assert.deepEqual(host.all().find(row => row.kind === 'reply').reply.excludedTools, [
      { name: 'hidden_fixture', reason: 'hidden' }, { name: 'model_only_fixture', reason: 'model-only' },
      { name: 'nested_fixture', reason: 'calls other tools' }, { name: 'inactive_fixture', reason: 'inactive' },
      { name: 'read', reason: 'built-in tool' }, { name: 'missing', reason: 'not registered' },
    ]);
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

async function gatewayWrite(t: TestContext, args: Data, exposeTools = ['write_fixture']) {
  const env = setup(t);
  const path = 'fixture-written.txt';
  mkdirSync(env.brokerDir, { recursive: true });
  writeFileSync(join(env.brokerDir, 'gateway-arguments.json'), JSON.stringify({ write_fixture: { path, ...args } }));
  const host = launch(t, env);
  await host.ready();
  host.run({ prompt: 'gateway:write_fixture:direct', policy: { exposeTools } });
  await host.done();
  const updates = host.updates();
  assert.equal(updates.find(row => row.type === 'end')?.stopReason, 'end_turn');
  const journal = rows(join(env.brokerDir, 'fake.jsonl'));
  const reply = journal.find(row => row.event === 'relay-result')?.result;
  assert.ok(reply, 'the fake agy received a gateway response');
  const tools = journal.find(row => row.event === 'relay-list')?.tools;
  const status = updates.filter(row => row.type === 'tool' && row.source === 'gateway').map(row => [row.piTool, row.status]);
  return { path: join(env.cwd, path), reply, status, updates, tools };
}

test('gateway runs an exposed tool with valid arguments and writes the file', async t => {
  const content = 'Fixture content: first line\nSecond line\n';
  const { path, reply, status, updates, tools } = await gatewayWrite(t, { content });
  assert.deepEqual(tools, [{ name: 'write_fixture', description: 'write_fixture', inputSchema: {
    type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'], additionalProperties: false,
  } }]);
  assert.deepEqual(reply.result, { content: [{ type: 'text', text: 'Written' }], isError: false });
  assert.equal(readFileSync(path, 'utf8'), content);
  assert.deepEqual(status, [['write_fixture', 'in_progress'], ['write_fixture', 'completed']]);
  assert.ok(!updates.some(row => row.type === 'permission'));
});

test('gateway rejects a registered tool that was not exposed', async t => {
  const { path, reply, status } = await gatewayWrite(t, { content: 'Must not be written' }, ['example']);
  assert.deepEqual(reply.error, { code: -32602, message: 'Tool is not exposed' });
  assert.deepEqual(status, []);
  assert.equal(existsSync(path), false);
});

test('gateway reports invalid arguments for an exposed tool without writing a file', async t => {
  const { path, reply, status } = await gatewayWrite(t, {});
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /Validation failed for tool "write_fixture"/);
  assert.match(reply.result.content[0].text, /content/);
  assert.deepEqual(status, [['write_fixture', 'in_progress'], ['write_fixture', 'failed']]);
  assert.equal(existsSync(path), false);
});

test('gateway excludes active built-in codemode and respects pi tool_call permission hooks', async t => {
  const env = setup(t);
  const ext = join(env.dir, 'codemode.mjs');
  writeFileSync(ext, `import { createCodemodeExtension } from ${JSON.stringify(import.meta.resolve('@earendil-works/pi-coding-agent'))};
    export default pi => {
      createCodemodeExtension({ mode: 'only', models: false })(pi);
      pi.on('session_start', () => {
        pi.setActiveTools([...pi.getActiveTools(), 'codemode']);
        if (!pi.getActiveTools().includes('codemode')) throw Error('Codemode did not activate');
      });
      pi.on('tool_call', event => event.toolName === 'write_fixture' ? { block: true, reason: 'Fixture policy denied' } : undefined);
    };`);
  mkdirSync(env.brokerDir, { recursive: true });
  const path = join(env.cwd, 'must-not-be-written.txt');
  writeFileSync(join(env.brokerDir, 'gateway-arguments.json'), JSON.stringify({ write_fixture: { path, content: 'fixture' } }));
  const host = launch(t, env, { extensions: [ext] });
  await host.ready();
  host.run({ prompt: 'gateway:write_fixture:direct', policy: { exposeTools: ['codemode', 'write_fixture'] } });
  await host.done();
  assert.doesNotMatch(host.stderr(), /Codemode did not activate/);
  assert.deepEqual(host.all().find(row => row.kind === 'reply').reply.excludedTools, [{ name: 'codemode', reason: 'calls other tools' }]);
  const journal = rows(join(env.brokerDir, 'fake.jsonl'));
  assert.deepEqual(journal.find(row => row.event === 'relay-list').names, ['write_fixture']);
  const { result } = journal.find(row => row.event === 'relay-result').result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Fixture policy denied/);
  assert.equal(existsSync(path), false);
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
  const room = socketPathLimit - Buffer.byteLength(join(env.home, 'x', '.cache/pi-acp-bridge/s/aaaaaa/gw.sock')) + 1;
  const home = mistake === 'socket-path' ? join(env.home, 'é' + 'x'.repeat(room - 1)) : env.home;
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
  assert.deepEqual(graph.slice(0, 3).map(entry => entry.type), ['model_change', 'thinking_level_change', 'model_change']);
  assert.deepEqual(graph.flatMap(entry => entry.type === 'message' ? [entry.message.role] : []), ['user', 'assistant', 'toolResult', 'assistant']);
});

function piManifest(dir: string, version: string, name = '@earendil-works/pi-coding-agent') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, exports: './index.mjs' }));
  return realpathSync(dir);
}

test('hello checks the pi version range and live capabilities without changing its reply', async t => {
  const env = setup(t);
  const manifests = (...versions: string[]) => versions.map(version => piManifest(join(env.dir, version), version));
  const unsupported = manifests('1.7.9', '2.0.0', '1.10.0-rc.1', '1.9.0+.');
  const supported = manifests('1.9.1', '1.42.3+fixture');
  const host = launch(t, env);
  await host.ready();
  host.send({ helloProbe: { directory: join(env.dir, 'removed') } });
  host.send({ helloProbe: { directory: env.dir } });
  for (const directory of unsupported) host.send({ helloProbe: { directory } });
  host.send({ helloProbe: { bun: true } });
  host.send({ helloProbe: { nodeExecutable: env.dir } });
  for (const directory of supported) host.send({ helloProbe: { directory } });
  host.event('hello');
  host.send({ shutdown: true });
  await host.done();
  const replies = host.all().filter(row => row.kind === 'reply').map(row => row.reply);
  const reasons = [/installation .* unavailable.*restart pi/, /installation .* unavailable.*restart pi/,
    /Unsupported pi version 1\.7\.9: expected .* >=1\.8\.0 and <2\.0\.0/, /Unsupported pi version 2\.0\.0/,
    /Unsupported pi version 1\.10\.0-rc\.1/, /package\.json does not identify a valid pi release/,
    /Unsupported pi distribution.*standalone executable/, /Node\.js executable .* unavailable.*restart pi/];
  assert.equal(replies.length, reasons.length + 3);
  for (const [index, reason] of reasons.entries()) {
    assert.equal(replies[index].version, 1);
    assert.equal(replies[index].agents[0].available, false);
    assert.match(replies[index].agents[0].reason, reason);
    assert.deepEqual(replies[index].hostCommand, []);
  }
  for (const [index, dir] of [...supported, hostCommand[3]].entries()) {
    assert.equal(replies[reasons.length + index].agents[0].available, true);
    assert.deepEqual(replies[reasons.length + index].hostCommand, [...hostCommand.slice(0, 3), dir]);
  }
});

test('hello reports a missing pi export synchronously instead of offering a host command', t => {
  const env = setup(t);
  const piDir = piManifest(join(env.dir, 'pi'), '1.9.1');
  const missingCore = join(env.dir, 'pi-agent-core.mjs');
  writeFileSync(missingCore, 'export {};');
  const bridgeUrl = new URL('../src/extension.ts', import.meta.url).href;
  const sourceRoot = new URL('./', bridgeUrl).href;
  const probe = `import { EventEmitter } from 'node:events';
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '@earendil-works/pi-agent-core' && context.parentURL?.startsWith(${JSON.stringify(sourceRoot)})) {
        return next(${JSON.stringify(pathToFileURL(missingCore).href)}, context);
      }
      return next(specifier, context);
    } });
    const { default: bridge, HELLO } = await import(${JSON.stringify(bridgeUrl)});
    const events = new EventEmitter();
    bridge({ events, on() {}, registerCommand() {}, getAllTools: () => [], getActiveTools: () => [] });
    const request = { version: 1 };
    events.emit(HELLO, request);
    console.log(JSON.stringify(request.reply));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe], { encoding: 'utf8', timeout: 3_000,
    env: { PATH: process.env.PATH, HOME: env.home, PI_PACKAGE_DIR: piDir } });
  assert.equal(result.status, 0, result.stderr);
  const { version, agents, hostCommand } = JSON.parse(result.stdout);
  assert.equal(version, 1);
  assert.deepEqual(agents, [{ id: 'agy', available: false, reason: 'Incompatible pi: missing @earendil-works/pi-agent-core.runToolCall()' }]);
  assert.deepEqual(hostCommand, []);
  assert.equal(existsSync(join(env.home, 'fake-agy-versions.jsonl')), false);
});

test('host launcher reports unsupported versions and missing pi exports or methods before loading extensions', t => {
  const env = temporary(t);
  const unsupported = ['1.7.9', '2.0.0'].map(version => piManifest(join(env.dir, version), version));
  const scope = join(env.dir, 'node_modules', '@earendil-works');
  const compatible = piManifest(join(scope, 'pi-coding-agent'), '1.9.1');
  const ai = piManifest(join(scope, 'pi-ai'), '1.9.1', '@earendil-works/pi-ai');
  const core = piManifest(join(scope, 'pi-agent-core'), '1.9.1', '@earendil-works/pi-agent-core');
  const functions = `export function getPackageDir() {} export function getAgentDir() {} export function createAgentSession() {}
    export class DefaultResourceLoader {} export class ModelRuntime { static create() {} } export class SessionManager { static open() {} }`;
  const entry = join(compatible, 'index.mjs');
  writeFileSync(entry, `${functions} export class SettingsManager { static inMemory = false; }`);
  writeFileSync(join(ai, 'index.mjs'), 'export function createAssistantMessageEventStream() {} export class InMemoryCredentialStore {}');
  writeFileSync(join(core, 'index.mjs'), 'export {};');
  const extension = join(env.dir, 'sentinel.mjs');
  writeFileSync(extension, "throw Error('Caller extension ran');\n");
  const launchArgs = hostCommand.slice(1, -1);
  const reject = (dir: string, reason: RegExp) => {
    const result = spawnSync(process.execPath, [...launchArgs, dir, '-e', extension, '--cwd', env.dir,
      '--session', join(env.dir, 'session.jsonl')], { encoding: 'utf8', timeout: 3_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^ACP bridge host startup failed: /);
    assert.match(result.stderr, reason);
    assert.doesNotMatch(result.stderr, /Caller extension ran|ExperimentalWarning/);
    assert.equal(result.stdout, '');
  };
  reject(unsupported[0], /Unsupported pi version 1\.7\.9/);
  reject(unsupported[1], /Unsupported pi version 2\.0\.0/);
  reject(join(env.dir, 'removed'), /installation .* unavailable.*restart pi/);
  reject(compatible, /Incompatible pi: missing SettingsManager\.inMemory\(\)/);
  writeFileSync(entry, `${functions} export class SettingsManager { static inMemory() {} }`);
  reject(compatible, /Incompatible pi: missing @earendil-works\/pi-agent-core\.runToolCall\(\)/);
});

test('launcher suppresses only the type stripping warning for host, broker and relay', () => {
  const warning = `data:text/javascript,${encodeURIComponent(`
    process.emitWarning('fixture unrelated warning', 'ExperimentalWarning');
    await new Promise(resolve => setImmediate(resolve));
  `)}`;
  const [node, script, ...hostArgs] = hostCommand;
  for (const args of [hostArgs, ['broker'], ['relay']]) {
    const result = spawnSync(node, ['--import', warning, script, ...args], { encoding: 'utf8', timeout: 3_000,
      env: { PATH: process.env.PATH } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ExperimentalWarning: fixture unrelated warning/);
    assert.doesNotMatch(result.stderr, /stripTypeScriptTypes is an experimental feature/);
  }
});

test('an extension handler exception is logged without ending the ACP turn', async t => {
  const env = setup(t);
  const ext = join(env.dir, 'throws.mjs');
  writeFileSync(ext, `export default pi => pi.on('tool_result', () => { throw Error('fixture handler failed'); });`);
  const host = launch(t, env, { extensions: [ext] });
  await host.ready();
  host.run({ prompt: 'gateway:example:direct', policy: { exposeTools: ['example'] } });
  await host.done();
  assert.match(host.stderr(), /Extension error .*fixture handler failed/);
  const gateway = host.updates().filter(row => row.type === 'tool' && row.source === 'gateway');
  assert.deepEqual(gateway.map(row => row.status), ['in_progress', 'completed']);
  const end = host.updates().filter(row => row.type === 'end');
  assert.equal(end.length, 1);
  assert.equal(end[0].stopReason, 'end_turn');
  assert.equal(end[0].cancelledBy, undefined);
  assert.ok(rows(join(env.brokerDir, 'fake.jsonl')).find(row => row.event === 'relay-result')?.result.result);
});

test('a fatal host exception reports one error and aborts an active gateway tool', async t => {
  const env = setup(t);
  const ext = join(env.dir, 'fatal.mjs');
  writeFileSync(ext, `export default pi => pi.events.on('pi-acp-bridge:run:update:v1', event => {
    if (event.type === 'tool' && event.source === 'gateway' && event.status === 'in_progress') {
      setTimeout(() => { throw new Error('fixture fatal host failure'); }, 20);
    }
  });`);
  const host = launch(t, env, { extensions: [ext] });
  await host.ready();
  host.run({ prompt: 'gateway:long_fixture:direct', policy: { exposeTools: ['long_fixture'] } });
  await host.done(1);
  const end = host.updates().filter(row => row.type === 'end');
  assert.equal(end.length, 1);
  assert.equal(end[0].stopReason, 'error');
  assert.equal(end[0].cancelledBy, undefined);
  assert.equal(end[0].error, 'fixture fatal host failure');
  assert.ok(host.all().some(row => row.kind === 'tool-aborted'));
  assert.ok(rows(join(env.brokerDir, 'fake.jsonl')).some(row => row.method === 'session/close'));
});

test('host startup removes orphaned gateway directories but preserves live or new directories', async t => {
  const env = setup(t);
  const root = join(env.home, '.cache', 'pi-acp-bridge', 's');
  const paths = Object.fromEntries(['dead00', 'legacy', 'live00', 'new000'].map(name => [name, join(root, name)]));
  for (const path of Object.values(paths)) mkdirSync(path, { recursive: true });
  const owner = processInfo(process.pid)!;
  writeFileSync(join(paths.live00, 'host.json'), JSON.stringify(owner));
  writeFileSync(join(paths.dead00, 'host.json'), JSON.stringify({ ...owner, start: owner.start.replace(/:\d+$/, ':0') }));
  const old = new Date(Date.now() - 60_000);
  utimesSync(paths.legacy, old, old);
  const host = launch(t, env);
  await host.ready();
  for (const name of ['dead00', 'legacy']) assert.ok(!existsSync(paths[name]));
  for (const name of ['live00', 'new000']) assert.ok(existsSync(paths[name]));
  host.send({ shutdown: true });
  await host.done();
});

test('stop is bounded while the shared quota command does not reply', async t => {
  const env = setup(t);
  mkdirSync(env.brokerDir, { recursive: true });
  writeFileSync(join(env.brokerDir, 'hang-quota'), '');
  const host = launch(t, env);
  await host.ready();
  host.run({ prompt: 'gateway:long_fixture:stop', policy: { exposeTools: ['long_fixture'] } });
  await until(() => host.all().some(row => row.kind === 'tool-running') && rows(join(env.brokerDir, 'fake.jsonl')).some(row => row.event === 'quota'));
  host.control('stop', 'bounded');
  await until(() => host.updates().find(row => row.type === 'end'), 'stop with pending quota', 4_000);
  await host.done();
  assert.equal(host.updates().find(row => row.type === 'end').cancelledBy, 'stop');
  assert.ok(rows(join(env.brokerDir, 'fake.jsonl')).some(row => row.method === 'session/close'));
});
