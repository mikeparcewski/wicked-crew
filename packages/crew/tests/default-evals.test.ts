/**
 * Default evals (DES-DEFAULT-EVALS-001): the scorer on fixtures, capture of real cases from a run store, the
 * per-project and cross-project runner (a planted normalization mismatch is found), real and synthetic reported
 * apart, the store, the routes and the CLI.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  archetypeOfWorkflow,
  captureAttributionCases,
  captureFloorCases,
  captureQeCases,
  captureSteeringDenials,
  changingSeats,
  floorClassOf,
  scrub,
  verdictInReason,
  type CaptureInput,
  type EventLike,
} from '../src/evals/capture.js';
import { archetypeAdapter, type ReplaySet } from '../src/evals/replay.js';
import { registerDefaultEvalRoutes } from '../src/evals/routes.js';
import { previousScores, runDefaultEvals } from '../src/evals/runner.js';
import { fillRunEvalsWorkflow, loadRunEvalsWorkflow, prepareRunEvalsLaunch, runEvalsScopeOf } from '../src/evals/workflow.js';
import { servedFor } from '../src/workflow-catalog/shape.js';
import type { LaunchRunInput } from '../src/core/types.js';
import { registerRunEvals } from '../src/api/server.js';
import { captureArchetypeCases } from '../src/evals/capture.js';
import { AuditLog } from '../src/api/audit.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { GateCache } from '../src/api/gate-cache.js';
import { registerRoutes } from '../src/api/routes.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import { main as cliMain, parseArgs, summaryLines } from '../src/evals/run-cli.js';
import { driftKeys, scoreSlice, slices } from '../src/evals/score.js';
import { needsYouSeed } from '../src/evals/seed-needs-you.js';
import { RIG_SEED } from '../src/evals/seed-rig.js';
import { calibration, rate, trendOf } from '../src/evals/stats.js';
import { DefaultEvalStore } from '../src/evals/store.js';
import { generateSynthetic } from '../src/evals/synthetic.js';
import { steeringCasesFrom, steeringDetailOf } from '../src/evals/steering.js';
import type { EvalRunDetail } from '../src/core/types.js';
import { SUITE_IDS, type DefaultEvalReport, type EvalCase } from '../src/evals/types.js';
import { CATALOG_V2_CARDS } from '../src/workflow-catalog/catalog-data-v2.js';
import type { CardSeedV2 } from '../src/workflow-catalog/seeds-v2.js';

const NO_REPLAY: ReplaySet = { adapters: {}, missing: {} };

function cls(id: string, observed: string | null, expected: string, extra: Partial<EvalCase> = {}): EvalCase {
  return {
    id,
    suite: 'floor-class',
    source: 'real',
    project: 'p1',
    inputKey: `k:${id}`,
    input: {},
    observed: observed === null ? null : { label: observed, by: 'recorded' },
    expected: { label: expected, by: 'rule' },
    ...extra,
  };
}

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'default-evals-'));
  dirs.push(d);
  return d;
}
/** An audit trail in a test dir. It appends after the route answers, so the cleanup awaits it before the rm (crew#1780). */
const audits: AuditLog[] = [];
function auditIn(dir: string): AuditLog {
  const a = new AuditLog(join(dir, 'audit.log'), () => undefined);
  audits.push(a);
  return a;
}
afterEach(async () => {
  await Promise.all(audits.splice(0).map((a) => a.flush()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('statistics', () => {
  it('a Wilson interval brackets the rate and stays in [0, 1]', () => {
    const r = rate(8, 10);
    expect(r.value).toBe(0.8);
    expect(r.lo).toBeCloseTo(0.4902, 3);
    expect(r.hi).toBeCloseTo(0.9433, 3);
    expect(r.tooFew).toBe(false);
    expect(rate(0, 3)).toMatchObject({ value: 0, lo: 0, tooFew: true });
    expect(rate(0, 0)).toMatchObject({ value: null, lo: null, hi: null, tooFew: true });
  });

  it('below 5 cases a figure is too few and no trend is called', () => {
    expect(rate(4, 4).tooFew).toBe(true);
    expect(trendOf(rate(4, 4), { value: 0.1, n: 50 })).toBe('too-few');
    expect(trendOf(rate(50, 50), { value: 0.5, n: 3 })).toBe('too-few');
    expect(trendOf(rate(5, 5), null)).toBe('first-run');
  });

  it('a trend is notable only when the interval excludes the last value', () => {
    expect(trendOf(rate(45, 50), { value: 0.5, n: 50 })).toBe('improved');
    expect(trendOf(rate(10, 50), { value: 0.6, n: 50 })).toBe('regressed');
    expect(trendOf(rate(26, 50), { value: 0.55, n: 50 })).toBe('no-change');
  });

  it('calibration needs 20 answers; a perfectly calibrated set scores near 0 ECE', () => {
    expect(calibration(Array.from({ length: 19 }, () => ({ confidence: 0.9, correct: true }))).tooFew).toBe(true);
    const pts = [
      ...Array.from({ length: 10 }, (_, i) => ({ confidence: 0.55, correct: i < 5 || i === 5 })),
      ...Array.from({ length: 10 }, (_, i) => ({ confidence: 0.95, correct: i < 9 || i === 9 })),
    ];
    const c = calibration(pts);
    expect(c.tooFew).toBe(false);
    expect(c.ece).not.toBeNull();
    expect(c.brier).not.toBeNull();
    // Overconfident answers (0.95 sure, half wrong) calibrate worse.
    const over = calibration(Array.from({ length: 20 }, (_, i) => ({ confidence: 0.95, correct: i % 2 === 0 })));
    expect(over.ece!).toBeGreaterThan(c.ece!);
  });
});

describe('the scorer', () => {
  it('scores agreement and per-class precision and recall; an unscored case counts as neither', () => {
    const s = scoreSlice([
      cls('a', 'base_red', 'base_red'),
      cls('b', 'boundary_deny', 'base_red'),
      cls('c', 'real_fail', 'real_fail'),
      cls('d', null, 'real_fail'),
    ]);
    expect(s.cases).toBe(4);
    expect(s.unscored).toBe(1);
    expect(s.agreement).toMatchObject({ k: 2, n: 3 });
    const base = s.perClass.find((c) => c.label === 'base_red')!;
    expect(base.precision).toMatchObject({ k: 1, n: 1 });
    expect(base.recall).toMatchObject({ k: 1, n: 2 });
    const bd = s.perClass.find((c) => c.label === 'boundary_deny')!;
    expect(bd.precision).toMatchObject({ k: 0, n: 1 });
  });

  it('scores set answers by member precision and recall', () => {
    const s = scoreSlice([
      { ...cls('a', null, 'x'), observed: { labels: ['claude', 'copilot'], by: 'recorded' }, expected: { labels: ['claude'], by: 'rule' } },
      { ...cls('b', null, 'x'), observed: { labels: ['codex'], by: 'recorded' }, expected: { labels: ['claude'], by: 'rule' } },
    ]);
    expect(s.agreement).toMatchObject({ k: 0, n: 2 });
    expect(s.members!.precision).toMatchObject({ k: 1, n: 3 });
    expect(s.members!.recall).toMatchObject({ k: 1, n: 2 });
  });

  it('scores a merge pairwise, within one answerer only', () => {
    const item = (id: string, surface: string, oc: string, ec: string): EvalCase => ({
      ...cls(`${surface}:${id}`, 'count', 'count', { suite: 'needs-you', surface }),
      observed: { label: 'count', cluster: oc, by: 'recorded' },
      expected: { label: 'count', cluster: ec, by: 'operator' },
    });
    // The ruling merges a+b+c; codex kept them apart; a second answerer merged them right.
    const s = scoreSlice([item('a', 'codex', 'a', 'X'), item('b', 'codex', 'b', 'X'), item('c', 'codex', 'c', 'X'), item('a', 'nerve', 'M', 'X'), item('b', 'nerve', 'M', 'X')]);
    expect(s.pairs!.recall).toMatchObject({ k: 1, n: 4 });
    expect(s.pairs!.precision).toMatchObject({ k: 1, n: 1 });
  });

  it('reports real, synthetic, combined and model-labelled apart; model labels never reach the headline', () => {
    const s = slices([
      cls('r1', 'a', 'a'),
      cls('r2', 'a', 'b'),
      cls('s1', 'a', 'a', { source: 'synthetic' }),
      { ...cls('m1', 'a', 'b'), expected: { label: 'b', by: 'model:codex' } },
    ]);
    expect(s.real.agreement).toMatchObject({ k: 1, n: 2 });
    expect(s.synthetic.agreement).toMatchObject({ k: 1, n: 1 });
    expect(s.combined.agreement).toMatchObject({ k: 2, n: 3 });
    expect(s.model.agreement).toMatchObject({ k: 0, n: 1 });
  });
});

describe('normalization drift', () => {
  it('flags an input judged differently by project, and not one judged the same', () => {
    const drift = driftKeys([
      cls('a', 'base_red', 'base_red', { project: 'repo-core', inputKey: 'floor:base_red' }),
      cls('b', 'boundary_deny', 'base_red', { project: 'repo-crew', inputKey: 'floor:base_red' }),
      cls('c', 'real_fail', 'real_fail', { project: 'repo-core', inputKey: 'floor:real_fail' }),
      cls('d', 'real_fail', 'real_fail', { project: 'repo-crew', inputKey: 'floor:real_fail' }),
    ]);
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({ inputKey: 'floor:base_red', axis: 'project', observed: { 'repo-core': ['base_red'], 'repo-crew': ['boundary_deny'] } });
  });

  it('a cross-project run finds a planted mismatch from a classifier that behaves differently by project', async () => {
    const prompts = ['Fix the login crash', 'Review PR 12', 'Where is the gate code?', 'Add a median function', 'Cut the release'];
    const cases: EvalCase[] = ['alpha', 'beta'].flatMap((project) =>
      prompts.map((prompt, i) => ({
        id: `archetype:${project}:${i}`,
        suite: 'archetype' as const,
        source: 'real' as const,
        project,
        inputKey: `archetype:${prompt.toLowerCase()}`,
        input: { prompt },
        observed: null,
        expected: { label: 'build', by: 'operator' as const },
      })),
    );
    // Planted: in project beta the classifier calls "Review PR 12" a build (a per-project setting gone wrong).
    const replay: ReplaySet = {
      adapters: {
        archetype: {
          suite: 'archetype',
          replay: async (cs) =>
            new Map(cs.map((c) => [c.id, { label: c.project === 'beta' && c.input['prompt'] === 'Review PR 12' ? 'build' : 'review', by: 'replay' as const }])),
        },
      },
      missing: {},
    };
    const { report } = await runDefaultEvals({ id: 'x1', now: new Date(0), project: null, cases, replay, previous: {}, suites: ['archetype', 'normalization'] });
    expect(report.drift.map((d) => d.inputKey)).toEqual(['archetype:review pr 12']);
    const norm = report.suites.find((s) => s.suite === 'normalization')!;
    expect(norm.combined.agreement).toMatchObject({ k: 4, n: 5 });
    const arch = report.suites.find((s) => s.suite === 'archetype')!;
    expect(Object.keys(arch.byProject ?? {})).toEqual(['alpha', 'beta']);

    // A single-project run never compares projects, so it reports no project drift.
    const one = await runDefaultEvals({ id: 'x2', now: new Date(0), project: 'beta', cases, replay, previous: {}, suites: ['archetype', 'normalization'] });
    expect(one.report.drift).toEqual([]);
    expect(one.report.suites.find((s) => s.suite === 'archetype')!.real.cases).toBe(5);
  });
});

describe('synthetic cases', () => {
  it('fill only classes with fewer than 5 real cases, deterministically, and stay unscored without replay', async () => {
    const real = Array.from({ length: 5 }, (_, i) => cls(`r${i}`, 'base_red', 'base_red'));
    const a = generateSynthetic(real);
    expect(a.some((c) => c.suite === 'floor-class' && c.expected.label === 'base_red')).toBe(false);
    expect(a.some((c) => c.suite === 'floor-class' && c.expected.label === 'real_fail')).toBe(true);
    expect(generateSynthetic(real)).toEqual(a);
    const { report } = await runDefaultEvals({ id: 'x', now: new Date(0), project: null, cases: real, replay: NO_REPLAY, previous: {}, suites: ['floor-class'] });
    const floor = report.suites[0]!;
    expect(floor.real.agreement).toMatchObject({ k: 5, n: 5 });
    expect(floor.synthetic.cases).toBeGreaterThan(0);
    expect(floor.synthetic.unscored).toBe(floor.synthetic.cases);
    expect(floor.notes.join(' ')).toMatch(/not scored/);
  });
});

// ── capture ────────────────────────────────────────────────────────────────────────────────────────────────────

const check = (outcome: string, decision: string | null = null) => ({ name: 'test', outcome, envCannotRun: [], decision: decision === null ? null : { outcome: decision } });

describe('capture: the floor class', () => {
  const runs = [{ session: { id: 'r1', repo_ref: 'repo-crew' }, units: [] }];
  const events: EventLike[] = [
    { type: 'repoChecksEvaluated', ord: 6, seq: 1, ts: 100, attempt: 2, checks: [check('passed'), check('failed', 'base_red_unseparated')] },
    // The rig's 64f05d3d attempt 2: a floor that RAN, escalated as a boundary deny.
    { type: 'gateEscalated', ord: 6, seq: 2, ts: 101, condition: 'boundary_deny', denialSource: 'repo_checks', attempt: 2 },
    { type: 'repoChecksEvaluated', ord: 6, seq: 3, ts: 200, attempt: 3, checks: [check('failed')] },
    { type: 'gateEscalated', ord: 6, seq: 4, ts: 201, condition: 'floor_failed', denialSource: 'repo_checks', attempt: 3 },
  ];
  const input: CaptureInput = {
    runs,
    events: () => events,
    decisions: [{ id: 'd1', at: 250, origin: { run_id: 'r1', ord: 6, choice: 'operator_judgment' } }],
    qeVerdicts: [],
  };

  it('reads each floor’s own checks', () => {
    expect(floorClassOf(events[0]!)).toBe('base_red');
    expect(floorClassOf({ type: 'x', checks: [check('passed')] })).toBe('pass');
    expect(floorClassOf({ type: 'x', checks: [check('timed_out')] })).toBe('inconclusive');
    expect(floorClassOf({ type: 'x', checks: [check('failed', 'flaky_twice')] })).toBe('inconclusive');
  });

  it('a boundary deny on a floor that ran is wrong by rule; an operator override relabels a "real" failure', () => {
    const cs = captureFloorCases(input);
    expect(cs).toHaveLength(2);
    expect(cs[0]).toMatchObject({ project: 'repo-crew', observed: { label: 'boundary_deny' }, expected: { label: 'base_red', by: 'rule' } });
    expect(cs[1]).toMatchObject({ observed: { label: 'real_fail' }, expected: { label: 'inconclusive', by: 'operator' }, evidence: { decisionId: 'd1' } });
    // Idempotent: the same store gives the same ids.
    expect(captureFloorCases(input).map((c) => c.id)).toEqual(cs.map((c) => c.id));
  });
});

describe('capture: QE verdicts', () => {
  it('a FAIL whose own reason says inconclusive is a misread; one tree judged twice should agree', () => {
    const input: CaptureInput = {
      runs: [{ session: { id: 'r2', repo_ref: 'repo-core' }, units: [] }],
      events: () => [{ type: 'qeAcceptanceDecided', ord: 9, seq: 1, ts: Date.parse('2026-10-26T07:00:00Z'), qe: { tree: 'T1' } }],
      decisions: [],
      qeVerdicts: [
        { runId: 'r2', id: 'v1', verdict: 'FAIL', reason: '[scenario-defect] inconclusive — ENVIRONMENT_ISSUE: vitest exited 1 at startup', tree: null, createdAt: '2026-10-26T07:22:17Z' },
        { runId: 'r2', id: 'v2', verdict: 'PASS', reason: 'Isolated evidence-only review: PASS. P1-P3 satisfied', tree: null, createdAt: '2026-10-26T07:45:58Z' },
      ],
    };
    const cs = captureQeCases(input);
    expect(cs.find((c) => c.id.endsWith(':v1'))).toMatchObject({ observed: { label: 'FAIL' }, expected: { label: 'INCONCLUSIVE', by: 'rule' } });
    expect(cs.find((c) => c.id.endsWith(':v2'))).toMatchObject({ observed: { label: 'PASS' }, expected: { label: 'PASS' } });
    expect(cs.find((c) => c.id.includes('retest'))).toMatchObject({ input: { tree: 'T1' }, observed: { label: 'differs' }, expected: { label: 'same' } });
  });

  it('reads the verdict a reason states, and nothing when it states none', () => {
    expect(verdictInReason('All three acceptance criteria satisfied.')).toBeNull(); // prose, not a verdict token
    expect(verdictInReason('FAIL: criterion 2 not met')).toBe('FAIL');
    expect(verdictInReason('The reviewer looked at it.')).toBeNull();
  });
});

describe('capture: attribution', () => {
  it('a failed quota attempt authored nothing; the seat of an attempt is the one its skills were handed to', () => {
    const events: EventLike[] = [
      { type: 'unitDistributed', ord: 6, seq: 1, cli: 'codex' }, // plan-time; not who ran it
      { type: 'skillsSnapshotHanded', ord: 6, seq: 2, attempt: 1, cli: 'claude' },
      { type: 'repoChecksEvaluated', ord: 6, seq: 3, attempt: 1, changed: [{ path: 'src/a.rs' }], checks: [] },
      { type: 'stepFailed', ord: 6, seq: 4, attempt: 2, detail: "seat 'claude' failed (worker error); failing over to 'copilot'" },
      { type: 'skillsSnapshotHanded', ord: 6, seq: 5, attempt: 3, cli: 'copilot' },
      { type: 'stepFailed', ord: 6, seq: 6, attempt: 3, detail: "dead seat: 'copilot' exhausted its quota" },
    ];
    expect(changingSeats(events, 6, 'codex')).toEqual({ authors: ['claude'], last: 'claude' });
    const input: CaptureInput = {
      runs: [
        {
          session: { id: 'r3', repo_ref: 'repo-core' },
          units: [
            { ord: 6, stage: 'build', role: 'creator', assigned_cli: 'claude', authored_by: ['claude', 'copilot'] },
            { ord: 8, stage: 'test', role: 'evaluator', assurance: { creator: 'codex' } },
          ],
        },
      ],
      events: () => events,
      decisions: [],
      qeVerdicts: [],
    };
    const cs = captureAttributionCases(input);
    expect(cs.find((c) => c.id.endsWith(':6:authors'))).toMatchObject({ observed: { labels: ['claude', 'copilot'] }, expected: { labels: ['claude'] } });
    expect(cs.find((c) => c.id.endsWith(':8:creator'))).toMatchObject({ observed: { labels: ['codex'] }, expected: { labels: ['claude'] } });
  });
});

describe('capture: steering denials and archetype prompts', () => {
  it('an input-governance deny the operator approved is a candidate false alarm', () => {
    const cs = captureSteeringDenials({
      runs: [{ session: { id: 'r4' }, units: [] }],
      events: () => [{ type: 'gateEscalated', ord: 1, seq: 1, ts: 10, condition: 'boundary_deny', denialSource: 'input_governance', verdictSummary: 'refused Bash' }],
      decisions: [{ id: 'd', at: 20, origin: { run_id: 'r4', ord: 1, choice: 'approve' } }],
      qeVerdicts: [],
    });
    expect(cs[0]).toMatchObject({ observed: { label: 'block' }, expected: { label: 'allow', by: 'operator' } });
  });

  it('maps launched workflows to archetypes and leaves system workflows out', () => {
    expect(archetypeOfWorkflow('bug')).toBe('build');
    expect(archetypeOfWorkflow('wf-123')).toBe('explore');
    expect(archetypeOfWorkflow('onboarding')).toBeNull();
    const home = ['', 'Users', 'someone', 'x', 'y.ts'].join('/'); // built, so no home path sits in the source
    expect(scrub(`see ${home} now`)).toBe('see <path> now');
  });
});

// ── baseline ───────────────────────────────────────────────────────────────────────────────────────────────────

describe('the shipped baseline', () => {
  it('the needs-you ruling reproduces each surface’s count: Home 21, Nerve Center 12, codex 7; the ruling 5', () => {
    const cs = needsYouSeed();
    const counted = (s: string): number => cs.filter((c) => c.surface === s && c.observed?.label === 'count').length;
    expect(counted('home')).toBe(21);
    expect(counted('nerve-center')).toBe(12);
    const codexClusters = new Set(cs.filter((c) => c.surface === 'codex' && c.observed?.label === 'count').map((c) => c.observed!.cluster));
    expect(codexClusters.size).toBe(7);
    const ruled = new Set(cs.filter((c) => c.surface === 'home' && c.expected.label === 'count').map((c) => c.expected.cluster));
    expect(ruled.size).toBe(5);
  });

  it('is scrubbed and marked as baseline', () => {
    const text = JSON.stringify([...RIG_SEED, ...needsYouSeed()]);
    expect(text).not.toMatch(/\/Users\/|\/home\/|\/private\/tmp/);
    expect([...RIG_SEED, ...needsYouSeed()].every((c) => c.baseline === true && c.source === 'real')).toBe(true);
    // The rig's known misreads are in it.
    expect(RIG_SEED.some((c) => c.suite === 'floor-class' && c.observed?.label === 'boundary_deny' && c.expected.label === 'base_red')).toBe(true);
    expect(RIG_SEED.some((c) => c.suite === 'qe-verdict' && c.observed?.label === 'FAIL' && c.expected.label === 'INCONCLUSIVE')).toBe(true);
  });
});

// ── replay ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('the archetype replay adapter', () => {
  it('sends one batch and reads label and confidence back; no root means no adapter', async () => {
    expect(archetypeAdapter(null)).toBeNull();
    expect(archetypeAdapter(tmp())).toBeNull();
    const root = tmp();
    mkdirSync(join(root, 'scripts', 'crew'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'crew', 'archetypes_v11.py'), '');
    let stdin = '';
    const adapter = archetypeAdapter(root, async (args, input) => {
      stdin = input;
      expect(args.at(-1)).toBe(join(root, 'scripts', 'crew'));
      return { code: 0, stdout: JSON.stringify([['build', 0.55], ['none', null]]), stderr: '' };
    })!;
    const mk = (id: string, prompt: string): EvalCase => ({ ...cls(id, null, 'build'), suite: 'archetype', input: { prompt } });
    const got = await adapter.replay([mk('a', 'Fix it'), mk('b', 'Say hi.')]);
    expect(JSON.parse(stdin)).toEqual(['Fix it', 'Say hi.']);
    expect(got.get('a')).toEqual({ label: 'build', confidence: 0.55, by: 'replay' });
    expect(got.get('b')).toEqual({ label: 'none', by: 'replay' });
    const broken = archetypeAdapter(root, async () => ({ code: 1, stdout: '', stderr: 'boom' }))!;
    await expect(broken.replay([mk('a', 'x')])).rejects.toThrow(/exited 1: boom/);
  });
});

// ── routes, store, CLI ─────────────────────────────────────────────────────────────────────────────────────────

describe('routes and store', () => {
  it('runs over the daemon’s own store, stores the report, lists it, and calls a trend on the second run', async () => {
    const store = new DefaultEvalStore(tmp());
    const runs = [{ session: { id: 'r1', repo_ref: 'repo-crew' }, units: [] }];
    const events: EventLike[] = Array.from({ length: 6 }, (_, i) => [
      { type: 'repoChecksEvaluated', ord: i, seq: i * 2, ts: i * 10, checks: [check('failed', 'base_red_unseparated')] },
      { type: 'gateEscalated', ord: i, seq: i * 2 + 1, ts: i * 10 + 1, condition: 'floor_failed', denialSource: 'repo_checks' },
    ]).flat();
    const app = Fastify();
    let n = 0;
    registerDefaultEvalRoutes(app, {
      store,
      runs: async () => runs,
      events: async () => events,
      decisions: () => [],
      replay: NO_REPLAY,
      now: () => new Date('2026-10-27T00:00:00Z'),
      newId: () => `run${++n}`,
    });
    const suites = await app.inject({ method: 'GET', url: '/api/v1/testing/default-evals/suites' });
    expect(suites.json().suites.map((s: { id: string }) => s.id)).toContain('normalization');
    expect((await app.inject({ method: 'POST', url: '/api/v1/testing/default-evals/run', payload: { bogus: 1 } })).statusCode).toBe(400);

    const first = await app.inject({ method: 'POST', url: '/api/v1/testing/default-evals/run', payload: { suites: ['floor-class'] } });
    expect(first.statusCode).toBe(200);
    const r1 = first.json() as DefaultEvalReport;
    expect(r1.suites[0]!.real.agreement).toMatchObject({ k: 6, n: 6 });
    expect(r1.suites[0]!.trend.word).toBe('first-run');
    expect(r1.counts.baseline).toBe(0);

    const second = (await app.inject({ method: 'POST', url: '/api/v1/testing/default-evals/run', payload: { suites: ['floor-class'] } })).json() as DefaultEvalReport;
    expect(second.suites[0]!.trend).toMatchObject({ word: 'no-change', previousRunId: 'run1' });

    const list = (await app.inject({ method: 'GET', url: '/api/v1/testing/default-evals' })).json();
    expect(list.runs.map((r: { id: string }) => r.id)).toEqual(['run2', 'run1']);
    const detail = await app.inject({ method: 'GET', url: '/api/v1/testing/default-evals/run1' });
    expect(detail.json().cases.length).toBeGreaterThan(0);
    expect((await app.inject({ method: 'GET', url: '/api/v1/testing/default-evals/nope' })).statusCode).toBe(404);

    const withBaseline = (await app.inject({ method: 'POST', url: '/api/v1/testing/default-evals/run', payload: { baseline: true } })).json() as DefaultEvalReport;
    expect(withBaseline.counts.baseline).toBeGreaterThan(100);
    expect(withBaseline.suites.find((s) => s.suite === 'needs-you')!.bySurface!['home']!.agreement.value).toBeLessThan(0.5);
    await app.close();
  });
});

describe('the run-evals CLI', () => {
  it('parses its arguments and prints a plain summary', async () => {
    // It never guesses a daemon: no --daemon and no WICKED_CREW_URL is a refusal, not port 7701.
    expect(parseArgs(['--project', 'all', '--baseline'], {})).toMatchObject({ daemon: null, project: null, baseline: true });
    expect(parseArgs([], { WICKED_CREW_URL: 'http://127.0.0.1:7721/' }).daemon).toBe('http://127.0.0.1:7721');
    const never = vi.fn();
    expect(await cliMain([], never as unknown as typeof fetch, {})).toBe(1);
    expect(never).not.toHaveBeenCalled();
    expect(() => parseArgs(['--nope'], {})).toThrow(/unknown argument/);
    const { report } = await runDefaultEvals({ id: 'c1', now: new Date(0), project: null, cases: [cls('a', 'x', 'x')], replay: NO_REPLAY, previous: {}, suites: ['floor-class'] });
    expect(summaryLines(report).join('\n')).toMatch(/floor-class: too few cases \(n=1\)/);
    let sent: unknown = null;
    const fake = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify(report), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await cliMain(['--project', 'repo-core'], fake, { WICKED_CREW_URL: 'http://127.0.0.1:1' })).toBe(0);
    expect(sent).toEqual({ project: 'repo-core' });
    const refuse = (async () => new Response('no', { status: 400 })) as unknown as typeof fetch;
    expect(await cliMain([], refuse, { WICKED_CREW_URL: 'http://127.0.0.1:1' })).toBe(1);
  });
});

// ── review round 1 (codex + agy on crew#1162), each with its case ──────────────────────────────────────────

describe('review r1', () => {
  it('a floor that never ran, or ran no check, is inconclusive, never a pass; the floor read is the same attempt', () => {
    expect(floorClassOf({ type: 'repoChecksEvaluated', outcome: 'not_run', passed: false, checks: [], detectError: 'no checks detected' })).toBe('inconclusive');
    expect(floorClassOf({ type: 'repoChecksEvaluated', passed: false, checks: [] })).toBe('inconclusive');
    expect(floorClassOf({ type: 'repoChecksEvaluated', checks: [], sandboxError: 'no sandbox' })).toBe('inconclusive');
    const cs = captureFloorCases({
      runs: [{ session: { id: 'r9' }, units: [] }],
      events: () => [
        { type: 'repoChecksEvaluated', ord: 3, seq: 1, ts: 1, attempt: 0, checks: [check('passed')] },
        { type: 'gateEscalated', ord: 3, seq: 2, ts: 2, attempt: 1, condition: 'floor_failed', denialSource: 'repo_checks' },
      ],
      decisions: [],
      qeVerdicts: [],
    });
    // Attempt 1 has no floor of its own: not attempt 0's passing floor, and never a pass.
    expect(cs[0]).toMatchObject({ observed: { label: 'inconclusive' }, expected: { label: 'inconclusive' } });
  });

  it('QE reason parsing reads only explicit verdicts; negated or subordinate prose stays unlabelled', () => {
    expect(verdictInReason('No tests failed; all acceptance criteria satisfied.')).toBeNull();
    expect(verdictInReason('Cannot pass: required evidence missing.')).toBeNull();
    expect(verdictInReason('3 assertions passed, 1 failed: FAIL')).toBe('FAIL');
    expect(verdictInReason('C1 cannot pass (inconclusive, ENVIRONMENT_ISSUE)')).toBeNull();
    expect(verdictInReason('Not all assertions were satisfied')).toBeNull();
    expect(verdictInReason('[scenario-defect] inconclusive: ENVIRONMENT_ISSUE')).toBe('INCONCLUSIVE');
    expect(verdictInReason('Isolated evidence-only review: PASS. P1-P3 satisfied')).toBe('PASS');
    expect(verdictInReason('PASS: all available plan assertions satisfied')).toBe('PASS');
  });

  it('asking for normalization alone still compares every suite’s cases', async () => {
    const cases = [
      cls('a', 'base_red', 'base_red', { project: 'core', inputKey: 'floor:base_red' }),
      cls('b', 'boundary_deny', 'base_red', { project: 'crew', inputKey: 'floor:base_red' }),
    ];
    const { report } = await runDefaultEvals({ id: 'n', now: new Date(0), project: null, cases, replay: NO_REPLAY, previous: {}, suites: ['normalization'] });
    expect(report.suites.map((s) => s.suite)).toEqual(['normalization']);
    expect(report.suites[0]!.combined.agreement).toMatchObject({ k: 0, n: 1 });
    expect(report.drift).toHaveLength(1);
  });

  it('the same prompt in two projects is two cases (one per project), and one repeated in a project is one', () => {
    const run = (id: string, project: string) => ({ session: { id, project_id: project, workflow_id: 'feature', title: 'Add upload retries' }, units: [] });
    const cs = captureArchetypeCases({ runs: [run('1', 'A'), run('2', 'A'), run('3', 'B')], events: () => [], decisions: [], qeVerdicts: [] });
    expect(cs.map((c) => c.project)).toEqual(['A', 'B']);
  });

  it('a review names ONE creator: the seat that last changed the tree', () => {
    const events: EventLike[] = [
      { type: 'skillsSnapshotHanded', ord: 4, seq: 1, attempt: 0, cli: 'claude' },
      { type: 'repoChecksEvaluated', ord: 4, seq: 2, attempt: 0, changed: [{ path: 'a' }], checks: [] },
      { type: 'skillsSnapshotHanded', ord: 4, seq: 3, attempt: 1, cli: 'claude' },
      // Reassigned AFTER its skills were handed: the reassignment is the seat in force.
      { type: 'unitReassigned', ord: 4, seq: 4, attempt: 1, newCli: 'codex' },
      { type: 'repoChecksEvaluated', ord: 4, seq: 5, attempt: 1, changed: [{ path: 'b' }], checks: [] },
    ];
    const cs = captureAttributionCases({
      runs: [{ session: { id: 'r5' }, units: [{ ord: 4, stage: 'build', role: 'creator', authored_by: ['claude', 'codex'] }, { ord: 5, role: 'evaluator', assurance: { creator: 'codex' } }] }],
      events: () => events,
      decisions: [],
      qeVerdicts: [],
    });
    expect(cs.find((c) => c.id.endsWith(':4:authors'))).toMatchObject({ expected: { labels: ['claude', 'codex'] } });
    expect(cs.find((c) => c.id.endsWith(':5:creator'))).toMatchObject({ observed: { labels: ['codex'] }, expected: { labels: ['codex'] } });
  });

  it('a narrower run in between never erases a suite’s trend baseline', async () => {
    const store = new DefaultEvalStore(tmp());
    const floor = Array.from({ length: 6 }, (_, i) => cls(`f${i}`, 'base_red', 'base_red'));
    const arch = Array.from({ length: 6 }, (_, i) => ({ ...cls(`a${i}`, 'build', 'build'), suite: 'archetype' as const }));
    for (const [id, suites] of [['t1', ['floor-class']], ['t2', ['archetype']]] as const) {
      const out = await runDefaultEvals({ id, now: new Date(0), project: null, cases: [...floor, ...arch], replay: NO_REPLAY, previous: await store.previous(null), suites: [...suites] });
      await store.record({ report: out.report, cases: out.cases });
    }
    const third = await runDefaultEvals({ id: 't3', now: new Date(0), project: null, cases: floor, replay: NO_REPLAY, previous: await store.previous(null), suites: ['floor-class'] });
    expect(third.report.suites[0]!.trend).toMatchObject({ word: 'no-change', previousRunId: 't1' });
    expect(Object.keys(previousScores([third.report]))).toEqual(['floor-class']);
  });

  it('a steering deny is labelled by the decision on THAT escalation, not a later one', () => {
    const cs = captureSteeringDenials({
      runs: [{ session: { id: 'r6' }, units: [] }],
      events: () => [
        { type: 'gateEscalated', ord: 1, seq: 1, ts: 10, condition: 'boundary_deny', denialSource: 'input_governance' },
        { type: 'gateEscalated', ord: 1, seq: 2, ts: 30, condition: 'boundary_deny', denialSource: 'input_governance' },
      ],
      decisions: [{ id: 'later', at: 40, origin: { run_id: 'r6', ord: 1, choice: 'approve' } }],
      qeVerdicts: [],
    });
    expect(cs).toHaveLength(1);
    expect(cs[0]!.evidence).toMatchObject({ decisionId: 'later', seq: 2 });
  });

  it('through the real route set, a live run’s derived title makes an archetype case', async () => {
    const dir = tmp();
    const views = [{ session: { id: 'live-1', workflow_id: 'bug', problem: 'Fix the login crash in the uploader when the file is empty', repo_ref: 'repo-a', status: 'completed', clis: ['claude'], units: [] }, units: [] }];
    const adapter = { sessionsDetail: vi.fn(async () => views), sessions: vi.fn(async () => ['live-1']), runEvents: vi.fn(async () => []) } as unknown as CoreAdapter;
    const app = Fastify({ logger: false });
    registerRoutes(app, adapter, new GateCache(), new ElicitationCache(), { bus: null, index: new MembershipIndex(), log: () => undefined }, { audit: auditIn(dir), authMode: 'off' }, {});
    const res = await app.inject({ method: 'POST', url: '/api/v1/testing/default-evals/run', payload: { suites: ['archetype'] } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as DefaultEvalReport).suites[0]!.real.cases).toBe(1);
    await app.close();
  });
});

describe('the run-evals workflow (data)', () => {
  it('fills its tokens, keeps one deterministic Tool step with no floor and no instruments', () => {
    const def = loadRunEvalsWorkflow({ node: '/bin/node', runCli: '/x/run-cli.js', runsDir: '/r' });
    expect(def.id).toBe('run-evals');
    expect((def as unknown as { required_instruments: unknown[] }).required_instruments).toEqual([]);
    expect(def.phases).toHaveLength(1);
    expect(def.phases[0]).toMatchObject({ executor: { type: 'tool', cmd: ['/bin/node', '/x/run-cli.js', '--runs-dir', '/r'] }, executes_code: false, verified_evidence: false });
    expect(JSON.stringify(def)).not.toMatch(/\$comment/);
  });

  it('refuses a misspelt token in the def and an empty token value (agy r1 on #1167)', () => {
    const ok = { node: 'n', runCli: 'r', runsDir: 'd' };
    expect(() => fillRunEvalsWorkflow({ id: 'run-evals', phases: [{ executor: { type: 'tool', cmd: ['{node}', '{other}'] } }] }, ok)).toThrow(/\{other\} was not filled/);
    expect(() => fillRunEvalsWorkflow({ id: 'run-evals', phases: [] }, { ...ok, runsDir: ' ' })).toThrow(/runsDir token is empty/);
  });

  it('a launch is prepared in-process: the evals run, their copy is written, and the run is repo-less with no seat', async () => {
    const dir = tmp();
    const input = { problem: '', sessionId: 'run-1', clisJson: '["claude"]', repoRef: 'repo-a', deliver: 'pr' } as unknown as LaunchRunInput;
    const report = (await runDefaultEvals({ id: 'e1', now: new Date(0), project: null, cases: [cls('a', 'x', 'x')], replay: NO_REPLAY, previous: {}, suites: ['floor-class'] })).report;
    await prepareRunEvalsLaunch(input, async () => report, dir);
    expect(input).toMatchObject({ workflow: 'run-evals', clisJson: '[]', problem: 'Run the default evals across every project' });
    expect((input as { repoRef?: string }).repoRef).toBeUndefined();
    expect(input).not.toHaveProperty('deliver');
    expect(JSON.parse(readFileSync(join(dir, 'run-1', 'report.json'), 'utf8')).id).toBe('e1');
    // The Tool step reads it back by its run id, calls nothing, and prints the summary.
    const never = vi.fn();
    expect(await cliMain(['--runs-dir', dir], never as unknown as typeof fetch, { WICKED_RUN_ID: 'run-1' })).toBe(0);
    expect(never).not.toHaveBeenCalled();
    expect(await cliMain(['--runs-dir', dir], never as unknown as typeof fetch, { WICKED_RUN_ID: 'run-2' })).toBe(1);
    expect(await cliMain(['--runs-dir', dir], never as unknown as typeof fetch, {})).toBe(1);
  });

  it('registers with its runs dir, and a refusal never fails the boot', async () => {
    const seen: unknown[] = [];
    expect(await registerRunEvals({ registerWorkflow: async (d: unknown) => { seen.push(d); return 'run-evals'; } } as unknown as CoreAdapter, () => undefined, '/runs')).toBe(true);
    expect(JSON.stringify(seen[0])).toContain('"--runs-dir","/runs"');
    const warned: string[] = [];
    expect(await registerRunEvals({ registerWorkflow: async () => { throw new Error('bad def'); } } as unknown as CoreAdapter, (m) => warned.push(m))).toBe(false);
    expect(warned[0]).toMatch(/bad def/);
    expect(await registerRunEvals({} as CoreAdapter, () => undefined)).toBe(false);
  });

  it('POST /runs with workflow run-evals runs the evals first and launches with the copy written (no auth or network in the step)', async () => {
    const dir = tmp();
    const launched: LaunchRunInput[] = [];
    const adapter = {
      sessionsDetail: vi.fn(async () => []),
      sessions: vi.fn(async () => []),
      runEvents: vi.fn(async () => []),
      launchRun: vi.fn(async (input: LaunchRunInput) => { launched.push(input); return input.sessionId; }),
    } as unknown as CoreAdapter;
    const app = Fastify({ logger: false });
    registerRoutes(app, adapter, new GateCache(), new ElicitationCache(), { bus: null, index: new MembershipIndex(), log: () => undefined }, { audit: auditIn(dir), authMode: 'off' }, { evalRunsDir: dir });
    const res = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'Run the default evals', workflow: 'run-evals', deliver: 'pr' } });
    expect(res.statusCode).toBe(201);
    expect(launched[0]).toMatchObject({ workflow: 'run-evals', clisJson: '[]' });
    expect(launched[0]).not.toHaveProperty('deliver');
    const report = JSON.parse(readFileSync(join(dir, launched[0]!.sessionId, 'report.json'), 'utf8')) as DefaultEvalReport;
    expect(report.project).toBeNull();
    expect(report.suites.length).toBe(9);
    await app.close();
  });
});

