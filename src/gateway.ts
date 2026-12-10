import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as agentCore from '@earendil-works/pi-agent-core';
import type { AssistantMessage, JsonObject } from '@earendil-works/pi-ai';
import type { AgentSession, ExtensionAPI, ToolInfo } from '@earendil-works/pi-coding-agent';
import { requirePiFunctions } from './pi-capabilities.ts';
import { checkSocketPath, missing, privateDirectory, processInfo, socketPathLimit, validStart } from './processes.ts';
import { JsonLines, object, rpcId, text } from './protocol.ts';
import type { Data, McpServer, RpcId } from './protocol.ts';
import { assistant } from './transcript.ts';

const socketRoot = () => join(homedir(), '.cache', 'pi-acp-bridge', 's');
const ownerFile = 'host.json';
const legacyGraceMs = 30_000;

function unreachable(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(path);
    const settle = (dead: boolean) => { socket.destroy(); resolve(dead); };
    socket.once('connect', () => settle(false));
    socket.once('error', error => settle(['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')));
    socket.setTimeout(200, () => settle(false));
  });
}

export async function sweepGatewaySockets(): Promise<void> {
  const root = socketRoot();
  if (Buffer.byteLength(join(root, 'aaaaaa', 'gw.sock')) > socketPathLimit) return;
  try {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) return;
    await Promise.all(readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[a-z\d]{6}$/i.test(entry.name)).map(async entry => {
      try {
        const dir = join(root, entry.name);
        const before = lstatSync(dir);
        if (!before.isDirectory() || before.uid !== process.getuid?.()) return;
        const file = join(dir, ownerFile);
        const marker = lstatSync(file, { throwIfNoEntry: false });
        if (marker) {
          if (!marker.isFile() || marker.uid !== before.uid) return;
          const { pid, start } = object(JSON.parse(readFileSync(file, 'utf8')));
          if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || !validStart(start)) return;
          // A host may be PID 1 or in process group 1; its start identity is sufficient here.
          if (processInfo(pid)?.start === start) return;
        } else {
          // Older releases had no identity marker. Do not touch a fresh directory or a live listener.
          if (Date.now() - before.mtimeMs < legacyGraceMs) return;
        }
        const path = join(dir, 'gw.sock');
        const socket = lstatSync(path, { throwIfNoEntry: false });
        if (socket && (!socket.isSocket() || !await unreachable(path))) return;
        if (!marker && lstatSync(file, { throwIfNoEntry: false })) return;
        const current = lstatSync(dir);
        if (current.ino === before.ino && current.dev === before.dev) rmSync(dir, { recursive: true, force: true });
      } catch { /* An ambiguous or concurrently removed directory does not block startup. */ }
    }));
  } catch (error) { if (!missing(error)) console.error('Could not clean stale ACP gateway directories'); }
}

const builtins = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell']);
export interface GatewayUpdate extends Data {
  type: 'tool'; callId: string; source: 'gateway'; piTool: string; title: string; status: string; output?: string;
}

export function selectTools(pi: ExtensionAPI, names: string[]): { tools: Map<string, ToolInfo>; skipped: { name: string; reason: string }[] } {
  const registered = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
  const active = new Set(pi.getActiveTools());
  const tools = new Map<string, ToolInfo>();
  const skipped: { name: string; reason: string }[] = [];
  for (const name of new Set(names)) {
    const tool = registered.get(name);
    const reason = builtins.has(name) ? 'built-in tool' : !tool ? 'not registered' : tool.reachesTools ? 'calls other tools' :
      tool.exposure === 'model-only' || tool.exposure === 'hidden' ? tool.exposure : !active.has(name) ? 'inactive' : undefined;
    if (reason) skipped.push({ name, reason });
    else if (tool) tools.set(name, tool);
  }
  return { tools, skipped };
}

