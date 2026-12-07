import { describe, expect, test } from 'bun:test';
import type { ExecResult } from '../src/process';
import { exhaustedQuota, quotaSummary, readAccountUsage, type QuotaGroup } from '../src/quota';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const LATER = '2026-12-08T00:00:00Z';
const MUCH_LATER = '2026-12-13T00:00:00Z';
const PAST = '2026-12-01T00:00:00Z';

function exec(fields: Partial<ExecResult>): ExecResult {
  return { code: 0, signal: null, stderr: '', stdout: '', timedOut: false, ...fields };
}
// Group and bucket names here are made up: only the field layout is agy's.
function group(name: string, description: string, fractions: [number, number], resets = [LATER, MUCH_LATER]): QuotaGroup {
  return {
    name,
    description,
    buckets: [
      { id: 'five_hour', name: 'Five hour limit', window: '5h', remaining_fraction: fractions[0], reset_time: resets[0] },
      { id: 'weekly', name: 'Weekly limit', window: 'weekly', remaining_fraction: fractions[1], reset_time: resets[1] },
    ],
  };
}
const report = (groups: QuotaGroup[]): string =>
  JSON.stringify({ status: 'SUCCESS', command: { data: { groups } } });

describe('readAccountUsage', () => {
  test('reads the groups of a successful report, with or without lines before it', () => {
    const groups = [group('Gemini Models', 'Gemini 4 Neon, Gemini 4 Carbon', [1, 0.5])];
    expect(readAccountUsage(exec({ stdout: report(groups) }))).toEqual({ state: 'ok', groups });
    expect(readAccountUsage(exec({ stdout: `notice\n${report(groups)}\n` }))).toEqual({
      state: 'ok',
      groups,
    });
  });

  test('an agy without the command is unsupported, not a failure', () => {
    expect(readAccountUsage(exec({ code: 2, stderr: 'unknown command "usage"' }))).toEqual({
      state: 'unsupported',
    });
  });

  test('every other outcome is a failure with what agy said', () => {
    expect(
      readAccountUsage(exec({ stdout: JSON.stringify({ status: 'ERROR', error: ' not signed in ' }) }))
    ).toEqual({ state: 'failed', evidence: 'not signed in' });
    expect(readAccountUsage(exec({ stdout: JSON.stringify({ status: 'SUCCESS' }) }))).toEqual({
      state: 'failed',
      evidence: 'agy usage reported status SUCCESS',
    });
    expect(readAccountUsage(exec({ code: 1, stdout: 'boom' }))).toEqual({
      state: 'failed',
      evidence: 'agy usage exited with code 1',
    });
    expect(readAccountUsage(exec({ timedOut: true, code: null }))).toEqual({
      state: 'failed',
      evidence: 'agy usage timed out',
    });
    const spawnError = Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
    expect(readAccountUsage(exec({ code: null, spawnError }))).toEqual({
      state: 'failed',
      evidence: 'agy could not be started (ENOENT)',
    });
  });
});

describe('exhaustedQuota', () => {
  const gemini = (fractions: [number, number], resets?: string[]): QuotaGroup =>
    group('Gemini Models', 'Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen', fractions, resets);
  const other = (fractions: [number, number]): QuotaGroup =>
    group('Other Models', 'Claude Opus 5.5, Claude Sonnet 5.5', fractions);

  test('is the used-up bucket of the group that names the model family', () => {
    expect(exhaustedQuota([gemini([0, 0.4]), other([1, 1])], 'Gemini 4 Neon', NOW)).toEqual({
      evidence: 'quota used up: Gemini Models (Five hour limit)',
      resetAt: LATER,
    });
  });

  test('takes the latest reset when more than one bucket is used up', () => {
    expect(exhaustedQuota([gemini([0, 0])], 'Gemini 4 Carbon', NOW)).toEqual({
      evidence: 'quota used up: Gemini Models (Five hour limit, Weekly limit)',
      resetAt: MUCH_LATER,
    });
  });

  test('gives no reset time that has passed or is not a timestamp', () => {
    expect(exhaustedQuota([gemini([0, 1], [PAST, MUCH_LATER])], 'Gemini 4 Neon', NOW)).toEqual({
      evidence: 'quota used up: Gemini Models (Five hour limit)',
    });
    expect(exhaustedQuota([gemini([0, 1], ['soon', MUCH_LATER])], 'Gemini 4 Neon', NOW)).toEqual({
      evidence: 'quota used up: Gemini Models (Five hour limit)',
    });
  });

  test('another group being used up says nothing about this model', () => {
    expect(exhaustedQuota([gemini([1, 0.4]), other([0, 0])], 'Gemini 4 Neon', NOW)).toBeUndefined();
  });

  test('for a model no group names, only every group being used up counts', () => {
    expect(exhaustedQuota([gemini([0, 1]), other([1, 1])], undefined, NOW)).toBeUndefined();
    expect(exhaustedQuota([gemini([0, 1]), other([1, 1])], 'My Custom Model', NOW)).toBeUndefined();
    expect(exhaustedQuota([gemini([0, 1]), other([1, 0])], 'My Custom Model', NOW)).toEqual({
      evidence:
        'quota used up: Gemini Models (Five hour limit); quota used up: Other Models (Weekly limit)',
      resetAt: MUCH_LATER,
    });
    expect(exhaustedQuota([], 'Gemini 4 Neon', NOW)).toBeUndefined();
  });

  test('a bucket that reports no fraction is not taken as used up', () => {
    const silent: QuotaGroup = { name: 'Gemini Models', description: 'Gemini 4 Neon', buckets: [{ id: 'weekly' }] };
    expect(exhaustedQuota([silent], 'Gemini 4 Neon', NOW)).toBeUndefined();
  });
});

describe('quotaSummary', () => {
  test('is one line of what is left per group', () => {
    expect(
      quotaSummary([
        group('Gemini Models', 'Gemini 4 Neon', [0.97, 0.451]),
        { name: 'Other Models', buckets: [] },
      ])
    ).toBe('Gemini Models: 5h 97% left, weekly 45% left; Other Models: no limits reported');
  });
});
