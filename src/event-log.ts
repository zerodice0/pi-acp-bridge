import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { list, object, text } from './protocol.ts';
import type { Data } from './protocol.ts';

const SENSITIVE = /token|secret|password|credential|authorization|cookie|(?:api|private)[_-]?key|^env$/i;
const MAX_TEXT = 2_048;
const MAX_FIELDS = 100;
const REDACTED = '[redacted]';

export class EventLog {
  readonly path: string;
  private readonly secrets = new Set<string>();
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, 'acp-events.jsonl');
  }
  protect(params: Data): void {
    this.addSecret(text(params.ownerSecret));
    for (const server of list(params.mcpServers)) {
      for (const env of list(object(server).env)) this.addSecret(text(object(env).value));
    }
  }
  private addSecret(value?: string): void { if (value) this.secrets.add(value); }
  scrubText(value: string): string {
    let source = value;
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) {
      source = source.replaceAll(secret, '\u0000');
    }
    return source.replaceAll('\u0000', REDACTED);
  }
  write(type: string, data: Data): void {
    // Usage counts are not credentials; known secrets are removed even when echoed in free text.
    const scrub = (value: unknown, depth: number, parent = ''): unknown => {
      if (typeof value === 'string') {
        const safe = this.scrubText(value);
        return safe.length > MAX_TEXT ? `${safe.slice(0, MAX_TEXT)}…` : safe;
      }
      if (value === null || typeof value !== 'object') return value;
      if (depth >= 12) return '[truncated]';
      if (Array.isArray(value)) return value.slice(0, MAX_FIELDS).map(item => scrub(item, depth + 1, parent));
      const usage = parent === 'usage' || parent === 'turn' || parent === 'total';
      return Object.fromEntries(Object.entries(value).slice(0, MAX_FIELDS).map(([key, item]) => [
        this.scrubText(key), SENSITIVE.test(key) && !(usage && typeof item === 'number') ? REDACTED : scrub(item, depth + 1, key),
      ]));
    };
    appendFileSync(this.path, `${JSON.stringify({ at: Date.now(), type, data: scrub(data, 0) })}\n`, { mode: 0o600 });
  }
}
