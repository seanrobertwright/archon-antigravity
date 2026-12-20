import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  providerChunkSchema,
  type CredentialStatus,
  type ProviderChunk,
  type SendQueryOptions,
} from '@archon/provider-contract';
import {
  checkCredentialStatuses,
  runProviderConformance,
} from '@archon/provider-contract/conformance';
import {
  collect,
  FAKE_AGY,
  fakeEnv,
  fakeProvider,
  flagValue,
  ofType,
  onlyResult,
  workspace,
  type Chunk,
  type Workspace,
} from './helpers';

const PROMPT = 'Reply with the single word ok. prompt-marker-7f3a';
const SESSION = '5f0c1d7e-93a4-4b6f-8a11-2c3d4e5f6a7b';
let space: Workspace;

beforeEach(() => {
  space = workspace();
});
afterEach(() => {
  space.dispose();
});

interface TurnRequest {
  resume?: string;
  options?: SendQueryOptions;
  env?: Record<string, string>;
  heartbeatMs?: number;
}

function run(scenario: string, request: TurnRequest = {}): AsyncGenerator<ProviderChunk> {
  return fakeProvider(
    request.heartbeatMs !== undefined ? { heartbeatMs: request.heartbeatMs } : {}
  ).sendQuery(PROMPT, space.dir, request.resume, {
    ...request.options,
    env: fakeEnv(scenario, { FAKE_AGY_RECORD: space.recordPath, ...request.env }),
  });
}

function sentPrompt(): string {
  const sent = JSON.parse(space.turns()[0]?.stdin ?? '{}') as { message?: { content?: string } };
  return sent.message?.content ?? '';
}

