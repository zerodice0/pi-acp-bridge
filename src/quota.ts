import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { list, object, text } from './protocol.ts';

const exec = promisify(execFile);
export const QUOTA_INTERVAL = 180_000;
export const QUOTA_FRESH = 165_000;
export interface QuotaBucket { id?: string; remaining_fraction: number; reset_time?: string }
export interface QuotaGroup { name?: string; buckets: QuotaBucket[] }
export interface QuotaSnapshot { at: number; value: { groups: QuotaGroup[] } }
export interface QuotaFailure { message: string; at: number }
export interface PublicQuota {
  fetchedAt: number;
  groups: { id: string; label: string; remainingFraction: number; resetAt?: number }[];
  error?: string;
  errorAt?: number;
}

export function publicQuota(snapshot?: QuotaSnapshot, failure?: QuotaFailure): PublicQuota | undefined {
  if (!snapshot) return;
  const unnamed = new Map<string, number>();
  const groups = snapshot.value.groups.flatMap(group => {
    const label = group.name || 'agy';
    return group.buckets.map(bucket => {
      let id = bucket.id;
      if (!id) {
        const ordinal = (unnamed.get(label) ?? 0) + 1;
        unnamed.set(label, ordinal);
        id = `group:${label}:${ordinal}`;
      }
      const resetAt = bucket.reset_time === undefined ? NaN : Date.parse(bucket.reset_time);
      return { id, label, remainingFraction: bucket.remaining_fraction, ...(Number.isFinite(resetAt) ? { resetAt } : {}) };
    });
  });
  return { fetchedAt: snapshot.at, groups, ...(failure ? { error: failure.message, errorAt: failure.at } : {}) };
}

class MissingQuotaGroups extends Error {}

function quotaError(error: unknown): string {
  // execFile errors can embed the command path and stderr. Only publish fixed messages.
  if (error instanceof SyntaxError) return 'agy usage returned invalid JSON';
  if (error instanceof MissingQuotaGroups) return 'No quota groups in agy usage response';
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'agy executable not found';
  return 'agy usage failed';
}

export function decodeQuota(input: unknown): QuotaSnapshot['value'] {
  const payload = object(object(object(input).command).data);
  if (!Array.isArray(payload.groups)) throw new MissingQuotaGroups('No quota groups in usage response');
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
  failure?: QuotaFailure;
  private lastAttempt?: number;
  private inFlight?: Promise<QuotaSnapshot | undefined>;
  private timer?: NodeJS.Timeout;
  private readonly controller = new AbortController();
  private readonly query: () => Promise<QuotaSnapshot['value']>;
  private readonly interval: number;
  private readonly fresh: number;
  private readonly now: () => number;
  private readonly onChange?: () => void;
  constructor(query: () => Promise<QuotaSnapshot['value']>, interval = QUOTA_INTERVAL, fresh = QUOTA_FRESH, now = Date.now,
    onChange?: () => void) {
    this.query = query;
    this.interval = interval;
    this.fresh = fresh;
    this.now = now;
    this.onChange = onChange;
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
      this.failure = undefined;
      this.onChange?.();
      return this.snapshot;
    }, error => {
      if (!this.signal.aborted) {
        this.failure = { message: quotaError(error), at: this.now() };
        this.onChange?.();
      }
      return this.snapshot;
    }).finally(() => { this.inFlight = undefined; });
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
