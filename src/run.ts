import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BrokerClient } from './broker-client.ts';
import type { BrokerEvents, ConnectOptions, IncomingRequest } from './broker-client.ts';
import { approve, assertWritable } from './approval.ts';
import type { ApprovalDecision, ApprovalPolicy } from './approval.ts';
import { checkConfig } from './models.ts';
import { EventLog } from './event-log.ts';
import { atomicJson, privateDirectory, readJson } from './processes.ts';
import { cancelled, Disconnected, list, object, RpcError, text } from './protocol.ts';
import type { Data, PromptResult, SessionHandle, SessionParams, Usage } from './protocol.ts';
import type { QuotaSnapshot } from './quota.ts';

export type RunState = 'starting' | 'idle' | 'running' | 'awaiting_answer' | 'reconnecting' | 'paused' | 'stopped' | 'failed';
export type Ownership = Pick<SessionHandle, 'sessionId' | 'ownerSecret'>;
export const readOwnership = (runDir: string): Ownership | undefined => readJson(join(runDir, 'acp-session.json'));
export const CANCEL_DRAIN_MS = 2_000;
const STOP_QUOTA_MS = 1_000;
export const RECOVERY_PROMPT = 'The previous turn was interrupted by a connection loss. Continue from where you left off.';
export interface RunOptions {
  runId: string;
  runDir: string;
  logDir?: string;
  session: SessionParams;
  prompt?: string;
  policy: ApprovalPolicy;
  bridgeMcpServer?: string;
  finishWhenIdle?: boolean;
  systemPromptAppend?: string;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh';
  broker?: ConnectOptions;
  resume?: Ownership;
  previousResult?: string;
  onEvent?: (event: RunEvent) => void;
  // A host may delay a decision, but may not change the configured policy verdict.
  beforeApproval?: (params: Data, decision: ApprovalDecision) => void | Promise<void>;
  connect?: (events: BrokerEvents) => Promise<BrokerClient>;
}
export type RunEvent = { at: number; runId: string } & (
  | { type: 'state'; state: RunState; reason?: string }
  | { type: 'session'; sessionId: string; agentVersion?: string; opened: 'new' | 'resume' | 'load' | 'new_after_resume_failed'; details: Data }
  | { type: 'update'; params: Data }
  | { type: 'permission'; requestId: number; callId?: string; decision: 'allow' | 'reject' | 'cancelled'; reason: string }
  | { type: 'question'; params: Data; answered: false }
  | { type: 'usage'; turn: Usage; total: Usage; stopReason: string }
  | { type: 'quota'; when: 'before' | 'after'; snapshot: QuotaSnapshot | null }
  | { type: 'notice'; message: string }
  | { type: 'prompt'; value: string }
  | { type: 'response'; usage: Usage; total: Usage }
  | { type: 'control'; controlId: string; action: string; outcome: 'sent' | 'deferred' | 'dropped'; reason?: string }
  | { type: 'done'; stopReason: string }
);
type EventInput = RunEvent extends infer E ? E extends RunEvent ? Omit<E, 'at' | 'runId'> : never : never;
interface Input { value: string; sequence: number; controlId?: string; action?: string }
interface Steer extends Input { sends: number; waitFor?: number }
interface Turn { pending: number; usage: Usage; lastSequence: number; stopReason: string; error?: Error }
interface Answer { event: IncomingRequest; question: boolean }

function addUsage(a: Usage, b?: Usage): Usage {
  const result = new Map(Object.entries(a));
  for (const [key, value] of Object.entries(object(b))) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) result.set(key, (result.get(key) ?? 0) + value);
  }
  return Object.fromEntries(result);
}
const safeMessage = (cause: unknown) => cause instanceof Error ? cause.message : 'ACP operation failed';
const ended = (state: RunState) => state === 'paused' || state === 'stopped' || state === 'failed';

export class Run {
  private readonly options: RunOptions;
  readonly log: EventLog;
  private _state: RunState = 'starting';
  private _session?: SessionHandle;
  private _usage: Usage = {};
  private _message = '';
  private started = false;
  private connection?: BrokerClient;
  private generation = 0;
  private turn?: Turn;
  private consecutiveLosses = 0;
  private control?: 'interrupt' | 'stop';
  private terminating?: Promise<void>;
  private readonly steers: Steer[] = [];
  private readonly followUps: Input[] = [];
  private steeringSupported = true;
  private sequence = 0;
  private answerEpoch = 0;
  private readonly answers = new Map<number, Answer>();
  private quotaBefore?: Promise<void>;