export class Gateway {
  readonly descriptor: McpServer;
  readonly path: string;
  private readonly dir: string;
  private readonly token = randomBytes(32).toString('hex');
  private readonly peers = new Set<Socket>();
  private readonly active = new Set<AbortController>();
  private server?: Server;
  private closed = false;
  private authenticated?: Socket;
  private readonly session: AgentSession;
  private readonly tools: Map<string, ToolInfo>;
  private readonly onUpdate: (update: GatewayUpdate) => void;
  private readonly scrub: (value: string) => string;
  constructor(session: AgentSession, tools: Map<string, ToolInfo>, onUpdate: (update: GatewayUpdate) => void, scrub: (value: string) => string) {
    this.session = session;
    this.tools = tools;
    this.onUpdate = onUpdate;
    this.scrub = scrub;
    const root = socketRoot();
    checkSocketPath(join(root, 'aaaaaa', 'gw.sock'), 'Gateway');
    privateDirectory(root);
    this.dir = mkdtempSync(join(root, '/'));
    try {
      const owner = processInfo(process.pid);
      if (!owner) throw new Error('Cannot identify the ACP host process');
      writeFileSync(join(this.dir, ownerFile), JSON.stringify({ pid: owner.pid, start: owner.start }), { mode: 0o600 });
    } catch (error) { rmSync(this.dir, { recursive: true, force: true }); throw error; }
    this.path = join(this.dir, 'gw.sock');
    this.descriptor = {
      name: `pi_bridge_${randomBytes(8).toString('hex')}`, command: process.execPath,
      args: [fileURLToPath(new URL('./launch.mjs', import.meta.url)), 'relay'], env: [
        { name: 'PI_ACP_BRIDGE_SOCKET', value: this.path }, { name: 'PI_ACP_BRIDGE_TOKEN', value: this.token },
      ],
    };
  }
  async listen(): Promise<void> {
    const server = this.server = createServer(socket => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.path, () => { server.removeListener('error', reject); resolve(); });
    });
    if (this.closed) { server.close(); rmSync(this.dir, { recursive: true, force: true }); return; }
    server.on('error', () => this.close());
    chmodSync(this.path, 0o600);
  }
  abort(): void { for (const controller of this.active) controller.abort(); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort();
    for (const peer of this.peers) peer.destroy();
    this.server?.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
  private accept(socket: Socket): void {
    if (this.closed) { socket.destroy(); return; }
    this.peers.add(socket);
    const requests = new Map<RpcId, AbortController>();
    let authorized = false;
    let initialized = false;
    const timeout = setTimeout(() => socket.destroy(), 5_000).unref();
    socket.once('close', () => {
      clearTimeout(timeout);
      this.peers.delete(socket);
      if (this.authenticated === socket) this.authenticated = undefined;
      for (const controller of requests.values()) controller.abort();
    });
    const wire = new JsonLines(socket, socket, message => {
      if (socket.destroyed) return;
      if (!authorized) {
        const token = Buffer.from(text(message.token) ?? '');
        if (token.length !== this.token.length || !timingSafeEqual(token, Buffer.from(this.token))) { socket.destroy(); return; }
        this.authenticated?.destroy();
        this.authenticated = socket;
        authorized = true;
        clearTimeout(timeout);
        return;
      }
      const { id, method } = message;
      const params = object(message.params);
      if (message.jsonrpc !== '2.0') { socket.destroy(); return; }
      if (method === 'notifications/cancelled' && !rpcId(id) && rpcId(params.requestId)) requests.get(params.requestId)?.abort();
      if (!rpcId(id)) return;
      const result = (value: Data) => wire.send({ jsonrpc: '2.0', id, result: value });
      const error = (code: number, message: string) => wire.send({ jsonrpc: '2.0', id, error: { code, message } });
      if (method === 'initialize') {
        initialized = true;
        result({ protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(String(params.protocolVersion)) ?
          params.protocolVersion : '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'pi-acp-bridge', version: '0.0.0' } });
      } else if (method === 'ping') result({});
      else if (!initialized) error(-32002, 'MCP connection is not initialized');
      else if (method === 'tools/list') result({ tools: [...this.tools.values()].map(tool => ({
        name: tool.name, description: tool.description, inputSchema: tool.parameters, annotations: tool.annotations,
      })) });
      else if (method === 'tools/call') {
        if (requests.has(id)) { socket.destroy(); return; }
        const name = text(params.name);
        if (!name || !this.tools.has(name) || !this.session.getActiveToolNames().includes(name)) {
          error(-32602, 'Tool is not exposed'); return;
        }
        const controller = new AbortController();
        this.active.add(controller);
        requests.set(id, controller);
        void this.callTool(name, object(params.arguments) as JsonObject, controller.signal).then(result, () => {
          error(-32603, 'Gateway tool failed');
        }).catch(() => socket.destroy()).finally(() => {
          this.active.delete(controller);
          requests.delete(id);
        });
      } else error(-32601, 'Method not found');
    }, () => socket.destroy());
  }
  private async callTool(name: string, args: JsonObject, signal: AbortSignal): Promise<Data> {
    const call = { type: 'toolCall' as const, id: `gw-${randomBytes(12).toString('hex')}`, name, arguments: args };
    const message: AssistantMessage = { ...assistant(this.session.model?.id), content: [call], stopReason: 'toolUse' };
    const base = { type: 'tool' as const, callId: call.id, source: 'gateway' as const, piTool: name, title: name };
    this.onUpdate({ ...base, status: 'in_progress' });
    try {
      const agent = this.session.agent;
      // Never fall back to a tool execution path without pi's permission hooks.
      requirePiFunctions(agent, 'Agent', 'beforeToolCall', 'afterToolCall');
      const outcome = await agentCore.runToolCall(call, {
        tools: agent.state.tools, context: { messages: agent.state.messages, tools: agent.state.tools }, assistantMessage: message, signal,
        beforeToolCall: agent.beforeToolCall, afterToolCall: agent.afterToolCall,
      });
      const content = outcome.result.content.map(block => block.type === 'image' ?
        { type: 'image', data: block.data, mimeType: block.mimeType } : block.type === 'text' ?
          { type: 'text', text: block.text } : { type: 'text', text: JSON.stringify(block) });
      this.onUpdate({ ...base, status: outcome.isError || signal.aborted ? 'failed' : 'completed',
        output: this.scrub(content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')) });
      return { content, isError: outcome.isError || signal.aborted };
    } catch (error) { this.onUpdate({ ...base, status: 'failed' }); throw error; }
  }
}
