import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { ProviderChunk } from '@archon/provider-contract';
import { runProviderConformance } from '@archon/provider-contract/conformance';
import { connectProvider, type PluginIO } from '@archon/provider-contract/plugin';
import { compile, hostTarget } from '../scripts/build';
import { descriptor } from '../src/descriptor';
// The host side of the contract as Archon 0.15.0 to 0.18.0 ship it (plugin protocol 4).
import { connectProvider as connectProviderV4 } from './fixtures/archon-0.18.0/src/plugin/index';
import { collect, FAKE_AGY, ofType, onlyResult, workspace, type Workspace } from './helpers';

/**
 * The plugin as Archon runs it: the compiled executable, spoken to over its stdin and
 * stdout. The stand-in for agy is compiled too, because the executable starts agy by path.
 */
const PROMPT = 'Reply with the single word ok.';
const EXE = process.platform === 'win32' ? '.exe' : '';
/** Archon's installer gives a plugin ten seconds to answer `initialize`. */
const INSTALL_DEADLINE_MS = 10_000;

let binDir: string;
let pluginPath: string;
let fakeAgyPath: string;
let space: Workspace;

beforeAll(async () => {
  binDir = mkdtempSync(join(tmpdir(), 'archon-agy-exe-'));
  pluginPath = await compile(hostTarget(), binDir);
  fakeAgyPath = join(binDir, `fake-agy${EXE}`);
  const build = Bun.spawn(
    [process.execPath, 'build', '--compile', FAKE_AGY, '--outfile', fakeAgyPath],
    { stdout: 'ignore', stderr: 'inherit' }
  );
  if ((await build.exited) !== 0) throw new Error('could not compile the stand-in for agy');
}, 300_000);
afterAll(() => {
  rmSync(binDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
beforeEach(() => {
  space = workspace();
  useScenario('ok');
});
afterEach(() => {
  space.dispose();
});

function useScenario(scenario: string, usage = 'ok'): void {
  writeFileSync(join(space.dir, 'control.json'), JSON.stringify({ scenario, usage }));
}

/** The environment without anything that names an agy or steers the stand-in. */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(AGY_|FAKE_AGY_)/.test(key)) env[key] = value;
  }
  return env;
}

interface RunningPlugin {
  io: PluginIO;
  /** Ends the process if it is still running and returns what it wrote and how it exited. */
  finish(): Promise<{ stdout: string; stderr: string; code: number | null; killed: boolean }>;
}

function startPlugin(agyPath: string = fakeAgyPath): RunningPlugin {
  const child = spawn(pluginPath, [], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...cleanEnv(),
      AGY_BIN_PATH: agyPath,
      FAKE_AGY_CONTROL: join(space.dir, 'control.json'),
      FAKE_AGY_RECORD: space.recordPath,
    },
  });
  child.stdin.on('error', () => undefined);
  const [forHost, forTest] = (Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>).tee();
  const stdout = new Response(forTest).text();
  const stderr = new Response(Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>).text();
  const exited = new Promise<number | null>(resolve => {
    child.once('close', code => {
      resolve(code);
    });
  });
  return {
    io: { readable: forHost, writable: Writable.toWeb(child.stdin) },
    finish: async () => {
      let killed = false;
      const timer = setTimeout(() => {
        killed = true;
        child.kill();
      }, 10_000);
      const code = await exited;
      clearTimeout(timer);
      return { stdout: await stdout, stderr: await stderr, code, killed };
    },
  };
}

/** Every line the plugin wrote to stdout, which must each be one JSON-RPC message. */
function rpcLines(stdout: string): Record<string, unknown>[] {
  return stdout
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

async function withExecutable<T extends { close(): Promise<void> }, R>(
  connect: (io: PluginIO) => Promise<T>,
  use: (host: T) => Promise<R>,
  agyPath?: string
): Promise<R> {
  const plugin = startPlugin(agyPath);
  let outcome: R;
  try {
    const host = await connect(plugin.io);
    try {
      outcome = await use(host);
    } finally {
      await host.close();
    }
  } finally {
    const ended = await plugin.finish();
    // Closing the connection is all it takes for the process to end by itself.
    expect(ended.killed).toBe(false);
    expect(ended.code).toBe(0);
    // Standard output is the protocol and nothing else; nothing is said on stderr either.
    const lines = rpcLines(ended.stdout);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.jsonrpc).toBe('2.0');
    expect(ended.stderr).toBe('');
  }
  return outcome;
}

