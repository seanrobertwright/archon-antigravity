import {
  normalizedConfigString,
  snapshotConfigSchema,
  withConfigError,
} from '@archon/provider-contract';
import { z } from 'zod';

/** The values `agy --effort` accepts (agy 1.5.25 help). A model lists the rungs it supports. */
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AgyEffort = (typeof AGY_EFFORTS)[number];

/**
 * How agy answers its own tool-permission prompts in a headless turn:
 *  - `bypass`        `--dangerously-skip-permissions`: every tool call is approved.
 *  - `auto`, `accept-edits`, `plan`   agy's `--mode` of that name.
 *  - `default`       no flag: agy uses its settings, and denies what it would have asked about.
 */
export const AGY_PERMISSION_MODES = ['bypass', 'auto', 'accept-edits', 'plan', 'default'] as const;
export type AgyPermissionMode = (typeof AGY_PERMISSION_MODES)[number];
export const DEFAULT_PERMISSION_MODE: AgyPermissionMode = 'bypass';

const configString = normalizedConfigString(
  withConfigError('expected a non-blank string', error => z.string().regex(/\S/, error)),
  'trim'
);

/** Settings a run snapshot keeps, so a resumed run behaves as the first attempt did. */
const portableFields = {
  /** A model id from `agy models`, with or without its effort suffix. */
  model: configString.optional(),
  effort: withConfigError(`expected ${AGY_EFFORTS.join(', ')}`, error =>
    z.enum(AGY_EFFORTS, { error })
  ).optional(),
  permissionMode: withConfigError(`expected ${AGY_PERMISSION_MODES.join(', ')}`, error =>
    z.enum(AGY_PERMISSION_MODES, { error })
  ).optional(),
};

/** Settings that belong to one machine or install and stay out of the snapshot. */
const localFields = {
  /** Path to the agy executable. `AGY_BIN_PATH` in the environment wins over it. */
  agyBinaryPath: configString.optional(),
  /** Extra workspace directories, one `--add-dir` each. */
  additionalDirectories: z.array(configString).optional(),
  /** Run agy with `--sandbox` (its own terminal restrictions). */
  sandbox: z.boolean().optional(),
  /** An agy agent name for `--agent`. */
  agent: configString.optional(),
  /** agy `settings.json` keys applied to each turn through `--settings`, never saved. */
  settings: z.record(z.string(), z.unknown()).optional(),
  /** Pass `--disable-slash-commands`, so a prompt starting with `/` is plain text. */
  disableSlashCommands: z.boolean().optional(),
};

const fields = { ...portableFields, ...localFields };

export const configSchemas = {
  install: z.strictObject(fields),
  run: z.strictObject(fields),
  snapshot: snapshotConfigSchema(portableFields, localFields),
};

export type AgyConfig = z.output<typeof configSchemas.install>;

type ConfigPath = readonly PropertyKey[];

/** Deeper paths first, and higher array indices first, so a removal never shifts a later one. */
function compareRemovalOrder(a: ConfigPath, b: ConfigPath): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i], b[i]];
    if (x === y) continue;
    return typeof x === 'number' && typeof y === 'number' ? y - x : String(x) < String(y) ? -1 : 1;
  }
  return b.length - a.length;
}

function removeAt(root: unknown, path: ConfigPath): boolean {
  let parent = root;
  for (const key of path.slice(0, -1)) {
    if (parent === null || typeof parent !== 'object') return false;
    parent = (parent as Record<PropertyKey, unknown>)[key];
  }
  const last = path.at(-1);
  if (
    last === undefined ||
    parent === null ||
    typeof parent !== 'object' ||
    !Object.hasOwn(parent, last)
  )
    return false;
  if (Array.isArray(parent)) parent.splice(Number(last), 1);
  else delete (parent as Record<PropertyKey, unknown>)[last];
  return true;
}

/**
 * Lenient parse for the turn path, as Archon's own providers do: every value the schema
 * rejects is removed and the rest is used, so a bad `assistants.agy` entry cannot block a
 * run. Archon's strict check at config load is where the operator hears why a value is
 * wrong; this returns only the dropped paths, never their values.
 */
export function parseAgyConfig(raw: Record<string, unknown> | undefined): {
  config: AgyConfig;
  dropped: string[];
} {
  const dropped: string[] = [];
  const value: unknown = structuredClone(raw ?? {});
  for (;;) {
    const parsed = configSchemas.install.safeParse(value);
    if (parsed.success) return { config: parsed.data, dropped };
    const paths = parsed.error.issues.flatMap(issue =>
      issue.code === 'unrecognized_keys'
        ? issue.keys.map(key => [...issue.path, key])
        : [issue.path]
    );
    const removed = paths.sort(compareRemovalOrder).filter(path => removeAt(value, path));
    dropped.push(...removed.map(path => path.map(String).join('.')));
    if (removed.length === 0) {
      dropped.push('<all>');
      return { config: configSchemas.install.parse({}), dropped };
    }
  }
}
