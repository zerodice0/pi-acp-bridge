import { StringDecoder } from 'node:string_decoder';
import type { Readable, Writable } from 'node:stream';

export const PROTOCOL = 1;
export const SESSION_METHODS = ['new', 'prompt', 'cancel', 'set_mode', 'set_config_option', 'resume', 'load', 'close'] as const;
export type SessionMethod = typeof SESSION_METHODS[number];
export type Data = Record<string, unknown>;
export const object = (value: unknown): Data =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
export const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const rpcId = (value: unknown): value is number | string => typeof value === 'string' || Number.isSafeInteger(value);
export type RpcId = string | number;

export interface McpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}
export interface SessionParams extends Data {
  cwd: string;
  mcpServers: McpServer[];
}
export interface SessionHandle {
  sessionId: string;
  ownerSecret: string;
  agentVersion?: string;
  details: Data;
}
export interface Usage extends Record<string, number> {}
export interface PromptResult extends Data {
  stopReason: string;
  usage?: Usage;
}
export type PermissionReply = { outcome: { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string } };
export const cancelled = (): PermissionReply => ({ outcome: { outcome: 'cancelled' } });
export const optionsOf = (params: Data) => list(params.options).map(object);
export function permissionOption(params: Data, kind: 'allow_once' | 'reject_once'): string | undefined {
  const choices = optionsOf(params);
  return choices.map(option => option.kind === kind ? text(option.optionId) : undefined)
    .find(id => id !== undefined && choices.filter(option => option.optionId === id).length === 1);
}
export const selected = (optionId: string): PermissionReply => ({ outcome: { outcome: 'selected', optionId } });
export const rejectPermission = (params: Data): PermissionReply => {
  const option = permissionOption(params, 'reject_once');
  return option === undefined ? cancelled() : selected(option);
};

export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
export class Disconnected extends Error {}

// Both transports use bounded UTF-8 JSON lines. A malformed or partial frame is never dispatched.
export class JsonLines {
  private readonly output: Writable;
  private closed = false;
  constructor(input: Readable, output: Writable, onMessage: (message: Data) => void, onClose: (cause: Error) => void) {
    this.output = output;
    const decoder = new StringDecoder('utf8');
    let pending = '';
    const end = (cause: Error) => {
      if (this.closed) return;
      this.closed = true;
      onClose(cause);
    };
    input.on('data', (chunk: Buffer) => {
      if (this.closed) return;
      try {
        pending += decoder.write(chunk);
        let newline: number;
        while ((newline = pending.indexOf('\n')) !== -1 && !this.closed) {
          if (newline > MAX_FRAME) throw new Error('JSON line too long');
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (!line.trim()) continue;
          const message: unknown = JSON.parse(line);
          if (message !== object(message)) throw new Error('Expected a JSON object');
          onMessage(message as Data);
        }
        if (pending.length > MAX_FRAME) throw new Error('JSON line too long');
      } catch { end(new Disconnected('Invalid JSON-lines message')); }
    });
    input.once('end', () => end(new Disconnected('Peer closed its output')));
    input.once('close', () => end(new Disconnected('Connection closed')));
    input.on('error', () => end(new Disconnected('Read failed')));
    output.on('error', () => end(new Disconnected('Write failed')));
  }
  send(message: Data): void {
    if (this.closed || this.output.destroyed || this.output.writableEnded) throw new Disconnected('Connection closed');
    const line = JSON.stringify(message);
    if (line.length > MAX_FRAME || this.output.writableLength > MAX_FRAME) throw new Disconnected('Output limit exceeded');
    this.output.write(`${line}\n`);
  }
}
const MAX_FRAME = 16 * 1024 * 1024;

export class Requests {
  private index = 0;
  private readonly pending = new Map<RpcId, { resolve: (value: unknown) => void; reject: (cause: Error) => void; dispose: () => void }>();
  request(send: (data: Data) => void, request: Data, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const id = ++this.index;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const fail = (cause: Error) => { dispose(); reject(cause); };
      const abort = () => fail(new RpcError(-32002, 'Session closed'));
      const timer = timeoutMs === undefined ? undefined : setTimeout(() =>
        fail(new RpcError(-32004, 'Request timed out')), timeoutMs).unref();
      const dispose = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      };
      this.pending.set(id, { resolve, reject, dispose });
      signal?.addEventListener('abort', abort, { once: true });
      try { send({ ...request, id }); }
      catch (error) { dispose(); reject(error); }
    });
  }
  receive(message: Data): boolean {
    if (!rpcId(message.id)) return false;
    const slot = this.pending.get(message.id);
    if (!slot) return false;
    slot.dispose();
    if ('error' in message) {
      const error = object(message.error);
      const detail = text(error.message) ?? 'Request failed';
      slot.reject(error.disconnected ? new Disconnected(detail) :
        new RpcError(typeof error.code === 'number' ? error.code : -32603, detail));
    } else slot.resolve(message.result);
    return true;
  }
  close(cause: Error): void {
    for (const slot of this.pending.values()) { slot.dispose(); slot.reject(cause); }
    this.pending.clear();
  }
}
