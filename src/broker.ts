import { randomBytes } from 'node:crypto';
import { appendFileSync, readdirSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { join } from 'node:path';
import { setImmediate as nextPoll, setTimeout as sleep } from 'node:timers/promises';
import { AcpClient } from './acp.ts';
import { executableFile, sameExecutable } from './agy-executable.ts';
import type { ExecutableIdentity } from './agy-executable.ts';
import { isAgySignInError, readAgySignIn } from './agy-signin.ts';
import type { AgySignIn } from './agy-signin.ts';
import { advertisedModels } from './models.ts';
import type { AgentModels } from './models.ts';
import { atomicJson, checkSocketPath, groupMembers, minimalEnv, missing, privateDirectory, processInfo, readJson, sameProcess, signal, stopStaleGroup, tryFileLock } from './processes.ts';
import type { Identity } from './processes.ts';
import { hashSecret, isVersionDirectory, OwnerStore, ownerRoot, ownsSecret } from './owners.ts';
import { PROTOCOL, Disconnected, JsonLines, RpcError, SESSION_METHODS, cancelled, object, optionsOf, rejectPermission, rpcId, text } from './protocol.ts';
import type { Data, PermissionReply, RpcId, SessionMethod } from './protocol.ts';
import { decodeQuota, Quota, queryCommand } from './quota.ts';
import type { QuotaFailure, QuotaSnapshot } from './quota.ts';

export interface BrokerOptions {
  dir: string;
  command: string;
  args: string[];
  idleMs?: number;
  permissionMs?: number;
  quotaIntervalMs?: number;
  quotaFreshMs?: number;
  idleRaceMs?: number;
}
export interface BrokerStatus {
  protocol: number;
  broker: Identity;
  agy?: Identity;
  agentVersion?: string;
  executableVersion?: string;
  executableIdentity?: ExecutableIdentity;
  agySignIn?: AgySignIn;
  sessions: { sessionId: string; runId: string; prompts: number }[];
  running: number;
  quota?: QuotaSnapshot;
  quotaError?: QuotaFailure;
  models?: AgentModels;
  modelsAt?: string;
}
interface Host { socket: Socket; wire: JsonLines; ready: boolean; quotaOnly?: boolean }
interface Session { host: Host; acp: AcpClient; runId: string; prompts: number; hash?: string; requests: AbortController; opening?: boolean; closing?: Promise<void> }
interface Approval { id: RpcId; sessionId: string; host: Host; acp: AcpClient; params: Data; timer: NodeJS.Timeout; question: boolean }
const BIND_RETRY_MS = 250;
const unauthorized = () => new RpcError(-32001, 'Session ownership check failed');
const unlink = (path: string) => { try { unlinkSync(path); } catch (error) { if (!missing(error)) throw error; } };
const codeOf = (error: unknown) => error instanceof RpcError ? error.code : -32000;
const versionOf = (value: unknown) => text(value)?.match(/^v?(\d+[\w.+-]{0,79})$/)?.[1];

// Status can describe coexisting protocol versions without speaking their wire formats.
export function brokerStatuses(root: string): BrokerStatus[] { return statuses(root); }

function statuses(root: string, claimingProtocol?: number): BrokerStatus[] {
  let names: string[];
  try { names = readdirSync(root); }
  catch (error) { if (missing(error)) return []; throw error; }
  return names.flatMap(name => {
    const version = /^broker-v([1-9]\d*)$/.exec(name);
    if (!version || Number(version[1]) === claimingProtocol) return [];
    const dir = join(root, name);
    try {
      const state = readJson<BrokerStatus>(join(dir, 'broker.json'));
      if (state && state.protocol === Number(version[1]) && Array.isArray(state.sessions) &&
        (sameProcess(state.broker) || (claimingProtocol !== undefined && sameProcess(state.agy)))) {
        const { protocol, broker, agy, agentVersion, executableVersion, sessions, running, quota, models, modelsAt } = state;
        return [{ protocol, broker, agy, agentVersion, executableVersion, sessions, running, quota, models, modelsAt }];
      }
    } catch { /* Ignore unreadable status for display, but not for an ownership claim. */ }
    if (claimingProtocol !== undefined && sameProcess(readJson<Identity>(join(dir, 'broker.lock')))) {
      throw new RpcError(-32007, 'Another broker version has not published its session state yet');
    }
    return [];
  }).sort((a, b) => a.protocol - b.protocol);
}

export class Broker {
  private readonly options: BrokerOptions;
  private readonly env = minimalEnv(process.env);
  private readonly identity: Identity;
  private readonly hosts = new Set<Host>();
  private readonly owners: OwnerStore;
  private readonly sessions = new Map<string, Session>();
  private readonly approvals = new Map<number, Approval>();
  private readonly initializingUpdates = new Map<string, Data[]>();
  private openings = 0;
  private approvalIndex = 0;
  private server?: Server;
  private acp?: AcpClient;
  private starting?: Promise<AcpClient>;
  private retiring?: Promise<void>;
  private agentIdentity?: Identity;
  private agentVersion?: string;
  private agySignIn?: AgySignIn;
  private models?: AgentModels;
  private modelsAt?: string;
  private executableVersion?: string;
  private executableIdentity?: ExecutableIdentity;
  private initialExecutableVersion?: string;
  private idle?: NodeJS.Timeout;
  private bindRetry?: NodeJS.Timeout;
  private bound = false;
  private probingIdle = false;
  private hostHelloCount = 0;
  private stopping?: Promise<void>;
  private unlock?: () => void;
  private readonly quota: Quota;

  constructor(options: BrokerOptions) {
    this.options = options;
    this.owners = new OwnerStore(options.dir, code => this.log('Read shared ownership records', { code }));
    const identity = processInfo(process.pid);
    if (!identity || identity.group !== identity.pid) throw new Error('The broker requires its own process group');
    this.identity = identity;
    this.quota = new Quota(async () => {
      try {
        return decodeQuota(JSON.parse(await queryCommand(options.command, ['usage', '--json'], options.dir, this.env, this.quota.signal)));
      } finally {
        await this.readVersion();
        setImmediate(() => { this.background('Rotate ACP agent', this.maybeRotate()); });
      }
    }, options.quotaIntervalMs, options.quotaFreshMs, Date.now, () => this.persist());
  }
  private path(name: string) { return join(this.options.dir, name); }
  async start(): Promise<boolean> {
    checkSocketPath(this.path('broker.sock'), 'Broker');
    privateDirectory(this.options.dir);
    // Keep the directory inode locked through stale cleanup, serving and orderly shutdown.
    // On Linux this is also the inode locked by older launchers.
    const unlock = tryFileLock(this.options.dir, true);
    if (!unlock) return false;
    const lock = this.path('broker.lock');
    let recorded = false;
    try {
      let previous: Identity | undefined;
      try { previous = readJson<Identity>(lock); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (sameProcess(previous)) return false;
      // The marker is separate from the kernel lock. Other broker versions read it during ownership claims.
      atomicJson(this.options.dir, 'broker.lock', this.identity);
      recorded = true;
      unlink(this.path('broker.sock'));
      const old = readJson<BrokerStatus>(this.path('broker.json'));
      await stopStaleGroup(old?.broker ?? old?.agy);
      this.agySignIn = readAgySignIn(old?.agySignIn);
      this.models = old?.models;
      this.modelsAt = old?.modelsAt;
      this.quota.snapshot = old?.quota;
      this.quota.failure = old?.quotaError;
      if (old && sameExecutable(executableFile(this.options.command).identity, old.executableIdentity)) {
        this.executableVersion = old.executableVersion;
        this.executableIdentity = old.executableIdentity;
      }
      // Keep stale session reservations visible until the previous agent has stopped.
      await this.owners.initialize();
      this.persist();
      await this.restoreListener();
      this.persist();
      this.unlock = unlock;
      return true;
    } catch (error) {
      this.log('Start or bind broker', error);
      if (recorded) unlink(lock);
      throw error;
    } finally { if (!this.unlock) unlock(); }
  }
  private log(operation: string, error: unknown): void {
    const code = (error as NodeJS.ErrnoException)?.code;
    const detail = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'failed';
    const line = `${new Date().toISOString()} ${operation}: ${detail}\n`;
    // Never include RPC payloads, process environments, or unsanitized exception text.
    try { appendFileSync(this.path('broker.log'), line, { mode: 0o600 }); }
    catch { process.stderr.write(line); }
  }
  private background(operation: string, job: Promise<unknown>): void {
    void job.catch(error => this.log(operation, error));
  }
  private bind(): Promise<void> {
    const server = createServer(socket => this.accept(socket));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.path('broker.sock'), () => {
        server.removeListener('error', reject);
        server.on('error', error => {
          this.log('Listen on broker socket', error);
          try { this.unbind(); } catch (cause) { this.log('Remove failed broker listener', cause); }
          this.retryBind();
        });
        this.server = server;
        this.bound = true;
        resolve();
      });
    });
  }
  private unbind(): void {
    try { if (this.bound) unlink(this.path('broker.sock')); }
    finally {
      this.bound = false;
      this.server?.close();
      this.server = undefined;
    }
  }
  private retryBind(): void {
    if (this.bindRetry || this.stopping) return;
    this.bindRetry = setTimeout(() => {
      this.bindRetry = undefined;
      void this.restoreListener();
    }, BIND_RETRY_MS);
  }
  private async restoreListener(): Promise<void> {
    try {
      await this.bind();
      if (this.stopping) this.unbind();
      else this.armIdle();
    } catch (error) {
      this.log('Rebind broker socket', error);
      this.retryBind();
    }
  }
  private accept(socket: Socket): void {
    if (this.stopping) { socket.destroy(); return; }
    const host: Host = { socket, ready: false, wire: new JsonLines(socket, socket,
      message => this.receive(host, message), () => { this.drop(host); socket.destroy(); }) };
    this.hosts.add(host);
  }
  private send(host: Host, data: Data): void {
    if (!this.hosts.has(host)) return;
    try { host.wire.send(data); }
    catch { this.drop(host); host.socket.destroy(); }
  }
  private receive(host: Host, message: Data): void {
    if (!host.ready) {
      const hello = object(message.hello);
      if (hello.protocol !== PROTOCOL) {
        host.socket.end(`${JSON.stringify({ hello: { protocol: PROTOCOL }, error: 'Incompatible broker protocol version' })}\n`);
        return;
      }
      host.quotaOnly = hello.quotaOnly === true;
      host.ready = true;
      // Wait for the greeting to distinguish a host from a refresh that must not reset the idle deadline.
      if (!host.quotaOnly) {
        this.hostHelloCount++;
        if (this.idle) clearTimeout(this.idle);
        this.idle = undefined;
      }
      this.send(host, { hello: { protocol: PROTOCOL } });
      return;
    }
    if (host.quotaOnly && message.method !== 'quota') { host.socket.destroy(); return; }
    if (message.method === 'answer') { this.answer(host, object(message.params)); return; }
    if (!rpcId(message.id)) return;
    const id = message.id;
    void this.dispatch(host, text(message.method), object(message.params)).then(({ result, after }) => {
      this.send(host, { id, result });
      after?.();
    }, (error: unknown) => {
      this.send(host, { id, error: { code: codeOf(error), message: error instanceof Error ? error.message : 'Broker request failed',
        ...(error instanceof Disconnected ? { disconnected: true } : {}) } });
    }).catch(error => this.log('Send broker response', error));
  }
  private async dispatch(host: Host, method: string | undefined, params: Data): Promise<{ result: unknown; after?: () => void }> {
    if (method === 'status') return { result: this.status() };
    if (this.stopping) throw new Disconnected('Broker is stopping');
    if (method === 'stop') return { result: {}, after: () => { this.background('Stop broker', this.stop(true)); } };
    if (method === 'quota') return { result: await this.quota.read() ?? null };
    const action = method?.startsWith('session/') ? method.slice(8) as SessionMethod : undefined;
    if (!action || !SESSION_METHODS.includes(action)) throw new RpcError(-32601, 'Unsupported broker method');
    const sessionId = text(params.sessionId);
    const secret = text(params.ownerSecret);
    const runId = text(params.runId);
    const input = { ...params };
    delete input.ownerSecret;
    delete input.runId;
    if (action === 'new') {
      delete input.sessionId;
      return this.open(host, action, input, runId);
    }
    if (!sessionId || !secret) throw unauthorized();
    if (action === 'resume' || action === 'load') return this.open(host, action, input, runId, sessionId, secret);
    const session = this.sessions.get(sessionId);
    if (!session || session.host !== host || !ownsSecret(session.hash, secret)) throw unauthorized();
    if (session.opening || session.closing) throw new RpcError(-32002, 'Session is not open on this connection');
    const acp = session.acp;
    if (action === 'cancel') {
      this.cancel(sessionId, session);
      return { result: {} };
    }
    if (action === 'close') {
      await this.close(sessionId, session, false);
      return { result: {} };
    }
    if (action === 'set_mode' && !['default', 'plan', 'accept-edits'].includes(text(input.modeId) ?? '')) {
      throw new RpcError(-32602, 'Unsupported ACP mode');
    }
    if (action === 'set_config_option') {
      const config = text(input.configId);
      if (!config || !['model', 'thought_level'].includes(config)) throw new RpcError(-32602, 'Unsupported ACP configuration option');
    }
    if (action !== 'prompt') return { result: await this.observeSignIn(acp.request(`session/${action}`, input, session.requests.signal)) };
    session.prompts++;
    this.changed();
    try { return { result: await this.observeSignIn(acp.request('session/prompt', input, session.requests.signal)) }; }
    finally { session.prompts--; this.changed(); }
  }
  private async observeSignIn<T>(operation: Promise<T>): Promise<T> {
    try { return await operation; }
    catch (error) {
      if (isAgySignInError(error)) this.recordSignIn('required');
      throw error;
    }
  }
  private recordSignIn(status: AgySignIn['status']): void {
    this.agySignIn = { status, at: Date.now() };
    this.persist();
  }
  private async open(host: Host, action: 'new' | 'resume' | 'load', input: Data, runId?: string,
    existingId?: string, existingSecret?: string): Promise<{ result: unknown; after?: () => void }> {
    if (!runId || !text(input.cwd) || !Array.isArray(input.mcpServers)) throw new RpcError(-32602, 'A run, working directory, and MCP servers are required');
    const versioned = isVersionDirectory(this.options.dir);
    if (action === 'new' && versioned && brokerStatuses(ownerRoot(this.options.dir)).some(status => status.protocol > PROTOCOL)) {
      throw new RpcError(-32005, 'This broker protocol is draining after an upgrade');
    }
    if (existingId && (!existingSecret || !this.owners.authorizes(existingId, existingSecret))) throw unauthorized();
    const old = existingId ? this.sessions.get(existingId) : undefined;
    if (old?.closing && old.host !== host) await old.closing.catch(() => {});
    const acp = await this.observeSignIn(this.agent());
    const checkConnection = () => {
      if (!this.hosts.has(host) || this.stopping || this.acp !== acp) throw new Disconnected('Connection closed while opening session');
    };
    checkConnection();
    const session: Session = { host, acp, runId, prompts: 0, opening: true, requests: new AbortController() };
    const secret = existingSecret ?? randomBytes(32).toString('hex');
    if (!existingId) this.openings++;
    let id = existingId;
    try {
      if (existingId) await this.owners.transaction(owners => {
        checkConnection();
        const owner = owners.get(existingId);
        if (!owner || !ownsSecret(owner.hash, secret) || this.sessions.has(existingId)) throw unauthorized();
        if (versioned && statuses(ownerRoot(this.options.dir), PROTOCOL).some(status =>
          status.sessions.some(row => row.sessionId === existingId))) throw new RpcError(-32006, 'Session is open on another broker version');
        session.hash = owner.hash;
        this.sessions.set(existingId, session);
        // Publish the reservation under the same lock, before sending the ACP request.
        if (!this.persist()) {
          this.sessions.delete(existingId);
          throw new RpcError(-32000, 'Cannot publish session reservation');
        }
      });
      const details = object(await this.observeSignIn(acp.request(`session/${action}`, input, session.requests.signal)));
      const replyId = text(details.sessionId);
      if (existingId && replyId && existingId !== replyId) throw new Error('ACP returned a different session ID');
      id = existingId ?? replyId;
      if (!id) throw new Error('ACP did not return a session ID');
      this.recordSignIn('signed-in');
      const sessionId = id;
      await this.owners.transaction((owners, save) => {
        checkConnection();
        const owner = owners.get(sessionId);
        const now = Date.now();
        if (existingId) {
          if (!owner || !ownsSecret(owner.hash, secret)) throw unauthorized();
          owners.set(sessionId, { ...owner, runId: owner.runId || runId, lastUsedAt: now });
        } else {
          if (owner || this.sessions.has(sessionId)) throw new Error('ACP did not return a new session ID');
          session.hash = hashSecret(secret);
          this.sessions.set(sessionId, session);
          owners.set(sessionId, { hash: session.hash, runId, createdAt: now, lastUsedAt: now });
          if (!this.persist()) throw new RpcError(-32000, 'Cannot publish new session');
        }
        save();
      });
      session.opening = false;
      this.models = advertisedModels(details);
      this.modelsAt = this.models ? new Date().toISOString() : undefined;
      if (!this.hosts.has(host) || this.acp !== acp || this.stopping) {
        await this.close(id, session, true);
        throw new Disconnected('Connection lost while opening session');
      }
      this.changed();
      const buffered = this.initializingUpdates.get(id) ?? [];
      this.initializingUpdates.delete(id);
      return { result: { sessionId: id, ownerSecret: secret, agentVersion: this.agentVersion, details },
        after: () => { for (const params of buffered) this.send(host, { method: 'session/update', params }); } };
    } catch (error) {
      if (id && this.sessions.get(id) === session) await this.close(id, session, true);
      else if (!existingId && id && !this.sessions.has(id) && this.acp === acp) {
        await acp.request('session/close', { sessionId: id }).catch(() => {});
      }
      throw error;
    } finally {
      if (!existingId && --this.openings === 0) this.initializingUpdates.clear();
    }
  }
  private async agent(): Promise<AcpClient> {
    if (this.retiring) await this.retiring;
    if (this.stopping) throw new Disconnected('Broker is stopping');
    if (this.starting) return this.starting;
    if (this.acp) return this.acp;
    const acp = new AcpClient(this.options.command, this.options.args, this.options.dir, this.env,
      message => this.fromAgent(acp, message), cause => this.agentLost(acp, cause));
    this.acp = acp;
    this.agentIdentity = acp.child.pid ? processInfo(acp.child.pid) : undefined;
    this.persist();
    this.starting = acp.initialize().then(reply => {
      if (this.acp !== acp) throw new Disconnected('ACP agent disconnected during initialize');
      this.agentVersion = versionOf(object(reply.agentInfo).version);
      this.initialExecutableVersion = this.agentVersion ?? this.executableVersion;
      this.persist();
      void this.readVersion();
      return acp;
    }).catch(async error => {
      if (this.acp === acp) this.agentLost(acp, new Disconnected('Cannot initialize ACP agent'));
      if (error instanceof Disconnected) throw new RpcError(-32003, error.message);
      throw error;
    }).finally(() => { this.starting = undefined; });
    return this.starting;
  }
  private async readVersion(): Promise<void> {
    try {
      const command = this.options.command;
      const before = executableFile(command).identity;
      const output = await queryCommand(command, ['--version'], this.options.dir, this.env, this.quota.signal);
      if (before && !sameExecutable(before, executableFile(command).identity)) return;
      this.executableVersion = versionOf(output) ?? versionOf(output.match(/\b\d+\.\d+\.\d+[\w.+-]*/)?.[0]);
      this.executableIdentity = this.executableVersion ? before : undefined;
      this.persist();
    } catch { /* Version discovery must not block sessions. */ }
  }
  private async maybeRotate(): Promise<void> {
    if (!this.acp || this.starting || this.stopping || this.sessions.size || this.openings ||
      !this.executableVersion || !this.initialExecutableVersion || this.executableVersion === this.initialExecutableVersion) return;
    const acp = this.acp;
    this.acp = undefined;
    await this.retire(acp);
    if (this.hasSessionHost() && !this.stopping) await this.agent().catch(() => undefined);
  }
  private retire(acp: AcpClient): Promise<void> {
    this.retiring = acp.shutdown().then(() => this.clearGroup()).finally(() => {
      this.retiring = undefined;
      this.agentIdentity = undefined;
      this.persist();
    });
    this.persist();
    return this.retiring;
  }
  private async clearGroup(): Promise<void> {
    const except = new Set([this.identity.pid]);
    let remaining = groupMembers(this.identity.group, except);
    for (const member of remaining) if (sameProcess(member)) signal(member.pid, 'SIGTERM');
    if (remaining.length) await sleep(100);
    remaining = groupMembers(this.identity.group, except);
    for (const member of remaining) if (sameProcess(member)) signal(member.pid, 'SIGKILL');
  }
  private agentLost(acp: AcpClient, cause: Error): void {
    if (this.acp !== acp) return;
    this.acp = undefined;
    this.agentVersion = undefined;
    for (const [key, permission] of this.approvals) {
      if (permission.acp === acp) { clearTimeout(permission.timer); this.approvals.delete(key); }
    }
    for (const [id, session] of this.sessions) {
      if (session.acp === acp) {
        this.sessions.delete(id);
        this.send(session.host, { method: 'session/lost', params: { sessionId: id, reason: cause.message } });
      }
    }
    this.background('Retire ACP agent', this.retire(acp).catch(error => {
      this.log('Retire ACP agent', error);
      return this.stop(true);
    }));
    this.changed();
  }
  private fromAgent(acp: AcpClient, message: Data): void {
    if (this.acp !== acp) return;
    const params = object(message.params);
    const id = text(params.sessionId);
    const session = id ? this.sessions.get(id) : undefined;
    if (message.method === 'session/update' && !('id' in message)) {
      if (session) this.send(session.host, { method: 'session/update', params });
      else if (id && this.openings && this.initializingUpdates.size < 64) {
        const events = this.initializingUpdates.get(id) ?? [];
        if (events.length < 128) events.push(params);
        this.initializingUpdates.set(id, events);
      }
      return;
    }
    if (!rpcId(message.id)) return;
    const question = message.method === 'elicitation/create';
    if (question || message.method === 'session/request_permission') {
      if (!session || !id || session.closing || !this.hosts.has(session.host)) {
        acp.answer(message.id, question ? { action: 'decline' } : rejectPermission(params));
        return;
      }
      const requestId = ++this.approvalIndex;
      const timer = setTimeout(() => {
        this.finishApproval(requestId, 'reject');
        this.send(session.host, { method: 'request/expired', params: { sessionId: id, requestId } });
      }, this.options.permissionMs ?? 30_000).unref();
      this.approvals.set(requestId, { id: message.id, sessionId: id, host: session.host, acp, params, timer, question });
      this.send(session.host, { method: message.method, params, requestId });
    } else acp.reject(message.id);
  }
  private answer(host: Host, params: Data): void {
    const key = params.requestId;
    if (typeof key !== 'number') return;
    const approval = this.approvals.get(key);
    if (!approval || approval.host !== host) return;
    if (approval.question) { this.finishApproval(key, 'reject'); return; }
    const outcome = object(object(params.result).outcome);
    const choices = optionsOf(approval.params).filter(option => option.optionId === outcome.optionId);
    const allowed = choices.length === 1 && (choices[0].kind === 'allow_once' || choices[0].kind === 'reject_once');
    if (outcome.outcome === 'selected' && typeof outcome.optionId === 'string' && allowed) {
      this.finishApproval(key, { outcome: { outcome: 'selected', optionId: outcome.optionId } });
    } else this.finishApproval(key, outcome.outcome === 'cancelled' ? 'cancel' : 'reject');
  }
  private finishApproval(key: number, decision: 'cancel' | 'reject' | PermissionReply): void {
    const permission = this.approvals.get(key);
    if (!permission) return;
    clearTimeout(permission.timer);
    this.approvals.delete(key);
    const result = permission.question ? { action: 'decline' } : decision === 'cancel' ? cancelled() :
      decision === 'reject' ? rejectPermission(permission.params) : decision;
    try { permission.acp.answer(permission.id, result); } catch { /* ACP closed before the answer. */ }
  }
  private cancel(id: string, session: Session): void {
    for (const [key, permission] of this.approvals) if (permission.sessionId === id) this.finishApproval(key, 'cancel');
    try { session.acp.notify('session/cancel', { sessionId: id }); } catch { /* Agent is gone. */ }
  }
  private close(id: string, session: Session, cancelFirst: boolean): Promise<void> {
    if (!session.closing) {
      if (cancelFirst || session.prompts) this.cancel(id, session);
      session.closing = session.acp.request('session/close', { sessionId: id }).then(() => undefined).finally(() => {
        session.requests.abort();
        if (this.sessions.get(id) === session) this.sessions.delete(id);
        this.changed();
        this.armIdle();
        this.background('Rotate ACP agent', this.maybeRotate());
      });
    }
    return cancelFirst ? session.closing.catch(() => {}) : session.closing;
  }
  private drop(host: Host): void {
    if (!this.hosts.delete(host)) return;
    for (const [id, session] of this.sessions) if (session.host === host && !session.opening) void this.close(id, session, true);
    this.armIdle();
  }
  private status(): BrokerStatus {
    const sessions = [...this.sessions].map(([sessionId, session]) => ({ sessionId, runId: session.runId, prompts: session.prompts }));
    return { protocol: PROTOCOL, broker: this.identity, agy: this.agentIdentity, agentVersion: this.agentVersion,
      executableVersion: this.executableVersion, executableIdentity: this.executableIdentity, agySignIn: this.agySignIn,
      sessions, running: sessions.filter(session => session.prompts > 0).length,
      quota: this.quota.snapshot, quotaError: this.quota.failure, models: this.models, modelsAt: this.modelsAt };
  }
  private changed(): void {
    this.quota.setActive(!this.stopping && [...this.sessions.values()].some(session => session.prompts > 0));
    this.persist();
  }
  private persist(): boolean {
    if (this.stopping) return false;
    try { atomicJson(this.options.dir, 'broker.json', this.status()); return true; }
    catch (error) { this.log('Persist broker state', error); return false; }
  }
  private hasSessionHost(): boolean {
    for (const host of this.hosts) if (host.ready && !host.quotaOnly) return true;
    return false;
  }
  private armIdle(): void {
    if (!this.bound || this.hasSessionHost() || this.sessions.size || this.idle || this.stopping || this.probingIdle) return;
    this.idle = setTimeout(() => { this.background('Probe broker idle state', this.onIdle()); }, this.options.idleMs ?? 600_000);
  }
  private async onIdle(): Promise<void> {
    this.idle = undefined;
    if (this.hasSessionHost() || this.sessions.size || this.stopping) return;
    this.probingIdle = true;
    const accepted = this.hostHelloCount;
    try {
      unlink(this.path('broker.sock'));
      this.bound = false;
      // Give connections already in the listen backlog time to send their greeting.
      if (this.options.idleRaceMs) await sleep(this.options.idleRaceMs);
      await nextPoll();
      await nextPoll();
      if (this.stopping) return;
      if (accepted !== this.hostHelloCount || this.hasSessionHost() || this.sessions.size) {
        this.unbind();
        await this.restoreListener();
      } else await this.stop();
    } finally {
      this.probingIdle = false;
      this.armIdle();
    }
  }
  stop(announce = false): Promise<void> {
    return this.stopping ??= Promise.resolve().then(async () => {
      if (this.idle) clearTimeout(this.idle);
      if (this.bindRetry) clearTimeout(this.bindRetry);
      try { this.unbind(); } catch (error) { this.log('Remove broker socket', error); this.server?.close(); }
      if (announce) for (const host of this.hosts) this.send(host, { method: 'broker/stopping' });
      this.quota.stop();
      const closes = [...this.sessions].map(([id, session]) => this.close(id, session, true));
      await Promise.race([Promise.allSettled(closes), sleep(1_000, undefined, { ref: false })]);
      if (this.acp) await this.acp.shutdown().catch(error => this.log('Shut down ACP agent', error));
      if (this.retiring) await this.retiring.catch(error => this.log('Retire ACP agent', error));
      // Any remaining descendants belong to this private group.
      await this.clearGroup().catch(error => this.log('Clean up broker process group', error));
      for (const host of this.hosts) host.socket.end();
      for (const host of this.hosts) host.socket.destroySoon();
      try { atomicJson(this.options.dir, 'broker.json', this.status()); }
      catch (error) { this.log('Persist final broker state', error); }
      try { unlink(this.path('broker.lock')); } catch (error) { this.log('Remove broker.lock', error); }
      finally { this.unlock?.(); this.unlock = undefined; }
    });
  }
}
