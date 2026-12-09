import { constants as fsConstants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadKoffi } from './native.ts';
import { darwinBootId, darwinCwd, darwinPids, darwinProcess } from './darwin-processes.ts';

export interface Identity { pid: number; start: string; group: number }
export const supportedOS = process.platform === 'linux' || process.platform === 'darwin';
export const unsupportedOS = 'Unsupported OS: pi-acp-bridge requires Linux or macOS';
// The limits include a NUL terminator. Measure UTF-8 bytes, not JavaScript characters.
export const socketPathLimit = process.platform === 'darwin' ? 103 : 107;
export function checkSocketPath(path: string, label: string): void {
  if (path.includes('\0')) throw new Error(`${label} socket path contains NUL`);
  if (Buffer.byteLength(path) > socketPathLimit) throw new Error(`${label} socket path exceeds the Unix socket limit (${socketPathLimit} bytes)`);
}
let currentBoot: string | undefined;
function bootId(): string | undefined {
  if (process.platform === 'darwin') return currentBoot ??= darwinBootId();
  if (process.platform === 'linux') return currentBoot ??= readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
}
export const validStart = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d-]+:\d+$/i.test(value);

export function processInfo(pid: number): Identity | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff || !supportedOS) return;
  if (process.platform === 'darwin') {
    const info = darwinProcess(pid);
    if (info && !info.zombie && info.uid === process.getuid?.()) return { pid, start: `${bootId()}:${info.start}`, group: info.group };
    return;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || fields[0] === 'X') return;
    return { pid, start: `${bootId()}:${fields[19]}`, group: Number(fields[2]) };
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
function processIds(group?: number): number[] {
  if (process.platform === 'darwin') return darwinPids(group);
  if (process.platform === 'linux') return readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number);
  return [];
}
export function groupMembers(group: number, except: ReadonlySet<number> = new Set()): Identity[] {
  return processIds(group).filter(pid => !except.has(pid)).map(processInfo).filter((value): value is Identity => value?.group === group);
}
export function processesUnder(dir: string): Identity[] {
  const root = realpathSync(dir);
  return processIds().flatMap(pid => {
    try {
      const identity = processInfo(pid);
      if (!identity) return [];
      const cwd = process.platform === 'darwin' ? darwinCwd(pid) : readlinkSync(`/proc/${pid}/cwd`);
      return (cwd === root || cwd?.startsWith(root + sep)) && sameProcess(identity) ? [identity] : [];
    } catch { return []; /* The process exited or its working directory is not accessible. */ }
  });
}
export async function stopStaleGroup(agy?: Identity): Promise<void> {
  const boot = bootId();
  if (!agy || !boot || !Number.isSafeInteger(agy.group) || agy.group < 2 || agy.group > 0x7fff_ffff ||
    !validStart(agy.start) || !agy.start.startsWith(`${boot}:`)) return;
  if (agy.group === processInfo(process.pid)?.group) throw new Error('Refusing to stop the current broker process group');
  const members = groupMembers(agy.group);
  const leader = processInfo(agy.group);
  if (!leader && process.platform === 'darwin') {
    // Inspect the leader without the ownership filter used to select signal targets.
    // If libproc cannot inspect it, a successful probe or EPERM still means it can exist.
    const unfiltered = darwinProcess(agy.group);
    if (unfiltered) {
      if (!unfiltered.zombie && unfiltered.group === agy.group) return;
    } else {
      try { process.kill(agy.group, 0); return; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return; }
    }
  }
  const recorded = processInfo(agy.pid);
  if (recorded && !sameProcess(agy) && recorded.group === agy.group) return;
  // A newer group leader means this numeric group ID was reused. With no leader,
  // the original group can still exist until its last child exits.
  if (leader?.group === agy.group && (agy.pid === agy.group ? leader.start !== agy.start :
    BigInt(leader.start.split(':')[1]) > BigInt(agy.start.split(':')[1]))) return;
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

const bindFlock = () => loadKoffi().load(null).func('int flock(int fd, int operation)');
let flock: ReturnType<typeof bindFlock> | undefined;
export function checkNativeSupport(): void {
  if (!supportedOS) throw new Error(unsupportedOS);
  loadKoffi();
  try {
    flock ??= bindFlock();
    if (process.platform === 'darwin') bootId();
  } catch (cause) {
    throw new Error('Cannot initialize the native process and file-lock APIs', { cause });
  }
}
// Hold the descriptor in this process so the kernel releases the lock even on SIGKILL.
// Keep the inode in place: unlinking a held lock would let another opener lock a new inode.
export function tryFileLock(file: string, directory = false): (() => void) | undefined {
  checkNativeSupport();
  const lock = flock!;
  const koffi = loadKoffi();
  const flags = fsConstants.O_NOFOLLOW | (directory ? fsConstants.O_RDONLY | fsConstants.O_DIRECTORY : fsConstants.O_CREAT | fsConstants.O_RDWR);
  const fd = openSync(file, flags, 0o600);
  let acquired = false;
  try {
    // LOCK_EX | LOCK_NB on Linux and macOS.
    while (lock(fd, 2 | 4) !== 0) {
      const err = koffi.errno();
      if (err === koffi.os.errno.EINTR) continue;
      if (err === koffi.os.errno.EWOULDBLOCK || err === koffi.os.errno.EAGAIN) return;
      throw new Error(`Cannot acquire file lock (errno ${err})`);
    }
    acquired = true;
    return () => closeSync(fd);
  } finally { if (!acquired) closeSync(fd); }
}
export async function withFileLock<T>(file: string, action: () => T): Promise<T> {
  const deadline = performance.now() + 5_000;
  do {
    const unlock = tryFileLock(file);
    if (unlock) {
      try { return action(); }
      finally { unlock(); }
    }
    await sleep(25);
  } while (performance.now() < deadline);
  throw new Error('Could not acquire the ownership lock');
}
