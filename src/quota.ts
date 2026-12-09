import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { list, object, text } from './protocol.ts';

const exec = promisify(execFile);
export const QUOTA_INTERVAL = 180_000;
export const QUOTA_FRESH = 165_000;
export interface QuotaBucket { id?: string; remaining_fraction: number; reset_time?: string }
export interface QuotaGroup { name?: string; buckets: QuotaBucket[] }
export interface QuotaSnapshot { at: number; value: { groups: QuotaGroup[] } }

export function decodeQuota(input: unknown): QuotaSnapshot['value'] {
  const payload = object(object(object(input).command).data);
  if (!Array.isArray(payload.groups)) throw new Error('No quota groups in usage response');
  return { groups: payload.groups.map(group => ({ name: text(object(group).name),
    buckets: list(object(group).buckets).flatMap(bucket => {
      const fields = object(bucket);
      const fraction = fields.remaining_fraction;
      return typeof fraction === 'number' && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ?
        [{ id: text(fields.id), remaining_fraction: fraction, reset_time: text(fields.reset_time) }] : [];
    }),
  })) };
}

export class Quota {
  snapshot?: QuotaSnapshot;
  private lastAttempt?: number;
  private inFlight?: Promise<QuotaSnapshot | undefined>;
  private timer?: NodeJS.Timeout;
  private readonly controller = new AbortController();
  private readonly query: () => Promise<QuotaSnapshot['value']>;
  private readonly interval: number;
  private readonly fresh: number;
  private readonly now: () => number;
  private readonly onSnapshot?: (snapshot: QuotaSnapshot) => void;
  constructor(query: () => Promise<QuotaSnapshot['value']>, interval = QUOTA_INTERVAL, fresh = QUOTA_FRESH, now = Date.now,
    onSnapshot?: (snapshot: QuotaSnapshot) => void) {
    this.query = query;
    this.interval = interval;
    this.fresh = fresh;
    this.now = now;
    this.onSnapshot = onSnapshot;
  }
  get signal(): AbortSignal { return this.controller.signal; }
  read(): Promise<QuotaSnapshot | undefined> {
    if (this.controller.signal.aborted) return Promise.resolve(this.snapshot);
    if (this.inFlight) return this.inFlight;
    const now = this.now();
    if ((this.snapshot && now - this.snapshot.at < this.fresh) ||
      (this.lastAttempt !== undefined && now - this.lastAttempt < this.fresh)) return Promise.resolve(this.snapshot);
    this.lastAttempt = now;
    this.inFlight = Promise.resolve().then(this.query).then(value => {
      this.snapshot = { at: this.now(), value };
      this.onSnapshot?.(this.snapshot);
      return this.snapshot;
    }).catch(() => this.snapshot).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
  setActive(active: boolean): void {
    if (active && !this.timer) this.timer = setInterval(() => { void this.read(); }, this.interval).unref();
    if (!active && this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }
  stop(): void { this.setActive(false); this.controller.abort(); }
}

export async function queryCommand(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
  const result = await exec(command, args, { cwd, env, signal, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
  return result.stdout.trim();
}
