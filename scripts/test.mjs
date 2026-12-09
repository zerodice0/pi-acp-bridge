import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { groupMembers, processInfo, processesUnder, sameProcess, signal } from '../src/processes.ts';

import { testTemp } from './test-temp.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const tests = args.some(arg => arg.endsWith('.test.ts')) ? [] :
  readdirSync(new URL('../test/', import.meta.url)).filter(name => name.endsWith('.test.ts')).sort()
    .map(name => `test/${name}`);
const scratch = testTemp('pab-', 'acp-XXXXXX', 'home', '.cache', 'pi-acp-bridge', 'broker-v1', 'broker.sock');
const home = join(scratch, 'home');
mkdirSync(home, { mode: 0o700 });
const worker = spawn(process.execPath, ['--test', ...args, ...tests], {
  cwd: root, env: { ...process.env, HOME: home, TMPDIR: scratch }, stdio: 'inherit',
});
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { worker.kill(sig); });

function fixtures() {
  const found = new Map(processesUnder(scratch).map(identity => [identity.pid, identity]));
  // Detached brokers and stale-agent fixtures have private process groups.
  const ownGroup = processInfo(process.pid)?.group;
  for (const { group } of [...found.values()]) {
    if (group === ownGroup) continue;
    for (const member of groupMembers(group)) found.set(member.pid, member);
  }
  return [...found.values()];
}

try {
  process.exitCode = await new Promise(resolve => {
    worker.once('error', () => resolve(1));
    worker.once('close', code => resolve(code ?? 1));
  });
} finally {
  const remaining = fixtures();
  if (remaining.length) {
    for (const proc of remaining) if (sameProcess(proc)) signal(proc.pid, 'SIGTERM');
    for (let i = 0; i < 25 && remaining.some(sameProcess); i++) await sleep(20);
    for (const proc of fixtures()) if (sameProcess(proc)) signal(proc.pid, 'SIGKILL');
    for (let i = 0; i < 25 && fixtures().length; i++) await sleep(20);
    if (fixtures().length) {
      console.error('Test fixture processes did not exit');
      process.exitCode = 1;
    }
  }
  rmSync(scratch, { force: true, recursive: true });
}
