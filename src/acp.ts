import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { Disconnected, JsonLines, object, Requests } from './protocol.ts';
import type { Data, RpcId } from './protocol.ts';

export const ACP_CLOSE_MS = 5_000;
export const initializeParams = {
  protocolVersion: 1,
  clientInfo: { name: 'pi-acp-bridge', version: '0.0.0' },
  clientCapabilities: { elicitation: { form: {} } },
};

export class AcpClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<void>;
  private readonly wire: JsonLines;
  private readonly requests = new Requests();
  private gone = false;
  constructor(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
    onMessage: (message: Data) => void, onLost: (cause: Error) => void) {
    this.child = spawn(command, args, { cwd, env, stdio: 'pipe' });
    const lose = (cause: Error) => {
      if (this.gone) return;
      this.gone = true;
      this.requests.close(cause);
      onLost(cause);
    };
    this.exited = new Promise(resolve => this.child.once('close', () => resolve()));
    this.child.once('error', error => lose(new Disconnected(`Cannot start ACP agent (${(error as NodeJS.ErrnoException).code ?? 'spawn error'})`)));
    this.child.once('exit', code => lose(new Disconnected(`ACP agent exited${code === null ? '' : ` (${code})`}`)));
    this.child.stderr.resume(); // Do not persist uncontrolled CLI diagnostics.
    this.wire = new JsonLines(this.child.stdout, this.child.stdin, message => {
      if (typeof message.method === 'string') onMessage(message);
      else this.requests.receive(message);
    }, lose);
  }
  async initialize(): Promise<Data> {
    const reply = object(await this.request('initialize', initializeParams));
    if (reply.protocolVersion !== 1) throw new Error('Incompatible ACP protocol version');
    return reply;
  }
  request(method: string, params: Data, signal?: AbortSignal): Promise<unknown> {
    if (this.gone) return Promise.reject(new Disconnected('ACP agent disconnected'));
    return this.requests.request(data => this.wire.send(data), { jsonrpc: '2.0', method, params },
      method === 'initialize' ? 12_000 : method === 'session/close' ? ACP_CLOSE_MS : undefined, signal);
  }
  notify(method: string, params: Data): void { this.wire.send({ jsonrpc: '2.0', method, params }); }
  answer(id: RpcId, result: unknown): void { this.wire.send({ jsonrpc: '2.0', id, result }); }
  reject(id: RpcId): void { this.wire.send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported ACP request' } }); }
  async shutdown(): Promise<void> {
    this.child.stdin.end();
    const waited = async (ms: number) => Promise.race([this.exited.then(() => true), sleep(ms, false, { ref: false })]);
    if (await waited(2_500)) return;
    this.child.kill('SIGTERM');
    if (await waited(500)) return;
    this.child.kill('SIGKILL');
    // A broken descendant may hold inherited streams even after the agent is gone.
    await waited(500);
    this.child.stdout.destroy();
    this.child.stderr.destroy();
  }
}
