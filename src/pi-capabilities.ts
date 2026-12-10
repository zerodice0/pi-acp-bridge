import * as agentCore from '@earendil-works/pi-agent-core';
import * as ai from '@earendil-works/pi-ai';
import * as codingAgent from '@earendil-works/pi-coding-agent';

export function requirePiFunctions(owner: unknown, scope: string, ...names: string[]): void {
  const members = owner as Record<string, unknown> | null | undefined;
  for (const name of names) {
    if (typeof members?.[name] !== 'function') throw new Error(`Incompatible pi: missing ${scope}.${name}()`);
  }
}

// Inspect the modules already loaded by pi in hello, then the selected installation's
// modules again in the launcher before importing the host or loading its extensions.
export function requirePiExports(): void {
  requirePiFunctions(codingAgent, '@earendil-works/pi-coding-agent', 'getPackageDir', 'getAgentDir',
    'createAgentSession', 'DefaultResourceLoader', 'ModelRuntime', 'SessionManager', 'SettingsManager');
  requirePiFunctions(codingAgent.ModelRuntime, 'ModelRuntime', 'create');
  requirePiFunctions(codingAgent.SessionManager, 'SessionManager', 'open');
  requirePiFunctions(codingAgent.SettingsManager, 'SettingsManager', 'inMemory');
  requirePiFunctions(ai, '@earendil-works/pi-ai', 'createAssistantMessageEventStream', 'InMemoryCredentialStore');
  requirePiFunctions(agentCore, '@earendil-works/pi-agent-core', 'runToolCall');
}
