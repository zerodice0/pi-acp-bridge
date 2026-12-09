import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export interface Identity { pid: number; start: string; group: number }
const bootId = process.platform === 'linux' ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() : '';
export function processInfo(pid: number): Identity | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !bootId) return;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || fields[0] === 'X') return;
    return { pid, start: `${bootId}:${fields[19]}`, group: Number(fields[2]) };
  } catch (error) { if (!missing(error)) throw error; }
}
export function sameProcess(saved?: Identity): boolean {
  if (!saved || !Number.isSafeInteger(saved.group) || saved.group < 2) return false;
  const current = processInfo(saved.pid);
  return current !== undefined && current.start === saved.start && current.group === saved.group;
}
export function signal(pid: number, sig: NodeJS.Signals): void {
  try { process.kill(pid, sig); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
}
export function groupMembers(group: number, except: ReadonlySet<number> = new Set()): Identity[] {
  return readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number).filter(pid => !except.has(pid))
    .map(processInfo).filter((value): value is Identity => value?.group === group);
}
export async function stopStaleGroup(agy?: Identity): Promise<void> {
  if (!agy || !bootId || !Number.isSafeInteger(agy.group) || agy.group < 2 ||
    typeof agy.start !== 'string' || !agy.start.startsWith(`${bootId}:`) || !/^\d+$/.test(agy.start.split(':')[1] ?? '')) return;
  if (agy.group === processInfo(process.pid)?.group) throw new Error('Refusing to stop the current broker process group');
  const members = groupMembers(agy.group);
  const leader = processInfo(agy.group);
  const recorded = processInfo(agy.pid);
  if (recorded && !sameProcess(agy) && recorded.group === agy.group) return;
  // A newer group leader means this numeric group ID was reused. With no leader,
  // the original group can still exist until its last child exits.
  if (leader?.group === agy.group && BigInt(leader.start.split(':')[1]) > BigInt(agy.start.split(':')[1])) return;
  for (const member of members) if (sameProcess(member)) signal(member.pid, 'SIGTERM');
  for (let i = 0; i < 20 && members.some(sameProcess); i++) await sleep(25);
  // Signal the identified members, not a process group that could have been recycled.
  for (const member of members) if (sameProcess(member)) signal(member.pid, 'SIGKILL');
  for (let i = 0; i < 40 && members.some(sameProcess); i++) await sleep(25);
  if (members.some(sameProcess)) throw new Error('Previous ACP process group did not stop');
}
export function missing(error: unknown): boolean {
  return ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}
export function privateDirectory(dir: string): void {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error('Broker directory must belong to the current user');
  if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}
export function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; }
  catch (error) { if (!missing(error)) throw error; }
}
export function atomicJson(dir: string, name: string, value: unknown): void {
  const temp = join(dir, `.${name}.${randomUUID()}`);
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
  try { renameSync(temp, join(dir, name)); }
  catch (error) { try { unlinkSync(temp); } catch { /* Best-effort cleanup. */ } throw error; }
}
export function minimalEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => value !== undefined &&
    /^(PATH|HOME|LANG|LANGUAGE|LC_[A-Z_]+|TZ|USER|LOGNAME|SHELL|XDG_[A-Z_]+)$/.test(key)));
}

// The helper holds the lock until stdin closes, including when its broker dies.
export async function withFileLock<T>(file: string, action: () => T): Promise<T> {
  closeSync(openSync(file, 'a', 0o600));
  const child = spawn('flock', ['--exclusive', '--timeout', '5', '--no-fork', file, process.execPath,
    '--eval', 'process.stdin.resume(); process.stdout.write("locked\\n");'], {
    cwd: dirname(file), stdio: ['pipe', 'pipe', 'ignore'], env: minimalEnv(process.env),
  });
  child.stdin.on('error', () => { /* The helper may exit before the pipe closes. */ });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => reject(new Error('Could not acquire the ownership lock')));
      child.stdout.once('data', () => resolve());
    });
    return action();
  } finally { child.stdin.end(); }
}
