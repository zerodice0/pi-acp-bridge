import { createHash, timingSafeEqual } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicJson, privateDirectory, readJson, withFileLock } from './processes.ts';

const SCHEMA_VERSION = 1;
export const OWNER_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const validHash = (hash: unknown): hash is string => typeof hash === 'string' && /^[a-f\d]{64}$/.test(hash);
export interface Owner { hash: string; runId: string; createdAt: number; lastUsedAt: number }
interface OwnerFile { schemaVersion: typeof SCHEMA_VERSION; entries: Record<string, Owner> }
export const isVersionDirectory = (dir: string) => /^broker-v[1-9]\d*$/.test(basename(dir));
export const ownerRoot = (dir: string) => isVersionDirectory(dir) ? dirname(dir) : dir;
export const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');
export const ownsSecret = (hash: string | undefined, secret: string) =>
  validHash(hash) && timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(hashSecret(secret), 'hex'));

export class OwnerStore {
  private readonly root: string;
  private readonly report: (code: string) => void;
  private readonly reported = new Set<string>();
  private readonly now: () => number;
  constructor(dir: string, report: (code: string) => void = () => {}, now: () => number = Date.now) {
    this.root = ownerRoot(dir);
    this.report = report;
    this.now = now;
  }
  private warn(code: string): void {
    if (this.reported.has(code)) return;
    this.reported.add(code);
    this.report(code);
  }

  async initialize(): Promise<void> {
    privateDirectory(this.root);
    await this.lock(() => {
      const legacy = this.readFile();
      if (legacy === null || (legacy && Object.hasOwn(legacy, 'schemaVersion'))) {
        const owners = this.read(legacy);
        if (owners && this.expire(owners, OWNER_RETENTION_MS)) this.write(owners);
        return;
      }
      const owners = new Map<string, Owner>();
      const now = this.now();
      const dirs = [this.root, ...readdirSync(this.root).filter(isVersionDirectory).map(name => join(this.root, name))];
      for (const dir of dirs) {
        const state = readJson<{ owners?: Record<string, string>; sessions?: { sessionId: string; runId: string }[] }>(join(dir, 'broker.json'));
        const file = readJson<Record<string, string>>(join(dir, 'owners.json'));
        for (const [id, hash] of Object.entries({ ...state?.owners, ...file })) {
          if (validHash(hash) && !owners.has(id)) owners.set(id, { hash,
            runId: state?.sessions?.find(session => session.sessionId === id)?.runId ?? '', createdAt: now, lastUsedAt: now });
        }
      }
      this.write(owners);
    });
  }

  authorizes(id: string, secret: string): boolean {
    const owner = this.read()?.get(id);
    return !!owner && this.now() - owner.lastUsedAt < OWNER_RETENTION_MS && ownsSecret(owner.hash, secret);
  }

  transaction<T>(action: (owners: Map<string, Owner>, save: () => void) => T): Promise<T> {
    return this.lock(() => {
      const owners = this.read();
      if (!owners) return action(new Map(), () => {});
      this.expire(owners, OWNER_RETENTION_MS);
      return action(owners, () => this.write(owners));
    });
  }

  prune(maxAgeMs: number, now = this.now()): Promise<number> {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new RangeError('Invalid ownership retention period');
    return this.lock(() => {
      const owners = this.read();
      if (!owners) return 0;
      const removed = this.expire(owners, maxAgeMs, now);
      if (removed) this.write(owners);
      return removed;
    });
  }

  private expire(owners: Map<string, Owner>, maxAgeMs: number, now = this.now()): number {
    const size = owners.size;
    for (const [id, owner] of owners) if (now - owner.lastUsedAt >= maxAgeMs) owners.delete(id);
    return size - owners.size;
  }
  private lock<T>(action: () => T): Promise<T> { return withFileLock(join(this.root, 'owners.lock'), action); }
  // An unreadable or newer shared file must never be replaced by this broker.
  private readFile(): Partial<OwnerFile> | null | undefined {
    try {
      const file = readJson<Partial<OwnerFile>>(join(this.root, 'owners.json'));
      if (file === undefined || (file && typeof file === 'object' && !Array.isArray(file))) return file;
      this.warn('OWNERS_SCHEMA');
    } catch { this.warn('OWNERS_READ'); }
    return null;
  }
  private read(file = this.readFile()): Map<string, Owner> | undefined {
    if (file === null) return;
    if (file?.schemaVersion !== SCHEMA_VERSION || !file.entries || typeof file.entries !== 'object' || Array.isArray(file.entries)) {
      this.warn('OWNERS_SCHEMA');
      return;
    }
    const owners = new Map<string, Owner>();
    for (const [id, owner] of Object.entries(file.entries)) {
      if (!id || !owner || !validHash(owner.hash) || typeof owner.runId !== 'string' ||
        !Number.isFinite(owner.createdAt) || !Number.isFinite(owner.lastUsedAt)) {
        this.warn('OWNERS_ENTRY');
      } else owners.set(id, owner);
    }
    return owners;
  }
  private write(owners: Map<string, Owner>): void {
    atomicJson(this.root, 'owners.json', { schemaVersion: SCHEMA_VERSION, entries: Object.fromEntries(owners) } satisfies OwnerFile);
  }
}
