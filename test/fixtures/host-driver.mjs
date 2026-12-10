import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const emit = data => appendFileSync(process.env.FIXTURE_EVENTS, JSON.stringify(data) + '\n');
const prefix = 'pi-acp-bridge:';
export default function fixture(pi) {
  const empty = { type: 'object', properties: {}, additionalProperties: false };
  const tool = (name, extra = {}) => ({ name, label: name, description: name, parameters: empty,
    execute: async () => ({ content: [{ type: 'text', text: 'original' }, { type: 'image', mimeType: 'image/png', data: 'AA==' }], details: {} }), ...extra });
  pi.registerTool(tool('example'));
  pi.registerTool(tool('hidden_fixture', { exposure: 'hidden' }));
  pi.registerTool(tool('model_only_fixture', { exposure: 'model-only' }));
  pi.registerTool(tool('nested_fixture', { reachesTools: () => 'all' }));
  pi.registerTool(tool('inactive_fixture', { defaultActive: false }));
  pi.registerTool(tool('write_fixture', {
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'], additionalProperties: false },
    outputSchema: { type: 'object', properties: { written: { type: 'boolean' } }, required: ['written'] },
    execute: async (_id, { path, content }) => {
      writeFileSync(path, content);
      return { content: [{ type: 'text', text: 'Written' }], details: {}, structuredContent: { written: true } };
    },
  }));
  pi.registerTool(tool('long_fixture', { execute: async (_id, _params, signal) => {
    emit({ kind: 'tool-running' });
    if (!signal?.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    emit({ kind: 'tool-aborted' });
    return { content: [{ type: 'text', text: 'aborted' }], details: {} };
  } }));
  pi.on('tool_result', event => event.toolName === 'example' ? { content: [{ type: 'text', text: 'hooked' }, ...event.content.slice(1)] } : undefined);
  pi.on('session_shutdown', () => emit({ kind: 'shutdown' }));
  pi.on('agent_start', () => emit({ kind: 'pi-turn' }));
  pi.on('session_start', (_event, ctx) => {
    emit({ kind: 'host', pid: process.pid, cwd: process.cwd(), ctxCwd: ctx.cwd, provider: ctx.model?.provider, env: process.env.FIXTURE_PASS,
      tools: pi.getActiveTools() });
    pi.events.on(prefix + 'run:update:v1', event => {
      emit({ kind: 'update', event });
      if (event.type === 'end') {
        const control = { version: 1, runId: event.runId, controlId: 'late', action: 'stop' };
        pi.events.emit(prefix + 'run:control:v1', control);
        emit({ kind: 'late', reply: control.reply });
        ctx.shutdown();
      }
    });
    const issue = (event, data) => {
      pi.events.emit(prefix + event + ':v1', data);
      emit({ kind: 'reply', event, reply: data.reply });
    };
    const input = createInterface({ input: process.stdin });
    input.on('line', line => {
      const request = JSON.parse(line);
      if (request.shutdown) ctx.shutdown();
      else if (request.accidentalPrompt) {
        pi.sendUserMessage('This must not start a pi turn');
        const message = { customType: 'unexpected-turn', content: 'This must not start a custom turn', display: false };
        pi.sendMessage(message, { triggerTurn: true });
        pi.sendMessage(message, { deliverAs: 'nextTurn' });
      }
      else if (request.helloProbe) {
        const { directory, bun, nodeExecutable } = request.helloProbe;
        const original = process.env.PI_PACKAGE_DIR;
        const originalExecutable = process.execPath;
        if (directory) process.env.PI_PACKAGE_DIR = directory;
        if (bun) Object.defineProperty(process.versions, 'bun', { value: 'fixture', configurable: true });
        if (nodeExecutable) process.execPath = nodeExecutable;
        try { issue('hello', { version: 1 }); }
        finally {
          if (original === undefined) delete process.env.PI_PACKAGE_DIR;
          else process.env.PI_PACKAGE_DIR = original;
          if (bun) delete process.versions.bun;
          if (nodeExecutable) process.execPath = originalExecutable;
        }
      }
      else if (request.command) pi.sendUserMessage(`/acp-bridge ${request.command}`, { expandPromptTemplates: true });
      else issue(request.event, request.data);
    });
    if (process.env.FIXTURE_REQUEST) issue('run:start', JSON.parse(readFileSync(process.env.FIXTURE_REQUEST, 'utf8')));
  });
}
