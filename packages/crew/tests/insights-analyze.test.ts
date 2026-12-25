/**
 * DES-RUNS-REVIEW-001 §4-§5: the run review's numbers, on a fixture run store. A real shift is flagged; noise at
 * small n is not; improvements are reported; recommendations are ranked by impact, capped at five, the rest watched.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { METRICS, MAX_RECOMMENDATIONS, analyze, formatValue, pairPrecision, type Snapshot } from '../src/insights/analyze.js';
import { FACTS_FILE, SNAPSHOT_FILE, runAnalyze, runDirFrom } from '../src/insights/analyze-cli.js';
import { runFactOf, type LooseEvent, type RunFact } from '../src/insights/run-facts.js';
import { MIN_SAMPLE, bootstrapMedianCI, compare, wilson } from '../src/insights/stats.js';
import { removeScratch } from './setup/scratch.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeScratch(d);
});

const H = 3_600_000;
const NOW = Date.parse('2026-10-27T00:00:00Z');
const LEN = 48 * H;
const WINDOW = { startMs: NOW - LEN, endMs: NOW };
const BASELINES = [1, 2, 3, 4].map((i) => ({ startMs: NOW - (i + 1) * LEN, endMs: NOW - i * LEN }));

let seq = 0;
/** One fixture run. `at` = hours before NOW. */
function run(at: number, over: Partial<RunFact> = {}): RunFact {
  seq += 1;
  const createdAtMs = NOW - at * H;
  return {
    id: `run-${seq}`,
    title: `fixture run ${seq}`,
    workflow: 'bug',
    repo: 'core',
    projectId: null,
    agents: ['claude'],
    createdAtMs,
    endedAtMs: createdAtMs + H,
    status: 'completed',
    outcome: 'passed',
    deliverRequested: true,
    delivered: true,
    archived: false,
    timeToPrMs: 60 * 60_000,
    floorMs: 10 * 60_000,
    waitHumanMs: 5 * 60_000,
    overrides: [],
    spendUsd: 2,
    spendReported: true,
    pricedFrames: 1,
    unpricedFrames: 0,
    terminalAtMs: createdAtMs + H,
    tokens: 1000,
    retries: 0,
    stalls: 0,
    benched: [],
    failureSignature: null,
    unresolved: false,
    ...over,
  };
}
const failed = (at: number, over: Partial<RunFact> = {}): RunFact =>
  run(at, { status: 'failed', outcome: 'failed', delivered: false, timeToPrMs: null, failureSignature: 'floor_failed (repo_checks)', unresolved: false, ...over });

function snapshot(runs: RunFact[]): Snapshot {
  return { version: 1, generatedAtMs: NOW, window: WINDOW, baselineWindows: BASELINES, projectIds: [], runs };
}
it('carries the statistic and units beside every metric supplied to the review seat', () => {
  const facts = analyze(snapshot([run(1, { waitHumanMs: 44_097 })]));
  expect(cell(facts, 'wait_on_people')).toMatchObject({ unit: 'minutes', kind: 'median', window: { n: 1, value: 0.735 } });
  expect(cell(facts, 'pass_rate')).toMatchObject({ unit: 'ratio', kind: 'rate', window: { value: 1 } });
  expect(cell(facts, 'spend')).toMatchObject({ unit: 'usd', kind: 'median' });
  expect(cell(facts, 'retries')).toMatchObject({ unit: 'count', kind: 'median' });
  for (const result of facts.metrics) {
    const def = METRICS.find((entry) => entry.id === result.metric);
    expect([result.unit, result.kind]).toEqual([def?.unit, def?.kind]);
  }
});

const cell = (facts: ReturnType<typeof analyze>, metric: string, segment = 'all') =>
  facts.metrics.find((m) => m.metric === metric && m.segment === segment);
/** n runs spread over the baseline windows. */
const baseline = (n: number, make: (at: number) => RunFact): RunFact[] => Array.from({ length: n }, (_, i) => make(50 + (i * 140) / n));
/** n runs spread over the review window. */
const recent = (n: number, make: (at: number) => RunFact): RunFact[] => Array.from({ length: n }, (_, i) => make(1 + (i * 46) / n));

