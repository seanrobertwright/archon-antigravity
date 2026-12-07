import {
  truncateToolOutput,
  type ProviderChunk,
  type ProviderWarning,
  type TokenUsage,
} from '@archon/provider-contract';
import type { AgyEvent, AgyResult, AgyUsage } from './agy-events';
import type { ResultChunk } from './failure';

type StepUpdate = Extract<AgyEvent, { event: 'step_update' }>['step_update'];

/**
 * agy counts cache reads apart from `input_tokens`; Archon's `input` is gross, with the
 * cached part repeated in `cacheRead`. `output_tokens` is taken to include thinking
 * tokens: agy's own `total_tokens` is input plus output, with nothing added for thinking.
 */
export function toTokenUsage(usage: AgyUsage | undefined): TokenUsage | undefined {
  if (usage?.input_tokens === undefined || usage.output_tokens === undefined) return undefined;
  const input = usage.input_tokens + (usage.cache_read_tokens ?? 0);
  const tokens: TokenUsage = { input, output: usage.output_tokens };
  if (usage.cache_read_tokens !== undefined) tokens.cacheRead = usage.cache_read_tokens;
  tokens.total = input + usage.output_tokens;
  return tokens;
}

/** What a reader shows beside the tool name: the command line of a shell call. */
function toolTitle(parameters: unknown): string | undefined {
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return undefined;
  }
  const commandLine = (parameters as Record<string, unknown>).CommandLine;
  return typeof commandLine === 'string' && commandLine.trim() !== '' ? commandLine : undefined;
}

/**
 * Maps one agy turn's events to Archon chunks. Pure: it reads events and returns chunks,
 * so recorded agy output can be replayed through it.
 *
 *  - `init` announces the conversation as the `session` chunk.
 *  - An `agent_response` step streams text deltas; the whole block is sent when the step
 *    ends, as the contract wants blocks rather than deltas.
 *  - A `tool` step is one `tool_call` when first seen and one `tool_call_update` when it
 *    reaches `DONE` or `ERROR`. Its id is the step index, which is unique in a conversation.
 *  - `result` is kept for the caller, which decides success or failure.
 *
 * Other step types (`user_input`, `system_message`, `finish`, `checkpoint`) carry nothing
 * Archon shows. agy streams no reasoning text, so there is no `agent_thought_chunk`.
 */
export class TurnMapper {
  /** The conversation agy confirmed in `init`. */
  conversationId: string | undefined;
  sawInit = false;
  /** The model `init` names: the id agy was asked for, or its own default. */
  initModel: string | undefined;
  result: AgyResult | undefined;

  private sessionAnnounced = false;
  private readonly pendingText = new Map<number, string>();
  private readonly openTools = new Map<number, string>();
  private readonly closedTools = new Set<number>();
  private stepUsage: AgyUsage | undefined;

  /** Whether a tool call has started and not ended: agy is working, however quiet it is. */
  get hasOpenTools(): boolean {
    return this.openTools.size > 0;
  }

  push(event: AgyEvent): ProviderChunk[] {
    switch (event.event) {
      case 'init':
        return this.onInit(event);
      case 'step_update':
        return this.onStep(event.step_update);
      case 'result':
        this.result = event.result;
        return [];
    }
  }

  /** Ends the stream of events: sends text still buffered and closes calls left open. */
  drain(): ProviderChunk[] {
    const chunks = this.flushText();
    for (const toolCallId of this.openTools.values()) {
      chunks.push({ type: 'tool_call_update', toolCallId, status: 'cancelled' });
    }
    for (const stepIndex of this.openTools.keys()) this.closedTools.add(stepIndex);
    this.openTools.clear();
    return chunks;
  }

  /**
   * Usage of this turn alone. agy's `result.usage` counts the whole conversation once a
   * turn resumes one, so a resumed turn reports the sum of its own steps instead.
   */
  turnUsage(resumed: boolean): TokenUsage | undefined {
    const ofSteps = toTokenUsage(this.stepUsage);
    return resumed ? ofSteps : (toTokenUsage(this.result?.usage) ?? ofSteps);
  }

  private onInit(event: Extract<AgyEvent, { event: 'init' }>): ProviderChunk[] {
    this.sawInit = true;
    this.initModel = event.init?.model || undefined;
    if (!event.conversation_id || this.sessionAnnounced) return [];
    this.conversationId = event.conversation_id;
    this.sessionAnnounced = true;
    return [{ type: 'session', sessionId: event.conversation_id }];
  }

  private onStep(step: StepUpdate): ProviderChunk[] {
    const ended = step.state === 'DONE' || step.state === 'ERROR';
    if (step.usage) this.addUsage(step.usage);
    if (step.step_type === 'agent_response') {
      if (step.text_delta) {
        this.pendingText.set(
          step.step_index,
          (this.pendingText.get(step.step_index) ?? '') + step.text_delta
        );
      }
      return ended ? this.flushText(step.step_index) : [];
    }
    if (step.step_type === 'tool') return this.onToolStep(step, ended);
    return [];
  }

