import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const agentPath = () => join(homedir(), '.local', 'bin', 'agy');

export interface ExecutableIdentity {
  path: string;
  realpath: string;
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}

export function executableFile(path: string): { identity?: ExecutableIdentity; missing?: true } {
  // Do not claim an identity for commands resolved by PATH or a child-only cwd.
  if (!isAbsolute(path)) return {};
  try {
    const realpath = realpathSync(path);
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(realpath, { bigint: true });
    return { identity: { path, realpath, dev: String(dev), ino: String(ino), size: String(size),
      mtimeNs: String(mtimeNs), ctimeNs: String(ctimeNs) } };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { missing: true } : {};
  }
}

export function sameExecutable(current?: ExecutableIdentity, saved?: ExecutableIdentity): boolean {
  return !!current && !!saved && current.path === saved.path && current.realpath === saved.realpath &&
    current.dev === saved.dev && current.ino === saved.ino && current.size === saved.size &&
    current.mtimeNs === saved.mtimeNs && current.ctimeNs === saved.ctimeNs;
}
