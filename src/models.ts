import { clampEffort, isEffortRung, type ProviderWarning } from '@archon/provider-contract';
import { AGY_EFFORTS, type AgyEffort } from './config';

export interface CatalogModel {
  id: string;
  label?: string;
}

/**
 * What `agy models` lists. Most ids are `<base>-<effort>`, such as `gemini-4-neon-high`,
 * and agy also accepts the base with `--effort`. Ids without an effort suffix, such as
 * the orchestrators, take no effort.
 */
export interface ModelCatalog {
  models: CatalogModel[];
  /** Base id to the efforts that base lists, weakest first. */
  efforts: Map<string, AgyEffort[]>;
}

function splitEffortSuffix(id: string): { base: string; effort: AgyEffort } | undefined {
  for (const effort of AGY_EFFORTS) {
    const suffix = `-${effort}`;
    if (id.endsWith(suffix) && id.length > suffix.length) {
      return { base: id.slice(0, -suffix.length), effort };
    }
  }
  return undefined;
}

/** Parses the stdout of `agy models`: one `id<TAB>label` per line. */
export function parseModelCatalog(stdout: string): ModelCatalog {
  const models: CatalogModel[] = [];
  const listed = new Map<string, Set<AgyEffort>>();
  for (const line of stdout.split(/\r?\n/)) {
    const [rawId = '', ...rest] = line.split('\t');
    const id = rawId.trim();
    // An id is one token; anything else on stdout is not a model line.
    if (id === '' || /\s/.test(id)) continue;
    const label = rest.join('\t').trim();
    models.push(label ? { id, label } : { id });
    const split = splitEffortSuffix(id);
    if (split) {
      const efforts = listed.get(split.base) ?? new Set<AgyEffort>();
      efforts.add(split.effort);
      listed.set(split.base, efforts);
    }
  }
  const efforts = new Map<string, AgyEffort[]>();
  for (const [base, set] of listed) {
    efforts.set(
      base,
      AGY_EFFORTS.filter(effort => set.has(effort))
    );
  }
  return { models, efforts };
}

/** Whether agy lists the id, either exactly or as the base of effort-suffixed ids. */
export function catalogHasModel(catalog: ModelCatalog, model: string): boolean {
  return catalog.efforts.has(model) || catalog.models.some(entry => entry.id === model);
}

/** The label of the model's family, such as `Gemini 4 Neon` for `gemini-4-neon-high`. */
export function modelFamilyLabel(catalog: ModelCatalog, model: string): string | undefined {
  const base = catalog.efforts.has(model) ? model : (splitKnownSuffix(catalog, model)?.base ?? '');
  const entry =
    catalog.models.find(candidate => candidate.id === model) ??
    catalog.models.find(candidate => splitEffortSuffix(candidate.id)?.base === base);
  // Labels of effort-suffixed ids end in the effort, as in `Gemini 4 Neon (High)`.
  const label = entry?.label?.replace(/\s*\([^()]*\)\s*$/, '').trim();
  return label || undefined;
}

function splitKnownSuffix(
  catalog: ModelCatalog,
  model: string
): { base: string; effort: AgyEffort } | undefined {
  const split = splitEffortSuffix(model);
  return split && catalog.efforts.has(split.base) ? split : undefined;
}

export interface ModelSelection {
  /** The value for `--model`; absent leaves agy on the model its own settings name. */
  model?: string;
  /** The value for `--effort`; absent leaves the effort to the model id or to agy. */
  effort?: AgyEffort;
  warnings: ProviderWarning[];
}

/**
 * Turns Archon's model and effort into agy's flags. agy refuses an effort beside an id
 * that already ends in one, and refuses an effort the model does not list, so the
 * effort is clamped to the model's own rungs, weaker first, and the suffix is dropped
 * when an effort is applied. Without a catalog nothing can be checked: the request is
 * passed on as written.
 */
export function selectModel(
  model: string | undefined,
  requestedEffort: unknown,
  catalog: ModelCatalog | undefined
): ModelSelection {
  const warnings: ProviderWarning[] = [];
  if (requestedEffort === undefined) return { model, warnings };
  if (!isEffortRung(requestedEffort)) {
    warnings.push({
      code: 'agy.effort_unrecognized',
      message: 'The requested effort is not on the effort ladder and was ignored.',
    });
    return { model, warnings };
  }
  if (model === undefined) {
    warnings.push({
      code: 'agy.effort_ignored',
      message: `Effort "${requestedEffort}" was ignored because no model is set: the efforts agy accepts depend on the model. Set a model to apply an effort.`,
    });
    return { warnings };
  }

  const suffixed = catalog ? splitKnownSuffix(catalog, model) : splitEffortSuffix(model);
  const base = catalog?.efforts.has(model) ? model : (suffixed?.base ?? model);
  const supported = catalog ? catalog.efforts.get(base) : AGY_EFFORTS;
  if (supported === undefined || supported.length === 0) {
    // In the catalog without effort variants (an orchestrator), or not in it at all (a
    // custom model from the user's agy settings): nothing says an effort is accepted.
    warnings.push({
      code: 'agy.effort_ignored',
      message: `Effort "${requestedEffort}" was ignored: agy lists no effort levels for model "${model}".`,
    });
    return { model, warnings };
  }
  const effort = clampEffort(requestedEffort, supported);
  if (effort === undefined) return { model, warnings };
  if (effort !== requestedEffort) {
    warnings.push({
      code: 'agy.effort_clamped',
      message: `Effort "${requestedEffort}" is not offered for model "${base}"; using "${effort}" (offered: ${supported.join(', ')}).`,
    });
  }
  return { model: base, effort, warnings };
}
