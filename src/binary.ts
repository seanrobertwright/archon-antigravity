import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ClassifiedProviderError } from './failure';

export const AGY_BINARY_ENV = 'AGY_BIN_PATH';
const BINARY_NAME = process.platform === 'win32' ? 'agy.exe' : 'agy';

export interface ResolvedBinary {
  path: string;
  source: 'env' | 'config' | 'path' | 'default-install';
}

function pathKind(path: string): 'file' | 'directory' | 'missing' {
  try {
    const stat = statSync(path);
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'missing';
  } catch {
    return 'missing';
  }
}

/** Where Antigravity's installer puts the CLI when it is not on PATH. */
function defaultInstallPath(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'agy', 'bin', BINARY_NAME);
  }
  return join(env.HOME ?? homedir(), '.local', 'bin', BINARY_NAME);
}

/** An explicit pin: a file, or a directory holding the executable. A bad pin never falls back. */
function resolvePin(rawPath: string, sourceLabel: string): string {
  const kind = pathKind(rawPath);
  if (kind === 'file') return rawPath;
  if (kind === 'directory') {
    const contained = join(rawPath, BINARY_NAME);
    if (pathKind(contained) === 'file') return contained;
    throw new ClassifiedProviderError(
      'misconfigured',
      'agy_binary_not_found',
      `${sourceLabel} is set to "${rawPath}", which is a directory that does not contain ${BINARY_NAME}. Point it at the agy executable itself.`
    );
  }
  throw new ClassifiedProviderError(
    'misconfigured',
    'agy_binary_not_found',
    `${sourceLabel} is set to "${rawPath}" but that file does not exist. Point it at the agy executable.`
  );
}

/**
 * Finds the official `agy` executable: `AGY_BIN_PATH`, then `assistants.agy.agyBinaryPath`,
 * then PATH, then the installer's default location. The provider only ever starts this
 * binary; it never reads agy's credential or settings files.
 */
export function resolveAgyBinary(
  configPath: string | undefined,
  env: NodeJS.ProcessEnv
): ResolvedBinary {
  const envPath = env[AGY_BINARY_ENV]?.trim();
  if (envPath) return { path: resolvePin(envPath, AGY_BINARY_ENV), source: 'env' };
  if (configPath) {
    return { path: resolvePin(configPath, 'assistants.agy.agyBinaryPath'), source: 'config' };
  }
  const onPath = Bun.which('agy', { PATH: env.PATH ?? env.Path ?? '' });
  if (onPath) return { path: onPath, source: 'path' };
  const installed = defaultInstallPath(env);
  if (pathKind(installed) === 'file') return { path: installed, source: 'default-install' };
  throw new ClassifiedProviderError(
    'misconfigured',
    'agy_binary_not_found',
    `The Antigravity CLI (agy) was not found on PATH or at ${installed}. Install it and run "agy" once to sign in, or set ${AGY_BINARY_ENV} or assistants.agy.agyBinaryPath.`
  );
}