describe('the statistics', () => {
  it('Wilson matches the textbook interval and stays inside [0, 1]', () => {
    const i = wilson(8, 10) as { lo: number; hi: number };
    expect(i.lo).toBeCloseTo(0.4902, 3);
    expect(i.hi).toBeCloseTo(0.9433, 3);
    expect(wilson(0, 3)?.lo).toBe(0);
    expect(wilson(3, 3)?.hi).toBe(1);
    expect(wilson(0, 0)).toBeNull();
  });
  it('the bootstrap of the median is deterministic for a seed and brackets the median', () => {
    const xs = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5];
    expect(bootstrapMedianCI(xs, 7)).toEqual(bootstrapMedianCI(xs, 7));
    const ci = bootstrapMedianCI(xs, 7) as { lo: number; hi: number };
    expect(ci.lo).toBeLessThanOrEqual(4);
    expect(ci.hi).toBeGreaterThanOrEqual(4);
  });
  it('below the minimum sample no trend is called', () => {
    expect(compare(MIN_SAMPLE - 1, { lo: 0.9, hi: 1 }, 50, 0.2, true)).toBe('too-few');
    expect(compare(50, { lo: 0.9, hi: 1 }, MIN_SAMPLE - 1, 0.2, true)).toBe('too-few');
    expect(compare(50, { lo: 0.9, hi: 1 }, 50, 0.2, true)).toBe('improved');
    expect(compare(50, { lo: 0.1, hi: 0.3 }, 50, 0.2, true)).toBe('no-change');
  });
});

