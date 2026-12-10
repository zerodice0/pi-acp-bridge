import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as codingAgent from '@earendil-works/pi-coding-agent';
import type { AgentSession, ExtensionAPI, SessionManager } from '@earendil-works/pi-coding-agent';
import { agentPath, executableFile, sameExecutable } from './agy-executable.ts';
import type { ExecutableIdentity } from './agy-executable.ts';
import { agyNeedsSignIn, readAgySignIn } from './agy-signin.ts';
import { assertWritable } from './approval.ts';
import type { ApprovalPolicy } from './approval.ts';
import { BrokerClient, brokerDirectory, hasRunningBroker } from './broker-client.ts';
import type { BrokerStatus } from './broker.ts';
import { EventLog } from './event-log.ts';
import { Gateway, selectTools } from './gateway.ts';
import { configOption, EFFORTS, normalizeModel } from './models.ts';
import type { Effort } from './models.ts';
import { requirePiExports, requirePiFunctions } from './pi-capabilities.ts';
import { piHostInstallation } from './pi-installation.ts';
import { atomicJson, checkNativeSupport, privateDirectory, readJson, supportedOS, unsupportedOS } from './processes.ts';
import { list, object, PROTOCOL, text } from './protocol.ts';
import type { Data } from './protocol.ts';
import { publicQuota } from './quota.ts';
import { readOwnership, Run } from './run.ts';
import type { Ownership, RunEvent } from './run.ts';
import { publicUsage, toolOutput, Transcript } from './transcript.ts';

export const HELLO = 'pi-acp-bridge:hello:v1';
export const QUOTA_REFRESH = 'pi-acp-bridge:quota:refresh:v1';
export const START = 'pi-acp-bridge:run:start:v1';
export const CONTROL = 'pi-acp-bridge:run:control:v1';
export const UPDATE = 'pi-acp-bridge:run:update:v1';
const hostPath = fileURLToPath(new URL('./launch.mjs', import.meta.url));
const { version: bridgeVersion } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const versionError = { error: 'version', supported: [PROTOCOL] };
const errors = (error: unknown) => error instanceof Error ? error.message : 'ACP bridge operation failed';
const statuses = () => BrokerClient.statuses();

type Availability = { available: boolean; agentVersion?: string; reason?: string };
let localVersion: { identity: ExecutableIdentity; result: Availability } | undefined;
function executableAvailability(cached?: BrokerStatus): Availability {
  const command = agentPath();
  const { identity, missing } = executableFile(command);
  if (missing) return { available: false, reason: 'agy executable not found' };
  if (typeof cached?.executableVersion === 'string' && sameExecutable(identity, cached.executableIdentity)) {
    return { available: true, agentVersion: cached.executableVersion };
  }
  if (localVersion && sameExecutable(identity, localVersion.identity)) return localVersion.result;
  const check = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 2_000, maxBuffer: 16_384,
    env: { PATH: process.env.PATH, HOME: homedir() } });
  const notFound = (check.error as NodeJS.ErrnoException)?.code === 'ENOENT';
  const result: Availability = { available: check.status === 0 && !check.error };
  if (result.available) {
    const found = check.stdout?.match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/);
    if (found) result.agentVersion = found[1];
  } else result.reason = notFound ? 'agy executable not found' : 'agy --version failed';
  localVersion = (result.available || notFound) && identity && sameExecutable(identity, executableFile(command).identity) ?
    { identity, result } : undefined;
  return result;
}
function agentAvailability(cached?: BrokerStatus): Availability {
  const result = executableAvailability(cached);
  if (result.available && agyNeedsSignIn(readAgySignIn(cached?.agySignIn))) {
    return { ...result, available: false, reason: 'agy is not signed in; run agy and sign in' };
  }
  return result;
}

export interface HostBinding { session: AgentSession; manager: SessionManager; cwd: string; fatalError?: string }
function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new Error(`Invalid ${label}`);
  return [...value];
}
function readPolicy(data: Data): ApprovalPolicy {
  if (data.readOnly !== undefined && data.readOnly !== false) assertWritable({ readOnly: true, exposeTools: [] });
  if (data.allowOtherMcp !== undefined && !Array.isArray(data.allowOtherMcp)) throw new Error('Invalid policy.allowOtherMcp');
  const agentToolKinds = object(data.agentToolKinds);
  return {
    exposeTools: stringList(data.exposeTools, 'policy.exposeTools'),
    allowOtherMcp: list(data.allowOtherMcp).map(value => {
      const row = object(value);
      const server = text(row.server);
      if (!server) throw new Error('Invalid policy.allowOtherMcp server');
      return { server, tools: row.tools === undefined ? undefined : stringList(row.tools, 'policy.allowOtherMcp tools') };
    }),
    agentToolKinds: { allow: agentToolKinds.allow === undefined ? undefined : stringList(agentToolKinds.allow, 'policy.agentToolKinds.allow'),
      deny: agentToolKinds.deny === undefined ? undefined : stringList(agentToolKinds.deny, 'policy.agentToolKinds.deny') },
  };
}

