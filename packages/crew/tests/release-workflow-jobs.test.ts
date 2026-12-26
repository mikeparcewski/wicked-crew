// (#2279) Which jobs of release.yml run for each way `mini-test` can end. The jobs are read from the workflow and their
// `if` lines are evaluated the way GitHub does it: a condition with no status function gets an implied `success()`,
// which looks at every job upstream, not only at the direct needs. That rule is what skipped `version` and `smoke`.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Job { if?: string; needs?: string | string[] }
type Result = 'success' | 'failure' | 'cancelled' | 'skipped';

const JOBS = (parse(readFileSync(new URL('../../../.github/workflows/release.yml', import.meta.url), 'utf8')) as { jobs: Record<string, Job> }).jobs;
const needsOf = (name: string): string[] => [JOBS[name]!.needs ?? []].flat();
const upstream = (name: string): string[] => [...new Set(needsOf(name).flatMap((n) => [n, ...upstream(n)]))];

/** Every job's result when the jobs in `ends` end that way once they run, and every other job that runs succeeds. */
function outcomes(ends: Record<string, Result>, opts: { cancelled?: boolean } = {}): Record<string, Result> {
  const results: Record<string, Result> = {};
  const settle = (name: string): Result => {
    if (results[name] !== undefined) return results[name];
    for (const n of needsOf(name)) settle(n);
    const above = upstream(name).map((n) => results[n]!);
    const expr = (JOBS[name]!.if ?? '').replace(/^\$\{\{([\s\S]*)\}\}$/u, '$1').trim();
    let runs: boolean;
    if (name === 'mini-test') runs = ends[name] !== 'skipped'; // its own `if` is the repository's opt-in variable
    else {
      const js = expr.replace(/needs\.([\w-]+)\.result/gu, (_m, n: string) => {
        if (!needsOf(name).includes(n)) throw new Error(`${name} reads the result of ${n}, which is not in its needs`);
        return JSON.stringify(results[n]);
      });
      const success = !opts.cancelled && above.every((r) => r === 'success');
      const failure = above.includes('failure');
      const said = js === '' || new Function('success', 'failure', 'cancelled', 'always', `return (${js});`)(() => success, () => failure, () => opts.cancelled === true, () => true) as boolean;
      runs = said && (/\b(?:success|failure|cancelled|always)\(\)/u.test(js) || success);
    }
    return (results[name] = runs ? (ends[name] ?? 'success') : 'skipped');
  };
  for (const name of Object.keys(JOBS)) settle(name);
  return results;
}

describe('release.yml: what runs for each end of mini-test (#2279)', () => {
  it.each(['success', 'skipped'] as const)('mini-test %s: the release publishes, and its version check and smoke run', (mini) => {
    expect(outcomes({ 'mini-test': mini })).toMatchObject({ 'mini-test': mini, release: 'success', version: 'success', smoke: 'success' });
  });

  it.each(['failure', 'cancelled'] as const)('mini-test %s: nothing is published, and nothing after the release runs', (mini) => {
    expect(outcomes({ 'mini-test': mini })).toMatchObject({ release: 'skipped', version: 'skipped', smoke: 'skipped' });
  });

  it.each(['success', 'skipped'] as const)('mini-test %s: a failed release has no version check or smoke, and an unserved version no smoke', (mini) => {
    expect(outcomes({ 'mini-test': mini, release: 'failure' })).toMatchObject({ version: 'skipped', smoke: 'skipped' });
    expect(outcomes({ 'mini-test': mini, version: 'failure' })).toMatchObject({ release: 'success', smoke: 'skipped' });
  });

  it('a cancelled run starts none of them', () => {
    expect(outcomes({}, { cancelled: true })).toMatchObject({ release: 'skipped', version: 'skipped', smoke: 'skipped' });
  });

  it('only the release job publishes, and it waits for mini-test', () => {
    const callers = Object.entries(JOBS as Record<string, Job & { uses?: string }>).filter(([, j]) => (j.uses ?? '').includes('/node-release.yml@')).map(([n]) => n);
    expect(callers).toEqual(['release']);
    expect(needsOf('release')).toEqual(['mini-test']);
    expect(JSON.stringify(JOBS)).not.toContain('npm publish');
  });
});
