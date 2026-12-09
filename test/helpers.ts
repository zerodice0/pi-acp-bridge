import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BrokerClient } from '../src/broker-client.ts';
import type { BrokerEvents, ConnectOptions } from '../src/broker-client.ts';
import { groupMembers, processInfo, sameProcess, signal } from '../src/processes.ts';
import type { Identity } from '../src/processes.ts';

export const fake = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
export async function until<T>(fn: () => T | Promise<T>, description = 'condition', ms = 6_000): Promise<NonNullable<T>> {
  const deadline = performance.now() + ms;
  do {
    const result = await fn();
    if (result) return result as NonNullable<T>;
    await sleep(10);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}
export function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-'));
  const clients = new Set<BrokerClient>();
  const known = new Map<number, Identity>();
  const track = (id?: Identity) => { if (id) known.set(id.pid, id); };
  const options: ConnectOptions = { dir, command: fake, timeoutMs: 3_000 };
  const connect = async (events?: BrokerEvents, extra?: ConnectOptions) => {
    const client = await BrokerClient.connect({ ...options, ...extra }, events);
    clients.add(client);
    track((await client.status()).broker);
    return client;
  };
  const cwdProcesses = () => readdirSync('/proc').filter(file => /^\d+$/.test(file)).flatMap(pid => {
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (cwd === dir || cwd.startsWith(`${dir}/`)) return [Number(pid)];
    } catch { /* The process exited or belongs to another user. */ }
    return [];
  });
  t.after(async () => {
    try {
      try {
        const client = await connect(undefined, { start: false });
        await client.stopBroker();
      } catch { /* No current broker. */ }
      for (const client of clients) client.disconnect();
      for (const pid of cwdProcesses()) track(processInfo(pid));
      // Include descendants whose cwd is not the broker directory and children of a crashed broker.
      for (const id of [...known.values()]) {
        if (sameProcess(id) || cwdProcesses().some(pid => processInfo(pid)?.group === id.group)) {
          for (const member of groupMembers(id.group)) track(member);
        }
      }
      for (let i = 0; i < 30 && [...known.values()].some(sameProcess); i++) await sleep(20);
      for (const id of known.values()) if (sameProcess(id)) signal(id.pid, 'SIGTERM');
      for (let i = 0; i < 20 && [...known.values()].some(sameProcess); i++) await sleep(20);
      for (const id of known.values()) if (sameProcess(id)) signal(id.pid, 'SIGKILL');
      await until(() => ![...known.values()].some(sameProcess) && !cwdProcesses().length, 'all fixture processes to exit');
    } finally { rmSync(dir, { force: true, recursive: true }); }
  });
  const has = (name: string) => { try { lstatSync(join(dir, name)); return true; } catch { return false; } };
  const journal = (): Record<string, any>[] => has('fake.jsonl') ? readFileSync(join(dir, 'fake.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  return { dir, options, track, connect, journal, has };
}
