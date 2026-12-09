import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { setImmediate as nextPoll, setTimeout as sleep } from 'node:timers/promises';
import { AcpClient } from './acp.ts';
import { atomicJson, groupMembers, minimalEnv, missing, privateDirectory, processInfo, readJson, sameProcess, signal, stopStaleGroup } from './processes.ts';
import type { Identity } from './processes.ts';
import { PROTOCOL, Disconnected, JsonLines, RpcError, SESSION_METHODS, cancelled, object, optionsOf, rejectPermission, rpcId, text } from './protocol.ts';
import type { Data, PermissionReply, RpcId, SessionMethod } from './protocol.ts';
import { decodeQuota, Quota, queryCommand } from './quota.ts';
import type { QuotaSnapshot } from './quota.ts';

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
  sessions: { sessionId: string; runId: string; prompts: number }[];
  running: number;
  quota?: QuotaSnapshot;
}
interface Host { socket: Socket; wire: JsonLines; ready: boolean }
interface Session { host: Host; acp: AcpClient; runId: string; prompts: number; opening?: boolean; closing?: Promise<void> }
interface Approval { id: RpcId; sessionId: string; host: Host; acp: AcpClient; params: Data; timer: NodeJS.Timeout; question: boolean }
const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const unauthorized = () => new RpcError(-32001, 'Session ownership check failed');
const unlink = (path: string) => { try { unlinkSync(path); } catch (error) { if (!missing(error)) throw error; } };
const codeOf = (error: unknown) => error instanceof RpcError ? error.code : -32000;
const versionOf = (value: unknown) => text(value)?.match(/^v?(\d+[\w.+-]{0,79})$/)?.[1];

// Status can describe coexisting protocol versions without speaking their wire formats.
export function brokerStatuses(root: string): BrokerStatus[] {
  try {
    return readdirSync(root).flatMap(name => {
      const version = /^broker-v([1-9]\d*)$/.exec(name);
      if (!version) return [];
      try {
        const state = readJson<BrokerStatus>(join(root, name, 'broker.json'));
        if (!state || state.protocol !== Number(version[1]) || !sameProcess(state.broker)) return [];
        const { protocol, broker, agy, agentVersion, executableVersion, sessions, running, quota } = state;
        return [{ protocol, broker, agy, agentVersion, executableVersion, sessions, running, quota }];
      } catch { return []; }
    }).sort((a, b) => a.protocol - b.protocol);
  } catch (error) { if (missing(error)) return []; throw error; }
}

export class Broker {
  private readonly options: BrokerOptions;
  private readonly env = minimalEnv(process.env);
  private readonly identity: Identity;
  private readonly hosts = new Set<Host>();
  private readonly owners = new Map<string, string>();
  private readonly sessions = new Map<string, Session>();
  private readonly approvals = new Map<number, Approval>();
  private readonly initializingUpdates = new Map<string, Data[]>();
  private openings = 0;
  private approvalIndex = 0;
  private server?: Server;
  private acp?: AcpClient;
  private starting?: Promise<AcpClient>;
  private retiring?: Promise<void>;
  private retiringAgent?: Identity;
  private agentVersion?: string;
  private executableVersion?: string;
  private initialExecutableVersion?: string;
  private idle?: NodeJS.Timeout;
  private probingIdle = false;
  private acceptCount = 0;
  private stopping?: Promise<void>;
  private readonly quota: Quota;