export default function bridge(pi: ExtensionAPI, host?: () => HostBinding | undefined): void {
  let run: Run | undefined;
  let gateway: Gateway | undefined;
  let record: Transcript | undefined;
  let runId: string | undefined;
  let log: EventLog | undefined;
  let isEnded = false;
  let responses = 0;
  let cancelledBy: 'interrupt' | 'stop' | undefined;
  let display = '';
  let resultPrefix = '';
  const titles = new Map<string, string>();
  const toolStatuses = new Map<string, string>();
  const scrub = (value: string) => (run?.log ?? log)?.scrubText(value) ?? value;
  const update = (value: Data, at = Date.now()) => pi.events.emit(UPDATE, { version: PROTOCOL, runId, at, ...value });
  const finalMessage = () => {
    if (!display) return;
    const message = scrub(display);
    display = '';
    update({ type: 'message', text: message, final: true });
  };
  const finish = (reason: string, detail?: string) => {
    if (isEnded) return;
    isEnded = true;
    try { record?.close(); }
    catch (error) { reason = 'error'; detail = errors(error); }
    try { gateway?.close(); }
    catch (error) { reason = 'error'; detail = errors(error); }
    finalMessage();
    update({ type: 'end', stopReason: ['end_turn', 'cancelled', 'max_tokens', 'max_turn_requests', 'refusal'].includes(reason) ? reason : 'error',
      cancelledBy: reason === 'cancelled' ? cancelledBy : undefined, agentSessionId: run?.session?.sessionId,
      result: scrub(resultPrefix + (run?.message ?? '')), error: detail === undefined ? undefined : scrub(detail) });
    update({ type: 'state', state: 'ended' });
  };
  const onEvent = (event: RunEvent) => {
    if (isEnded) return;
    const publish = (value: Data) => update(value, event.at);
    try {
      switch (event.type) {
        case 'state':
          if (event.state === 'stopped' || event.state === 'paused') finish('cancelled');
          else if (event.state === 'failed') finish('error', event.reason ?? 'ACP run failed');
          else publish({ type: 'state', state: event.state });
          break;
        case 'session':
          record!.setModel(requestedModel ?? text(configOption(event.details, 'model')?.currentValue));
          if (event.opened === 'new_after_resume_failed') resultPrefix = 'The previous ACP session could not be reopened; this run started a new session.\n\n';
          publish({ type: 'session', agentSessionId: event.sessionId, agentVersion: event.agentVersion ?? '', mcpServer: gateway!.descriptor.name, opened: event.opened });
          break;
        case 'update': {
          const delta = object(event.params.update);
          const value = text(object(delta.content).text);
          if (delta.sessionUpdate === 'agent_message_chunk' && value !== undefined) {
            display += value;
            record!.chunk(value);
            publish({ type: 'message', text: scrub(display), final: false });
          } else if (delta.sessionUpdate === 'agent_thought_chunk' && value !== undefined) publish({ type: 'thought', text: scrub(value) });
          else if (delta.sessionUpdate === 'tool_call' || delta.sessionUpdate === 'tool_call_update') {
            record!.tool(delta);
            const id = text(delta.toolCallId) ?? '';
            const title = text(delta.title) ?? titles.get(id) ?? id;
            titles.set(id, title);
            const receivedStatus = text(delta.status);
            const status = receivedStatus && ['pending', 'in_progress', 'completed', 'failed'].includes(receivedStatus) ?
              receivedStatus : toolStatuses.get(id) ?? 'pending';
            toolStatuses.set(id, status);
            const output = toolOutput(delta);
            publish({ type: 'tool', callId: scrub(id), source: 'agent', title: scrub(title), kind: text(delta.kind),
              status,
              locations: Array.isArray(delta.locations) ? delta.locations.flatMap(value => {
                const path = text(object(value).path);
                return path === undefined ? [] : [scrub(path)];
              }) : undefined, output: output === undefined ? undefined : scrub(output) });
          }
          break;
        }
        case 'prompt': record!.prompt(event.value); break;
        case 'response':
          record!.response(event.usage);
          publish({ type: 'usage', response: publicUsage(event.usage), total: publicUsage(event.total), responses: ++responses });
          break;
        case 'usage': finalMessage(); break;
        case 'permission': publish({ type: 'permission', callId: scrub(event.callId ?? String(event.requestId)),
          decision: event.decision === 'allow' ? 'allow' : 'reject', reason: scrub(event.reason) }); break;
        case 'question': publish({ type: 'question', text: scrub(text(event.params.message) ?? text(event.params.prompt) ?? ''), answered: false }); break;
        case 'quota': {
          const buckets = event.snapshot?.value.groups.flatMap(group => group.buckets) ?? [];
          const bucket = buckets.find(bucket => bucket.id === requestedModel) ?? buckets.reduce<typeof buckets[number] | undefined>(
            (smallest, next) => !smallest || next.remaining_fraction < smallest.remaining_fraction ? next : smallest, undefined);
          publish({ type: 'quota', when: event.when, remainingFraction: bucket?.remaining_fraction, resetAt: bucket?.reset_time });
          break;
        }
        case 'control': publish({ type: 'control', action: event.action, controlId: event.controlId, outcome: event.outcome, reason: event.reason }); break;
        case 'done': finish(event.stopReason); break;
      }
    } catch (error) { finish('error', errors(error)); void run?.stop().catch(() => {}); }
  };
  let requestedModel: string | undefined;

  pi.events.on(HELLO, value => {
    const data = object(value);
    if (data.version !== PROTOCOL) { data.reply = versionError; return; }
    const agent: Data = { id: 'agy', available: false };
    let hostCommand: string[] = [];
    if (!supportedOS) agent.reason = unsupportedOS;
    else {
      try {
        checkNativeSupport();
        const dir = piHostInstallation(codingAgent.getPackageDir);
        requirePiExports();
        requirePiFunctions(pi, 'ExtensionAPI', 'getActiveTools', 'getAllTools');
        hostCommand = [process.execPath, hostPath, 'host', dir];
      }
      catch (error) { agent.reason = errors(error); }
      let cached: BrokerStatus | undefined;
      try {
        const state = readJson<BrokerStatus>(join(brokerDirectory(), 'broker.json'));
        if (state?.protocol === PROTOCOL) cached = state;
      } catch { /* Fall back to executable and token checks without broker records. */ }
      if (Array.isArray(cached?.models)) {
        agent.models = cached.models;
        agent.modelsAt = cached.modelsAt;
      }
      try {
        const quota = publicQuota(cached?.quota, cached?.quotaError);
        if (quota) agent.quota = quota;
      } catch { /* Ignore malformed optional quota data. */ }
      if (hostCommand.length) Object.assign(agent, agentAvailability(cached));
    }
    data.reply = { version: PROTOCOL, bridgeVersion, agents: [agent], hostCommand };
  });

  pi.events.on(QUOTA_REFRESH, value => {
    const data = object(value);
    if (data.version !== PROTOCOL) { data.reply = versionError; return; }
    const dir = brokerDirectory();
    if (!hasRunningBroker(dir)) {
      data.reply = { version: PROTOCOL, accepted: false, reason: 'broker not running' };
      return;
    }
    data.reply = { version: PROTOCOL, accepted: true };
    void BrokerClient.requestQuotaRefresh(dir).catch(() => { /* The broker may shut down between the check and the request. */ });
  });

  pi.events.on(START, value => {
    const data = object(value);
    if (data.version !== PROTOCOL) { data.reply = versionError; return; }
    if (!supportedOS) { data.reply = { error: unsupportedOS }; return; }
    if (runId) { data.reply = { error: 'Host already accepted a run' }; return; }
    try {
      const sdk = host?.();
      if (!sdk) throw new Error('Run requires the headless ACP host');
      const id = text(data.runId), cwd = text(data.cwd), prompt = text(data.prompt), logDir = text(data.logDir);
      if (!id || data.agent !== 'agy' || cwd !== sdk.cwd || prompt === undefined || !logDir) throw new Error('Invalid run.start request or cwd');
      const policy = readPolicy(object(data.policy));
      const { tools, skipped } = selectTools(pi, [...policy.exposeTools]);
      const effort = text(data.effort) as Effort | undefined;
      if (data.effort !== undefined && (!effort || !EFFORTS.includes(effort))) throw new Error('Invalid effort');
      const model = text(data.model);
      if (data.model !== undefined && !model) throw new Error('Invalid model');
      const config = normalizeModel(model, effort);
      if (config.model === '') throw new Error('Invalid model');
      const nextGateway = new Gateway(sdk.session, tools, event => {
        run?.log.write('gateway', event);
        if (!isEnded) update(event);
      }, scrub);
      gateway = nextGateway;
      runId = id;
      requestedModel = config.model;
      data.reply = { accepted: true, mcpServer: nextGateway.descriptor.name, ...(skipped.length ? { excludedTools: skipped } : {}) };
      queueMicrotask(() => { void (async () => {
        try {
          if (isEnded || cancelledBy) return;
          privateDirectory(logDir);
          log = new EventLog(logDir);
          log.protect({ mcpServers: [nextGateway.descriptor] });
          atomicJson(logDir, 'gateway.json', { path: nextGateway.path });
          for (const reason of skipped) {
            log.write('gateway-tool-skipped', reason);
            console.error(`ACP bridge skipped ${reason.name}: ${reason.reason}`);
          }
          for (const tool of tools.values()) log.write('gateway-tool-exposed', { name: tool.name, annotations: tool.annotations });
          let resume: Ownership | undefined;
          let previousResult: string | undefined;
          const previous = object(data.resume);
          const previousDir = text(previous.previousLogDir);
          if (previousDir) {
            try {
              const saved = readOwnership(previousDir);
              if (saved?.sessionId === previous.agentSessionId && typeof saved?.ownerSecret === 'string') {
                resume = saved;
                log.protect({ ownerSecret: saved.ownerSecret });
                atomicJson(logDir, 'acp-session.json', saved);
              }
            } catch { log.write('resume', { reason: 'Could not copy previous session ownership' }); }
            try { previousResult = readFileSync(join(previousDir, 'result.md'), 'utf8'); }
            catch { /* Prior result is optional. */ }
          }
          record = new Transcript(sdk.manager, scrub);
          run = new Run({ runId: id, runDir: resolve(logDir), session: { cwd, mcpServers: [nextGateway.descriptor] },
            prompt, resume, previousResult, systemPromptAppend: text(data.systemPromptAppend), ...config,
            policy: { ...policy, exposeTools: [...tools.keys()] }, bridgeMcpServer: nextGateway.descriptor.name,
            finishWhenIdle: true, onEvent });
          await nextGateway.listen();
          if (!cancelledBy && !isEnded) await run.start();
        } catch (error) { finish('error', errors(error)); }
      })(); });
    } catch (error) { data.reply = { error: errors(error) }; }
  });

  const stopRun = async (action: 'interrupt' | 'stop') => {
    cancelledBy ??= action;
    gateway?.abort();
    try { await (action === 'stop' ? run?.stop() : run?.interrupt()); }
    catch (error) { finish('error', errors(error)); return; }
    finish('cancelled');
  };
  pi.events.on(CONTROL, value => {
    const data = object(value);
    if (data.version !== PROTOCOL) { data.reply = versionError; return; }
    if (!runId || data.runId !== runId) { data.reply = { error: 'Unknown run' }; return; }
    if (isEnded || cancelledBy) { data.reply = { error: 'ended' }; return; }
    const action = text(data.action), controlId = text(data.controlId), message = text(data.text);
    if (!controlId || !action || !['stop', 'interrupt', 'steer', 'followUp'].includes(action) ||
      ((action === 'steer' || action === 'followUp') && message === undefined)) { data.reply = { error: 'Invalid control' }; return; }
    data.reply = { queued: true };
    if (action === 'interrupt' || action === 'stop') {
      cancelledBy = action;
      update({ type: 'control', controlId, action, outcome: 'sent' });
      void stopRun(action);
    } else if (run) {
      if (action === 'steer') run.steer(message!, controlId);
      else run.followUp(message!, controlId);
    } else {
      update({ type: 'control', controlId, action, outcome: 'deferred', reason: 'Waiting for the run to start' });
      queueMicrotask(() => {
        if (isEnded || cancelledBy || !run) {
          update({ type: 'control', controlId, action, outcome: 'dropped', reason: 'Run ended before sending' });
        } else if (action === 'steer') run.steer(message!, controlId);
        else run.followUp(message!, controlId);
      });
    }
  });
  pi.on('session_shutdown', async () => {
    if (!runId) return;
    const fatalError = host?.()?.fatalError;
    if (fatalError !== undefined) {
      finish('error', fatalError);
      await run?.stop();
    } else await stopRun('stop');
  });
  pi.registerCommand('acp-bridge', {
    description: 'Show ACP bridge status or stop its shared broker',
    handler: async (args, ctx) => {
      const action = args.trim();
      const render = (message: string) => ctx.hasUI ? ctx.ui.notify(message, 'info') : process.stdout.write(`${message}\n`);
      if (action !== 'status' && action !== 'stop') { render('Usage: /acp-bridge status|stop'); return; }
      let running: BrokerStatus[];
      try {
        checkNativeSupport();
        running = statuses();
      } catch (error) { render(errors(error)); return; }
      if (action === 'status') {
        render(running.length ? JSON.stringify(running) : 'No ACP bridge broker is running');
      } else {
        const results = await Promise.allSettled(running.map(async status => {
          const client = await BrokerClient.connect({ start: false, dir: join(dirname(brokerDirectory()), `broker-v${status.protocol}`) });
          try { await client.stopBroker(); } finally { client.disconnect(); }
        }));
        render(results.some(result => result.status === 'rejected') ? 'Could not stop all ACP bridge brokers' :
          running.length ? 'ACP bridge stop requested' : 'No ACP bridge broker is running');
      }
    },
  });
}
