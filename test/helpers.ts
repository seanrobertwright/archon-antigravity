import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderChunk } from '@archon/provider-contract';
import { AgyProvider, type AgyProviderOptions } from '../src/provider';

/** The script that stands in for the agy executable. */
export const FAKE_AGY = join(import.meta.dir, 'fixtures', 'fake-agy.ts');
/** Runs the stand-in through the runtime the tests run on. */
export const fakeCommand = (binaryPath: string): string[] => [process.execPath, binaryPath];

export function fakeProvider(options: AgyProviderOptions = {}): AgyProvider {
  return new AgyProvider({ command: fakeCommand, catalogTtlMs: 0, ...options });
}

export function fakeEnv(
  scenario: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  return { AGY_BIN_PATH: FAKE_AGY, FAKE_AGY_SCENARIO: scenario, FAKE_AGY_USAGE: 'ok', ...extra };
}

export async function collect(stream: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const chunks: ProviderChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

export type Chunk<T extends ProviderChunk['type']> = Extract<ProviderChunk, { type: T }>;

export function ofType<T extends ProviderChunk['type']>(
  chunks: readonly ProviderChunk[],
  type: T
): Chunk<T>[] {
  return chunks.filter((chunk): chunk is Chunk<T> => chunk.type === type);
}

export function onlyResult(chunks: readonly ProviderChunk[]): Chunk<'result'> {
  const results = ofType(chunks, 'result');
  if (results.length !== 1 || results[0] === undefined) {
    throw new Error(`expected one result, got ${String(results.length)}`);
  }
  return results[0];
}

export interface Invocation {
  argv: string[];
  stdin: string;
  cwd: string;
  jsonSchema?: unknown;
  settings?: unknown;
  marker?: string;
}

export interface Workspace {
  dir: string;
  recordPath: string;
  invocations(): Invocation[];
  /** The invocations that ran a turn, as opposed to `models` or `usage`. */
  turns(): Invocation[];
  dispose(): void;
}

/** A temp folder for one test, with the record file the stand-in appends to. */
export function workspace(): Workspace {
  // The real path: macOS keeps its temp folder behind a symlink, and a process started in
  // the folder reports where it really is.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archon-agy-test-')));
  const recordPath = join(dir, 'record.jsonl');
  const invocations = (): Invocation[] => {
    let text: string;
    try {
      text = readFileSync(recordPath, 'utf8');
    } catch {
      return [];
    }
    return text
      .split('\n')
      .filter(line => line !== '')
      .map(line => JSON.parse(line) as Invocation);
  };
  return {
    dir,
    recordPath,
    invocations,
    turns: () => invocations().filter(call => call.argv.includes('--input-format')),
    dispose: () => {
      // Windows keeps a folder busy for a moment after a process that ran in it has gone.
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

export function flagValue(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}