describe('a turn that succeeds', () => {
  test('streams the session, the reply as one block, the result and settled', async () => {
    expect(await collect(run('ok'))).toEqual([
      { type: 'session', sessionId: SESSION },
      { type: 'agent_message_chunk', text: 'ok\n' },
      {
        type: 'result',
        sessionId: SESSION,
        text: 'ok\n',
        tokens: { input: 15749, output: 5, cacheRead: 0, total: 15754 },
        stopReason: 'end_turn',
      },
      { type: 'settled' },
    ]);
  });

  test('sends the prompt on stdin, never on the command line', async () => {
    await collect(run('ok'));
    const [call] = space.turns();
    expect(JSON.parse(call?.stdin ?? '')).toEqual({ event: 'user', message: { content: PROMPT } });
    expect(call?.argv).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
    ]);
    expect(call?.cwd).toBe(space.dir);
  });

  test('puts the system prompt ahead of the user message', async () => {
    await collect(
      run('ok', {
        options: { systemPrompt: ['Be terse.', 'Use English.'], appendSystemPrompt: 'unused' },
      })
    );
    expect(sentPrompt()).toBe(`Be terse.\n\nUse English.\n\n---\n\n${PROMPT}`);
  });

  test('uses appended instructions when there is no system prompt', async () => {
    await collect(run('ok', { options: { appendSystemPrompt: 'Appended.' } }));
    expect(sentPrompt()).toBe(`Appended.\n\n---\n\n${PROMPT}`);
  });

  test('reads the system prompt and schema only from the request, not from nodeConfig', async () => {
    // Since plugin protocol 6, Archon sends neither inside nodeConfig.
    const schema = { type: 'object', properties: { capital: { type: 'string' } } };
    await collect(
      run('ok', {
        options: { nodeConfig: { systemPrompt: 'Node prompt.', output_format: schema } },
      })
    );
    expect(sentPrompt()).toBe(PROMPT);
    expect(space.turns()[0]?.jsonSchema).toBeUndefined();
  });

  test('resumes a conversation and reports the usage of this turn alone', async () => {
    const id = '9a8b7c6d-1111-4222-8333-444455556666';
    const chunks = await collect(run('ok', { resume: id }));
    expect(flagValue(space.turns()[0]?.argv ?? [], '--conversation')).toBe(id);
    const result = onlyResult(chunks);
    expect(result.sessionId).toBe(id);
    expect(result.resumed).toBe(true);
    // The stand-in's result counts 31510 tokens for the conversation; this turn's step used 15754.
    expect(result.tokens).toEqual({ input: 15749, output: 5, cacheRead: 0, total: 15754 });
  });

  test('ends the turn when agy has sent its result but does not exit', async () => {
    const started = Date.now();
    const chunks = await collect(run('linger', { heartbeatMs: 300 }));
    expect(onlyResult(chunks).text).toBe('ok\n');
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('model and effort', () => {
  test('passes the base model and clamps the effort to a rung the model lists', async () => {
    const chunks = await collect(
      run('ok', { options: { model: 'gemini-4-neon-high', nodeConfig: { effort: 'max' } } })
    );
    const argv = space.turns()[0]?.argv ?? [];
    expect(flagValue(argv, '--model')).toBe('gemini-4-neon');
    expect(flagValue(argv, '--effort')).toBe('xhigh');
    expect(ofType(chunks, 'warning').map(warning => warning.code)).toEqual(['agy.effort_clamped']);
    expect(onlyResult(chunks).failure).toBeUndefined();
  });

  test('passes a model without an effort untouched and asks agy for no model list', async () => {
    await collect(run('ok', { options: { model: 'gemini-4-hydrogen-low' } }));
    expect(space.invocations().map(call => call.argv[0])).toEqual(['--input-format']);
    const argv = space.turns()[0]?.argv ?? [];
    expect(flagValue(argv, '--model')).toBe('gemini-4-hydrogen-low');
    expect(argv).not.toContain('--effort');
  });

  test('takes model and effort from assistants.agy when the request has none', async () => {
    await collect(
      run('ok', { options: { assistantConfig: { model: ' gemini-4-carbon ', effort: 'medium' } } })
    );
    const argv = space.turns()[0]?.argv ?? [];
    expect(flagValue(argv, '--model')).toBe('gemini-4-carbon');
    expect(flagValue(argv, '--effort')).toBe('medium');
  });

  test('drops an effort for a model that lists none, with a warning', async () => {
    const chunks = await collect(
      run('ok', { options: { model: 'gemini-pro-orchestrator', nodeConfig: { effort: 'high' } } })
    );
    const argv = space.turns()[0]?.argv ?? [];
    expect(flagValue(argv, '--model')).toBe('gemini-pro-orchestrator');
    expect(argv).not.toContain('--effort');
    expect(ofType(chunks, 'warning').map(warning => warning.code)).toEqual(['agy.effort_ignored']);
  });

  test('passes the effort on unchecked when agy gives no model list', async () => {
    const chunks = await collect(
      run('no-models', { options: { model: 'gemini-4-neon', nodeConfig: { effort: 'high' } } })
    );
    const argv = space.turns()[0]?.argv ?? [];
    expect(flagValue(argv, '--model')).toBe('gemini-4-neon');
    expect(flagValue(argv, '--effort')).toBe('high');
    expect(ofType(chunks, 'warning').map(warning => warning.code)).toEqual([
      'agy.model_catalog_unavailable',
    ]);
  });
});

describe('configuration', () => {
  test('maps assistants.agy settings to agy flags and a settings file', async () => {
    const settings = { permissions: { allow: ['command(git status)'] } };
    await collect(
      run('ok', {
        options: {
          assistantConfig: {
            permissionMode: 'plan',
            additionalDirectories: ['/srv/a', '/srv/b'],
            sandbox: true,
            agent: 'reviewer',
            disableSlashCommands: true,
            settings,
          },
        },
      })
    );
    const [call] = space.turns();
    const argv = call?.argv ?? [];
    expect(flagValue(argv, '--mode')).toBe('plan');
    expect(argv).not.toContain('--dangerously-skip-permissions');
    expect(argv.filter((_, index) => argv[index - 1] === '--add-dir')).toEqual([
      '/srv/a',
      '/srv/b',
    ]);
    expect(argv).toContain('--sandbox');
    expect(flagValue(argv, '--agent')).toBe('reviewer');
    expect(argv).toContain('--disable-slash-commands');
    expect(call?.settings).toEqual(settings);
    // The per-turn files are gone once the turn is over.
    expect(existsSync(flagValue(argv, '--settings') ?? '')).toBe(false);
  });

  test('ignores an invalid setting, names only its path and still runs', async () => {
    const chunks = await collect(
      run('ok', {
        options: { assistantConfig: { permissionMode: 'yolo-secret-value', unknownKey: 1 } },
      })
    );
    const [warning] = ofType(chunks, 'warning');
    expect(warning?.code).toBe('agy.config_invalid_fields_dropped');
    expect(warning?.message).toContain('permissionMode');
    expect(warning?.message).toContain('unknownKey');
    expect(warning?.message).not.toContain('yolo-secret-value');
    expect(space.turns()[0]?.argv).toContain('--dangerously-skip-permissions');
    expect(onlyResult(chunks).failure).toBeUndefined();
  });

  test('a title request approves nothing and treats the prompt as plain text', async () => {
    await collect(run('ok', { options: { purpose: 'title-generation' } }));
    const argv = space.turns()[0]?.argv ?? [];
    expect(argv).not.toContain('--dangerously-skip-permissions');
    expect(argv).not.toContain('--mode');
    expect(argv).toContain('--disable-slash-commands');
  });
});

describe('tools', () => {
  test('reports each call once and closes the one the result interrupted as cancelled', async () => {
    const chunks = await collect(run('tools'));
    expect(chunks.filter(chunk => chunk.type !== 'session')).toEqual([
      {
        type: 'tool_call',
        toolCallId: 'agy-step-2',
        name: 'read_file',
        rawInput: { Path: 'hello.txt' },
      },
      {
        type: 'tool_call_update',
        toolCallId: 'agy-step-2',
        status: 'completed',
        output: '1 lines, 11 bytes',
      },
      {
        type: 'tool_call',
        toolCallId: 'agy-step-3',
        name: 'run_command',
        title: 'echo probe-ok',
        rawInput: { CommandLine: 'echo probe-ok' },
      },
      {
        type: 'tool_call_update',
        toolCallId: 'agy-step-3',
        status: 'completed',
        output: 'Command exited with code 0.\n\nCommand output:\nprobe-ok\r\n',
      },
      { type: 'agent_message_chunk', text: 'Read the file and ran the command.\n' },
      {
        type: 'tool_call',
        toolCallId: 'agy-step-5',
        name: 'run_command',
        title: 'sleep 600',
        rawInput: { CommandLine: 'sleep 600' },
      },
      { type: 'tool_call_update', toolCallId: 'agy-step-5', status: 'cancelled' },
      {
        type: 'result',
        sessionId: SESSION,
        text: 'Read the file and ran the command.\n',
        tokens: { input: 15749, output: 5, cacheRead: 0, total: 15754 },
        stopReason: 'end_turn',
      },
      { type: 'settled' },
    ]);
  });

  test('warns when agy denied an action it could not ask about', async () => {
    const chunks = await collect(
      run('denied', { options: { assistantConfig: { permissionMode: 'default' } } })
    );
    const [update] = ofType(chunks, 'tool_call_update');
    expect(update?.status).toBe('failed');
    expect(update?.output).toContain('user denied permission');
    const [warning] = ofType(chunks, 'warning');
    expect(warning?.code).toBe('agy.actions_denied');
    expect(warning?.message).toContain('Bash (command)');
    const result = onlyResult(chunks);
    expect(result.failure).toBeUndefined();
    expect(result.text).toBe('');
  });

  test('sends heartbeats while a tool runs in silence', async () => {
    const chunks = await collect(run('quiet-tool', { heartbeatMs: 100 }));
    const types = chunks.map(chunk => chunk.type);
    const between = types.slice(types.indexOf('tool_call') + 1, types.indexOf('tool_call_update'));
    expect(between.length).toBeGreaterThan(0);
    expect(between.every(type => type === 'heartbeat')).toBe(true);
  });
});

describe('structured output', () => {
  const schema = {
    type: 'object',
    properties: { capital: { type: 'string' }, confidence: { type: 'number' } },
    required: ['capital'],
  };
  const outputFormat = { type: 'json_schema' as const, schema };

  test('hands agy the schema as a file and returns its structured output', async () => {
    const chunks = await collect(run('structured', { options: { outputFormat } }));
    const [call] = space.turns();
    expect(call?.jsonSchema).toEqual(schema);
    expect(existsSync(flagValue(call?.argv ?? [], '--json-schema') ?? '')).toBe(false);
    expect(onlyResult(chunks).structuredOutput).toEqual({ capital: 'Paris', confidence: 1 });
  });

  test('reads the object from the reply when agy returns none', async () => {
    const chunks = await collect(run('structured-text', { options: { outputFormat } }));
    expect(onlyResult(chunks).structuredOutput).toEqual({ capital: 'Paris' });
  });

  test('leaves the reply unparsed when no schema was asked for', async () => {
    const chunks = await collect(run('structured-text'));
    expect(onlyResult(chunks).structuredOutput).toBeUndefined();
  });
});

describe('a turn that fails', () => {
  async function failure(scenario: string, request: TurnRequest = {}): Promise<Chunk<'result'>> {
    const chunks = await collect(run(scenario, request));
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
    return onlyResult(chunks);
  }

  test('a model agy does not list is misconfigured', async () => {
    const result = await failure('ok', { options: { model: 'not-a-real-model' } });
    expect(result.failure?.class).toBe('misconfigured');
    expect(result.errorSubtype).toBe('agy_model_not_listed');
    expect(result.failure?.evidence).toContain('not-a-real-model is not recognized');
    expect(result.isError).toBe(true);
    expect(result.sessionId).toBeUndefined();
  });

  test('an error agy gives no structured reason for is unknown, and keeps the session', async () => {
    const result = await failure('error');
    expect(result.failure?.class).toBe('unknown');
    expect(result.errorSubtype).toBe('agy_result_error');
    expect(result.failure?.evidence).toContain('fake-agy-boom');
    expect(result.sessionId).toBe(SESSION);
  });

  test('a used-up quota for the model group is quota_exhausted with its reset time', async () => {
    const result = await failure('error', { env: { FAKE_AGY_USAGE: 'exhausted' } });
    expect(result.failure?.class).toBe('quota_exhausted');
    expect(result.failure?.resetAt).toBe('2099-01-04T00:00:00Z');
    expect(result.failure?.evidence).toContain('fake-agy-boom');
    expect(result.failure?.evidence).toContain('Gemini weekly limit');
  });

  test('the used-up quota of another group does not classify the failure', async () => {
    const result = await failure('error', {
      env: { FAKE_AGY_USAGE: 'exhausted' },
      options: { model: 'claude-sonnet-5-5-high' },
    });
    expect(result.failure?.class).toBe('unknown');
  });

  test('a process that dies without a result is transient, after the text it had sent', async () => {
    const chunks = await collect(run('crash'));
    expect(ofType(chunks, 'agent_message_chunk')).toEqual([
      { type: 'agent_message_chunk', text: 'partial ' },
    ]);
    const result = onlyResult(chunks);
    expect(result.failure?.class).toBe('transient');
    expect(result.errorSubtype).toBe('stream_ended_without_result');
    expect(result.failure?.evidence).toContain('agy exited with code 3');
    expect(result.failure?.evidence).toContain('fake-agy-crash');
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
  });

  test('a flag agy refuses is misconfigured', async () => {
    const result = await failure('flags');
    expect(result.failure?.class).toBe('misconfigured');
    expect(result.errorSubtype).toBe('agy_invalid_arguments');
    expect(result.failure?.evidence).toContain('unknown flag');
  });

  test('a missing agy is misconfigured and says how to fix it', async () => {
    const result = await failure('ok', { env: { AGY_BIN_PATH: join(space.dir, 'no-such-agy') } });
    expect(result.failure?.class).toBe('misconfigured');
    expect(result.errorSubtype).toBe('agy_binary_not_found');
    expect(result.failure?.evidence).toContain('AGY_BIN_PATH');
  });

  test('a container turn is refused instead of running on the host', async () => {
    const result = await failure('ok', {
      options: { execContext: { kind: 'container', containerId: 'c1' } },
    });
    expect(result.failure?.class).toBe('misconfigured');
    expect(result.errorSubtype).toBe('agy_container_unsupported');
    expect(space.invocations()).toEqual([]);
  });

  test('evidence never carries a secret from the environment', async () => {
    const result = await failure('crash', { env: { SOME_API_KEY: 'fake-agy-crash' } });
    expect(result.failure?.evidence).not.toContain('fake-agy-crash');
    expect(result.failure?.evidence).toContain('[redacted]');
  });
});

describe('cancellation', () => {
  test('stops agy, closes the open call as cancelled and neither reports nor settles', async () => {
    const abort = new AbortController();
    const chunks: ProviderChunk[] = [];
    const started = Date.now();
    for await (const chunk of run('hang', { options: { abortSignal: abort.signal } })) {
      chunks.push(chunk);
      if (chunk.type === 'tool_call') abort.abort();
    }
    expect(chunks.map(chunk => chunk.type)).toEqual(['session', 'tool_call', 'tool_call_update']);
    expect(chunks.at(-1)).toEqual({
      type: 'tool_call_update',
      toolCallId: 'agy-step-1',
      status: 'cancelled',
    });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test('a turn cancelled before it starts does nothing', async () => {
    const abort = new AbortController();
    abort.abort();
    expect(await collect(run('ok', { options: { abortSignal: abort.signal } }))).toEqual([]);
    expect(space.invocations()).toEqual([]);
  });
});

describe('credential check, diagnostics and models', () => {
  const signal = new AbortController().signal;
  const SECRET = 'planted-secret-41c9';
  const check =
    (usage: string, env: Record<string, string> = {}) =>
    (): Promise<CredentialStatus> =>
      fakeProvider().checkCredential({
        signal,
        env: fakeEnv('ok', { FAKE_AGY_USAGE: usage, GEMINI_API_KEY: SECRET, ...env }),
      });

  test('reports the state agy gives for its own account, and never a secret', async () => {
    expect(
      await checkCredentialStatuses([
        { name: 'signed in', expected: 'usable', secret: SECRET, check: check('ok') },
        {
          name: 'agy without the usage command',
          expected: 'not_checked',
          secret: SECRET,
          check: check('old'),
        },
        {
          name: 'agy cannot report the account',
          expected: 'check_failed',
          secret: SECRET,
          check: check('fail'),
        },
        {
          name: 'agy is not installed',
          expected: 'check_failed',
          secret: SECRET,
          check: check('ok', { AGY_BIN_PATH: join(space.dir, 'missing') }),
        },
      ])
    ).toEqual([]);
    expect(await check('fail')()).toEqual({
      state: 'check_failed',
      source: 'native',
      evidence: 'not signed in: run agy to sign in',
    });
  });

  describe('with agy named by the environment of this process', () => {
    const KEYS = ['AGY_BIN_PATH', 'FAKE_AGY_SCENARIO', 'FAKE_AGY_USAGE'];
    const saved = new Map(KEYS.map(key => [key, process.env[key]]));
    beforeEach(() => {
      Object.assign(process.env, fakeEnv('ok'));
    });
    afterEach(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    test('diagnose reports the binary, the sign-in, the models and the permission mode', async () => {
      const { checks } = await fakeProvider().diagnose({
        signal,
        assistantConfig: { model: 'gemini-4-neon' },
      });
      expect(checks.map(entry => [entry.id, entry.status])).toEqual([
        ['agy-binary', 'ok'],
        ['agy-account', 'ok'],
        ['agy-models', 'ok'],
        ['agy-permission-mode', 'ok'],
      ]);
      expect(checks[0]?.message).toContain(FAKE_AGY);
      expect(checks[0]?.message).toContain('agy 1.5.25-fake');
      expect(checks[1]?.message).toContain('Gemini Models: weekly 45% left, 5h 97% left');
      expect(checks[3]?.message).toContain('--dangerously-skip-permissions');
    });

    test('diagnose warns about a configured model agy does not list', async () => {
      const { checks } = await fakeProvider().diagnose({
        signal,
        assistantConfig: { model: 'gemini-9', permissionMode: 'plan' },
      });
      expect(checks.find(entry => entry.id === 'agy-models')?.status).toBe('warn');
      expect(checks.find(entry => entry.id === 'agy-permission-mode')?.message).toContain('plan');
    });

    test('diagnose checks the model Archon resolved before the configured one', async () => {
      const { checks } = await fakeProvider().diagnose({
        signal,
        model: 'gemini-9',
        assistantConfig: { model: 'gemini-4-neon' },
      });
      const models = checks.find(entry => entry.id === 'agy-models');
      expect(models?.status).toBe('warn');
      expect(models?.message).toContain('The resolved model is "gemini-9"');
    });

    test('diagnose stops at a binary that cannot be found', async () => {
      process.env.AGY_BIN_PATH = join(space.dir, 'missing');
      const { checks } = await fakeProvider().diagnose({ signal });
      expect(checks.map(entry => [entry.id, entry.status])).toEqual([['agy-binary', 'fail']]);
    });

    test('listModels gives each base id of a family with its efforts, then every id agy lists', async () => {
      const catalog = await fakeProvider().listModels({ scope: 'install', env: {}, signal });
      if (catalog.state !== 'models') throw new Error(`expected models, got ${catalog.state}`);
      const { models } = catalog;
      expect(models).toContainEqual({
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
      });
      expect(models).toContainEqual({
        id: 'claude-sonnet-5-5',
        label: 'Claude Sonnet 5.5',
        reasoningLevels: ['low', 'medium', 'high'],
      });
      expect(models).toContainEqual({
        id: 'gemini-pro-orchestrator',
        label: 'Orchestrator (Carbon)',
      });
      expect(models).toContainEqual({ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' });
      expect(new Set(models.map(model => model.id)).size).toBe(models.length);
    });

    test('listModels has no connection for the user scope and does not start agy', async () => {
      const recordPath = join(space.dir, 'record.jsonl');
      expect(
        await fakeProvider().listModels({
          scope: 'user',
          env: { FAKE_AGY_RECORD: recordPath },
          signal,
        })
      ).toEqual({ state: 'not_connected' });
      expect(space.invocations()).toEqual([]);
    });

    test('listModels reports a failure, not an empty list, when agy cannot list models', async () => {
      expect(
        await fakeProvider().listModels({
          scope: 'install',
          env: { FAKE_AGY_SCENARIO: 'no-models' },
          signal,
        })
      ).toMatchObject({ state: 'failed', reason: expect.stringContaining('agy models') });
      const missing = await fakeProvider().listModels({
        scope: 'install',
        env: { AGY_BIN_PATH: join(space.dir, 'missing') },
        signal,
      });
      expect(missing.state).toBe('failed');
    });
  });
});

describe('contract conformance', () => {
  test('every fixture turn conforms', async () => {
    const provider = fakeProvider();
    const turn =
      (scenario: string, options: SendQueryOptions = {}, env: Record<string, string> = {}) =>
      (): AsyncIterable<unknown> =>
        provider.sendQuery(PROMPT, space.dir, undefined, {
          ...options,
          env: fakeEnv(scenario, env),
        });
    const violations = await runProviderConformance({
      capabilities: provider.getCapabilities(),
      turns: [
        { name: 'plain reply', run: turn('ok') },
        { name: 'structured output', run: turn('structured') },
        { name: 'denied action', run: turn('denied') },
      ],
      toolTurn: { name: 'tool turn', run: turn('tools') },
      failureCases: [
        {
          name: 'unlisted model',
          expected: 'misconfigured',
          evidence: 'is not recognized as a known model',
          run: turn('ok', { model: 'not-a-real-model' }),
        },
        {
          name: 'refused flag',
          expected: 'misconfigured',
          evidence: 'unknown flag',
          run: turn('flags'),
        },
        {
          name: 'used-up quota',
          expected: 'quota_exhausted',
          evidence: 'fake-agy-boom',
          run: turn('error', {}, { FAKE_AGY_USAGE: 'exhausted' }),
        },
        {
          name: 'process died',
          expected: 'transient',
          evidence: 'fake-agy-crash',
          run: turn('crash'),
        },
        { name: 'agy error', expected: 'unknown', evidence: 'fake-agy-boom', run: turn('error') },
      ],
    });
    expect(violations).toEqual([]);
  }, 120_000);

  test('every chunk of every scenario parses as a provider chunk', async () => {
    for (const scenario of ['ok', 'tools', 'denied', 'structured', 'error', 'crash', 'flags']) {
      for (const chunk of await collect(run(scenario))) {
        expect(providerChunkSchema.safeParse(chunk).success).toBe(true);
      }
    }
  }, 60_000);
});
