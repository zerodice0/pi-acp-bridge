import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [release, ...extra] = process.argv.slice(2);
if (!release || extra.length) throw new Error('Usage: npm run test:compat -- /path/to/pi/release');
const installed = join(realpathSync(resolve(release)), 'node_modules');
const root = fileURLToPath(new URL('..', import.meta.url));
const dependencies = join(root, 'node_modules');
const peers = ['pi-agent-core', 'pi-ai', 'pi-coding-agent'].map(name => `@earendil-works/${name}`);
const pi = join(installed, '.bin', 'pi');
const { version } = JSON.parse(readFileSync(join(installed, peers[2], 'package.json'), 'utf8'));
const scratch = mkdtempSync(join(tmpdir(), 'pab-pi-'));
try {
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json', 'scripts', 'src', 'test']) {
    cpSync(join(root, name), join(scratch, name), { recursive: true });
  }
  const modules = join(scratch, 'node_modules');
  mkdirSync(join(modules, '@earendil-works'), { recursive: true });
  for (const name of peers) symlinkSync(realpathSync(join(installed, name)), join(modules, name), 'dir');
  for (const name of ['koffi', '@types']) symlinkSync(realpathSync(join(dependencies, name)), join(modules, name), 'dir');
  for (const [description, ...args] of [
    ['typecheck', join(dependencies, 'typescript', 'lib', 'tsc.js'), '-p', 'tsconfig.json'],
    ['test', 'scripts/test.mjs'],
    ['test:installed', 'scripts/test-installed.mjs', pi],
  ]) {
    console.log(`pi ${version}: ${description}`);
    const { status, error } = spawnSync(process.execPath, args, { cwd: scratch, stdio: 'inherit' });
    if (error) throw error;
    if (status !== 0) { process.exitCode = status ?? 1; break; }
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
