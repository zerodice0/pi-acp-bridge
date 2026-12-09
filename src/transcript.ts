import type { AssistantMessage, JsonObject, TextContent, ToolCall } from '@earendil-works/pi-ai';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { list, object, text } from './protocol.ts';
import type { Data, Usage } from './protocol.ts';

export const PROVIDER = 'acp-agy';
export const LOCAL_MODEL = 'acp';
export function publicUsage(usage: Usage) {
  return { input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0, cacheRead: usage.cachedReadTokens ?? 0,
    cacheWrite: usage.cachedWriteTokens ?? 0, reasoning: usage.thoughtTokens ?? 0, total: usage.totalTokens ?? 0 };
}
export function assistant(model = LOCAL_MODEL, usage: Usage = {}): AssistantMessage {
  const { total, ...counts } = publicUsage(usage);
  return { role: 'assistant', content: [], timestamp: Date.now(), api: PROVIDER, provider: PROVIDER, model,
    stopReason: 'stop', usage: { ...counts, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

export function toolOutput(update: Data): string | undefined {
  const content = list(update.content).flatMap(value => {
    const block = object(value);
    const body = text(object(block.content).text) ?? text(block.text);
    if (body !== undefined) return [body];
    return block.type === 'diff' ? [text(block.newText) ?? ''] : [];
  }).join('\n');
  if (content) return content;
  if (update.rawOutput !== undefined) return text(update.rawOutput) ?? JSON.stringify(update.rawOutput);
}

export class Transcript {
  private model = LOCAL_MODEL;
  private chunks = '';
  private readonly pending = new Map<string, ToolCall>();
  private readonly manager: SessionManager;
  private readonly scrub: (value: string) => string;
  constructor(manager: SessionManager, scrub: (value: string) => string) { this.manager = manager; this.scrub = scrub; }
  setModel(model?: string): void {
    this.model = model ?? this.model;
    this.manager.appendModelChange(PROVIDER, this.model);
  }
  prompt(value: string): void {
    this.flush();
    this.manager.appendMessage({ role: 'user', content: this.scrub(value), timestamp: Date.now() });
  }
  chunk(value: string): void { this.chunks += value; }
  response(usage: Usage): void { this.flush(usage); }
  tool(update: Data): void {
    const rawId = text(update.toolCallId);
    if (!rawId) return;
    const id = this.scrub(rawId);
    if (update.sessionUpdate === 'tool_call' && !this.pending.has(id)) {
      const args = JSON.parse(this.scrub(JSON.stringify(object(update.rawInput)))) as JsonObject;
      const call: ToolCall = { type: 'toolCall', id, name: this.scrub(text(update.name) ?? text(update.title) ?? 'acp_tool'), arguments: args };
      this.pending.set(id, call);
      this.manager.appendMessage({ ...assistant(this.model), stopReason: 'toolUse', content: [...this.takeText(), call] });
    }
    if (update.status === 'completed' || update.status === 'failed') this.finishTool(id, toolOutput(update), update.status === 'failed');
  }
  close(): void {
    for (const id of this.pending.keys()) this.finishTool(id, 'ACP tool did not return a result', true);
    this.flush();
  }
  private finishTool(id: string, output: string | undefined, isError: boolean): void {
    const tool = this.pending.get(id);
    if (!tool) return;
    this.pending.delete(id);
    this.manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: tool.name, isError, timestamp: Date.now(),
      content: [{ type: 'text', text: this.scrub(output ?? '') }] });
  }
  private takeText(): TextContent[] {
    const value = this.scrub(this.chunks);
    this.chunks = '';
    return value ? [{ type: 'text', text: value }] : [];
  }
  private flush(usage?: Usage): void {
    const content = this.takeText();
    if (content.length || usage) this.manager.appendMessage({ ...assistant(this.model, usage), content });
  }
}
