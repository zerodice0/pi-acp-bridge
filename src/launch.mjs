import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [kind, ...args] = process.argv.slice(2);
const entries = { host: 'host.ts', broker: 'broker-main.ts', relay: 'mcp-relay.ts' };
if (!Object.hasOwn(entries, kind)) throw new Error('Unknown ACP bridge process');
const sourceRoot = new URL('./', import.meta.url).href;
let piParent;
if (kind === 'host') {
  if (!args.length) throw new Error('Missing pi installation directory');
  piParent = pathToFileURL(join(realpathSync(args.shift()), 'package.json')).href;
  const { version } = JSON.parse(readFileSync(new URL(piParent), 'utf8'));
  if (typeof version !== 'string' || !/^1\.8\.\d+$/.test(version)) {
    throw new Error(`Unsupported pi version ${version}: expected 1.8.x`);
  }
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
      return { source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8')), format: 'module', shortCircuit: true };
    }
    return next(url, context);
  },
});

const entry = new URL(entries[kind], import.meta.url);
process.argv = [process.execPath, fileURLToPath(entry), ...args];
await import(entry.href);
