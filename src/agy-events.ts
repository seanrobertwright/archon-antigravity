import { z } from 'zod';

/**
 * The stream-JSON events `agy --output-format stream-json` writes, one object per line:
 * `init`, then `step_update`s, then `result`. Shapes were recorded from agy 1.5.15 and
 * 1.5.25. Every object is loose and nearly every field optional, so a newer agy that
 * adds fields or events still parses; an event this file does not know is skipped.
 */

export const agyUsageSchema = z.looseObject({
  /** Excludes cache reads. */
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  thinking_tokens: z.number().optional(),
  cache_read_tokens: z.number().optional(),
  /** `input_tokens + output_tokens`. */
  total_tokens: z.number().optional(),
});
export type AgyUsage = z.infer<typeof agyUsageSchema>;

const initEventSchema = z.looseObject({
  event: z.literal('init'),
  conversation_id: z.string().optional(),
  init: z
    .looseObject({
      model: z.string().optional(),
      cwd: z.string().optional(),
      permission_mode: z.string().optional(),
    })
    .optional(),
});

const stepUpdateEventSchema = z.looseObject({
  event: z.literal('step_update'),
  step_update: z.looseObject({
    conversation_id: z.string().optional(),
    step_index: z.number(),
    /** `ACTIVE`, `DONE` or `ERROR`. */
    state: z.string(),
    /** Seen: `user_input`, `agent_response`, `tool`, `system_message`, `finish`, `checkpoint`. */
    step_type: z.string(),
    tool_name: z.string().optional(),
    text_delta: z.string().optional(),
    usage: agyUsageSchema.optional(),
    tool_info: z
      .looseObject({
        name: z.string().optional(),
        parameters: z.json().optional(),
        output: z.string().optional(),
        error: z
          .looseObject({ type: z.string().optional(), message: z.string().optional() })
          .optional(),
      })
      .optional(),
  }),
});

const resultEventSchema = z.looseObject({
  event: z.literal('result'),
  result: z.looseObject({
    conversation_id: z.string().optional(),
    /** `SUCCESS`, `ERROR`, `CANCELED`, `INTERRUPTED`, `INVALID`, `WAITING` or `RUNNING`. */
    status: z.string(),
    response: z.string().optional(),
    error: z.string().optional(),
    /** Counts the whole conversation when the turn resumed one. */
    usage: agyUsageSchema.optional(),
    structured_output: z.unknown().optional(),
    denied_actions: z
      .array(
        z.looseObject({ action: z.string().optional(), display_name: z.string().optional() })
      )
      .optional(),
  }),
});

export const agyEventSchema = z.discriminatedUnion('event', [
  initEventSchema,
  stepUpdateEventSchema,
  resultEventSchema,
]);
export type AgyEvent = z.infer<typeof agyEventSchema>;
export type AgyResult = z.infer<typeof resultEventSchema>['result'];

/** One stdout line as an event, or `undefined` for a line that is not a known event. */
export function parseAgyEvent(line: string): AgyEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = agyEventSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** The user message a stream-JSON turn reads from stdin. */
export function userMessageLine(prompt: string): string {
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
}
