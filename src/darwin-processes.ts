import { loadKoffi } from './native.ts';

const PROC_PIDTBSDINFO = 3;
const PROC_PIDVNODEPATHINFO = 9;
const PROC_PGRP_ONLY = 2;
const PROC_UID_ONLY = 4;
const SZOMB = 5;

function load() {
  const lib = loadKoffi().load('/usr/lib/libSystem.B.dylib');
  return {
    info: lib.func('int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int size)'),
    list: lib.func('int proc_listpids(uint32_t type, uint32_t typeinfo, void *buffer, int size)'),
    sysctl: lib.func('int sysctlbyname(const char *name, void *oldp, size_t *oldlenp, void *newp, size_t newlen)'),
  };
}
let api: ReturnType<typeof load> | undefined;
const native = () => api ??= load();

export function darwinBootId(): string {
  const uuid = Buffer.alloc(37);
  const size = BigUint64Array.of(BigInt(uuid.length));
  if (native().sysctl('kern.bootsessionuuid', uuid, size, null, 0) !== 0) throw new Error('Cannot identify the macOS boot session');
  const value = uuid.toString('ascii', 0, 36).toLowerCase();
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(value)) throw new Error('Invalid macOS boot session UUID');
  return value;
}

export function darwinProcess(pid: number): { start: bigint; group: number; uid: number; zombie: boolean } | undefined {
  // proc_bsdinfo is the same on both 64-bit macOS architectures. ps lstart drops microseconds.
  const data = Buffer.alloc(136);
  if (native().info(pid, PROC_PIDTBSDINFO, 0, data, data.length) !== data.length) return;
  if (data.readUInt32LE(12) !== pid) return;
  const seconds = data.readBigUInt64LE(120);
  const micros = data.readBigUInt64LE(128);
  const group = data.readUInt32LE(100);
  if (seconds && micros < 1_000_000n && group) {
    return { start: seconds * 1_000_000n + micros, group, uid: data.readUInt32LE(20), zombie: data.readUInt32LE(4) === SZOMB };
  }
}

export function darwinPids(group?: number): number[] {
  const type = group === undefined ? PROC_UID_ONLY : PROC_PGRP_ONLY;
  const value = group ?? process.getuid!();
  const list = native().list;
  const koffi = loadKoffi();
  koffi.errno(0);
  const estimate = list(type, value, null, 0);
  if (estimate < 0 || (!estimate && koffi.errno())) throw new Error('Cannot enumerate macOS processes');
  let size = Math.max(estimate + 256, 1024);
  while (size <= 4 * 1024 * 1024) {
    const pids = new Int32Array(Math.ceil(size / 4));
    koffi.errno(0);
    const bytes = list(type, value, pids, pids.byteLength);
    if (bytes < 0 || bytes % 4 || (!bytes && koffi.errno())) throw new Error('Cannot enumerate macOS processes');
    if (bytes < pids.byteLength) return [...pids.subarray(0, bytes / 4)].filter(pid => pid > 0);
    size *= 2;
  }
  throw new Error('macOS process list is too large');
}

export function darwinCwd(pid: number): string | undefined {
  // proc_vnodepathinfo is two vnode_info_path records, each a 152-byte vnode_info and MAXPATHLEN bytes.
  const data = Buffer.alloc(2 * (152 + 1024));
  if (native().info(pid, PROC_PIDVNODEPATHINFO, 0, data, data.length) !== data.length) return;
  const end = data.indexOf(0, 152);
  if (end > 152 && end < 152 + 1024) return data.toString('utf8', 152, end);
}