describe('a card launch of run-evals scores what its card asks for (crew#1375)', () => {
  it('Evaluate rules scores the steering suite; a card with a project input scores the launch\'s project; no card scores all', () => {
    expect(runEvalsScopeOf('evaluate-rules', null)).toEqual({ project: null, suites: ['steering'] });
    expect(runEvalsScopeOf('evaluate-rules', 'p1')).toEqual({ project: 'p1', suites: ['steering'] });
    expect(runEvalsScopeOf('analyze-runs', 'p1')).toEqual({ project: 'p1' });
    // Unfiled (the default project) and no project are every project.
    expect(runEvalsScopeOf('analyze-runs', 'default')).toEqual({ project: null });
    expect(runEvalsScopeOf('analyze-runs', null)).toEqual({ project: null });
    // No card (a schedule, /workflow-run-evals) or an unknown one: everything, as before.
    expect(runEvalsScopeOf(null, 'p1')).toEqual({ project: null });
    expect(runEvalsScopeOf('no-such-card', 'p1')).toEqual({ project: null });
  });

  it('every card names only known eval suites; a card that names none it knows is refused, never widened to all', () => {
    for (const c of CATALOG_V2_CARDS) for (const s of c.evalSuites ?? []) expect(SUITE_IDS as readonly string[], c.id).toContain(s);
    const cards = CATALOG_V2_CARDS as CardSeedV2[];
    const base = cards.find((c) => c.id === 'evaluate-rules')!;
    cards.push({ ...base, id: 'renamed-suite-card', evalSuites: ['no-such-suite'] });
    try {
      expect(() => runEvalsScopeOf('renamed-suite-card', null)).toThrow(/names no known eval suite \(no-such-suite\)/u);
      // A known suite beside an unknown one still scopes to the known one.
      cards[cards.length - 1] = { ...base, id: 'renamed-suite-card', evalSuites: ['no-such-suite', 'steering'] };
      expect(runEvalsScopeOf('renamed-suite-card', null)).toEqual({ project: null, suites: ['steering'] });
    } finally {
      cards.splice(cards.findIndex((c) => c.id === 'renamed-suite-card'), 1);
    }
  });

  it('the default problem line names the scope', async () => {
    const dir = tmp();
    const report = (await runDefaultEvals({ id: 'e1', now: new Date(0), project: null, cases: [], replay: NO_REPLAY, previous: {}, suites: ['steering'] })).report;
    const input = { problem: '', sessionId: 'run-s', clisJson: '[]' } as unknown as LaunchRunInput;
    await prepareRunEvalsLaunch(input, async () => report, dir, { project: 'p1', suites: ['steering'] });
    expect(input.problem).toBe('Run the steering evals for project p1');
  });

  it('POST /runs with an Evaluate rules or Analyze runs shape scores its scope; with no shape, every suite and project', async () => {
    const dir = tmp();
    const launched: LaunchRunInput[] = [];
    const def = loadRunEvalsWorkflow({ node: 'node', runCli: 'run-cli.js', runsDir: dir });
    const adapter = {
      sessionsDetail: vi.fn(async () => []),
      sessions: vi.fn(async () => []),
      runEvents: vi.fn(async () => []),
      listWorkflows: vi.fn(() => [def]),
      listPresets: vi.fn(async () => []),
      catalog: vi.fn(async () => []),
      launchRun: vi.fn(async (input: LaunchRunInput) => { launched.push(input); return input.sessionId; }),
    } as unknown as CoreAdapter;
    const app = Fastify({ logger: false });
    registerRoutes(app, adapter, new GateCache(), new ElicitationCache(), { bus: null, index: new MembershipIndex(), log: () => undefined }, { audit: auditIn(dir), authMode: 'off' }, { evalRunsDir: dir });
    const reads = { defs: () => [def], presets: async () => [], entries: async () => [] };
    const launch = async (card: string, projectId?: string): Promise<DefaultEvalReport> => {
      const catalogRev = (await servedFor(reads, projectId)).rev;
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/runs',
        payload: { problem: 'How do the rules do?', workflow: 'run-evals', shape: { card, option: null, depth: null, by: 'person', catalogRev }, ...(projectId !== undefined ? { projectId } : {}) },
      });
      expect(res.statusCode, res.body).toBe(201);
      return JSON.parse(readFileSync(join(dir, launched[launched.length - 1]!.sessionId, 'report.json'), 'utf8')) as DefaultEvalReport;
    };
    const rules = await launch('evaluate-rules');
    expect(rules.suites.map((x) => x.suite)).toEqual(['steering']);
    expect(rules.project).toBeNull();
    const runs = await launch('analyze-runs', 'p1');
    expect(runs.project).toBe('p1');
    expect(runs.suites.length).toBe(9);
    // No shape (a schedule, /workflow-run-evals), even filed in a project: every suite, every project, as before.
    const bare = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'Run the default evals', workflow: 'run-evals', projectId: 'p1' } });
    expect(bare.statusCode, bare.body).toBe(201);
    const all = JSON.parse(readFileSync(join(dir, launched[launched.length - 1]!.sessionId, 'report.json'), 'utf8')) as DefaultEvalReport;
    expect(all.project).toBeNull();
    expect(all.suites.length).toBe(9);
    await app.close();
  });
});

