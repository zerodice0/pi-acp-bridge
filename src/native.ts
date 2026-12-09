import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let runtime: typeof import('koffi').default | undefined;

// Keep pi and its extensions usable when the optional native binary was not installed.
export function loadKoffi(): NonNullable<typeof runtime> {
  try { return runtime ??= require('koffi') as NonNullable<typeof runtime>; }
  catch (cause) {
    throw new Error('Cannot load the Koffi native runtime; install bridge dependencies with optional packages enabled', { cause });
  }
}
