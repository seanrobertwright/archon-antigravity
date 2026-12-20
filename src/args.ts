import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  systemPromptText,
  type SendQueryOptions,
} from '@archon/provider-contract';
import type { AgyConfig, AgyEffort, AgyPermissionMode } from './config';

export interface TurnFiles {
  jsonSchemaPath?: string;
  settingsPath?: string;
  cleanup(): Promise<void>;
}

/**
 * Writes the output schema and the per-turn settings to a private temp folder. agy takes
 * either as inline JSON or as a file path; a file keeps JSON out of the command line,
 * where Windows quoting and its length limit could damage it.
 */
export async function prepareTurnFiles(input: {
  outputSchema: Record<string, unknown> | undefined;
  settings: Record<string, unknown> | undefined;
}): Promise<TurnFiles> {
  const hasSettings = input.settings !== undefined && Object.keys(input.settings).length > 0;
  if (input.outputSchema === undefined && !hasSettings) {
    return { cleanup: async () => undefined };
  }
  const dir = await mkdtemp(join(tmpdir(), 'archon-agy-'));
  const files: TurnFiles = {
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
  try {
    if (input.outputSchema !== undefined) {
      files.jsonSchemaPath = join(dir, 'output-schema.json');
      await writeFile(files.jsonSchemaPath, JSON.stringify(input.outputSchema));
    }
    if (hasSettings) {
      files.settingsPath = join(dir, 'settings.json');
      await writeFile(files.settingsPath, JSON.stringify(input.settings));
    }
  } catch (error) {
    await files.cleanup();
    throw error;
  }
  return files;
}

export interface TurnArgsInput {
  model: string | undefined;
  effort: AgyEffort | undefined;
  resumeSessionId: string | undefined;
  permissionMode: AgyPermissionMode;
  config: Pick<AgyConfig, 'additionalDirectories' | 'sandbox' | 'agent' | 'disableSlashCommands'>;
  files: Pick<TurnFiles, 'jsonSchemaPath' | 'settingsPath'>;
}

/**
 * The flags of one turn. Stream-JSON on both sides: the prompt goes in as one line on
 * stdin, so it never meets the command line, and agy exits when the turn completes.
 */
export function buildTurnArgs(input: TurnArgsInput): string[] {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (input.model !== undefined) args.push('--model', input.model);
  if (input.effort !== undefined) args.push('--effort', input.effort);
  if (input.resumeSessionId !== undefined) args.push('--conversation', input.resumeSessionId);
  if (input.permissionMode === 'bypass') args.push('--dangerously-skip-permissions');
  else if (input.permissionMode !== 'default') args.push('--mode', input.permissionMode);
  if (input.files.jsonSchemaPath !== undefined) args.push('--json-schema', input.files.jsonSchemaPath);
  if (input.files.settingsPath !== undefined) args.push('--settings', input.files.settingsPath);
  for (const directory of input.config.additionalDirectories ?? []) {
    args.push('--add-dir', directory);
  }
  if (input.config.sandbox === true) args.push('--sandbox');
  if (input.config.agent !== undefined) args.push('--agent', input.config.agent);
  if (input.config.disableSlashCommands === true) args.push('--disable-slash-commands');
  return args;
}

/**
 * agy has no system-prompt flag, so Archon's instructions lead the user message, as
 * Archon's Codex provider does. A system prompt takes precedence over `appendSystemPrompt`.
 */
export function buildEffectivePrompt(
  prompt: string,
  options: Pick<SendQueryOptions, 'systemPrompt' | 'appendSystemPrompt'> | undefined
): string {
  const systemText =
    options?.systemPrompt !== undefined
      ? systemPromptText(options.systemPrompt)
      : options?.appendSystemPrompt;
  if (systemText === undefined || systemText.trim() === '') return prompt;
  return `${systemText}

---

${prompt}`;
}

/** The JSON Schema the reply must meet. Archon sends it only as `outputFormat`. */
export function requestOutputSchema(
  options: Pick<SendQueryOptions, 'outputFormat'> | undefined
): Record<string, unknown> | undefined {
  return options?.outputFormat?.schema;
}
