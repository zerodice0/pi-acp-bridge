import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSocketPath, socketPathLimit } from '../src/processes.ts';

export function testTemp(prefix, ...socketSuffix) {
  const path = base => join(base, `${prefix}XXXXXX`, ...socketSuffix);
  const preferred = tmpdir();
  // The default per-user TMPDIR on macOS can be too long even for a fixture broker.
  const base = Buffer.byteLength(path(preferred)) <= socketPathLimit ? preferred : '/tmp';
  checkSocketPath(path(base), 'Test fixture');
  return mkdtempSync(join(base, prefix));
}
