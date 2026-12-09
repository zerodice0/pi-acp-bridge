import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  if (!agy || !sameProcess(agy)) return;
  if (agy.group === processInfo(process.pid)?.group) throw new Error('Refusing to stop the current broker process group');
  const members = groupMembers(agy.group);
  if (!sameProcess(agy)) return;
  signal(-agy.group, 'SIGTERM');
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
  renameSync(temp, join(dir, name));
}
export function minimalEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => value !== undefined &&
    /^(PATH|HOME|LANG|LANGUAGE|LC_[A-Z_]+|TZ|USER|LOGNAME|SHELL|XDG_[A-Z_]+)$/.test(key)));
}