describe('the analysis on a fixture run store', () => {
  it('keeps an answered chat in the cancellation count without changing the sample or recording a pass', () => {
    const cancelled = run(2, { status: 'cancelled', outcome: 'cancelled', deliverRequested: false, delivered: false });
    const baselineRun = run(60, { status: 'cancelled', outcome: 'cancelled', answerBeforeCancellation: true });
    const old = analyze(snapshot([cancelled, baselineRun]));
    const after = analyze(snapshot([{ ...cancelled, answerBeforeCancellation: true }, baselineRun]));
    expect(old.totals).not.toHaveProperty('cancelledAfterAnswer');
    expect(after.totals).toMatchObject({ runs: 1, cancelled: 1, cancelledAfterAnswer: 1, passed: 0, failed: 0, open: 0 });
    expect(after).toEqual({ ...old, totals: { ...old.totals, cancelledAfterAnswer: 1 } });
  });

  it('requires a successful final answer, an allowed gate, a waiting turn and a matching cancellation in the run log', () => {
    const session = { id: 'x', ask_path: true, status: 'cancelled' };
    const unit = { id: 'x:answer-2', session_id: 'x', status: 'done', ord: 2 };
    const events: LooseEvent[] = [
      { type: 'unitOutputCaptured', session: 'x', ord: 2, attempt: 0, stepStatus: 'ok', outputBytes: 12 },
      { type: 'gateEvaluated', session: 'x', ord: 2, combined: true },
      { type: 'gateDecided', session: 'x', ord: 2, allow: true },
      { type: 'unitDone', session: 'x', ord: 2 },
      { type: 'awaitingHuman', session: 'x', ord: 2, gateKind: 'terminal' },
      { type: 'runCancelled', session: 'x' },
    ];
    const first = { ...unit, ord: 1, id: 'x:answer-1' };
    const fold = (log: LooseEvent[], units = [unit, first], s = session) =>
      runFactOf({ session: s, units } as never, log, NOW).answerBeforeCancellation;
    expect(fold(events)).toBe(true);
    expect(fold([...events.slice(0, -1), { type: 'sessionCancelled', session: 'x' }])).toBe(true);
    expect(fold(events, [unit], { ...session, ask_path: false })).toBeUndefined();
    expect(fold(events, [unit], { ...session, status: 'awaiting_human' })).toBeUndefined();
    expect(fold(events, [unit, { ...first, id: 'x:build-1' }])).toBeUndefined();
    expect(fold(events, [{ ...unit, id: undefined } as never])).toBeUndefined();
    expect(fold(events, [{ ...unit, status: 'rejected' }])).toBeUndefined();
    expect(fold(events, [first])).toBeUndefined();
    expect(fold([])).toBeUndefined();
    for (const [i, change] of [
      [0, { stepStatus: 'failed' }], [0, { outputBytes: 0 }], [0, { ord: 1 }], [1, { combined: false }],
      [2, { allow: false }], [3, { type: 'stepFailed' }], [4, { gateKind: 'team_dispute' }], [5, { session: 'y' }],
    ] as const) {
      expect(fold(events.map((e, j) => i === j ? { ...e, ...change } : e))).toBeUndefined();
    }
    for (const type of ['eventLogGap', 'resumed', 'unitDispatched', 'gateEscalated']) {
      expect(fold([...events.slice(0, -1), { type, session: 'x', ord: 2 }, events[5]!])).toBeUndefined();
    }
  });

  it('flags a real shift: the pass rate fell from 90% to 40% on 20 runs each', () => {
    const runs = [
      ...baseline(20, (at) => (at < 60 ? failed(at) : run(at))), // 2 of 20 failed
      ...recent(20, (at) => (at < 28 ? failed(at) : run(at))), // 12 of 20 failed
    ];
    const facts = analyze(snapshot(runs));
    const pass = cell(facts, 'pass_rate');
    expect(pass?.window.n).toBe(20);
    expect(pass?.baseline.n).toBe(20);
    expect(pass?.verdict).toBe('regressed');
    expect(facts.regressions.some((r) => r.metric === 'pass_rate' && r.segment === 'all')).toBe(true);
    // The finding names its n and interval: a number with its uncertainty, never alone.
    const line = facts.regressions.find((r) => r.metric === 'pass_rate' && r.segment === 'all')?.line ?? '';
    expect(line).toMatch(/n=20/u);
    expect(line).toMatch(/95% CI/u);
  });

  // program DES-POWER-MODE: planned vs actual, so the review can tell when the planner under-sizes a repo.
  it('counts power runs whose rigor rose after intake, and only power runs', () => {
    const power = (raised: boolean) => ({
      plannedRigor: 'standard', finalRigor: raised ? 'high' : 'standard', plannedScore: 30, finalScore: raised ? 55 : 30,
      raised, estimateMinutes: 30, actualMinutes: 40,
    });
    const runs = [
      ...baseline(20, (at) => run(at, { power: power(false) })),
      ...recent(20, (at) => run(at, { power: power(at < 34) })),
      ...recent(5, (at) => run(at, { power: null })),
    ];
    const facts = analyze(snapshot(runs));
    const m = cell(facts, 'rigor_raised');
    expect(m?.window.n).toBe(20);
    expect(m?.baseline.value).toBe(0);
    expect(m?.window.value).toBeGreaterThan(0.5);
    expect(m?.verdict).toBe('regressed');
  });

  it('reads planned vs actual off the engine\'s power record, and nothing off a phased run', () => {
    const view = (power: unknown) =>
      ({ session: { id: 'x', status: 'completed', ...(power !== undefined ? { power } : {}) }, units: [] }) as never;
    expect(runFactOf(view(undefined), [], NOW).power).toBeNull();
    const ended = runFactOf(
      view({ plan: { rigor: 'standard', score: 30 }, rigor: 'high', outcome: { plannedRigor: 'standard', finalRigor: 'high', plannedScore: 30, finalScore: 58, estimateMinutes: 30, actualMinutes: 41 } }),
      [],
      NOW,
    );
    expect(ended.power).toMatchObject({ plannedRigor: 'standard', finalRigor: 'high', raised: true, actualMinutes: 41 });
    const roseThenLowered = runFactOf(
      view({
        plan: { rigor: 'standard', score: 30 },
        rigor: 'standard',
        outcome: { plannedRigor: 'standard', finalRigor: 'standard', plannedScore: 30, finalScore: 30 },
        history: [
          { trigger: 'intake', direction: 'same' },
          { trigger: 'turn', direction: 'up' },
          { trigger: 'pre_handoff', direction: 'down' },
        ],
      }),
      [],
      NOW,
    );
    expect(roseThenLowered.power?.raised).toBe(true);
    const refused = runFactOf(view({ available: false, plan: { rigor: 'high', score: 50, phasedRequired: 'regulated' }, rigor: 'high' }), [], NOW);
    expect(refused.power).toBeNull();
    const live = runFactOf(view({ plan: { rigor: 'high', score: 50, estimateMinutes: 20 }, rigor: 'high', outcome: null }), [], NOW);
    expect(live.power).toMatchObject({ plannedRigor: 'high', finalRigor: 'high', raised: false, estimateMinutes: 20, actualMinutes: null });
  });

  it('does not call noise at small n a trend: 1 of 3 recent runs failing is "too few runs to tell"', () => {
    const runs = [...baseline(20, (at) => run(at)), failed(10), run(20), run(30)];
    const facts = analyze(snapshot(runs));
    expect(cell(facts, 'pass_rate')?.verdict).toBe('too-few');
    expect(facts.regressions).toEqual([]);
    expect(facts.candidates.filter((c) => c.basis === 'notable')).toEqual([]);
  });

  it('does not flag a change whose interval still contains the baseline', () => {
    // 90% → 80% on 10 runs: Wilson [0.49, 0.94] contains 0.9.
    const runs = [...baseline(20, (at) => (at < 58 ? failed(at) : run(at))), ...recent(10, (at) => (at < 10 ? failed(at) : run(at)))];
    const facts = analyze(snapshot(runs));
    expect(cell(facts, 'pass_rate')?.verdict).toBe('no-change');
  });

  it('reports what improved and what is working, not only problems', () => {
    // Spend per run fell from $8 to $2 (medians, long tail kept), and every run passes.
    const runs = [
      ...baseline(20, (at) => run(at, { spendUsd: at % 3 === 0 ? 30 : 8 })),
      ...recent(20, (at) => run(at, { spendUsd: at < 3 ? 25 : 2 })),
    ];
    const facts = analyze(snapshot(runs));
    expect(cell(facts, 'spend')?.verdict).toBe('improved');
    expect(cell(facts, 'spend')?.window.value).toBe(2);
    expect(facts.improvements.some((f) => f.metric === 'spend' && f.segment === 'all')).toBe(true);
    expect(facts.improvements.some((f) => f.line.startsWith('Working well: all runs passed 100%'))).toBe(true);
    expect(facts.regressions).toEqual([]);
  });

  it('turns a single cause behind several runs into a recommendation, ranks by impact and caps at five', () => {
    const runs: RunFact[] = [
      ...baseline(20, (at) => run(at)),
      // 6 unresolved failures (resolve-stale), each overriding a red floor on core (an issue), and copilot benched.
      ...recent(6, (at) => failed(at, { unresolved: true, overrides: [{ ord: 5, condition: 'floor_failed', source: 'repo_checks' }], benched: [{ cli: 'copilot', reason: 'quota_exhausted (no success)' }] })),
      // 4 runs on garden where a "scope_drift" escalation was overridden (a steering rule).
      ...recent(4, (at) => run(at, { repo: 'garden', overrides: [{ ord: 3, condition: 'scope_drift', source: null }], benched: [{ cli: 'copilot', reason: 'quota_exhausted' }] })),
      // judge_unavailable overridden on 3 more (a setting), and pi signed out on 3 (a setting).
      ...recent(3, (at) => run(at, { repo: 'web', overrides: [{ ord: 6, condition: 'judge_unavailable', source: 'judge_unavailable' }], benched: [{ cli: 'pi', reason: 'not_logged_in' }] })),
    ];
    const facts = analyze(snapshot(runs));
    const ids = facts.candidates.map((c) => c.id);
    expect(ids).toContain('resolve-stale');
    expect(ids).toContain('issue-floor-core');
    expect(ids).toContain('steering-override-garden-scope-drift');
    expect(ids).toContain('setting-judge-web');
    expect(ids).toContain('setting-bench-copilot-quota-exhausted');
    expect(ids).toContain('setting-bench-pi-not-logged-in');
    // Ranked by impact, highest first; at most five recommended; the rest watched.
    const impacts = facts.candidates.map((c) => c.impact);
    expect([...impacts].sort((a, b) => b - a)).toEqual(impacts);
    expect(facts.recommended.length).toBe(MAX_RECOMMENDATIONS);
    expect(facts.recommended).toEqual(ids.slice(0, MAX_RECOMMENDATIONS));
    expect(facts.watching).toEqual(ids.slice(MAX_RECOMMENDATIONS));
    // Each carries its evidence (run ids and n), its expected effect, a confidence and what would change our mind.
    const stale = facts.candidates.find((c) => c.id === 'resolve-stale');
    expect(stale?.evidence.n).toBe(6);
    expect(stale?.evidence.runs).toHaveLength(6);
    expect(stale?.action.runs).toHaveLength(6);
    for (const c of facts.candidates) {
      expect(c.expectedEffect).not.toBe('');
      expect(c.changeMind).not.toBe('');
      expect(['high', 'medium', 'low']).toContain(c.confidence);
    }
    expect(facts.candidates.find((c) => c.id === 'steering-override-garden-scope-drift')?.action.proposal?.kindType).toBe('policy:operations');
  });

  it('makes one recommendation per regressed metric (the broadest segment), and never counts a Tool unit as an agent', () => {
    const runs = [
      ...baseline(20, (at) => run(at, { agents: ['claude'], waitHumanMs: 60_000 })),
      ...recent(20, (at) => run(at, { agents: ['claude'], waitHumanMs: 6 * 3_600_000 })),
    ];
    const facts = analyze(snapshot(runs));
    expect(facts.regressions.filter((r) => r.metric === 'wait_on_people').length).toBeGreaterThan(0);
    expect(facts.candidates.filter((c) => c.evidence.metric === 'wait_on_people').map((c) => c.evidence.segment)).toEqual(['all']);
    const view = { session: { id: 't', status: 'completed', created_at: 1, archived_at: null }, units: [{ assigned_cli: 'bash', routing: { method: 'tool' } }, { assigned_cli: 'codex', routing: { method: 'teamed' } }] };
    expect(runFactOf(view as never, [], NOW).agents).toEqual(['codex']);
  });

  it('never makes a pattern recommendation from fewer than three runs', () => {
    const runs = [...baseline(20, (at) => run(at)), ...recent(2, (at) => failed(at, { unresolved: true }))];
    expect(analyze(snapshot(runs)).candidates).toEqual([]);
  });

  it('is deterministic: the same snapshot gives byte-identical facts', () => {
    const runs = [...baseline(12, (at) => run(at, { spendUsd: at / 10 })), ...recent(9, (at) => run(at, { spendUsd: at / 3 }))];
    expect(JSON.stringify(analyze(snapshot(runs)))).toBe(JSON.stringify(analyze(snapshot(runs))));
  });
});

