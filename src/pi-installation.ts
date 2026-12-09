import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

export function piHostInstallation(getDirectory: () => string | undefined): string {
  if (process.versions.bun !== undefined || process.versions.electron !== undefined || process.release?.name !== 'node' ||
      process.getBuiltinModule?.('node:sea')?.isSea?.()) {
    throw new Error('Unsupported pi distribution: the ACP host requires pi running under Node.js, not a standalone executable');
  }
  try {
    if (!statSync(process.execPath).isFile()) throw new Error();
    accessSync(process.execPath, constants.X_OK);
  } catch { throw new Error('The Node.js executable for this pi installation is unavailable; restart pi'); }
  let dir: string;
  let manifest: unknown;
  try {
    const candidate = getDirectory();
    if (!candidate) throw new Error();
    dir = realpathSync(candidate);
    const file = join(dir, 'package.json');
    if (!statSync(file).isFile()) throw new Error();
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch { throw new Error('Pi installation directory or package.json is unavailable or unreadable; restart pi'); }
  if (!manifest || typeof manifest !== 'object' || !('name' in manifest) || manifest.name !== '@earendil-works/pi-coding-agent' ||
      !('version' in manifest) || typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(manifest.version)) {
    throw new Error('Pi installation package.json does not identify a valid pi release; restart pi');
  }
  if (!/^1\.8\.\d+$/.test(manifest.version)) throw new Error(`Unsupported pi version ${manifest.version}: expected 1.8.x`);
  return dir;
}
