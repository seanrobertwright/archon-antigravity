import { providerFailureSchema } from '@archon/provider-contract';
import { z } from 'zod';
import type { ExecResult } from './process';

/**
 * `agy usage --json` (agy 1.5.22 and later): the signed-in account's quota, as groups of
 * models that share a weekly and a five-hour bucket. Reading it starts no model session.
 */
const bucketSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  window: z.string().optional(),
  remaining_fraction: z.number().optional(),
  reset_time: z.string().optional(),
});
const groupSchema = z.looseObject({
  name: z.string().optional(),
  /** Names the model families in the group, such as `Gemini 4 Neon`. */
  description: z.string().optional(),
  buckets: z.array(bucketSchema).optional(),
});
const usageReportSchema = z.looseObject({
  status: z.string(),
  error: z.string().optional(),
  command: z
    .looseObject({
      data: z.looseObject({ groups: z.array(groupSchema).optional() }).optional(),
    })
    .optional(),
});
export type QuotaGroup = z.infer<typeof groupSchema>;

export type AccountUsage =
  /** agy answered for the signed-in account. */
  | { state: 'ok'; groups: QuotaGroup[] }
  /** This agy has no `usage` command. */
  | { state: 'unsupported' }
  /** The command ran and did not answer; `evidence` is agy's own error, when it gave one. */
  | { state: 'failed'; evidence: string };

function parseReport(stdout: string): z.infer<typeof usageReportSchema> | undefined {
  const trimmed = stdout.trim();
  const candidates = [trimmed, trimmed.split(/\r?\n/).at(-1) ?? ''];
  for (const candidate of candidates) {
    try {
      const parsed = usageReportSchema.safeParse(JSON.parse(candidate));
      if (parsed.success) return parsed.data;
    } catch {
      // Not JSON: try the next candidate.
    }
  }
  return undefined;
}

export function readAccountUsage(exec: ExecResult): AccountUsage {
  if (exec.spawnError) {
    return { state: 'failed', evidence: `agy could not be started (${exec.spawnError.code ?? 'error'})` };
  }
  if (exec.timedOut) return { state: 'failed', evidence: 'agy usage timed out' };
  const report = parseReport(exec.stdout);
  if (!report) {
    // Exit code 2 without JSON is agy's flag parser refusing the command: an older agy.
    return exec.code === 2
      ? { state: 'unsupported' }
      : { state: 'failed', evidence: `agy usage exited with code ${String(exec.code)}` };
  }
  const groups = report.command?.data?.groups;
  if (report.status === 'SUCCESS' && groups !== undefined) return { state: 'ok', groups };
  return {
    state: 'failed',
    evidence: report.error?.trim() || `agy usage reported status ${report.status}`,
  };
}

export interface ExhaustedQuota {
  /** Which bucket is used up, in agy's names. */
  evidence: string;
  /** When the last used-up bucket refills. */
  resetAt?: string;
}

function exhaustedIn(group: QuotaGroup, now: number): ExhaustedQuota | undefined {
  const empty = (group.buckets ?? []).filter(
    bucket => bucket.remaining_fraction !== undefined && bucket.remaining_fraction <= 0
  );
  if (empty.length === 0) return undefined;
  const resets = empty
    .map(bucket => bucket.reset_time)
    .filter(
      (time): time is string =>
        time !== undefined &&
        providerFailureSchema.shape.resetAt.safeParse(time).success &&
        Date.parse(time) > now
    )
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const names = empty.map(bucket => bucket.name ?? bucket.id ?? bucket.window ?? 'bucket');
  const exhausted: ExhaustedQuota = {
    evidence: `quota used up: ${group.name ?? 'models'} (${names.join(', ')})`,
  };
  const resetAt = resets.at(-1);
  if (resetAt !== undefined) exhausted.resetAt = resetAt;
  return exhausted;
}

/**
 * Whether the quota the model draws on is used up. The model's group is the one whose
 * description names the model's family label, both as agy prints them. When no group
 * names it, the answer is yes only if every group is used up, which holds for any model.
 * A mismatch therefore reads as "not exhausted", never as a wrong class.
 */
export function exhaustedQuota(
  groups: readonly QuotaGroup[],
  familyLabel: string | undefined,
  now: number = Date.now()
): ExhaustedQuota | undefined {
  const covering =
    familyLabel === undefined
      ? []
      : groups.filter(group => group.description?.includes(familyLabel) === true);
  if (covering.length === 1 && covering[0] !== undefined) return exhaustedIn(covering[0], now);
  if (groups.length === 0) return undefined;
  const all = groups.map(group => exhaustedIn(group, now));
  if (all.some(entry => entry === undefined)) return undefined;
  const found = all.filter((entry): entry is ExhaustedQuota => entry !== undefined);
  const resets = found
    .map(entry => entry.resetAt)
    .filter((time): time is string => time !== undefined)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const exhausted: ExhaustedQuota = { evidence: found.map(entry => entry.evidence).join('; ') };
  // Any group refilling lets some model run again, but this model's group is unknown,
  // so the latest reset is the one that is certain.
  const resetAt = resets.at(-1);
  if (resetAt !== undefined) exhausted.resetAt = resetAt;
  return exhausted;
}

/** A one-line quota summary for diagnostics, such as `Gemini Models: weekly 45%, 5h 97%`. */
export function quotaSummary(groups: readonly QuotaGroup[]): string {
  return groups
    .map(group => {
      const buckets = (group.buckets ?? [])
        .filter(bucket => bucket.remaining_fraction !== undefined)
        .map(
          bucket =>
            `${bucket.window ?? bucket.id ?? 'limit'} ${String(Math.round((bucket.remaining_fraction ?? 0) * 100))}% left`
        );
      return `${group.name ?? 'models'}: ${buckets.join(', ') || 'no limits reported'}`;
    })
    .join('; ');
}