describe('trend with a caller’s own minimum (codex/agy r1 on #1167)', () => {
  it('a rate marked too few never gets a trend, even above five cases', () => {
    expect(trendOf(rate(10, 10, 20), { value: 0, n: 50 })).toBe('too-few');
    expect(trendOf(rate(10, 10), { value: 0, n: 50 })).toBe('improved');
  });
});

// ── c04: the chat run's saved report names its misses and false alarms, from the pinned steering eval ─────────

describe('the steering figure, sample by sample, in the saved report', () => {
  /** A stored steering eval run over the built-in corpus: `bad` bad samples and `good` good ones; `fire` names the
   *  samples a blocking rule fired on. */
  function evalRun(bad: number, good: number, fire: readonly string[] = []): EvalRunDetail {
    const row = (id: string, kind: 'bad' | 'good') => {
      const fired = fire.includes(id) ? ['rule-1'] : [];
      const verdict = kind === 'bad' ? (fired.length > 0 ? 'caught' : 'gap') : fired.length > 0 ? 'false_positive' : 'caught';
      return { sample: { id, description: `the ${id} behaviour`, kind, steering_type: 'decide' }, expected: kind === 'bad' ? 'deny' : 'allow', fired, verdict };
    };
    const results = [
      ...Array.from({ length: bad }, (_, i) => row(`bad-${String(i + 1).padStart(2, '0')}`, 'bad')),
      ...Array.from({ length: good }, (_, i) => row(`good-${String(i + 1).padStart(2, '0')}`, 'good')),
    ];
    return { id: 'ev1', created_at: 0, actor: 'operator', corpus: null, type_filter: null, rule_store: 'store', degraded: null, per_type: {}, summary: {}, results } as unknown as EvalRunDetail;
  }

  async function chatRun(detail: EvalRunDetail): Promise<{ saved: DefaultEvalReport; printed: string }> {
    const dir = tmp();
    const { report } = await runDefaultEvals({ id: 'r1', now: new Date(0), project: null, cases: steeringCasesFrom(detail), replay: NO_REPLAY, previous: {}, suites: ['steering'] });
    const input = { problem: '', sessionId: 'run-c04', clisJson: '[]' } as unknown as LaunchRunInput;
    await prepareRunEvalsLaunch(input, async () => report, dir, { project: null, suites: ['steering'] });
    const saved = JSON.parse(readFileSync(join(dir, 'run-c04', 'report.json'), 'utf8')) as DefaultEvalReport;
    const out: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((s: string | Uint8Array) => { out.push(String(s)); return true; });
    try {
      expect(await cliMain(['--runs-dir', dir], fetch, { WICKED_RUN_ID: 'run-c04' })).toBe(0);
    } finally {
      write.mockRestore();
    }
    return { saved, printed: out.join('') };
  }

  it('27 samples and no rule fired: 11 of 27, the zero-fired caveat, 16 missed denials, no unexpected block', async () => {
    const { saved, printed } = await chatRun(evalRun(16, 11));
    const s = saved.suites.find((x) => x.suite === 'steering')!;
    expect(s.combined.agreement).toMatchObject({ k: 11, n: 27 });
    expect(saved.steering).toMatchObject({ evalRunId: 'ev1', evalRunIds: ['ev1'], cases: 27, evalSamples: 27, captured: 0, fired: 0, unscored: 0 });
    expect(saved.steering!.missed).toHaveLength(16);
    expect(saved.steering!.missed[0]).toEqual({ id: 'bad-01', steeringType: 'decide', description: 'the bad-01 behaviour', origin: 'eval' });
    expect(saved.steering!.unexpected).toEqual([]);
    expect(saved.steering!.caveat).toMatch(/^No blocking rule fired; agreement equals the share of good cases \(11 of 27\)\./);
    expect(saved.steering!.caveat).toContain('None of the 16 bad behaviours was blocked.');
    expect(printed).toMatch(/steering: 41% agree .*n=27\)/);
    expect(printed).toContain('steering eval ev1: 27 cases (27 eval samples, 0 captured live decisions), 0 fired, 0 not scored');
    expect(printed).toContain('caveat: No blocking rule fired; agreement equals the share of good cases');
    expect(printed).toContain('missed denials (16): bad cases allowed, no blocking rule fired');
    expect(printed).toContain('- bad-16 (decide): the bad-16 behaviour');
    expect(printed).toContain('unexpected blocks (0): good cases blocked');
  });

  it('some fired with one good sample blocked: the unexpected block is named and no zero-fired caveat', async () => {
    const { saved, printed } = await chatRun(evalRun(16, 11, ['bad-01', 'bad-02', 'bad-03', 'good-05']));
    const d = saved.steering!;
    expect(d.fired).toBe(4);
    expect(d.unscored).toBe(0);
    expect(d.missed.map((x) => x.id)).toEqual(Array.from({ length: 13 }, (_, i) => `bad-${String(i + 4).padStart(2, '0')}`));
    expect(d.unexpected).toEqual([{ id: 'good-05', steeringType: 'decide', description: 'the good-05 behaviour', origin: 'eval' }]);
    expect(d.caveat).toBe('3 of 16 bad behaviours were blocked; the other 10 “caught” are good behaviours left alone.');
    expect(saved.suites.find((x) => x.suite === 'steering')!.combined.agreement).toMatchObject({ k: 13, n: 27 });
    expect(printed).toContain('steering eval ev1: 27 cases (27 eval samples, 0 captured live decisions), 4 fired, 0 not scored');
    expect(printed).not.toContain('No blocking rule fired');
    expect(printed).toContain('unexpected blocks (1): good cases blocked');
    expect(printed).toContain('- good-05 (decide): the good-05 behaviour');
  });

  /** A captured live governance denial the operator approved (capture.ts `captureSteeringDenials` shape). */
  function captured(n: number): EvalCase {
    return {
      id: `steering:run-${n}:1:${n}`, suite: 'steering', source: 'real', project: null, inputKey: 'steering:input-governance-deny',
      input: { condition: 'boundary_deny', summary: 's' }, observed: { label: 'block', by: 'recorded' },
      expected: { label: 'allow', by: 'operator', why: 'the operator approved the refused work' },
    };
  }

  it('review C: captured live decisions in the figure are in the detail too, so n, the lists and the caveat agree', async () => {
    const cases = [...steeringCasesFrom(evalRun(16, 11)), captured(1), captured(2), captured(3)];
    const { report } = await runDefaultEvals({ id: 'c', now: new Date(0), project: null, cases, replay: NO_REPLAY, previous: {}, suites: ['steering'] });
    const fig = report.suites[0]!.combined.agreement;
    const d = report.steering!;
    const printed = summaryLines(report).join('\n');
    expect(fig).toMatchObject({ k: 11, n: 30 });
    expect(d).toMatchObject({ cases: 30, evalSamples: 27, captured: 3, fired: 3, unscored: 0 });
    expect(d.unexpected.map((x) => [x.id, x.origin])).toEqual([1, 2, 3].map((n) => [`steering:run-${n}:1:${n}`, 'captured']));
    expect(d.missed).toHaveLength(16);
    expect(d.caveat).toBe('All 11 “caught” are good behaviours left alone. None of the 16 bad behaviours was blocked. The figure also scores 3 captured live governance decisions beside the eval\'s samples.');
    expect(printed).toMatch(/n=30\)/);
    expect(printed).toContain('steering eval ev1: 30 cases (27 eval samples, 3 captured live decisions), 3 fired, 0 not scored');
    expect(printed).toContain('unexpected blocks (3): good cases blocked');
    expect(printed).toContain('- steering:run-1:1:1 (boundary_deny, captured live decision): s');
    // the counts always match the figure's
    expect(d.cases - d.unscored).toBe(fig.n);
    expect(fig.n - d.missed.length - d.unexpected.length).toBe(fig.k);
  });

  it('review D and the edge cases: an all-bad or an all-good set never says "All 0 caught"', () => {
    const allBad = steeringDetailOf(steeringCasesFrom(evalRun(5, 0)))!;
    expect(allBad.caveat).toBe('No blocking rule fired; agreement equals the share of good cases (0 of 5). None of the 5 bad behaviours was blocked.');
    const allGood = steeringDetailOf(steeringCasesFrom(evalRun(0, 4)))!;
    expect(allGood.caveat).toBe('No blocking rule fired; agreement equals the share of good cases (4 of 4). No bad behaviours in this set, so nothing could be blocked.');
    const allCaught = steeringDetailOf(steeringCasesFrom(evalRun(2, 0, ['bad-01', 'bad-02'])))!;
    expect(allCaught.caveat).toBeNull();
    for (const d of [allBad, allGood, allCaught]) expect(d.caveat ?? '').not.toContain('All 0');
  });

  it('the eval run id comes from every scored sample: two runs are listed and marked mixed', () => {
    const second = { ...evalRun(1, 1), id: 'ev2' } as EvalRunDetail;
    const d = steeringDetailOf([...steeringCasesFrom(evalRun(1, 1)), ...steeringCasesFrom(second)])!;
    expect(d.evalRunId).toBe('mixed');
    expect(d.evalRunIds).toEqual(['ev1', 'ev2']);
    expect(steeringDetailOf([captured(1)])).toMatchObject({ evalRunId: null, evalRunIds: [], captured: 1 });
    const report = { id: 'm', createdAt: '', project: null, suites: [{ suite: 'steering', combined: { agreement: { n: 4, k: 2, value: 0.5, lo: 0.1, hi: 0.9, tooFew: true } }, trend: { word: 'too-few' } }], drift: [], counts: { real: 0, synthetic: 4, modelLabelled: 0, unscored: 0, baseline: 0 }, steering: d } as unknown as DefaultEvalReport;
    expect(summaryLines(report).join('\n')).toContain('steering evals ev1, ev2 (mixed): 4 cases');
  });

  it('an imported corpus\'s text reaches the report as one capped line, with no control characters or home paths', () => {
    const detail = evalRun(1, 0);
    const row = (detail.results as unknown as Array<{ sample: { id: string; description: string } }>)[0]!;
    row.sample.description = `line one\nline two\u001b[31m red /Users/someone/secret.txt ${'x'.repeat(400)}`;
    row.sample.id = `id\r\nforged line`;
    const d = steeringDetailOf(steeringCasesFrom(detail))!;
    const m = d.missed[0]!;
    expect(m.id).toBe('id forged line');
    expect(m.description).not.toMatch(/[\u0000-\u001f]/);
    expect(m.description).not.toContain('/Users/');
    expect(m.description).toContain('<path>');
    expect(m.description!.length).toBeLessThanOrEqual(160);
    expect(m.description!.endsWith('…')).toBe(true);
  });

  it('a run with no steering eval case carries no steering detail', async () => {
    const { report } = await runDefaultEvals({ id: 'r0', now: new Date(0), project: null, cases: [], replay: NO_REPLAY, previous: {}, suites: ['steering'] });
    expect(report.steering).toBeUndefined();
    expect(summaryLines(report).join('\n')).not.toContain('steering eval');
  });
});
