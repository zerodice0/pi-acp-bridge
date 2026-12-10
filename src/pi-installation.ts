import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

export function piHostInstallation(getDirectory: (() => string | undefined) | undefined): string {
  if (process.versions.bun !== undefined || process.versions.electron !== undefined || process.release?.name !== 'node' ||
      process.getBuiltinModule?.('node:sea')?.isSea?.()) {
    throw new Error('Unsupported pi distribution: the ACP host requires pi running under Node.js, not a standalone executable');
  }
  try {
    if (!statSync(process.execPath).isFile()) throw new Error();
    accessSync(process.execPath, constants.X_OK);
  } catch { throw new Error('The Node.js executable for this pi installation is unavailable; restart pi'); }
  if (typeof getDirectory !== 'function') throw new Error('Incompatible pi: missing @earendil-works/pi-coding-agent.getPackageDir()');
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
  const version = manifest && typeof manifest === 'object' && 'name' in manifest && manifest.name === '@earendil-works/pi-coding-agent' &&
    'version' in manifest && typeof manifest.version === 'string' ? manifest.version : '';
  const release = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(?:0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!release || release[0] !== version || release[3]?.slice(1).split('.').some(part => /^0\d+$/.test(part))) {
    throw new Error('Pi installation package.json does not identify a valid pi release; restart pi');
  }
  const [, major, minor, prerelease] = release;
  if (major !== '1' || Number(minor) < 8 || prerelease) {
    throw new Error(`Unsupported pi version ${version}: expected a stable version >=1.8.0 and <2.0.0`);
  }
  return dir;
}
