import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ACP_CLOSE_MS } from './acp.ts';
import { agentPath } from './agy-executable.ts';
import { brokerStatuses } from './broker.ts';
import type { BrokerOptions, BrokerStatus } from './broker.ts';
import { checkNativeSupport, checkSocketPath, minimalEnv, privateDirectory, readJson, sameProcess } from './processes.ts';
import type { Identity } from './processes.ts';
import { Disconnected, JsonLines, object, PROTOCOL, Requests, rpcId, text } from './protocol.ts';
import type { Data, PermissionReply, PromptResult, SessionHandle, SessionParams } from './protocol.ts';
import type { QuotaSnapshot } from './quota.ts';

export interface ConnectOptions extends Partial<Omit<BrokerOptions, 'dir' | 'command' | 'args'>> {
  dir?: string;
  command?: string;
  args?: string[];
  timeoutMs?: number;
  start?: boolean;
}
export interface IncomingRequest {
  requestId: number;
  params: Data;
  answer: (reply: PermissionReply | { action: 'decline' }) => void;
}
export interface BrokerEvents {
  update?: (params: Data) => void;
  permission?: (request: IncomingRequest) => void;
  question?: (request: IncomingRequest) => void;
  expired?: (sessionId: string, requestId: number) => void;
  lost?: (sessionId: string, reason: string) => void;
  disconnect?: (cause: Error) => void;
  stopping?: () => void;
}
const entry = fileURLToPath(new URL('./launch.mjs', import.meta.url));
const MAX_HANDSHAKE_MS = 500;
export const brokerDirectory = () => join(homedir(), '.cache', 'pi-acp-bridge', `broker-v${PROTOCOL}`);

// Used for a synchronous, best-effort decision before making a socket request.
export function hasRunningBroker(dir: string): boolean {
  try {
    return lstatSync(join(dir, 'broker.sock')).isSocket() && sameProcess(readJson<Identity>(join(dir, 'broker.lock')));
  } catch { return false; }
}

function launch(options: BrokerOptions): Promise<void> {
  const payload = Buffer.from(JSON.stringify(options)).toString('base64url');
  // The detached Node process calls setsid and holds its own startup and lifetime lock.
  const child = spawn(process.execPath, [entry, 'broker', payload], {
    cwd: options.dir, env: minimalEnv(process.env), detached: true, stdio: 'ignore',
  });
  child.unref();
  return new Promise((resolve, reject) => {
    child.once('error', error => reject(new Error(`Cannot start broker (${(error as NodeJS.ErrnoException).code ?? 'spawn error'})`)));
    child.once('spawn', resolve);
  });
}

export class BrokerClient {
  private readonly socket: Socket;
  private readonly wire: JsonLines;
  private readonly requests = new Requests();
  private readonly events: BrokerEvents;
  private ended = false;
  private ready = false;
  private readonly handshake: Promise<void>;

