#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const cwd = process.cwd();
const journal = (event, data = {}) => appendFileSync(join(cwd, 'fake.jsonl'), JSON.stringify({ event, pid: process.pid, ...data }) + '\n');
const command = process.argv[2];
if (command === '--version') {
  const versionJournal = join(homedir(), 'fake-agy-versions.jsonl');
  if (existsSync(versionJournal)) appendFileSync(versionJournal, JSON.stringify({ event: 'version', pid: process.pid }) + '\n');
  if (existsSync(join(homedir(), 'hang-version'))) await new Promise(resolve => setTimeout(resolve, 5_000));
  console.log(existsSync(join(cwd, 'new-version')) ? '2.0.0' : '1.0.0');
  process.exit(0);
}
if (command === 'usage') {
  if (process.argv[3] !== '--json') process.exit(1);
  journal('quota');
  if (existsSync(join(cwd, 'hang-quota'))) await new Promise(() => { setInterval(() => {}, 1000); });
  if (existsSync(join(cwd, 'fail-quota'))) {
    console.error('fixture stderr detail');
    process.exit(1);
  }
  const response = join(cwd, 'quota-response.json');
  console.log(existsSync(response) ? readFileSync(response, 'utf8') : JSON.stringify({ command: { data: { groups: [] } } }));
  process.exit(0);
}
if (command !== 'acp') process.exit(1);
journal('start', { env: Object.keys(process.env), cwd });
const sessions = new Map();
const requests = new Map();
const children = new Set();
let agentId = 0;
let sessionNumber = 0;
const names = new Set();
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
const response = (id, result = {}) => send({ id, result });
const reject = (id, code, message) => send({ id, error: { code, message } });
const update = (sessionId, item) => send({ method: 'session/update', params: { sessionId, update: item } });
const say = (sessionId, text) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const sendRequest = (method, sessionId, params, callback) => {
  const id = String(++agentId);
  requests.set(id, callback);
  send({ id, method, params: { sessionId, ...params } });
};
const done = (session, request, stopReason = 'end_turn') => {
  if (!session.turn?.has(request.id)) return;
  session.turn.delete(request.id);
  clearTimeout(request.timer);
  response(request.id, { stopReason, usage: { inputTokens: request.input, outputTokens: 1, totalTokens: request.input + 1 } });
};
const delay = (ms, fn) => setTimeout(fn, ms);
const permissionOptions = [
  { optionId: 'always', name: 'Always', kind: 'allow_always' },
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];
const permission = (session, finish, mcp = false, name = 'example', args = {}) => {
  const callId = `tool-${agentId + 1}`;
  const toolCall = mcp ? { kind: 'other', rawInput: { ServerName: session.servers[0]?.name, ToolName: name, Arguments: args } } :
    { kind: 'execute', rawInput: { CommandLine: 'example-command' } };
  session.awaiting = true;
  sendRequest('session/request_permission', session.id, { toolCall: { toolCallId: callId, ...toolCall }, options: permissionOptions }, result => {
    session.awaiting = false;
    journal('decision', { sessionId: session.id, result });
    update(session.id, { sessionUpdate: 'tool_call_update', toolCallId: callId, status: result?.outcome?.optionId === 'allow' ? 'completed' : 'failed' });
    if (result?.outcome?.outcome !== 'cancelled') finish?.();
  });
};

function relay(server, work, sessionId) {
  const env = Object.fromEntries(server.env.map(pair => [pair.name, pair.value]));
  const child = spawn(server.command, server.args, { cwd: work, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let index = 0;
  children.add(child);
  child.stdin.on('error', () => {});
  child.once('exit', () => { journal('relay-exit', { child: child.pid }); children.delete(child); });
  journal('relay-start', { child: child.pid, sessionId });
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const request = (method, params, callback) => {
    const id = ++index;
    pending.set(id, callback);
    send(method, params, id);
    return id;
  };
  request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }, result => {
    journal('relay-initialize', { result });
    send('notifications/initialized', {});
    request('tools/list', {}, result => {
      const tools = result.result?.tools;
      journal('relay-list', { names: tools?.map(tool => tool.name), tools });
    });
  });
  return { request, send };
}