  constructor(options: BrokerOptions) {
    this.options = options;
    const identity = processInfo(process.pid);
    if (!identity || identity.group !== identity.pid) throw new Error('The broker requires its own Linux process group');
    this.identity = identity;
    this.quota = new Quota(async () => {
      try {
        return decodeQuota(JSON.parse(await queryCommand(options.command, ['usage', '--json'], options.dir, this.env, this.quota.signal)));
      } finally {
        await this.readVersion();
        setImmediate(() => { void this.maybeRotate(); });
      }
    }, options.quotaIntervalMs, options.quotaFreshMs, Date.now, () => this.persist());
  }
  private path(name: string) { return join(this.options.dir, name); }
  async start(): Promise<boolean> {
    privateDirectory(this.options.dir);
    // The launcher holds a kernel flock on the directory, including during stale-lock recovery.
    // O_EXCL records the owner for process identity checks and crash recovery.
    const lock = this.path('broker.lock');
    let previous: Identity | undefined;
    try { previous = readJson<Identity>(lock); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (sameProcess(previous)) return false;
    unlink(lock);
    writeFileSync(lock, JSON.stringify(this.identity), { flag: 'wx', mode: 0o600 });
    try {
      unlink(this.path('broker.sock'));
      const old = readJson<BrokerStatus & { owners?: Record<string, string> }>(this.path('broker.json'));
      await stopStaleGroup(old?.agy);
      const durable = readJson<Record<string, string>>(this.path('owners.json'));
      for (const [session, hash] of Object.entries({ ...old?.owners, ...durable })) {
        if (typeof hash === 'string' && /^[a-f\d]{64}$/.test(hash)) this.owners.set(session, hash);
      }
      await this.bind();
      this.persist();
      this.armIdle();
      return true;
    } catch (error) {
      unlink(lock);
      throw error;
    }
  }
  private bind(): Promise<void> {
    const server = this.server = createServer(socket => this.accept(socket));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.path('broker.sock'), () => {
        server.removeListener('error', reject);
        server.on('error', () => { void this.stop(); });
        resolve();
      });
    });
  }
  private accept(socket: Socket): void {
    if (this.stopping) { socket.destroy(); return; }
    this.acceptCount++;
    if (this.idle) clearTimeout(this.idle);
    this.idle = undefined;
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
      if (object(message.hello).protocol !== PROTOCOL) {
        host.socket.end(`${JSON.stringify({ hello: { protocol: PROTOCOL }, error: 'Incompatible broker protocol version' })}\n`);
        return;
      }
      host.ready = true;
      this.send(host, { hello: { protocol: PROTOCOL } });
      return;
    }
    if (message.method === 'answer') { this.answer(host, object(message.params)); return; }
    if (!rpcId(message.id)) return;
    const id = message.id;
    void this.dispatch(host, text(message.method), object(message.params)).then(({ result, after }) => {
      this.send(host, { id, result });
      after?.();
    }, (error: unknown) => {
      this.send(host, { id, error: { code: codeOf(error), message: error instanceof Error ? error.message : 'Broker request failed',
        ...(error instanceof Disconnected ? { disconnected: true } : {}) } });
    });
  }
  private async dispatch(host: Host, method: string | undefined, params: Data): Promise<{ result: unknown; after?: () => void }> {
    if (method === 'status') return { result: this.status() };
    if (this.stopping) throw new Disconnected('Broker is stopping');
    if (method === 'stop') return { result: {}, after: () => { void this.stop(true); } };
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
    if (!sessionId || !secret || !this.owns(sessionId, secret)) throw unauthorized();
    if (action === 'resume' || action === 'load') return this.open(host, action, input, runId, sessionId, secret);
    const session = this.sessions.get(sessionId);
    if (session && session.host !== host) throw unauthorized();
    if (!session || session.opening || session.closing) throw new RpcError(-32002, 'Session is not open on this connection');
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
    if (action !== 'prompt') return { result: await acp.request(`session/${action}`, input) };
    session.prompts++;
    this.changed();
    try { return { result: await acp.request('session/prompt', input) }; }
    finally { session.prompts--; this.changed(); }
  }
  private owns(sessionId: string, secret: string): boolean {
    const hash = this.owners.get(sessionId);
    return hash !== undefined && timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(digest(secret), 'hex'));
  }
  private async open(host: Host, action: 'new' | 'resume' | 'load', input: Data, runId?: string,
    existingId?: string, existingSecret?: string): Promise<{ result: unknown; after?: () => void }> {
    if (!runId || !text(input.cwd) || !Array.isArray(input.mcpServers)) throw new RpcError(-32602, 'A run, working directory, and MCP servers are required');
    if (basename(this.options.dir) === `broker-v${PROTOCOL}` &&
      brokerStatuses(dirname(this.options.dir)).some(status => status.protocol > PROTOCOL)) {
      throw new RpcError(-32005, 'This broker protocol is draining after an upgrade');
    }
    const old = existingId ? this.sessions.get(existingId) : undefined;
    if (old?.closing && old.host !== host) await old.closing;
    const acp = await this.agent();
    if (!this.hosts.has(host) || this.stopping || this.acp !== acp) throw new Disconnected('Connection closed before opening session');
    if (existingId && this.sessions.has(existingId)) throw unauthorized();
    const session: Session = { host, acp, runId, prompts: 0, opening: true };
    if (existingId) this.sessions.set(existingId, session);
    else this.openings++;
    let id = existingId;
    try {
      const details = object(await acp.request(`session/${action}`, input));
      const replyId = text(details.sessionId);
      if (existingId && replyId && existingId !== replyId) throw new Error('ACP returned a different session ID');
      id = existingId ?? replyId;
      if (!id || (!existingId && this.owners.has(id))) throw new Error('ACP did not return a new session ID');
      const secret = existingSecret ?? randomBytes(32).toString('hex');
      if (!existingId) {
        this.owners.set(id, digest(secret));
        this.sessions.set(id, session);
        try { this.persistOwners(); } catch (error) { this.owners.delete(id); throw error; }
      }
      session.opening = false;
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
      const output = await queryCommand(this.options.command, ['--version'], this.options.dir, this.env, this.quota.signal);
      this.executableVersion = versionOf(output) ?? versionOf(output.match(/\b\d+\.\d+\.\d+[\w.+-]*/)?.[0]);
      this.persist();
    } catch { /* Version discovery must not block sessions. */ }
  }
  private async maybeRotate(): Promise<void> {
    if (!this.acp || this.starting || this.stopping || this.sessions.size || this.openings ||
      !this.executableVersion || !this.initialExecutableVersion || this.executableVersion === this.initialExecutableVersion) return;
    const acp = this.acp;
    this.acp = undefined;
    await this.retire(acp);
    if (this.hosts.size && !this.stopping) await this.agent().catch(() => undefined);
  }
  private retire(acp: AcpClient): Promise<void> {
    this.retiringAgent = acp.child.pid ? processInfo(acp.child.pid) : undefined;
    this.retiring = acp.shutdown().then(() => this.clearGroup()).finally(() => {
      this.retiring = undefined;
      this.retiringAgent = undefined;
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
    void this.retire(acp).catch(() => { void this.stop(true); });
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
        if (this.sessions.get(id) === session) this.sessions.delete(id);
        this.changed();
        this.armIdle();
        void this.maybeRotate();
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
    const pid = this.acp?.child.pid;
    const sessions = [...this.sessions].map(([sessionId, session]) => ({ sessionId, runId: session.runId, prompts: session.prompts }));
    return { protocol: PROTOCOL, broker: this.identity, agy: pid ? processInfo(pid) : this.retiringAgent, agentVersion: this.agentVersion,
      executableVersion: this.executableVersion, sessions, running: sessions.filter(session => session.prompts > 0).length,
      quota: this.quota.snapshot };
  }
  private changed(): void {
    this.quota.setActive(!this.stopping && [...this.sessions.values()].some(session => session.prompts > 0));
    this.persist();
  }
  private persistOwners(): void { atomicJson(this.options.dir, 'owners.json', Object.fromEntries(this.owners)); }
  private persist(): void {
    if (!this.stopping) atomicJson(this.options.dir, 'broker.json', { ...this.status(), owners: Object.fromEntries(this.owners) });
  }
  private armIdle(): void {
    if (this.hosts.size || this.sessions.size || this.idle || this.stopping || this.probingIdle) return;
    this.idle = setTimeout(() => { void this.onIdle(); }, this.options.idleMs ?? 600_000);
  }
  private async onIdle(): Promise<void> {
    this.idle = undefined;
    if (this.hosts.size || this.sessions.size || this.stopping) return;
    this.probingIdle = true;
    const accepted = this.acceptCount;
    unlink(this.path('broker.sock'));
    // Give connections already in the listen backlog time to reach the accept callback.
    if (this.options.idleRaceMs) await sleep(this.options.idleRaceMs);
    await nextPoll();
    await nextPoll();
    this.probingIdle = false;
    if (this.stopping) return;
    if (accepted !== this.acceptCount || this.hosts.size || this.sessions.size) {
      this.server?.close();
      await this.bind();
      this.armIdle();
      return;
    }
    await this.stop();
  }
  stop(announce = false): Promise<void> {
    return this.stopping ??= Promise.resolve().then(async () => {
      if (this.idle) clearTimeout(this.idle);
      unlink(this.path('broker.sock'));
      this.server?.close();
      if (announce) for (const host of this.hosts) this.send(host, { method: 'broker/stopping' });
      this.quota.stop();
      const closes = [...this.sessions].map(([id, session]) => this.close(id, session, true));
      await Promise.race([Promise.allSettled(closes), sleep(1_000, undefined, { ref: false })]);
      if (this.acp) await this.acp.shutdown();
      if (this.retiring) await this.retiring;
      // Any remaining descendants belong to this private group.
      await this.clearGroup();
      for (const host of this.hosts) host.socket.end();
      for (const host of this.hosts) host.socket.destroySoon();
      unlink(this.path('broker.json'));
      unlink(this.path('broker.lock'));
    });
  }
}