describe('the analyze Tool step', () => {
  it('finds its run directory by WICKED_RUN_ID, refuses a path-like id, and writes facts.json', () => {
    const root = mkdtempSync(join(tmpdir(), 'review-analyze-'));
    dirs.push(root);
    expect(() => runDirFrom(['--reviews-dir', root], { WICKED_RUN_ID: '../etc' })).toThrow(/not a run id/u);
    const dir = runDirFrom(['--reviews-dir', root], { WICKED_RUN_ID: 'abc-123' });
    expect(dir).toBe(join(root, 'abc-123'));
    expect(() => runAnalyze(dir)).toThrow(/no snapshot\.json/u);
    const runDir = join(root, 'abc-123');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, SNAPSHOT_FILE), JSON.stringify(snapshot([...baseline(6, (at) => run(at)), ...recent(6, (at) => run(at))])));
    const facts = runAnalyze(runDir);
    expect(JSON.parse(readFileSync(join(runDir, FACTS_FILE), 'utf8'))).toEqual(JSON.parse(JSON.stringify(facts)));
  });
});

describe('recorded waits on people', () => {
  const start = NOW - H;
  const parked: LooseEvent = { type: 'awaitingHuman', ord: 1, ts: start, gateKind: 'plan_approval' };
  const cancelled: LooseEvent = { type: 'runCancelled', ts: start + 31_227 };
  const fold = (events: LooseEvent[], status = 'cancelled') =>
    runFactOf({ session: { id: 'local', status, created_at: start - 200, workflow_id: 'decide' },
      units: [{ assigned_cli: 'a' }, { assigned_cli: 'b' }] } as never, events, NOW);

  it('counts time on a declined plan even though cancellation has no unit or gate decision', () => {
    const f = fold([
      { type: 'unitDistributed', ord: 1, ts: start - 5, cli: 'a' },
      { type: 'unitDistributed', ord: 2, ts: start - 4, cli: 'b' },
      parked, cancelled,
    ]);
    expect(f).toMatchObject({ waitHumanMs: 31_227, outcome: 'cancelled', tokens: 0, overrides: [], ranBy: ['a', 'b'] });
    expect(cell(analyze(snapshot([f])), 'wait_on_people')).toMatchObject({ unit: 'minutes', window: { n: 1, value: 0.5205 } });
  });

  it.each(['runCancelled', 'sessionCancelled', 'sessionFailed', 'sessionCompleted'])('closes all parked units once on %s', (type) => {
    const events = [parked, { ...parked, type: 'gateEscalated', ts: start + 1 },
      { ...parked, ord: 2, ts: start + 20_000 }, { ...cancelled, type }, { ...cancelled, ts: NOW }];
    expect(fold(events).waitHumanMs).toBe(31_227 + 11_227);
  });

  it.each(['resumed', 'gateDecided'])('closes a resolved gate only once at %s and allows another wait', (type) => {
    const end = { type, ord: 1, ts: start + 9_000 };
    expect(fold([parked, end, cancelled]).waitHumanMs).toBe(9_000);
    expect(fold([parked, end, { ...parked, ts: start + 11_000 }, cancelled]).waitHumanMs).toBe(9_000 + 20_227);
  });

  it('never infers a terminal wait from the last progress frame, the current time, or a gap', () => {
    expect(fold([parked, { type: 'progress', ts: start + 1_000 }]).waitHumanMs).toBe(0);
    expect(fold([parked, { type: 'eventLogGap', ts: start + 1_000 }, cancelled]).waitHumanMs).toBe(0);
    expect(fold([parked, { ...cancelled, ts: start - 1 }]).waitHumanMs).toBe(0);
    expect(fold([parked, { type: 'resumed', ord: 1, ts: start - 1 }, cancelled]).waitHumanMs).toBe(0);
    expect(fold([cancelled, parked]).waitHumanMs).toBe(0);
  });

  it('never substitutes epoch zero or a later cancellation for missing or malformed timestamps', () => {
    for (const ts of [undefined, null, 'bad', 0, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, start + 0.5]) {
      const invalid = (event: LooseEvent) => ({ ...event, ts } as LooseEvent);
      expect(fold([invalid(parked), cancelled]).waitHumanMs).toBe(0);
      expect(fold([parked, invalid(cancelled), cancelled]).waitHumanMs).toBe(0);
      expect(fold([parked, invalid({ type: 'gateDecided', ord: 1 }), cancelled]).waitHumanMs).toBe(0);
      expect(fold([invalid(parked)], 'awaiting_human').waitHumanMs).toBe(0);
    }
  });

  it('preserves live waits and the seven-day cap on each interval', () => {
    expect(fold([parked], 'awaiting_human').waitHumanMs).toBe(H);
    expect(fold([parked, { ...cancelled, ts: start + 9 * 24 * H }]).waitHumanMs).toBe(7 * 24 * H);
  });

  it('excludes only the proven idle continuation after an answer, preserving earlier human waits', () => {
    const session = { id: 'x', ask_path: true, status: 'cancelled' };
    const unit = { id: 'x:answer-2', session_id: 'x', status: 'done', ord: 2 };
    const log: LooseEvent[] = [
      { type: 'awaitingHuman', session: 'x', ord: 1, ts: start },
      { type: 'resumed', session: 'x', ord: 1, ts: start + 5_000 },
      { type: 'gateEscalated', session: 'x', ord: 2, ts: start + 6_000 },
      { type: 'unitOutputCaptured', session: 'x', ord: 2, ts: start + 7_000, stepStatus: 'ok', outputBytes: 12 },
      { type: 'gateDecided', session: 'x', ord: 2, ts: start + 9_000, allow: true },
      { type: 'unitDone', session: 'x', ord: 2, ts: start + 9_100 },
      { type: 'awaitingHuman', session: 'x', ord: 2, ts: start + 10_000, gateKind: 'terminal' },
      { ...cancelled, session: 'x' },
    ];
    const read = (events: LooseEvent[], ask = true) => runFactOf({
      session: { ...session, ask_path: ask }, units: [unit, { ...unit, ord: 1, id: 'x:answer-1' }],
    } as never, events, NOW);
    expect(read(log)).toMatchObject({ answerBeforeCancellation: true, waitHumanMs: 8_000 });
    expect(read(log.slice(3)).waitHumanMs).toBe(0);
    expect(read(log, false).waitHumanMs).toBe(8_000 + 21_227);
    expect(read(log.filter((e) => e.type !== 'unitDone')).waitHumanMs).toBe(8_000 + 21_227);
  });

  it('displays positive waits below one minute distinctly from exact zero', () => {
    const metric = METRICS.find((m) => m.id === 'wait_on_people')!;
    expect(formatValue(metric, 0)).toBe('0 min');
    expect(formatValue(metric, 0.001)).toBe('<1 min');
    expect(formatValue(metric, 0.5205)).toBe('<1 min');
    expect(formatValue(metric, 0.9999)).toBe('<1 min');
    expect(formatValue(metric, 1)).toBe('1 min');
    expect(formatValue(metric, 0.5205, 2)).toBe('0.52 min');
  });
});

