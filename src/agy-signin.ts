import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { object, RpcError } from './protocol.ts';

export type AgySignIn = { status: 'required' | 'signed-in'; at: number };

export function readAgySignIn(value: unknown): AgySignIn | undefined {
  const { status, at } = object(value);
  if ((status === 'required' || status === 'signed-in') && typeof at === 'number' && Number.isFinite(at) && at > 0) {
    return { status, at };
  }
}

export function isAgySignInError(error: unknown): boolean {
  // agy also uses the generic server-error code, so the code alone is not evidence.
  return error instanceof RpcError && error.code === -32000 && /^authentication required[.!]?$/i.test(error.message.trim());
}

export function agyNeedsSignIn(observation?: AgySignIn, platform = process.platform): boolean {
  if (platform !== 'linux') return platform === 'darwin' && observation?.status === 'required';
  try {
    const token = statSync(join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
    return token.isFile() && observation?.status === 'required' && token.mtimeMs <= observation.at;
  } catch (error) {
    // A missing token is evidence only if an ACP session has not succeeded since.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' && observation?.status !== 'signed-in';
  }
}