  constructor(options: RunOptions) {
    assertWritable(options.policy);
    this.options = options;
    privateDirectory(options.runDir);
    this.log = new EventLog(options.logDir ?? options.runDir);
    this.log.protect(options.session);
    if (options.resume) this.log.protect({ ownerSecret: options.resume.ownerSecret });
  }
  get state(): RunState { return this._state; }
  get session(): SessionHandle | undefined { return this._session; }
  get usage(): Readonly<Usage> { return this._usage; }
  get message(): string { return this._message; }

  async start(): Promise<void> {
    if (this.started || ended(this.state)) return;
    this.started = true;
    const initial = { value: this.options.prompt ?? '', sequence: 0 };
    if (this.options.prompt !== undefined) this.queueFollowUp(initial);
    let connectionTag: number | undefined;
    this.emit({ type: 'state', state: 'starting' });
    try {
      const pending = this.connect();
      connectionTag = this.generation;
      const client = await pending;
      if (ended(this.state) || this.control) return;
      const options = this.options;
      const params = this.sessionParams();
      let handle: SessionHandle | undefined;
      let opened: Extract<RunEvent, {type: 'session'}>['opened'] = 'new';
      if (options.resume) {
        try { opened = 'resume'; handle = await this.resume(client, options.resume, params); }
        catch {
          try { opened = 'load'; handle = await this.call('session/load', params, () => client.load(options.runId, options.resume!, params)); }
          catch {
            opened = 'new_after_resume_failed';
            this.emit({ type: 'notice', message: 'Previous session could not be resumed or loaded; starting a new session' });
            const value = [options.previousResult ? `Previous result:\n${options.previousResult}` : '', options.prompt ?? ''].filter(Boolean).join('\n\n');
            if (options.prompt !== undefined) initial.value = value;
            else this.queueFollowUp({ value, sequence: initial.sequence });
          }
        }
      }
      if (!options.resume && options.previousResult) {
        opened = 'new_after_resume_failed';
        initial.value = `Previous result:\n${options.previousResult}\n\n${initial.value}`;
      }
      handle ??= await this.call('session/new', params, () => client.open(options.runId, params));
      if (ended(this.state) || this.control) return;
      this.record(handle, opened);
      for (const params of this.earlyUpdates.splice(0)) if (params.sessionId === handle.sessionId) this.onUpdate(params);
      await this.configure(client, handle);
      if (ended(this.state) || this.control || this.generation !== connectionTag) return;
      this.ready(client);
    } catch (error) {
      if (!this.control && !ended(this.state) && this.generation === connectionTag) this.fail(error);
    }
  }
  private ready(client: BrokerClient, interrupted = false): void {
    this.quotaBefore ??= this.readQuota(client, 'before');
    if (interrupted) this.begin(RECOVERY_PROMPT, true);
    else {
      const next = this.followUps.shift();
      if (next === undefined) {
        this.setState('idle');
        this.pump();
      } else this.begin(next.value, false, next);
    }
  }
  steer(value: string, controlId?: string): boolean {
    if (ended(this.state) || this.control) return false;
    const input = { value, sequence: ++this.sequence, controlId, action: 'steer', sends: 0 };
    if (this.state === 'idle') { this.begin(value, false, input); return true; }
    if (!this.steeringSupported) { this.defer(input, 'Steer is not supported'); this.queueFollowUp(input); return true; }
    this.steers.push(input);
    if (this.state !== 'running' || this.answers.size) this.defer(input, 'Waiting to send steer');
    this.pumpSteers();
    return true;
  }
  followUp(value: string, controlId?: string): boolean {
    if (ended(this.state) || this.control) return false;
    const input = { value, sequence: ++this.sequence, controlId, action: 'followUp' };
    if (this.state !== 'idle') this.defer(input, 'Waiting for the current turn');
    this.queueFollowUp(input);
    this.pump();
    return true;
  }
  private controlEvent(input: Input, outcome: 'sent' | 'deferred' | 'dropped', reason?: string): void {
    if (input.controlId && input.action) this.emit({ type: 'control', controlId: input.controlId, action: input.action, outcome, reason });
  }
  private defer(input: Input, reason: string): void { this.controlEvent(input, 'deferred', reason); }
  interrupt(): Promise<void> { return this.end('interrupt'); }
  stop(): Promise<void> { return this.end('stop'); }

