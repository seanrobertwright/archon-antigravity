import { describe, expect, test } from 'bun:test';
import type { ProviderChunk } from '@archon/provider-contract';
import { parseAgyEvent, userMessageLine, type AgyEvent } from '../src/agy-events';
import {
  deniedActionsWarning,
  parseJsonObjectReply,
  successResult,
  toTokenUsage,
  TurnMapper,
} from '../src/stream';

const ID = '3d2c1b0a-7777-4888-8999-aaaabbbbcccc';

/** Lines in the shape agy 1.5.25 writes them, parsed the way the provider parses stdout. */
function events(...lines: object[]): AgyEvent[] {
  return lines.map(line => {
    const event = parseAgyEvent(JSON.stringify(line));
    if (!event) throw new Error(`not an agy event: ${JSON.stringify(line)}`);
    return event;
  });
}
const init = { event: 'init', conversation_id: ID, init: { model: 'gemini-4-hydrogen-low' } };
const step = (fields: object): object => ({
  event: 'step_update',
  step_update: { conversation_id: ID, ...fields },
});
const result = (fields: object): object => ({
  event: 'result',
  result: { conversation_id: ID, status: 'SUCCESS', ...fields },
});

function replay(mapper: TurnMapper, list: AgyEvent[]): ProviderChunk[] {
  return list.flatMap(event => mapper.push(event));
}

describe('parseAgyEvent', () => {
  test('skips lines that are not events it knows', () => {
    expect(parseAgyEvent('not json')).toBeUndefined();
    expect(parseAgyEvent('{"event":"telemetry","x":1}')).toBeUndefined();
    expect(parseAgyEvent('[]')).toBeUndefined();
  });

  test('keeps fields a newer agy adds', () => {
    const event = parseAgyEvent(JSON.stringify({ ...init, added_later: true }));
    expect(event).toMatchObject({ event: 'init', added_later: true });
  });

  test('the user message is one line, whatever the prompt holds', () => {
    const line = userMessageLine('first\nsecond "quoted"');
    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({
      event: 'user',
      message: { content: 'first\nsecond "quoted"' },
    });
  });
});

describe('TurnMapper', () => {
  test('announces the session once and sends a reply as one block when its step ends', () => {
    const mapper = new TurnMapper();
    const chunks = replay(
      mapper,
      events(
        init,
        init,
        step({ step_index: 0, state: 'DONE', step_type: 'user_input' }),
        step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hel' }),
        step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'lo' }),
        step({ step_index: 1, state: 'DONE', step_type: 'agent_response' }),
        step({ step_index: 2, state: 'DONE', step_type: 'finish' }),
        result({ response: 'Hello' })
      )
    );
    expect(chunks).toEqual([
      { type: 'session', sessionId: ID },
      { type: 'agent_message_chunk', text: 'Hello' },
    ]);
    expect(mapper.sawInit).toBe(true);
    expect(mapper.initModel).toBe('gemini-4-hydrogen-low');
    expect(mapper.result?.status).toBe('SUCCESS');
    expect(mapper.drain()).toEqual([]);
  });

  test('a tool step is one call and one update, with text before it sent first', () => {
    const mapper = new TurnMapper();
    const parameters = { CommandLine: 'git status', Cwd: '/srv/repo' };
    const chunks = replay(
      mapper,
      events(
        step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Looking.' }),
        step({
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters },
        }),
        step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' }),
        step({
          step_index: 2,
          state: 'DONE',
          step_type: 'tool',
          tool_info: { name: 'run_command', parameters, output: 'clean' },
        }),
        // A repeat of an ended step changes nothing.
        step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_info: { output: 'clean' } })
      )
    );
    expect(chunks).toEqual([
      { type: 'agent_message_chunk', text: 'Looking.' },
      {
        type: 'tool_call',
        toolCallId: 'agy-step-2',
        name: 'run_command',
        title: 'git status',
        rawInput: parameters,
      },
      { type: 'tool_call_update', toolCallId: 'agy-step-2', status: 'completed', output: 'clean' },
    ]);
    expect(mapper.hasOpenTools).toBe(false);
  });

  test('a failed tool reports the error message, and a call left open is cancelled on drain', () => {
    const mapper = new TurnMapper();
    const chunks = replay(
      mapper,
      events(
        step({
          step_index: 3,
          state: 'ERROR',
          step_type: 'tool',
          tool_name: 'view_file',
          tool_info: { error: { type: 'NOT_FOUND', message: 'no such file' }, output: 'ignored' },
        }),
        step({ step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' }),
        step({ step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'partial' })
      )
    );
    expect(chunks).toEqual([
      { type: 'tool_call', toolCallId: 'agy-step-3', name: 'view_file' },
      { type: 'tool_call_update', toolCallId: 'agy-step-3', status: 'failed', output: 'no such file' },
      { type: 'tool_call', toolCallId: 'agy-step-4', name: 'run_command' },
    ]);
    expect(mapper.hasOpenTools).toBe(true);
    expect(mapper.drain()).toEqual([
      { type: 'agent_message_chunk', text: 'partial' },
      { type: 'tool_call_update', toolCallId: 'agy-step-4', status: 'cancelled' },
    ]);
    expect(mapper.hasOpenTools).toBe(false);
    expect(mapper.drain()).toEqual([]);
  });

  test('a long tool output is cut to the size the contract allows', () => {
    const mapper = new TurnMapper();
    const [, update] = replay(
      mapper,
      events(
        step({
          step_index: 1,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { output: 'x'.repeat(2_000_000) },
        })
      )
    );
    expect(update).toMatchObject({ type: 'tool_call_update', status: 'completed' });
    expect(JSON.stringify(update).length).toBeLessThan(2_000_000);
  });

  test('a first turn reports the usage of its result, a resumed turn the sum of its steps', () => {
    const mapper = new TurnMapper();
    replay(
      mapper,
      events(
        step({
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          usage: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 100 },
        }),
        step({
          step_index: 2,
          state: 'DONE',
          step_type: 'agent_response',
          usage: { input_tokens: 5, output_tokens: 6 },
        }),
        result({ usage: { input_tokens: 900, output_tokens: 90, cache_read_tokens: 9000 } })
      )
    );
    expect(mapper.turnUsage(true)).toEqual({ input: 115, output: 10, cacheRead: 100, total: 125 });
    expect(mapper.turnUsage(false)).toEqual({
      input: 9900,
      output: 90,
      cacheRead: 9000,
      total: 9990,
    });
  });
});