describe('a run folded into its facts', () => {
  it('counts overrides, waits on people, the floor, spend and retries from the events', () => {
    const t = NOW - 10 * H;
    const view = {
      session: { id: 'r1', status: 'completed', created_at: Math.floor(t / 1000), deliver_requested: true, delivery: 'delivered', archived_at: null, workflow_id: 'bug', repo_ref: 'core', title: 'Fix it', project_id: null },
      units: [{ assigned_cli: 'claude' }, { assigned_cli: 'codex' }, { assigned_cli: null }],
    };
    const events: LooseEvent[] = [
      { type: 'cliUsage', ts: t + 1000, ord: 1, costUsd: 0.5, inputTokens: 100, outputTokens: 10 },
      { type: 'awaitingHuman', ts: t + 2000, ord: 2 },
      { type: 'gateDecided', ts: t + 62_000, ord: 2, allow: true },
      { type: 'repoChecksEvaluated', ts: t + 70_000, ord: 5, checks: [{ durationMs: 30_000 }, { durationMs: 15_000 }] },
      { type: 'gateDecided', ts: t + 80_000, ord: 5, allow: false },
      { type: 'gateEscalated', ts: t + 80_000, ord: 5, condition: 'floor_failed', denialSource: 'repo_checks' },
      { type: 'gateDecided', ts: t + 200_000, ord: 5, allow: true },
      { type: 'unitReassigned', ts: t + 210_000, ord: 6 },
      { type: 'stepFailed', ts: t + 220_000, ord: 6, failureKind: 'workerError' },
      { type: 'seatBenched', ts: t + 220_000, ord: 6, cli: 'copilot', reason: 'quota_exhausted' },
      { type: 'cliUsage', ts: t + 230_000, ord: 6, costUsd: 0.25, inputTokens: 50, outputTokens: 5 },
      { type: 'sessionCompleted', ts: t + 300_000 },
    ];
    const f = runFactOf(view as never, events, NOW);
    expect(f.outcome).toBe('passed');
    expect(f.agents).toEqual(['claude', 'codex']);
    expect(f.overrides).toEqual([{ ord: 5, condition: 'floor_failed', source: 'repo_checks' }]);
    expect(f.waitHumanMs).toBe(60_000 + 120_000);
    expect(f.floorMs).toBe(45_000);
    expect(f.spendUsd).toBeCloseTo(0.75);
    expect(f.tokens).toBe(165);
    expect(f.retries).toBe(2);
    expect(f.benched).toEqual([{ cli: 'copilot', reason: 'quota_exhausted' }]);
    expect(f.timeToPrMs).toBe(300_000 + (t % 1000));
    expect(f.unresolved).toBe(false);
  });

  it('a failure nobody archived, and a run open over a day, are unresolved; an archived one is not', () => {
    const base = { deliver_requested: false, delivery: 'none', workflow_id: 'bug', repo_ref: 'core', title: 'x', project_id: null };
    const old = Math.floor((NOW - 30 * H) / 1000);
    const at = (status: string, archived: number | null) => runFactOf({ session: { id: status, status, created_at: old, archived_at: archived, ...base }, units: [] } as never, [], NOW);
    expect(at('failed', null).unresolved).toBe(true);
    expect(at('failed', NOW).unresolved).toBe(false);
    expect(at('awaiting_human', null).unresolved).toBe(true);
    expect(at('cancelled', null).unresolved).toBe(false);
    expect(at('completed', null).outcome).toBe('passed');
  });
});