  private onToolStep(step: StepUpdate, ended: boolean): ProviderChunk[] {
    if (this.closedTools.has(step.step_index)) return [];
    const chunks: ProviderChunk[] = [];
    let toolCallId = this.openTools.get(step.step_index);
    if (toolCallId === undefined) {
      // A tool starts a new block: text streamed so far is complete.
      chunks.push(...this.flushText());
      toolCallId = `agy-step-${String(step.step_index)}`;
      this.openTools.set(step.step_index, toolCallId);
      const call: Extract<ProviderChunk, { type: 'tool_call' }> = {
        type: 'tool_call',
        toolCallId,
        name: step.tool_info?.name ?? step.tool_name ?? 'tool',
      };
      const title = toolTitle(step.tool_info?.parameters);
      if (title !== undefined) call.title = title;
      if (step.tool_info?.parameters !== undefined) call.rawInput = step.tool_info.parameters;
      chunks.push(call);
    }
    if (!ended) return chunks;
    const failed = step.state === 'ERROR';
    const text = failed
      ? (step.tool_info?.error?.message ?? step.tool_info?.output)
      : step.tool_info?.output;
    chunks.push({
      type: 'tool_call_update',
      toolCallId,
      status: failed ? 'failed' : 'completed',
      ...(text !== undefined ? truncateToolOutput(text) : {}),
    });
    this.openTools.delete(step.step_index);
    this.closedTools.add(step.step_index);
    return chunks;
  }

  /** Sends buffered reply text as whole blocks: one step's, or every step's. */
  private flushText(stepIndex?: number): ProviderChunk[] {
    const indexes =
      stepIndex === undefined ? [...this.pendingText.keys()].sort((a, b) => a - b) : [stepIndex];
    const chunks: ProviderChunk[] = [];
    for (const index of indexes) {
      const text = this.pendingText.get(index);
      this.pendingText.delete(index);
      if (text !== undefined && text.trim() !== '') {
        chunks.push({ type: 'agent_message_chunk', text });
      }
    }
    return chunks;
  }

  private addUsage(usage: AgyUsage): void {
    const sum = (a: number | undefined, b: number | undefined): number | undefined =>
      a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
    const total = this.stepUsage ?? {};
    this.stepUsage = {
      input_tokens: sum(total.input_tokens, usage.input_tokens),
      output_tokens: sum(total.output_tokens, usage.output_tokens),
      thinking_tokens: sum(total.thinking_tokens, usage.thinking_tokens),
      cache_read_tokens: sum(total.cache_read_tokens, usage.cache_read_tokens),
    };
  }
}

/**
 * Reads a reply as the JSON object a schema asked for, for a turn whose result carries no
 * `structured_output`. Accepts the object alone, in a code fence, or after a preamble;
 * anything else is `undefined`, and Archon then asks the session again.
 */
export function parseJsonObjectReply(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?\s*```\s*$/, '')
    .trim();
  const candidates = [cleaned];
  const firstBrace = cleaned.indexOf('{');
  if (firstBrace > 0) candidates.push(cleaned.slice(firstBrace));
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // Not JSON: try the next candidate.
    }
  }
  return undefined;
}

/**
 * The warning for actions agy denied because a headless turn cannot answer its permission
 * prompt. agy still reports such a turn as a success, often with an empty reply.
 */
export function deniedActionsWarning(result: AgyResult): ProviderWarning | undefined {
  const denied = result.denied_actions ?? [];
  if (denied.length === 0) return undefined;
  const names = denied.map(entry => {
    const name = entry.display_name ?? entry.action ?? 'action';
    return entry.action && entry.action !== name ? `${name} (${entry.action})` : name;
  });
  return {
    code: 'agy.actions_denied',
    message: `agy denied ${String(denied.length)} action(s) that needed a permission it cannot ask for in a headless turn: ${names.join(', ')}. Allow them under permissions.allow in assistants.agy.settings or agy's settings.json, or set assistants.agy.permissionMode to bypass.`,
  };
}

/** The `result` chunk of a turn agy reported as `SUCCESS`. */
export function successResult(
  mapper: TurnMapper,
  result: AgyResult,
  request: { resumeSessionId: string | undefined; wantsStructuredOutput: boolean }
): ResultChunk {
  const chunk: ResultChunk = { type: 'result' };
  const sessionId = result.conversation_id || mapper.conversationId;
  if (sessionId) chunk.sessionId = sessionId;
  chunk.text = result.response ?? '';
  const tokens = mapper.turnUsage(request.resumeSessionId !== undefined);
  if (tokens) chunk.tokens = tokens;
  if (result.structured_output !== undefined && result.structured_output !== null) {
    chunk.structuredOutput = result.structured_output;
  } else if (request.wantsStructuredOutput) {
    const parsed = parseJsonObjectReply(result.response ?? '');
    if (parsed !== undefined) chunk.structuredOutput = parsed;
  }
  chunk.stopReason = 'end_turn';
  // agy either restores the conversation it was given or fails the turn; a different id
  // would mean it started a fresh one.
  if (request.resumeSessionId !== undefined) {
    chunk.resumed = sessionId === request.resumeSessionId;
  }
  return chunk;
}