  private constructor(socket: Socket, events: BrokerEvents, quotaOnly: boolean) {
    this.socket = socket;
    this.events = events;
    const greeting = Promise.withResolvers<void>();
    this.handshake = greeting.promise;
    this.wire = new JsonLines(socket, socket, message => {
      if (!this.ready) {
        if (object(message.hello).protocol !== PROTOCOL || 'error' in message) {
          greeting.reject(new RpcProtocolMismatch('Incompatible broker protocol version'));
          this.socket.destroy();
        } else { this.ready = true; greeting.resolve(); }
      } else this.receive(message);
    }, cause => {
      if (this.ended) return;
      this.ended = true;
      greeting.reject(cause);
      this.requests.close(cause);
      this.socket.destroy();
      if (this.ready) this.events.disconnect?.(cause);
    });
    socket.once('connect', () => this.send({ hello: { protocol: PROTOCOL, ...(quotaOnly ? { quotaOnly: true } : {}) } }));
  }
  private static async connectOnce(path: string, events: BrokerEvents, timeoutMs: number, quotaOnly = false): Promise<BrokerClient> {
    const socket = createConnection(path);
    const client = new BrokerClient(socket, events, quotaOnly);
    const timer = setTimeout(() => socket.destroy(), timeoutMs);
    try { await client.handshake; return client; }
    finally { clearTimeout(timer); }
  }
  static async connect(options: ConnectOptions = {}, events: BrokerEvents = {}): Promise<BrokerClient> {
    const { dir: location = brokerDirectory(), command = agentPath(), args = ['acp', '--stdio'],
      timeoutMs = 10_000, start = true, ...settings } = options;
    const dir = resolve(location);
    const socket = join(dir, 'broker.sock');
    checkSocketPath(socket, 'Broker');
    checkNativeSupport();
    const deadline = performance.now() + timeoutMs;
    let launchAt = -Infinity;
    let attempts = 0;
    while (true) {
      try { return await BrokerClient.connectOnce(socket, events, Math.max(1, Math.min(MAX_HANDSHAKE_MS, deadline - performance.now()))); }
      catch (error) {
        if (!start || error instanceof RpcProtocolMismatch) throw error;
        const now = performance.now();
        if (now >= deadline) throw new Error('Broker did not become available before the connection deadline');
        if (now >= launchAt && attempts < 3) {
          privateDirectory(dir);
          await launch({ dir, command, args, ...settings });
          attempts++;
          launchAt = now + timeoutMs / 3;
        }
        await sleep(Math.min(40, deadline - now));
      }
    }
  }
  private send(data: Data): void { this.wire.send(data); }
  private receive(message: Data): void {
    if (typeof message.method !== 'string') { this.requests.receive(message); return; }
    const params = object(message.params);
    const id = text(params.sessionId);
    if (message.method === 'session/update') this.events.update?.(params);
    else if (message.method === 'session/lost' && id) this.events.lost?.(id, text(params.reason) ?? 'ACP agent disconnected');
    else if (message.method === 'broker/stopping') this.events.stopping?.();
    else if (message.method === 'request/expired' && id && typeof params.requestId === 'number') this.events.expired?.(id, params.requestId);
    else if (message.method === 'session/request_permission' || message.method === 'elicitation/create') {
      const requestId = message.requestId;
      if (!rpcId(requestId) || typeof requestId !== 'number') return;
      const answer: IncomingRequest['answer'] = result => {
        if (!this.ended) this.send({ method: 'answer', params: { requestId, result } });
      };
      const event = { requestId, params, answer };
      if (message.method === 'session/request_permission') this.events.permission?.(event);
      else if (this.events.question) this.events.question(event);
      else answer({ action: 'decline' });
    }
  }
  private call(method: string, params: Data = {}, timeoutMs?: number): Promise<unknown> {
    return this.requests.request(data => this.send(data), { method, params }, timeoutMs);
  }
  private session(method: string, handle: Pick<SessionHandle, 'sessionId' | 'ownerSecret'>, rest: Data = {}, timeoutMs?: number): Promise<unknown> {
    return this.call(`session/${method}`, { ...rest, sessionId: handle.sessionId, ownerSecret: handle.ownerSecret }, timeoutMs);
  }
  open(runId: string, params: SessionParams): Promise<SessionHandle> {
    return this.call('session/new', { ...params, runId }) as Promise<SessionHandle>;
  }
  prompt(handle: SessionHandle, prompt: string | readonly Data[]): Promise<PromptResult> {
    return this.session('prompt', handle, { prompt: typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt }) as Promise<PromptResult>;
  }
  async cancel(handle: SessionHandle): Promise<void> { await this.session('cancel', handle); }
  setMode(handle: SessionHandle, modeId: 'default' | 'plan' | 'accept-edits'): Promise<unknown> {
    return this.session('set_mode', handle, { modeId });
  }
  setConfigOption(handle: SessionHandle, configId: 'model' | 'thought_level', value: string): Promise<unknown> {
    return this.session('set_config_option', handle, { configId, value });
  }
  resume(runId: string, handle: Pick<SessionHandle, 'sessionId' | 'ownerSecret'>, params: SessionParams): Promise<SessionHandle> {
    return this.session('resume', handle, { ...params, runId }) as Promise<SessionHandle>;
  }
  load(runId: string, handle: Pick<SessionHandle, 'sessionId' | 'ownerSecret'>, params: SessionParams): Promise<SessionHandle> {
    return this.session('load', handle, { ...params, runId }) as Promise<SessionHandle>;
  }
  async close(handle: SessionHandle): Promise<void> { await this.session('close', handle, {}, ACP_CLOSE_MS + 1_000); }
  status(): Promise<BrokerStatus> { return this.call('status') as Promise<BrokerStatus>; }
  static statuses(root = dirname(brokerDirectory())): BrokerStatus[] { return brokerStatuses(root); }
  quota(timeoutMs?: number): Promise<QuotaSnapshot | null> { return this.call('quota', {}, timeoutMs) as Promise<QuotaSnapshot | null>; }
  static async requestQuotaRefresh(dir: string): Promise<void> {
    const socket = join(dir, 'broker.sock');
    checkSocketPath(socket, 'Broker');
    checkNativeSupport();
    const client = await BrokerClient.connectOnce(socket, {}, MAX_HANDSHAKE_MS, true);
    try {
      // This connection has no other requests. Flush the frame without waiting for usage to finish.
      client.send({ id: 1, method: 'quota', params: {} });
      client.socket.end(() => client.disconnect());
    } catch (error) {
      client.disconnect();
      throw error;
    }
  }
  async stopBroker(): Promise<void> { await this.call('stop'); }
  disconnect(): void { this.socket.destroy(); }
}
class RpcProtocolMismatch extends Error {}
