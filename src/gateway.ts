import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runToolCall } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, JsonObject } from '@earendil-works/pi-ai';
import type { AgentSession, ExtensionAPI, ToolInfo } from '@earendil-works/pi-coding-agent';
import { privateDirectory } from './processes.ts';
import { JsonLines, object, rpcId, text } from './protocol.ts';
import type { Data, McpServer, RpcId } from './protocol.ts';
import { assistant } from './transcript.ts';

const builtins = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell']);
export interface GatewayUpdate extends Data {
  type: 'tool'; callId: string; source: 'gateway'; piTool: string; title: string; status: string; output?: string;
}

export function selectTools(pi: ExtensionAPI, names: string[]): { tools: Map<string, ToolInfo>; skipped: string[] } {
  const registered = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
  const active = new Set(pi.getActiveTools());
  const tools = new Map<string, ToolInfo>();
  const skipped: string[] = [];
  for (const name of new Set(names)) {
    const tool = registered.get(name);
    const reason = builtins.has(name) ? 'built-in tool' : !tool ? 'not registered' : tool.reachesTools ? 'calls other tools' :
      tool.exposure === 'model-only' || tool.exposure === 'hidden' ? tool.exposure : !active.has(name) ? 'inactive' : undefined;
    if (reason) skipped.push(`${name}: ${reason}`);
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
    const root = join(homedir(), '.cache', 'pi-acp-bridge', 's');
    if (Buffer.byteLength(join(root, 'aaaaaa', 'gw.sock')) > 107) throw new Error('Gateway socket path exceeds the Linux Unix socket limit');
    privateDirectory(root);
    this.dir = mkdtempSync(join(root, '/'));
    this.path = join(this.dir, 'gw.sock');
    this.descriptor = {
      name: `pi_bridge_${randomBytes(8).toString('hex')}`, command: process.execPath,
      args: [fileURLToPath(new URL('./mcp-relay.ts', import.meta.url))], env: [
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
      const outcome = await runToolCall(call, {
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