describe('a finding never reads the same number twice (e2e f53e3f27: "$0.16 against $0.16")', () => {
  const spend = METRICS.find((m) => m.id === 'spend')!;
  it('adds the decimals that tell a value from its baseline, and none when they already differ or are equal', () => {
    expect(pairPrecision(spend, 0.1649, 0.1612)).toBe(1);
    expect(formatValue(spend, 0.1649, 1)).toBe('$0.165');
    expect(formatValue(spend, 0.1612, 1)).toBe('$0.161');
    expect(pairPrecision(spend, 0.21, 0.82)).toBe(0);
    expect(pairPrecision(spend, 0.16, 0.16)).toBe(0);
    expect(pairPrecision(spend, 0.16, null)).toBe(0);
    const minutes = METRICS.find((m) => m.id === 'time_to_pr')!;
    expect(formatValue(minutes, 34.4)).toBe(formatValue(minutes, 34.2));
    expect(pairPrecision(minutes, 34.4, 34.2)).toBe(1);
    // Minutes shown as hours (codex r1: "2.0000 h against 2.0000 h").
    const x = pairPrecision(minutes, 120.002, 120.001);
    expect(formatValue(minutes, 120.002, x)).not.toBe(formatValue(minutes, 120.001, x));
  });

  it('a spend shift whose medians round alike at cents is no change: never a regression, never recommended (first-run)', () => {
    // Window: 10 runs at $0.163; baseline: 10 runs at $0.161 (both "$0.16" at cents). Studio words this "About the
    // same as before ($0.16)", so a "Runs are costing more" card over it contradicted itself (coord, 2026-11-08).
    const runs = [...recent(10, (at) => run(at, { spendUsd: 0.163 })), ...baseline(10, (at) => run(at, { spendUsd: 0.161 }))];
    const facts = analyze(snapshot(runs));
    const lines = facts.metrics.filter((m) => m.metric === 'spend' && m.segment === 'all');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.verdict).toBe('no-change');
    expect([...facts.improvements, ...facts.regressions].filter((f) => f.metric === 'spend')).toEqual([]);
    expect(facts.recommended.filter((id) => id.startsWith('regression-spend'))).toEqual([]);
  });

  it('a spend shift that reads differently at cents is still flagged', () => {
    const runs = [...recent(10, (at) => run(at, { spendUsd: 0.19 })), ...baseline(10, (at) => run(at, { spendUsd: 0.161 }))];
    const facts = analyze(snapshot(runs));
    expect(cell(facts, 'spend')?.verdict).toBe('regressed');
    expect(facts.regressions.filter((f) => f.metric === 'spend' && f.segment === 'all').map((f) => f.line)).toEqual([expect.stringMatching(/: \$0\.19 .*against \$0\.16 before/u)]);
  });
});