  private end(action: 'interrupt' | 'stop'): Promise<void> {
    if (this.state === 'failed') return this.terminating ?? Promise.resolve();
    if (this.state === 'stopped' || (this.state === 'paused' && action === 'interrupt')) return Promise.resolve();
    if (this.terminating) return this.terminating;
    this.control = action;
    this.discardQueues();
    for (const [id, answer] of this.answers) {
      try { answer.event.answer(answer.question ? { action: 'decline' } : cancelled()); } catch { /* Broker disconnected. */ }
      this.answers.delete(id);
      this.emit({ type: 'permission', requestId: id, callId: text(object(answer.event.params.toolCall).toolCallId), decision: 'cancelled', reason: 'Run interrupted' });
    }
    this.terminating = (async () => {
      const client = this.connection;
      const handle = this._session;
      if (client && handle && this.state !== 'reconnecting') {
        const turn = this.turn;
        const done = turn && this.cancelDrain ? this.cancelDrain.promise : undefined;
        const timer = new AbortController();
        let drained = false;
        try {
          drained = await Promise.race([
            this.call('session/cancel', {}, () => client.cancel(handle)).then(async () => { await done; return true; }),
            sleep(action === 'stop' ? 5_000 : CANCEL_DRAIN_MS, false, { signal: timer.signal }),
          ]);
          if (!drained) this.emit({ type: 'notice', message: 'ACP cancel deadline elapsed; closing the session' });
        } catch (error) { this.emit({ type: 'notice', message: `Could not finish cancelling the ACP session: ${safeMessage(error)}` }); }
        finally { timer.abort(); }
        if (action === 'stop' || !drained) {
          try { await this.call('session/close', {}, () => client.close(handle)); }
          catch (error) { this.emit({ type: 'notice', message: `Could not close the ACP session: ${safeMessage(error)}` }); }
        }
        // A pending baseline query can share the broker's slow usage lookup; do not wait for it during shutdown.
        await this.readQuota(client, 'after', STOP_QUOTA_MS);
      }
      this.generation++;
      client?.disconnect();
      if (this.connection !== client) this.connection?.disconnect();
      this.connection = undefined;
      this.turn = undefined;
      this.setState(action === 'interrupt' ? 'paused' : 'stopped');
    })().finally(() => { this.terminating = undefined; });
    return this.terminating;
  }
  private cancelDrain?: ReturnType<typeof Promise.withResolvers<void>>;
  private discardQueues(): void {
    if (this.steers.length || this.followUps.length) {
      this.emit({ type: 'notice', message: 'Discarded queued steers and follow-ups' });
      for (const input of [...this.steers, ...this.followUps]) this.controlEvent(input, 'dropped', 'Run ended before sending');
      this.steers.length = this.followUps.length = 0;
    }
  }
  private emit(input: EventInput): void {
    const event = { ...input, runId: this.options.runId, at: Date.now() } as RunEvent;
    this.log.write('run', event);
    try { this.options.onEvent?.(event); } catch { /* The caller cannot be allowed to interrupt protocol handling. */ }
  }
  private setState(state: RunState, reason?: string): void {
    if (this._state === state && !reason) return;
    this._state = state;
    this.emit({ type: 'state', state, reason });
  }
  private sessionParams(): SessionParams {
    const params = this.options.session;
    const direct = this.options.systemPromptAppend ?? text(object(object(object(params._meta).antigravity).systemPrompt).append);
    const askLead = this.options.bridgeMcpServer && this.options.policy.exposeTools.includes('team_send')
      ? 'To ask the team lead a question, use the team_send tool with kind set to question.' : undefined;
    const append = [direct, askLead].filter((value): value is string => value !== undefined).join('\n\n');
    if (!append) return params;
    return { ...params, _meta: { ...object(params._meta), antigravity: {
      ...object(object(params._meta).antigravity), systemPrompt: { append },
    } } };
  }
  private async configure(client: BrokerClient, handle: SessionHandle): Promise<void> {
    const modeOption = list(handle.details.configOptions).map(object).find(option => option.category === 'mode' || option.id === 'mode');
    const current = text(object(handle.details.modes).currentModeId) ?? text(modeOption?.currentValue);
    if (current !== 'default') await this.call('session/set_mode', { modeId: 'default' }, () => client.setMode(handle, 'default'));
    const { model, effort } = this.options;
    if (model) checkConfig(handle.details, 'model', model);
    const changed = model ? object(await this.call('session/set_config_option', { configId: 'model', value: model },
      () => client.setConfigOption(handle, 'model', model))) : {};
    if (effort) checkConfig(Array.isArray(changed.configOptions) ? changed : handle.details, 'thought_level', effort);
    if (effort) await this.call('session/set_config_option', { configId: 'thought_level', value: effort },
      () => client.setConfigOption(handle, 'thought_level', effort));
  }
  private record(handle: SessionHandle, opened: Extract<RunEvent, {type: 'session'}>['opened']): void {
    this.log.protect({ ownerSecret: handle.ownerSecret });
    this._session = handle;
    atomicJson(this.options.runDir, 'acp-session.json', { sessionId: handle.sessionId, ownerSecret: handle.ownerSecret });
    this.emit({ type: 'session', sessionId: handle.sessionId, agentVersion: handle.agentVersion, opened, details: handle.details });
  }
  private async call<T>(method: string, params: Data, fn: () => Promise<T>): Promise<T> {
    this.log.write('send', { method, params });
    try {
      const result = await fn();
      this.log.protect(object(result));
      this.log.write('receive', { method, result });
      return result;
    } catch (error) {
      this.log.write('receive', { method, error: safeMessage(error), code: error instanceof RpcError ? error.code : undefined });
      throw error;
    }
  }
  private async readQuota(client: BrokerClient, when: 'before' | 'after', timeoutMs?: number): Promise<void> {
    try { this.emit({ type: 'quota', when, snapshot: await client.quota(timeoutMs) }); }
    catch { /* Quota reporting must not prevent a run or its shutdown. */ }
  }
  private async connect(): Promise<BrokerClient> {
    const tag = ++this.generation;
    const active = () => this.generation === tag && !ended(this.state);
    const matches = (id: unknown) => this._session?.sessionId === id || (!this._session && this.options.resume?.sessionId === id);
    const events: BrokerEvents = {
      update: params => {
        if (active() && matches(params.sessionId)) this.onUpdate(params);
        else if (active() && this.state === 'starting' && !this._session && this.earlyUpdates.length < 128) this.earlyUpdates.push(params);
      },
      permission: event => { if (active() && matches(event.params.sessionId)) this.onAnswer(event, false); },
      question: event => { if (active() && matches(event.params.sessionId)) this.onAnswer(event, true); else event.answer({ action: 'decline' }); },
      expired: (id, key) => { if (active() && matches(id)) this.expired(key); },
      lost: (id, reason) => { if (active() && matches(id)) this.onLoss(new Disconnected(reason)); },
      disconnect: cause => { if (active()) this.onLoss(cause); },
      stopping: () => {
        if (!active()) return;
        this.cancelDrain?.resolve();
        this.generation++;
        this.control = 'stop';
        this.discardQueues();
        this.answers.clear();
        this.setState('stopped', 'Broker shut down on request');
      },
    };
    const client = await (this.options.connect ?? (e => BrokerClient.connect(this.options.broker, e)))(events);
    if (!active()) { client.disconnect(); throw new Disconnected('Run ended before connecting'); }
    this.connection = client;
    return client;
  }
  private readonly earlyUpdates: Data[] = [];
  private onUpdate(params: Data): void {
    const update = object(params.update);
    if (update.sessionUpdate === 'agent_message_chunk') this._message += text(object(update.content).text) ?? '';
    this.emit({ type: 'update', params });
  }
  private onAnswer(event: IncomingRequest, question: boolean): void {
    if (this.control) {
      event.answer(question ? { action: 'decline' } : cancelled());
      return;
    }
    this.answers.set(event.requestId, { event, question });
    if (this.turn) this.setState('awaiting_answer');
    if (question) {
      this.emit({ type: 'question', params: event.params, answered: false });
      this.finishAnswer(event.requestId, { action: 'decline' });
      return;
    }
    const decision = approve(event.params, this.options.policy, this.options.bridgeMcpServer);
    void Promise.resolve().then(() => this.options.beforeApproval?.(event.params, decision)).then(() => {
      if (!this.answers.has(event.requestId)) return;
      this.emit({ type: 'permission', requestId: event.requestId, callId: text(object(event.params.toolCall).toolCallId), decision: decision.decision, reason: decision.reason });
      this.finishAnswer(event.requestId, decision.reply);
    }, () => {
      if (!this.answers.has(event.requestId)) return;
      this.emit({ type: 'permission', requestId: event.requestId, callId: text(object(event.params.toolCall).toolCallId), decision: 'reject', reason: 'Host approval callback failed' });
      this.finishAnswer(event.requestId, approve(event.params, { readOnly: true, exposeTools: [] }).reply);
    });
  }
  private finishAnswer(key: number, reply: Parameters<IncomingRequest['answer']>[0]): void {
    const answer = this.answers.get(key);
    if (!answer) return;
    try { answer.event.answer(reply); }
    catch (error) { this.onLoss(error); return; }
    this.log.write('send', { method: answer.question ? 'elicitation/create' : 'session/request_permission', reply });
    this.expired(key, false);
  }
  private expired(key: number, timedOut = true): void {
    const answer = this.answers.get(key);
    if (!answer || !this.answers.delete(key)) return;
    if (timedOut) this.emit({ type: 'permission', requestId: key, callId: text(object(answer.event.params.toolCall).toolCallId), decision: 'reject', reason: 'Approval deadline elapsed' });
    this.answerEpoch++;
    if (this.turn && !this.answers.size) {
      this.setState('running');
      this.pumpSteers();
    }
  }
  private begin(value: string, preserveMessage = false, input?: Input): void {
    if (!this.connection || !this._session || this.turn) return;
    const turn: Turn = { pending: 0, usage: {}, stopReason: 'end_turn', lastSequence: -1 };
    this.turn = turn;
    this.cancelDrain = Promise.withResolvers<void>();
    if (!preserveMessage) this._message = '';
    this.setState(this.answers.size ? 'awaiting_answer' : 'running');
    this.sendPrompt(value, undefined, input);
    this.pumpSteers();
  }
  private sendPrompt(value: string, steer?: Steer, input = steer as Input | undefined): void {
    const turn = this.turn;
    const client = this.connection;
    const handle = this._session;
    if (!turn || !client || !handle) return;
    const sequence = ++this.sequence;
    const sentAnswerEpoch = this.answerEpoch;
    turn.pending++;
    if (steer) steer.sends++;
    else {
      if (input) this.controlEvent(input, 'sent');
      this.emit({ type: 'prompt', value });
    }
    void this.call('session/prompt', { prompt: value }, () => client.prompt(handle, value)).then(result => {
      if (this.turn !== turn) return;
      if (steer) { this.controlEvent(steer, 'sent'); this.emit({ type: 'prompt', value }); }
      this.tally(turn, sequence, result);
    }, cause => {
      if (this.turn !== turn) return;
      if (cause instanceof Disconnected) { this.onLoss(cause); return; }
      if (steer && !this.control) {
        if (cause instanceof RpcError && cause.code === -32603 && steer.sends <= 3) {
          this.defer(steer, 'Waiting for ACP approval');
          steer.waitFor = sentAnswerEpoch;
          this.steers.push(steer);
          this.steers.sort((a, b) => a.sequence - b.sequence);
        } else {
          this.defer(steer, 'Queued as a follow-up');
          this.emit({ type: 'notice', message: 'Steer was refused; queued it as a follow-up' });
          this.queueFollowUp(steer);
          if (!(cause instanceof RpcError) || cause.code !== -32603) {
            this.steeringSupported = false;
            this.demoteSteers();
          }
        }
      } else if (!this.control) turn.error = cause instanceof Error ? cause : new Error(safeMessage(cause));
    }).finally(() => {
      if (this.turn !== turn) return;
      turn.pending--;
      if (!turn.pending) this.settle(turn);
      else this.pumpSteers();
    });
  }
  private tally(turn: Turn, sequence: number, result: PromptResult): void {
    this.consecutiveLosses = 0;
    turn.usage = addUsage(turn.usage, result.usage);
    this._usage = addUsage(this._usage, result.usage);
    this.emit({ type: 'response', usage: addUsage({}, result.usage), total: this._usage });
    if (sequence > turn.lastSequence) {
      turn.lastSequence = sequence;
      turn.stopReason = text(result.stopReason) ?? 'error';
    }
  }
  private settle(turn: Turn): void {
    this.turn = undefined;
    this.cancelDrain?.resolve();
    this.emit({ type: 'usage', turn: turn.usage, total: this._usage, stopReason: turn.stopReason });
    if (this.control) return;
    if (turn.error) { this.fail(turn.error); return; }
    this.demoteSteers();
    this.setState('idle');
    this.pump();
    if (this.options.finishWhenIdle && !this.turn && !this.control && this.state === 'idle') {
      const client = this.connection;
      const revision = this.sequence;
      void (async () => {
        await this.quotaBefore;
        if (client) await this.readQuota(client, 'after');
        if (!this.turn && !this.control && this.state === 'idle' && this.connection === client && this.sequence === revision) {
          this.emit({ type: 'done', stopReason: turn.stopReason });
        }
      })().catch(cause => this.fail(cause));
    }
  }
  private demoteSteers(): void {
    if (!this.steers.length) return;
    this.emit({ type: 'notice', message: 'Queued undelivered steers as follow-ups' });
    for (const steer of this.steers.splice(0)) { this.defer(steer, 'Queued as a follow-up'); this.queueFollowUp(steer); }
  }
  private queueFollowUp(input: Input): void {
    this.followUps.push(input);
    this.followUps.sort((a, b) => a.sequence - b.sequence);
  }
  private pump(): void {
    if (this.state !== 'idle' || this.control || this.turn) return;
    const next = this.followUps.shift() ?? this.steers.shift();
    if (next) this.begin(next.value, false, next);
  }
  private pumpSteers(): void {
    if (this.state !== 'running' || this.answers.size || this.control || !this.turn?.pending) return;
    while (this.steers.length) {
      const next = this.steers[0];
      if (next.waitFor !== undefined && this.answerEpoch <= next.waitFor) return;
      this.steers.shift();
      this.sendPrompt(next.value, next);
    }
  }
  private onLoss(cause: unknown): void {
    this.cancelDrain?.resolve();
    if (this.control || ended(this.state)) return;
    const handle = this._session;
    if (!handle) { this.fail(cause); return; }
    const interrupted = this.turn;
    if (interrupted) this.emit({ type: 'usage', turn: interrupted.usage, total: this._usage, stopReason: 'interrupted' });
    this.turn = undefined;
    this.answers.clear();
    this.generation++;
    this.connection?.disconnect();
    this.connection = undefined;
    if (++this.consecutiveLosses >= 2) { this.fail(cause); return; }
    this.demoteSteers();
    this.setState('reconnecting', safeMessage(cause));
    void this.recover(handle, !!interrupted);
  }
  private async resume(client: BrokerClient, handle: Ownership, params: SessionParams): Promise<SessionHandle> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.call('session/resume', params, () => client.resume(this.options.runId, handle, params)); }
      catch (error) {
        if (!(error instanceof RpcError) || error.code !== -32007 || attempt >= 4 || this.control) throw error;
        await sleep(250);
      }
    }
  }
  private async recover(handle: SessionHandle, interrupted: boolean): Promise<void> {
    let last: unknown;
    for (let attempt = 0; attempt < 2 && !this.control && !ended(this.state); attempt++) {
      if (this.connection) { this.generation++; this.connection.disconnect(); this.connection = undefined; }
      try {
        const client = await this.connect();
        const params = this.sessionParams();
        const resumed = await this.resume(client, handle, params);
        if (this.control || ended(this.state)) return;
        this.record(resumed, 'resume');
        await this.configure(client, resumed);
        if (this.control || ended(this.state)) return;
        if (!interrupted) this.consecutiveLosses = 0;
        this.ready(client, interrupted);
        return;
      } catch (error) { last = error; }
    }
    if (!this.control && !ended(this.state)) this.fail(last);
  }
  private fail(cause: unknown): void {
    this.generation++;
    const client = this.connection;
    const handle = this._session;
    if (client) {
      this.terminating = (async () => {
        try { if (handle) await client.close(handle); }
        catch { /* The broker cleans the session when the client disconnects. */ }
        finally { client.disconnect(); }
      })();
    }
    this.connection = undefined;
    this.cancelDrain?.resolve();
    this.turn = undefined;
    this.answers.clear();
    this.discardQueues();
    this.setState('failed', this.log.scrubText(safeMessage(cause)));
  }
}
