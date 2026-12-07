/**
 * A stand-in for the `agy` executable. It prints what agy 1.5.25 was recorded printing
 * for each kind of turn, so the provider can be tested without a login, a network or
 * quota. `FAKE_AGY_SCENARIO` picks the turn, `FAKE_AGY_USAGE` the answer of `usage --json`,
 * and `FAKE_AGY_RECORD` names a file that receives one JSON line per invocation.
 * `FAKE_AGY_CONTROL` names a JSON file `{ scenario, usage }` that overrides the first two:
 * a plugin process fixes its environment when it starts, and a test changes turns after that.
 */
import { appendFileSync, readFileSync } from 'node:fs';

const argv = process.argv.slice(2);

function control(): { scenario?: string; usage?: string } {
  const path = process.env.FAKE_AGY_CONTROL;
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as { scenario?: string; usage?: string };
  } catch {
    return {};
  }
}
const controlled = control();
const scenario = controlled.scenario ?? process.env.FAKE_AGY_SCENARIO ?? 'ok';
const usageMode = controlled.usage ?? process.env.FAKE_AGY_USAGE ?? 'ok';

const MODELS: [string, string][] = [
  ['gemini-4-neon-high', 'Gemini 4 Neon (High)'],
  ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
  ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'],
  ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
  ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
  ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'],
  ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'],
  ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'],
  ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
  ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
  ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
  ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
  ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'],
  ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const ZERO_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  thinking_tokens: 0,
  cache_read_tokens: 0,
  total_tokens: 0,
};

function flag(name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function write(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise(resolve => {
    stream.write(text, () => {
      resolve();
    });
  });
}

const emit = (event: unknown): Promise<void> => write(process.stdout, `${JSON.stringify(event)}\n`);

async function finish(code: number, stderr?: string): Promise<never> {
  if (stderr !== undefined) await write(process.stderr, `${stderr}\n`);
  process.exit(code);
}

function fileFlag(name: string): unknown {
  const path = flag(name);
  if (path === undefined) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return `unreadable: ${path}`;
  }
}

function record(stdin: string): void {
  const path = process.env.FAKE_AGY_RECORD;
  if (!path) return;
  appendFileSync(
    path,
    `${JSON.stringify({
      argv,
      stdin,
      cwd: process.cwd(),
      jsonSchema: fileFlag('--json-schema'),
      settings: fileFlag('--settings'),
      marker: process.env.FAKE_AGY_MARKER,
    })}\n`
  );
}

/** The refusals agy makes before it starts a conversation. */
function modelRefusal(model: string | undefined, effort: string | undefined): string | undefined {
  const selection = `invalid model selection (--model "${model ?? ''}" --effort "${effort ?? ''}")`;
  if (model === undefined) return undefined;
  const exact = MODELS.some(([id]) => id === model);
  const efforts = EFFORTS.filter(rung => MODELS.some(([id]) => id === `${model}-${rung}`));
  if (!exact && efforts.length === 0) {
    return `${selection}: model ${model} is not recognized as a known model or custom model in settings\nAvailable models:\n${MODELS.map(([, label]) => `  ${label}`).join('\n')}`;
  }
  if (effort === undefined) return undefined;
  if (efforts.length === 0) return `${selection}: --model ${model} conflicts with --effort=${effort}`;
  if (!efforts.includes(effort)) {
    return `${selection}: ${model} has no "${effort}" effort (available: ${efforts.join(', ')})`;
  }
  return undefined;
}

async function usageCommand(): Promise<never> {
  if (usageMode === 'old') return finish(2, 'error: unknown command "usage" for "agy"');
  if (usageMode === 'fail') {
    await emit({ status: 'ERROR', error: 'not signed in: run agy to sign in' });
    return finish(1);
  }
  const exhausted = usageMode === 'exhausted';
  const never = '1970-01-01T00:00:00Z';
  await emit({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description:
              'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Gemini weekly limit',
                window: 'weekly',
                remaining_fraction: exhausted ? 0 : 0.45,
                reset_time: '2099-01-04T00:00:00Z',
              },
              {
                id: 'gemini-5h',
                name: 'Gemini 5-hour limit',
                window: '5h',
                remaining_fraction: 0.97,
                reset_time: never,
              },
            ],
          },
          {
            name: 'Claude Models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              {
                id: 'claude-weekly',
                name: 'Claude weekly limit',
                window: 'weekly',
                remaining_fraction: 1,
                reset_time: never,
              },
            ],
          },
        ],
      },
    },
  });
  return finish(0);
}

