import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [kind, ...args] = process.argv.slice(2);
const entries = { host: 'host.ts', broker: 'broker-main.ts', relay: 'mcp-relay.ts' };
if (!Object.hasOwn(entries, kind)) throw new Error('Unknown ACP bridge process');
const sourceRoot = new URL('./', import.meta.url).href;
let piParent;
function stripSource(source) {
  // Filter only this synchronous Node API warning, not other experimental warnings.
  const emitWarning = process.emitWarning;
  process.emitWarning = function (warning, type, ...rest) {
    if (type === 'ExperimentalWarning' && typeof warning === 'string' && warning.startsWith('stripTypeScriptTypes is an experimental feature')) return;
    return Reflect.apply(emitWarning, this, [warning, type, ...rest]);
  };
  try { return stripTypeScriptTypes(source); }
  finally { process.emitWarning = emitWarning; }
}
const peers = new Set(['@earendil-works/pi-ai', '@earendil-works/pi-agent-core', '@earendil-works/pi-coding-agent']);
registerHooks({
  resolve(specifier, context, next) {
    if (piParent && context.parentURL?.startsWith(sourceRoot) && peers.has(specifier)) {
      return next(specifier, { ...context, parentURL: piParent });
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      // Node refuses native type stripping below node_modules; provide JavaScript only for our own files.
      return { source: stripSource(readFileSync(new URL(url), 'utf8')), format: 'module', shortCircuit: true };
    }
    return next(url, context);
  },
});

try {
  if (kind === 'host') {
    if (!args.length) throw new Error('Missing pi installation directory');
    const { piHostInstallation } = await import('./pi-installation.ts');
    const dir = piHostInstallation(() => args.shift());
    piParent = pathToFileURL(join(dir, 'package.json')).href;
    const { requirePiExports } = await import('./pi-capabilities.ts');
    requirePiExports();
  }
  const entry = new URL(entries[kind], import.meta.url);
  process.argv = [process.execPath, fileURLToPath(entry), ...args];
  await import(entry.href);
} catch (error) {
  console.error(`ACP bridge ${kind} startup failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
}
