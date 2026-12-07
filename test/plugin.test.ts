import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderChunk } from '@archon/provider-contract';
import { runProviderConformance } from '@archon/provider-contract/conformance';
import {
  connectProvider,
  PROVIDER_PLUGIN_PROTOCOL,
  streamPair,
  type PluginIO,
} from '@archon/provider-contract/plugin';
import { z } from 'zod';
import manifest from '../archon-plugin.json';
import packageJson from '../package.json';
import { descriptor } from '../src/descriptor';
import { serveAgyProvider } from '../src/main';
import { bridgeProtocol } from '../src/protocol-bridge';
// The host side of the contract as Archon 0.18.0 ships it (plugin protocol 4).
import { connectProvider as connectProviderV4 } from './fixtures/archon-0.18.0/src/plugin/index';
import { PROVIDER_PLUGIN_PROTOCOL as PROTOCOL_V4 } from './fixtures/archon-0.18.0/src/plugin/wire';
import { collect, fakeCommand, fakeEnv, ofType, onlyResult, workspace, type Workspace } from './helpers';

const PROMPT = 'Reply with the single word ok.';
const KEYS = [
  'AGY_BIN_PATH',
  'FAKE_AGY_SCENARIO',
  'FAKE_AGY_USAGE',
  'FAKE_AGY_RECORD',
  'FAKE_AGY_CONTROL',
];
const saved = new Map(KEYS.map(key => [key, process.env[key]]));
let space: Workspace;

/**
 * A plugin serves every turn with the environment it started in, so the stand-in is named
 * there once, and each turn's scenario is written to the control file it reads.
 */
function useScenario(scenario: string, usage = 'ok'): void {
  writeFileSync(join(space.dir, 'control.json'), JSON.stringify({ scenario, usage }));
}

beforeEach(() => {
  space = workspace();
  Object.assign(
    process.env,
    fakeEnv('ok', {
      FAKE_AGY_RECORD: space.recordPath,
      FAKE_AGY_CONTROL: join(space.dir, 'control.json'),
    })
  );
  useScenario('ok');
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  space.dispose();
});

type Connect<T> = (io: PluginIO) => Promise<T>;

/** Serves the plugin over an in-memory pair of streams and hands the host side to `use`. */
async function withPlugin<T extends { close(): Promise<void> }, R>(
  connect: Connect<T>,
  use: (host: T) => Promise<R>
): Promise<R> {
  const pair = streamPair();
  const serving = serveAgyProvider(pair.provider, { command: fakeCommand, catalogTtlMs: 0 });
  const host = await connect(pair.host);
  try {
    return await use(host);
  } finally {
    await host.close();
    await serving;
  }
}

describe('descriptor', () => {
  test('names the provider, its protocol and no credentials', () => {
    expect(PROVIDER_PLUGIN_PROTOCOL).toBe(5);
    expect(descriptor.protocol).toBe(5);
    expect(descriptor.id).toBe('agy');
    expect(descriptor.credentials).toEqual({ kind: 'static', specs: [] });
    expect(descriptor.config?.stripUnknownKeys).toBe(true);
  });

  test('the manifest is one Archon installs for this descriptor', () => {
    // The rules of Archon's manifest schema, and the installer's check of the executable name.
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.kind).toBe('provider');
    expect(manifest.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(manifest.description.length).toBeGreaterThan(0);
    expect(manifest.executable).toBe(`archon-provider-${descriptor.id}`);
    expect(manifest.compatibility.archon).toMatch(/^>=\d+\.\d+\.\d+$/);
    expect(Object.keys(manifest).sort()).toEqual([
      'compatibility',
      'description',
      'executable',
      'kind',
      'name',
      'schemaVersion',
    ]);
    expect(descriptor.version).toBe(packageJson.version);
  });

  test('its config schemas are JSON Schema a host can turn back into a validator', () => {
    for (const schema of [descriptor.config?.install, descriptor.config?.run]) {
      const validator = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
      expect(
        validator.safeParse({
          model: 'gemini-4-neon',
          effort: 'high',
          permissionMode: 'auto',
          additionalDirectories: ['/srv/a'],
          settings: { permissions: { allow: ['command(git status)'] } },
        }).success
      ).toBe(true);
      expect(validator.safeParse({ permissionMode: 'yolo' }).success).toBe(false);
      expect(validator.safeParse({ effort: 'ultra' }).success).toBe(false);
      expect(validator.safeParse({ unknownKey: true }).success).toBe(false);
    }
    // No recursive references: a host walks these schemas key by key.
    expect(JSON.stringify(descriptor.config)).not.toContain('$ref');
  });

  test('the snapshot schema marks machine-local settings write-only', () => {
    const properties = (descriptor.config?.snapshot as { properties: Record<string, object> })
      .properties;
    expect(properties.agyBinaryPath).toMatchObject({ writeOnly: true });
    expect(properties.settings).toMatchObject({ writeOnly: true });
    expect(properties.model).not.toHaveProperty('writeOnly');
  });
});

