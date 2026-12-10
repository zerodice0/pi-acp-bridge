import { constants } from 'node:fs';
import { access, mkdir, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createAssistantMessageEventStream, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import type { AssistantMessage, Model } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import bridge from './extension.ts';
import type { HostBinding } from './extension.ts';
import { sweepGatewaySockets } from './gateway.ts';
import { requirePiFunctions } from './pi-capabilities.ts';
import { checkNativeSupport } from './processes.ts';
import { assistant, LOCAL_MODEL, PROVIDER } from './transcript.ts';

function args(argv: string[]) {
  let cwd: string | undefined;
  let sessionFile: string | undefined;
  const extensions: string[] = [];
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!value || value.startsWith('-')) throw new Error(`Missing value for ${flag}`);
    if (flag === '-e') extensions.push(resolve(value));
    else if (flag === '--cwd' && cwd === undefined) cwd = resolve(value);
    else if (flag === '--session' && sessionFile === undefined) sessionFile = resolve(value);
    else throw new Error(`Unknown or repeated option ${flag}`);
  }
  if (!cwd || !sessionFile) throw new Error('Usage: node host.ts -e <extension>... --session <file> --cwd <directory>');
  return { cwd, sessionFile, extensions };
}

const localModel: Model<typeof PROVIDER> = {
  id: LOCAL_MODEL, name: 'ACP bridge (model disabled)', provider: PROVIDER, api: PROVIDER, baseUrl: 'http://localhost.invalid',
  reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_768, maxTokens: 1,
};
function localError() {
  const stream = createAssistantMessageEventStream();
  const error: AssistantMessage = { ...assistant(), stopReason: 'error', errorMessage: 'Pi model calls are disabled in the ACP host' };
  stream.push({ type: 'error', reason: 'error', error });
  return stream;
}

async function main() {
  checkNativeSupport();
  const { cwd, sessionFile, extensions } = args(process.argv.slice(2));
  await sweepGatewaySockets();
  process.chdir(cwd);
  for (const path of extensions) await access(await realpath(path), constants.R_OK);
  const agentDir = getAgentDir();
  const settings = SettingsManager.inMemory();
  requirePiFunctions(settings, 'SettingsManager', 'setCompactionEnabled');
  settings.setCompactionEnabled(false);
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  requirePiFunctions(runtime, 'ModelRuntime', 'registerProvider');
  runtime.registerProvider(PROVIDER, { baseUrl: localModel.baseUrl, apiKey: 'unused-local-model', api: PROVIDER,
    models: [localModel], streamSimple: localError });
  let binding: HostBinding | undefined;
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, noExtensions: true, noSkills: true,
    noThemes: true, noPromptTemplates: true, noContextFiles: true, additionalExtensionPaths: extensions,
    extensionFactories: [{ name: 'pi-acp-bridge', factory: pi => {
      requirePiFunctions(pi, 'ExtensionAPI', 'on', 'registerCommand', 'getActiveTools', 'getAllTools');
      requirePiFunctions(pi.events, 'ExtensionAPI.events', 'on', 'emit');
      pi.on('input', () => ({ action: 'handled' }));
      bridge(pi, () => binding);
    } }] });
  requirePiFunctions(loader, 'DefaultResourceLoader', 'reload', 'getExtensions');
  await loader.reload();
  const failures = loader.getExtensions().errors;
  if (failures.length) throw new Error(`Cannot load host extensions: ${failures.map(item => item.error).join('; ')}`);
  const folder = dirname(sessionFile);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const manager = SessionManager.open(sessionFile, folder, cwd);
  requirePiFunctions(manager, 'SessionManager', 'appendMessage', 'appendModelChange');
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: localModel, thinkingLevel: 'off',
    scopedModels: [{ model: localModel }], sessionManager: manager, settingsManager: settings, resourceLoader: loader });
  requirePiFunctions(session, 'AgentSession', 'bindExtensions', 'dispose', 'sendCustomMessage', 'getActiveToolNames');
  requirePiFunctions(session.extensionRunner, 'ExtensionRunner', 'emit');
  // prompt and continue are replaced below, not called. Requiring them fails closed if pi renames its
  // agent entry points, because a renamed entry point would no longer be made inert.
  requirePiFunctions(session.agent, 'Agent', 'prompt', 'continue', 'beforeToolCall', 'afterToolCall');
  if (!Array.isArray(session.agent.state?.tools) || !Array.isArray(session.agent.state?.messages)) {
    throw new Error('Incompatible pi: Agent.state must provide tools and messages arrays');
  }
  // Even if an extension selects another model, this agent cannot send a provider request.
  session.agent.streamFunction = localError;
  const sendCustomMessage = session.sendCustomMessage.bind(session);
  session.sendCustomMessage = async (message, options) => {
    if (!options?.triggerTurn && options?.deliverAs !== 'nextTurn') await sendCustomMessage(message, options);
  };
  // Keep the agent entry points inert even if a future session path bypasses the input handlers.
  session.agent.prompt = async () => {};
  session.agent.continue = async () => {};
  const hostBinding: HostBinding = { session, manager, cwd };
  binding = hostBinding;
  const exiting = Promise.withResolvers<void>();
  const shutdown = () => exiting.resolve();
  const fatal = (reason: unknown) => {
    hostBinding.fatalError ??= reason instanceof Error ? reason.message : 'ACP host failed';
    console.error('Fatal ACP host error');
    shutdown();
  };
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', fatal);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  // Extensions may legitimately wait between run controls with no open sockets yet.
  const keepAlive = setInterval(() => {}, 60_000);
  try {
    await session.bindExtensions({ mode: 'print', shutdownHandler: shutdown,
      onError: error => { console.error(`Extension error (${error.extensionPath}): ${error.error}`); } });
    await exiting.promise;
  } catch (error) { fatal(error); }
  finally {
    try { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); }
    finally {
      session.dispose();
      clearInterval(keepAlive);
      process.removeListener('uncaughtException', fatal);
      process.removeListener('unhandledRejection', fatal);
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
    }
  }
  process.exit(hostBinding.fatalError === undefined ? 0 : 1);
}
void main().catch(error => { console.error(error instanceof Error ? error.message : 'ACP host failed'); process.exit(1); });