describe('toTokenUsage', () => {
  test('needs both counts, and leaves cacheRead out when agy did not report it', () => {
    expect(toTokenUsage(undefined)).toBeUndefined();
    expect(toTokenUsage({ input_tokens: 3 })).toBeUndefined();
    expect(toTokenUsage({ input_tokens: 3, output_tokens: 2 })).toEqual({
      input: 3,
      output: 2,
      total: 5,
    });
  });
});

describe('parseJsonObjectReply', () => {
  test.each([
    ['{"a":1}', { a: 1 }],
    ['```json\n{"a":1}\n```', { a: 1 }],
    ['```\n{"a":1}\n```', { a: 1 }],
    ['Here is the answer:\n{"a":{"b":[1,2]}}', { a: { b: [1, 2] } }],
  ])('reads %j', (text, expected) => {
    expect(parseJsonObjectReply(text)).toEqual(expected);
  });

  test.each(['', 'ok', '[1,2]', '"text"', '42', '{"a":', 'null'])('rejects %j', text => {
    expect(parseJsonObjectReply(text)).toBeUndefined();
  });
});

describe('successResult', () => {
  const finished = (fields: object): TurnMapper => {
    const mapper = new TurnMapper();
    replay(mapper, events(init, result(fields)));
    return mapper;
  };

  test('prefers the structured output agy validated over the reply text', () => {
    const mapper = finished({ response: '{"a":2}', structured_output: { a: 1 } });
    const chunk = successResult(mapper, mapper.result!, {
      resumeSessionId: undefined,
      wantsStructuredOutput: true,
    });
    expect(chunk).toEqual({
      type: 'result',
      sessionId: ID,
      text: '{"a":2}',
      structuredOutput: { a: 1 },
      stopReason: 'end_turn',
    });
  });

  test('reads the reply as JSON only when a schema was asked for', () => {
    const mapper = finished({ response: '{"a":2}' });
    const request = { resumeSessionId: undefined };
    expect(
      successResult(mapper, mapper.result!, { ...request, wantsStructuredOutput: true })
        .structuredOutput
    ).toEqual({ a: 2 });
    expect(
      successResult(mapper, mapper.result!, { ...request, wantsStructuredOutput: false })
    ).not.toHaveProperty('structuredOutput');
  });

  test('says whether the conversation it was asked to resume is the one that ran', () => {
    const mapper = finished({ response: 'ok' });
    const resumed = (resumeSessionId: string): boolean | undefined =>
      successResult(mapper, mapper.result!, { resumeSessionId, wantsStructuredOutput: false })
        .resumed;
    expect(resumed(ID)).toBe(true);
    expect(resumed('another-conversation')).toBe(false);
  });
});

describe('deniedActionsWarning', () => {
  test('names each denied action and how to allow it', () => {
    expect(deniedActionsWarning({ status: 'SUCCESS' })).toBeUndefined();
    const warning = deniedActionsWarning({
      status: 'SUCCESS',
      denied_actions: [{ action: 'command(git push)', display_name: 'run_command' }, {}],
    });
    expect(warning?.code).toBe('agy.actions_denied');
    expect(warning?.message).toContain('2 action(s)');
    expect(warning?.message).toContain('run_command (command(git push))');
    expect(warning?.message).toContain('permissionMode');
  });
});