describe('the compiled plugin', () => {
  test('answers the install handshake in time, with no agy and no credentials', async () => {
    const started = performance.now();
    const found = await withExecutable(
      connectProvider,
      host => Promise.resolve(host.descriptor),
      join(binDir, 'no-agy-here')
    );
    expect(performance.now() - started).toBeLessThan(INSTALL_DEADLINE_MS / 2);
    expect(found).toEqual(descriptor);
    // Installing must not start agy.
    expect(space.invocations()).toEqual([]);
  }, 30_000);

  test('runs a turn and answers the information calls for a protocol-5 host', async () => {
    await withExecutable(connectProvider, async host => {
      const chunks = await collect(
        host.sendQuery(PROMPT, space.dir, undefined, {
          model: 'gemini-4-hydrogen',
          nodeConfig: { effort: 'low' },
          systemPrompt: 'Be terse.',
        })
      );
      expect(chunks.map(chunk => chunk.type)).toEqual([
        'session',
        'agent_message_chunk',
        'result',
        'settled',
      ]);
      expect(onlyResult(chunks).text).toBe('ok\n');
      const [call] = space.turns();
      expect(call?.argv.slice(4)).toEqual([
        '--model',
        'gemini-4-hydrogen',
        '--effort',
        'low',
        '--dangerously-skip-permissions',
      ]);
      expect(call?.stdin).toContain('Be terse.');
      expect(call?.stdin).toContain(PROMPT);

      const signal = new AbortController().signal;
      expect(await host.checkCredential({ signal, env: {} })).toEqual({
        state: 'usable',
        source: 'native',
      });
      expect((await host.diagnose({ signal })).checks.map(entry => entry.status)).toEqual([
        'ok',
        'ok',
        'ok',
        'ok',
      ]);
      const { models } = await host.listModels({ signal });
      expect(models.map(model => model.id)).toContain('gemini-4-hydrogen');
    });
  }, 60_000);

  test('serves a protocol-4 host (Archon 0.15.0 to 0.18.0) in its own protocol', async () => {
    await withExecutable(connectProviderV4, async host => {
      expect(host.descriptor.protocol).toBe(4);
      expect({ ...host.descriptor, protocol: 5 }).toEqual(descriptor);
      useScenario('structured');
      const schema = { type: 'object', properties: { capital: { type: 'string' } } };
      const chunks = (await collect(
        host.sendQuery(PROMPT, space.dir, undefined, {
          nodeConfig: { systemPrompt: 'Node prompt.', output_format: schema },
        }) as AsyncIterable<ProviderChunk>
      )) as ProviderChunk[];
      expect(onlyResult(chunks).structuredOutput).toEqual({ capital: 'Paris', confidence: 1 });
      const [call] = space.turns();
      expect(call?.stdin).toContain('Node prompt.');
      expect(call?.jsonSchema).toEqual(schema);
    });
  }, 60_000);

  test('passes the conformance suite, failures and a tool turn included', async () => {
    await withExecutable(connectProvider, async host => {
      const turn =
        (scenario: string, usage = 'ok', model?: string) =>
        async function* (): AsyncGenerator<ProviderChunk> {
          useScenario(scenario, usage);
          yield* host.sendQuery(PROMPT, space.dir, undefined, model ? { model } : {});
        };
      expect(
        await runProviderConformance({
          capabilities: host.getCapabilities(),
          turns: [
            { name: 'plain reply', run: turn('ok') },
            { name: 'structured output', run: turn('structured') },
          ],
          toolTurn: { name: 'tool turn', run: turn('tools') },
          failureCases: [
            {
              name: 'unlisted model',
              expected: 'misconfigured',
              evidence: 'is not recognized as a known model',
              run: turn('ok', 'ok', 'not-a-real-model'),
            },
            {
              name: 'used-up quota',
              expected: 'quota_exhausted',
              evidence: 'fake-agy-boom',
              run: turn('error', 'exhausted'),
            },
            {
              name: 'process died',
              expected: 'transient',
              evidence: 'fake-agy-crash',
              run: turn('crash'),
            },
            { name: 'agy error', expected: 'unknown', evidence: 'fake-agy-boom', run: turn('error') },
          ],
        })
      ).toEqual([]);
    });
  }, 180_000);

  test('a cancelled turn ends without a result, and the next turn runs', async () => {
    await withExecutable(connectProvider, async host => {
      useScenario('hang');
      const abort = new AbortController();
      const chunks: ProviderChunk[] = [];
      const started = performance.now();
      for await (const chunk of host.sendQuery(PROMPT, space.dir, undefined, {
        abortSignal: abort.signal,
      })) {
        chunks.push(chunk);
        if (chunk.type === 'tool_call') abort.abort();
      }
      expect(performance.now() - started).toBeLessThan(15_000);
      expect(ofType(chunks, 'tool_call')).toHaveLength(1);
      expect(ofType(chunks, 'result')).toEqual([]);
      expect(ofType(chunks, 'settled')).toEqual([]);

      useScenario('ok');
      expect(onlyResult(await collect(host.sendQuery(PROMPT, space.dir))).text).toBe('ok\n');
    });
  }, 60_000);
});