function openSession(id, method, params) {
  const sessionId = params.sessionId ?? `session-${process.pid}-${++sessionNumber}`;
  if (method === 'session/resume' && existsSync(join(cwd, 'fail-resume'))) return reject(id, -32030, 'Fixture rejected resume');
  if (method === 'session/load' && existsSync(join(cwd, 'fail-load'))) return reject(id, -32030, 'Fixture rejected load');
  const servers = (params.mcpServers ?? []).map(server => {
    const name = names.has(server.name) ? `${server.name}_fixture` : server.name;
    names.add(name);
    if (server.command === process.execPath && server.args?.[0] === '--eval') {
      const child = spawn(server.command, server.args, { cwd: params.cwd, env: {
        ...process.env, ...Object.fromEntries(server.env.map(pair => [pair.name, pair.value])),
      }, stdio: ['pipe', 'ignore', 'ignore'] });
      children.add(child);
      child.once('exit', () => children.delete(child));
      journal('mcp-start', { child: child.pid, sessionId });
    }
    const bridge = server.args?.[0]?.endsWith('/launch.mjs') && server.args[1] === 'relay' ? relay(server, params.cwd, sessionId) : undefined;
    return { ...server, name, bridge };
  });
  sessions.set(sessionId, { id: sessionId, cwd: params.cwd, servers, turn: new Map(), retries: 0, mode: 'default' });
  if (method === 'session/load') say(sessionId, 'replayed history');
  // Opening notifications can precede the session/new response.
  update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [] });
  const select = (id, currentValue, values) => ({ id, type: 'select', currentValue, options: values.map(value => ({ value, name: value })) });
  response(id, { sessionId, modes: { currentModeId: 'default' }, configOptions: [
    select('model', 'model-fixture', ['model-fixture', 'fixture-model']),
    select('thought_level', 'low', ['low', 'high']),
  ] });
}

