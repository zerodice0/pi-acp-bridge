import { createHash, timingSafeEqual } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicJson, privateDirectory, readJson, withFileLock } from './processes.ts';

const SCHEMA_VERSION = 1;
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
  constructor(dir: string) { this.root = ownerRoot(dir); }

  async initialize(): Promise<void> {
    privateDirectory(this.root);
    await this.lock(() => {
      const legacy = readJson<Partial<OwnerFile>>(join(this.root, 'owners.json'));
      if (legacy && typeof legacy.schemaVersion === 'number') { this.read(); return; }
      const owners = new Map<string, Owner>();
      const now = Date.now();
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

  authorizes(id: string, secret: string): boolean { return ownsSecret(this.read().get(id)?.hash, secret); }

  transaction<T>(action: (owners: Map<string, Owner>, save: () => void) => T): Promise<T> {
    return this.lock(() => {
      const owners = this.read();
      return action(owners, () => this.write(owners));
    });
  }

  prune(maxAgeMs: number, now = Date.now()): Promise<number> {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new RangeError('Invalid ownership retention period');
    return this.transaction((owners, save) => {
      const size = owners.size;
      for (const [id, owner] of owners) if (now - owner.lastUsedAt > maxAgeMs) owners.delete(id);
      if (owners.size !== size) save();
      return size - owners.size;
    });
  }

  private lock<T>(action: () => T): Promise<T> { return withFileLock(join(this.root, 'owners.lock'), action); }
  private read(): Map<string, Owner> {
    const file = readJson<OwnerFile>(join(this.root, 'owners.json'));
    if (file?.schemaVersion !== SCHEMA_VERSION || !file.entries || typeof file.entries !== 'object' || Array.isArray(file.entries)) {
      throw new Error('Unsupported ownership file schema');
    }
    const entries = Object.entries(file.entries);
    for (const [, owner] of entries) {
      if (!owner || !validHash(owner.hash) || typeof owner.runId !== 'string' ||
        !Number.isFinite(owner.createdAt) || !Number.isFinite(owner.lastUsedAt)) throw new Error('Invalid ownership entry');
    }
    return new Map(entries);
  }
  private write(owners: Map<string, Owner>): void {
    atomicJson(this.root, 'owners.json', { schemaVersion: SCHEMA_VERSION, entries: Object.fromEntries(owners) } satisfies OwnerFile);
  }
}