describe('a host on protocol 5', () => {
  test('handshakes, runs a turn and reads the provider information', async () => {
    await withPlugin(connectProvider, async host => {
      expect(host.descriptor).toEqual(descriptor);
      const chunks = await collect(
        host.sendQuery(PROMPT, space.dir, undefined, {
          model: 'gemini-4-neon',
          nodeConfig: { effort: 'max' },
          systemPrompt: 'Be terse.',
          assistantConfig: { permissionMode: 'auto' },
        })
      );
      expect(chunks.map(chunk => chunk.type)).toEqual([
        'warning',
        'session',
        'agent_message_chunk',
        'result',
        'settled',
      ]);
      expect(onlyResult(chunks).text).toBe('ok\n');
      const [call] = space.turns();
      expect(call?.argv).toEqual([
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--model',
        'gemini-4-neon',
        '--effort',
        'xhigh',
        '--mode',
        'auto',
      ]);
      expect(call?.stdin).toContain('Be terse.');

      const signal = new AbortController().signal;
      expect(await host.checkCredential({ signal, env: {} })).toEqual({
        state: 'usable',
        source: 'native',
      });
      const { checks } = await host.diagnose({ signal });
      expect(checks.map(entry => entry.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
      const { models } = await host.listModels({ signal });
      expect(models.map(model => model.id)).toContain('gemini-4-hydrogen');
    });
  });

  test('conforms over the wire, failures and a tool turn included', async () => {
    await withPlugin(connectProvider, async host => {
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
  }, 120_000);

  test('a cancelled turn ends without a result and the plugin serves the next one', async () => {
    await withPlugin(connectProvider, async host => {
      useScenario('hang');
      const abort = new AbortController();
      const chunks: ProviderChunk[] = [];
      for await (const chunk of host.sendQuery(PROMPT, space.dir, undefined, {
        abortSignal: abort.signal,
      })) {
        chunks.push(chunk);
        if (chunk.type === 'tool_call') abort.abort();
      }
      expect(ofType(chunks, 'result')).toEqual([]);
      expect(ofType(chunks, 'settled')).toEqual([]);

      useScenario('ok');
      expect(onlyResult(await collect(host.sendQuery(PROMPT, space.dir))).text).toBe('ok\n');
    });
  }, 30_000);
});

describe('a host on protocol 4 (Archon 0.18.0)', () => {
  test('is the released contract, on another protocol than the plugin is built on', () => {
    expect(PROTOCOL_V4).toBe(4);
  });

  test('gets a protocol-4 descriptor and runs a turn its own way', async () => {
    await withPlugin(connectProviderV4, async host => {
      expect(host.descriptor.protocol).toBe(4);
      expect({ ...host.descriptor, protocol: 5 }).toEqual(descriptor);

      useScenario('structured');
      const schema = { type: 'object', properties: { capital: { type: 'string' } } };
      // Archon 0.18.0 sends a node's system prompt and output schema inside nodeConfig.
      const chunks = (await collect(
        host.sendQuery(PROMPT, space.dir, undefined, {
          model: 'gemini-4-hydrogen',
          nodeConfig: { effort: 'low', systemPrompt: 'Node prompt.', output_format: schema },
        }) as AsyncIterable<ProviderChunk>
      )) as ProviderChunk[];
      expect(chunks.map(chunk => chunk.type)).toEqual([
        'session',
        'agent_message_chunk',
        'result',
        'settled',
      ]);
      expect(onlyResult(chunks).structuredOutput).toEqual({ capital: 'Paris', confidence: 1 });
      const [call] = space.turns();
      expect(call?.stdin).toContain('Node prompt.');
      expect(call?.jsonSchema).toEqual(schema);
      expect(call?.argv.slice(4, 8)).toEqual(['--model', 'gemini-4-hydrogen', '--effort', 'low']);

      const signal = new AbortController().signal;
      expect(await host.checkCredential({ signal, env: {} })).toEqual({
        state: 'usable',
        source: 'native',
      });
      expect((await host.diagnose({ signal })).checks.length).toBe(4);
    });
  }, 30_000);

  test('conforms over the wire under the protocol-4 conformance suite', async () => {
    const { runProviderConformance: runV4 } = await import(
      './fixtures/archon-0.18.0/src/conformance'
    );
    await withPlugin(connectProviderV4, async host => {
      const turn =
        (scenario: string, usage = 'ok') =>
        async function* (): AsyncGenerator<unknown> {
          useScenario(scenario, usage);
          yield* host.sendQuery(PROMPT, space.dir);
        };
      expect(
        await runV4({
          capabilities: host.getCapabilities(),
          turns: [{ name: 'plain reply', run: turn('ok') }],
          toolTurn: { name: 'tool turn', run: turn('tools') },
          failureCases: [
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
          ],
        })
      ).toEqual([]);
    });
  }, 120_000);
});

describe('protocol bridge', () => {
  /** Sends raw lines to the plugin and returns the lines it answers with. */
  async function exchange(lines: object[]): Promise<Record<string, unknown>[]> {
    const pair = streamPair();
    const serving = serveAgyProvider(pair.provider, { command: fakeCommand });
    // The pair has no buffer: the answers must be read while the requests are written.
    const answered = new Response(pair.host.readable as ReadableStream<Uint8Array>).text();
    const writer = pair.host.writable.getWriter();
    for (const line of lines) {
      await writer.write(new TextEncoder().encode(`${JSON.stringify(line)}\n`));
    }
    await writer.close();
    const text = await answered;
    await serving;
    return text
      .split('\n')
      .filter(line => line !== '')
      .map(line => JSON.parse(line) as Record<string, unknown>);
  }
  const initialize = (id: number, protocol: number): object => ({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        _meta: { archon: { protocol } },
      },
    },
  });
  const listModels = (id: number): object => ({
    jsonrpc: '2.0',
    id,
    method: '_archon/list_models',
    params: {},
  });
  const advertised = (reply: Record<string, unknown> | undefined): unknown =>
    (reply?.result as { agentCapabilities: { _meta: { archon: { protocol: number } } } } | undefined)
      ?.agentCapabilities._meta.archon.protocol;

  test.each([4, 5])('answers a protocol-%d host in its own protocol and serves it', async protocol => {
    const [handshake, models] = await exchange([initialize(1, protocol), listModels(2)]);
    expect(advertised(handshake)).toBe(protocol);
    expect(models?.result).toBeDefined();
    expect(models?.error).toBeUndefined();
  });

  test.each([2, 3, 6])(
    'tells a protocol-%d host which protocol it speaks and serves it nothing',
    async protocol => {
      const [handshake, models] = await exchange([initialize(1, protocol), listModels(2)]);
      expect(advertised(handshake)).toBe(5);
      expect(models?.result).toBeUndefined();
      expect(models?.error).toBeDefined();
    }
  );

  test('passes every other line through byte for byte, however it is split', async () => {
    const pair = streamPair();
    const bridged = bridgeProtocol(pair.provider);
    const sent = [
      `${JSON.stringify(initialize(7, 4))}\n`,
      '{"jsonrpc":"2.0","method":"note","params":{"text":"initialize \\u00e9 é"}}\n',
      '{"jsonrpc":"2.0","id":8,"method":"session/new","params":{"x":[1,2,3]}}\n',
    ];
    const bytes = new TextEncoder().encode(sent.join(''));
    const arriving = new Response(bridged.readable as ReadableStream<Uint8Array>).text();
    const writer = pair.host.writable.getWriter();
    // Three-byte pieces split lines, and the two-byte character, across chunks.
    for (let offset = 0; offset < bytes.length; offset += 3) {
      await writer.write(bytes.subarray(offset, offset + 3));
    }
    await writer.close();
    const received = (await arriving).split('\n').filter(line => line !== '');
    expect(received).toHaveLength(3);
    expect(JSON.parse(received[0] ?? '')).toEqual(initialize(7, 5));
    expect(`${received[1] ?? ''}\n`).toBe(sent[1] ?? '');
    expect(`${received[2] ?? ''}\n`).toBe(sent[2] ?? '');
    await bridged.writable.close();
  });
});