async function turn(): Promise<never> {
  const stdin = await Bun.stdin.text();
  record(stdin);
  if (scenario === 'flags') return finish(2, 'error: unknown flag: --input-format');

  const errorResult = (conversationId: string, error: string): unknown => ({
    event: 'result',
    result: {
      conversation_id: conversationId,
      status: 'ERROR',
      response: '',
      error,
      duration_seconds: 0,
      num_turns: 0,
      usage: ZERO_USAGE,
      finished_reason: 'error',
    },
  });

  const model = flag('--model');
  const refusal = modelRefusal(model, flag('--effort'));
  if (refusal !== undefined) {
    await emit(errorResult('', refusal));
    return finish(1, `error: ${refusal}`);
  }
  const resumed = flag('--conversation');
  if (resumed === '00000000-0000-4000-8000-000000000000') {
    const error = `conversation "${resumed}" not found`;
    await emit(errorResult(resumed, error));
    return finish(1, `error: ${error}`);
  }

  const conversationId = resumed ?? '5f0c1d7e-93a4-4b6f-8a11-2c3d4e5f6a7b';
  const step = (stepUpdate: Record<string, unknown>): Promise<void> =>
    emit({ event: 'step_update', step_update: { conversation_id: conversationId, ...stepUpdate } });
  const usage = (input: number, output: number, cached = 0): Record<string, number> => ({
    input_tokens: input,
    output_tokens: output,
    thinking_tokens: 0,
    cache_read_tokens: cached,
    total_tokens: input + output,
  });
  const success = (response: string, extra: Record<string, unknown> = {}): Promise<void> =>
    emit({
      event: 'result',
      result: {
        conversation_id: conversationId,
        status: 'SUCCESS',
        response,
        duration_seconds: 1,
        num_turns: resumed ? 2 : 1,
        // Once a conversation is resumed, agy's result counts all of it.
        usage: resumed ? usage(31500, 10) : usage(15749, 5),
        ...extra,
      },
    });

  await emit({
    event: 'init',
    conversation_id: conversationId,
    init: {
      model: model ?? 'gemini-4-neon-high',
      cwd: process.cwd(),
      tools: ['read_file', 'run_command'],
      permission_mode: 'default',
    },
  });
  await step({ step_index: 0, state: 'DONE', step_type: 'user_input' });

  switch (scenario) {
    case 'tools': {
      const read = { name: 'read_file', parameters: { Path: 'hello.txt' } };
      const run = { name: 'run_command', parameters: { CommandLine: 'echo probe-ok' } };
      await step({ step_index: 1, state: 'DONE', step_type: 'agent_response', usage: usage(15463, 171) });
      await step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: read });
      await step({
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { ...read, output: '1 lines, 11 bytes' },
      });
      await step({ step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: run });
      await step({
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { ...run, output: 'Command exited with code 0.\n\nCommand output:\nprobe-ok\r\n' },
      });
      await step({ step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Read the file ' });
      await step({
        step_index: 4,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: 'and ran the command.\n',
        usage: usage(2360, 108, 13818),
      });
      // A call agy never reports as ended: the turn's result interrupts it.
      await step({
        step_index: 5,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'sleep 600' } },
      });
      await success('Read the file and ran the command.\n');
      return finish(0);
    }
    case 'denied': {
      const run = { name: 'run_command', parameters: { CommandLine: 'echo denied-probe' } };
      await step({ step_index: 1, state: 'DONE', step_type: 'agent_response', usage: usage(15454, 79) });
      await step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: run });
      await step({
        step_index: 2,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: {
          ...run,
          error: {
            type: 'TOOL_ERROR',
            message:
              'permission check failed for unsandboxed "echo denied-probe": user denied permission to run command',
          },
        },
      });
      await success('', { denied_actions: [{ action: 'command', display_name: 'Bash' }] });
      return finish(0, 'jetski: no output produced');
    }
    case 'error':
      await emit(errorResult(conversationId, 'the model backend returned an internal error (fake-agy-boom)'));
      return finish(1, 'error: the model backend returned an internal error (fake-agy-boom)');
    case 'crash':
      await step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'partial ' });
      return finish(3, 'panic: fake-agy-crash');
    case 'hang': {
      await step({
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'sleep 600' } },
      });
      await new Promise(() => {
        setInterval(() => undefined, 1000);
      });
      return finish(0);
    }
    case 'quiet-tool': {
      const run = { name: 'run_command', parameters: { CommandLine: 'slow build' } };
      await step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: run });
      await Bun.sleep(400);
      await step({
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { ...run, output: 'built' },
      });
      await success('done\n');
      return finish(0);
    }
    case 'linger':
      await step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'ok\n', usage: usage(15749, 5) });
      await success('ok\n');
      await new Promise(() => {
        setInterval(() => undefined, 1000);
      });
      return finish(0);
    case 'structured': {
      const reply = '{"capital":"Paris","confidence":1}\n';
      await step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: reply, usage: usage(16528, 75) });
      await step({ step_index: 2, state: 'DONE', step_type: 'finish' });
      await success(reply, { structured_output: { capital: 'Paris', confidence: 1 } });
      return finish(0);
    }
    case 'structured-text': {
      const reply = 'Here it is:\n```json\n{"capital":"Paris"}\n```\n';
      await step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: reply, usage: usage(16528, 75) });
      await success(reply);
      return finish(0);
    }
    default: {
      await step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'ok' });
      await step({
        step_index: 1,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: '\n',
        usage: usage(15749, 5),
      });
      await success('ok\n');
      return finish(0);
    }
  }
}

if (argv[0] === '--version') {
  await write(process.stdout, 'agy 1.5.25-fake\n');
  await finish(0);
} else if (argv[0] === 'models') {
  if (scenario === 'no-models') await finish(1, 'error: could not load models');
  await write(process.stdout, MODELS.map(([id, label]) => `${id}\t${label}\n`).join(''));
  await finish(0);
} else if (argv[0] === 'usage') {
  await usageCommand();
} else {
  await turn();
}