function prompt(id, session, text) {
  if (session.awaiting) return reject(id, -32603, 'Answer it or send session/cancel, then send this prompt again');
  const request = { id, input: 2, timer: undefined };
  const final = () => { say(session.id, text); done(session, request); };
  if (session.turn.size) {
    if (text === 'retry-me' && session.retries < 4) {
      const attempt = ++session.retries;
      reject(id, -32603, 'Answer it or send session/cancel, then send this prompt again');
      if (attempt < 4) delay(15, () => permission(session));
      else delay(25, () => { for (const active of session.turn.values()) done(session, active); });
      return;
    }
    const older = [...session.turn.values()];
    for (const active of older) clearTimeout(active.timer);
    request.input = 3;
    session.turn.set(id, request);
    if (text === 'reverse') {
      delay(15, final);
      for (const active of older) active.timer = delay(100, () => done(session, active));
    } else {
      for (const active of older) done(session, active);
      request.timer = delay(100, final);
    }
    return;
  }
  session.turn.set(id, request);
  if (text === 'ignore-cancel') return;
  if (existsSync(join(cwd, 'crash-every-prompt'))) {
    say(session.id, 'partial');
    delay(20, () => process.exit(19));
    return;
  }
  if (text.startsWith('gateway:')) {
    const [_, tool, action] = text.split(':');
    const bridge = session.servers[0]?.bridge;
    if (!bridge) return reject(id, -32603, 'Missing bridge');
    const file = join(cwd, 'gateway-arguments.json');
    const byTool = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    const args = Object.hasOwn(byTool, tool) ? byTool[tool] : {};
    const run = () => {
      const call = bridge.request('tools/call', { name: tool, arguments: args }, result => {
        journal('relay-result', { result });
        final();
      });
      if (action === 'cancel') delay(400, () => bridge.send('notifications/cancelled', { requestId: call }));
    };
    if (action === 'approval') permission(session, run, true, tool, args);
    else run();
    return;
  }
  if (text === 'hold') { request.timer = delay(2_000, final); return; }
  if (text === 'permission' || text === 'mcp') { permission(session, () => { request.timer = delay(180, final); }, text === 'mcp'); return; }
  if (text === 'question') {
    session.awaiting = true;
    sendRequest('elicitation/create', session.id, { mode: 'form', message: 'Example question?', toolCallId: 'question',
      requestedSchema: { type: 'object', properties: { choice: { type: 'string', oneOf: [{ const: '1', title: 'Example' }] } } } }, result => {
      session.awaiting = false;
      journal('decline', { result });
      final();
    });
    return;
  }
  if (text === 'edit') {
    const path = join(session.cwd, 'fixture-edit.txt');
    writeFileSync(path, 'fixture edit');
    update(session.id, { sessionUpdate: 'tool_call', toolCallId: 'edit-call', kind: 'edit', name: 'edit_file', title: 'Edit fixture',
      status: 'in_progress', locations: [{ path }], rawInput: { Path: path } });
    update(session.id, { sessionUpdate: 'tool_call_update', toolCallId: 'edit-call', rawOutput: 'edit progress' });
    update(session.id, { sessionUpdate: 'tool_call_update', toolCallId: 'edit-call', status: 'completed' });
  }
  if (text === 'crash' || text === 'crash-then-fail') {
    say(session.id, 'partial');
    if (text === 'crash-then-fail') writeFileSync(join(cwd, 'fail-resume'), '');
    delay(20, () => process.exit(19));
    return;
  }
  if (text === 'echo-env') say(session.id, session.servers[0]?.env[0]?.value ?? 'missing');
  request.timer = delay(30, final);
}

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) { requests.get(id)?.(result); requests.delete(id); return; }
  journal('incoming', { method, sessionId: params?.sessionId, prompt: params?.prompt?.[0]?.text, mode: params?.modeId, meta: params?._meta,
    configId: params?.configId, value: params?.value });
  if (method === 'initialize') {
    if (existsSync(join(cwd, 'fail-initialize-auth'))) return reject(id, -32000, 'Authentication required');
    if (params.clientCapabilities?.elicitation?.form === undefined) return reject(id, -32602, 'Missing forms capability');
    return response(id, { protocolVersion: 1, agentInfo: { name: 'fixture', version: existsSync(join(cwd, 'new-version')) ? '2.0.0' : '1.0.0' },
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
        _meta: { antigravity: { systemPrompt: { append: true } } } } });
  }
  if (['session/new', 'session/load', 'session/resume'].includes(method)) {
    if (existsSync(join(cwd, 'require-sign-in'))) return reject(id, -32000, 'Authentication required');
    if (existsSync(join(cwd, 'fail-open'))) return reject(id, -32000, 'Fixture rejected open');
    return openSession(id, method, params);
  }
  const session = sessions.get(params.sessionId);
  if (!session) return id === undefined ? undefined : reject(id, -32020, 'Session is closed');
  if (method === 'session/prompt') return prompt(id, session, params.prompt[0].text);
  if (method === 'session/cancel') {
    if (existsSync(join(cwd, 'ignore-cancel'))) return;
    for (const active of session.turn.values()) done(session, active, 'cancelled');
    return;
  }
  if (method === 'session/close') {
    for (const active of session.turn.values()) clearTimeout(active.timer);
    sessions.delete(params.sessionId);
    return response(id);
  }
  if (method === 'session/set_config_option' && existsSync(join(cwd, 'crash-config'))) {
    unlinkSync(join(cwd, 'crash-config'));
    process.exit(19);
  }
  if (method === 'session/set_mode') session.mode = params.modeId;
  if (method === 'session/set_mode' || method === 'session/set_config_option') return response(id);
  reject(id, -32601, 'Unrecognized fixture command');
}).on('close', () => {
  journal('eof');
  for (const child of children) child.stdin.end();
  process.exitCode = 0;
  for (const session of sessions.values()) for (const active of session.turn.values()) clearTimeout(active.timer);
});
