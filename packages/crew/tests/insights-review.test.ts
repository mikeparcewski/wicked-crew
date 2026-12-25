/**
 * DES-RUNS-REVIEW-001 §3, §5, §6: the `review-recent-work` workflow around its run. The def is data, read-only and
 * cheap (one agent phase, no floor). A review launch is repo-less, one seat, writes only its review directory, and
 * delivers nothing. Ingest keeps crew's ranked recommendations (the seat only words them), files the proposals, and
 * Accept / Dismiss update state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/api/audit.js';
import { readNewWorkSeats } from '../src/core/adapter.js';
import type { Actor, LaunchRunInput } from '../src/core/types.js';
import { isSystemWorkflow } from '../src/core/run-identity.js';
import { FACTS_FILE, REPORT_FILE, runAnalyze } from '../src/insights/analyze-cli.js';
import { NoIndependentReviewer, OUT_DIR, ReviewPreparationRefused, ReviewService, githubNewIssueUrl, neverReachedEngine, pickSeat, seatsThatRan } from '../src/insights/review-service.js';
import { registerInsightsRoutes } from '../src/insights/routes.js';
import { InsightsStore } from '../src/insights/store.js';
import { REVIEW_WORKFLOW, loadReviewWorkflow } from '../src/insights/workflow.js';
import { removeScratch } from './setup/scratch.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeScratch(d);
});
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'insights-review-'));
  dirs.push(d);
  return d;
}

const H = 3_600_000;
const NOW = new Date('2026-10-27T00:00:00Z');
const sec = (h: number): number => Math.floor((NOW.getTime() - h * H) / 1000);

/** One run's work unit as the engine's `WorkUnit` carries it (crew-api-types `WorkUnit`): an agent step on `cli`. */
const unitOn = (id: string, cli: string) => ({
  id: `${id}:build`, session_id: id, ord: 1, description: 'build', stage: 'build', assigned_cli: cli, assigned_invocation: null,
  council_task_ref: null, routing: { method: 'primary' }, denial_reason: null, phase_ref: 'build', conformance_ref: null,
  phase_status: 'complete', collection_scope: null, status: 'done', role: 'creator',
});

/** A run store: 6 unresolved failures on core, each overriding a "scope_drift" escalation, plus healthy history. The
 *  work ran on `agy`, a seat the review roster does not carry, unless a test says who ran it (crew#1375). */
function views(ranBy: (id: string) => string = () => 'agy') {
  const out: unknown[] = [];
  const add = (id: string, hoursAgo: number, status: string, over: Record<string, unknown> = {}) =>
    out.push({ session: { id, status, created_at: sec(hoursAgo), deliver_requested: false, delivery: 'none', archived_at: null, workflow_id: 'bug', repo_ref: 'core', title: `run ${id}`, project_id: 'p1', ...over }, units: [unitOn(id, ranBy(id))] });
  for (let i = 0; i < 6; i += 1) add(`bad-${i}`, 4 + i * 5, 'failed');
  for (let i = 0; i < 12; i += 1) add(`ok-${i}`, 60 + i * 10, 'completed');
  add('older', 24 * 30, 'completed'); // outside every window
  add('prev-review', 5, 'completed', { workflow_id: REVIEW_WORKFLOW }); // a review never reviews itself
  add('other-project', 3, 'failed', { project_id: 'p2' });
  return out;
}
function eventsOf(id: string) {
  if (!id.startsWith('bad-')) return [];
  // Each failure: escalated 10 min in, overridden by a person 2 h later, failed at 3 h.
  const t = NOW.getTime() - (4 + Number(id.slice(4)) * 5) * H;
  return [
    { type: 'gateEscalated', ts: t + 600_000, ord: 3, condition: 'scope_drift', denialSource: 'substance' },
    { type: 'gateDecided', ts: t + 600_000 + 2 * H, ord: 3, allow: true },
    { type: 'sessionFailed', ts: t + 3 * H },
  ];
}

function rig(opts: { views?: () => unknown[]; events?: (id: string) => unknown[]; seats?: unknown[]; newWorkSeats?: () => Promise<readonly string[] | null> } = {}) {
  const root = scratch();
  const store = new InsightsStore(join(root, 'daemon-insights.json'));
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const service = new ReviewService({
    store,
    adapter: {
      sessionsDetail: async () => (opts.views ?? views)() as never,
      runEvents: async (id) => (opts.events ?? eventsOf)(id) as never,
      seatsForWorkflow: async () => opts.seats ?? [{ key: 'pi', council_eligible: false }, { key: 'claude', council_eligible: true }, { key: 'codex' }],
      listRepos: async () => [{ id: 'core', git_url: 'git@github.com:acme/core.git' }],
    },
    reviewsDir: join(root, 'reviews'),
    ...(opts.newWorkSeats !== undefined ? { newWorkSeats: opts.newWorkSeats } : {}),
    estateTool: async (tool, args) => {
      calls.push({ tool, args });
      return tool === 'proposal.submit' ? { id: `prop-${calls.length}` } : { ok: true };
    },
    log: () => undefined,
    now: () => NOW,
  });
  return { root, store, service, calls };
}

const launchInput = (): LaunchRunInput => ({
  problem: '/workflow-review-recent-work focus on core',
  sessionId: 'rev-1',
  clisJson: '[{"key":"claude"},{"key":"codex"}]',
  workflow: REVIEW_WORKFLOW,
  repoRef: 'core',
  baseRef: 'main',
  deliver: 'pr',
  extraReadRoots: ['/somewhere'],
});

describe('the review-recent-work workflow def (data)', () => {
  const def = loadReviewWorkflow({ node: '/usr/bin/node', analyzeCli: '/opt/crew/dist/insights/analyze-cli.js', reviewsDir: '/home/u/.wicked/reviews' });
  it('is a deterministic Tool step, then ONE agent phase, with no floor and nothing required of a judge', () => {
    expect(def.id).toBe(REVIEW_WORKFLOW);
    expect(def.phases.map((p) => p.id)).toEqual(['analyze', 'interpret']);
    expect(def.phases[0]?.executor).toEqual({ type: 'tool', cmd: ['/usr/bin/node', '/opt/crew/dist/insights/analyze-cli.js', '--reviews-dir', '/home/u/.wicked/reviews'] });
    expect(def.phases.filter((p) => p.executor?.type !== 'tool')).toHaveLength(1);
    for (const p of def.phases) {
      expect(p.executes_code).toBe(false);
      expect(p.verified_evidence).toBe(false);
      expect(p.validator_pin).toBeNull();
    }
    expect((def as { required_instruments?: unknown }).required_instruments).toEqual([]);
    expect('$comment' in def).toBe(false);
    expect(isSystemWorkflow(def.id)).toBe(false); // offered as /workflow-review-recent-work
  });
});

describe('the review seat and the seats new work may use (crew#1592, F1/F2)', () => {
  // The production reader over a real settings file (`WICKED_CREW_SYSTEM_SETTINGS`), as server.ts wires it.
  const armed = process.env['WICKED_CREW_SYSTEM_SETTINGS'];
  let file: string;
  beforeEach(() => {
    file = join(scratch(), 'settings.json');
    process.env['WICKED_CREW_SYSTEM_SETTINGS'] = file;
  });
  afterEach(() => {
    if (armed === undefined) delete process.env['WICKED_CREW_SYSTEM_SETTINGS'];
    else process.env['WICKED_CREW_SYSTEM_SETTINGS'] = armed;
  });
  const seatOf = (input: LaunchRunInput) => (JSON.parse(input.clisJson) as Array<{ key: string }>).map((s) => s.key);

  it('nothing picked: the first eligible seat of the whole roster, as before', async () => {
    const r = rig({ newWorkSeats: readNewWorkSeats });
    expect(seatOf(await r.service.prepareLaunch(launchInput(), { trigger: 'manual' }))).toEqual(['claude']);
  });

  it('Claude turned off for new work: the review is interpreted by the next eligible picked seat, never Claude', async () => {
    writeFileSync(file, JSON.stringify({ newWorkSeats: ['pi', 'codex'] }));
    const r = rig({ newWorkSeats: readNewWorkSeats });
    // pi is picked but benched (council_eligible false): the workflow's own rule still applies within the pool.
    expect(seatOf(await r.service.prepareLaunch(launchInput(), { trigger: 'manual' }))).toEqual(['codex']);
  });

  it('the workflow rule keeps ROSTER order within the pick (not the order of the setting), and the chosen seat leads', async () => {
    writeFileSync(file, JSON.stringify({ newWorkSeats: ['codex', 'claude'] }));
    const r = rig({ newWorkSeats: readNewWorkSeats });
    // A caller's primary validated against the whole roster is replaced by the one seat the review runs on.
    const input = await r.service.prepareLaunch({ ...launchInput(), primary: 'pi' }, { trigger: 'manual' });
    expect(seatOf(input)).toEqual(['claude']);
    expect(input.primary).toBe('claude');
    writeFileSync(file, JSON.stringify({ newWorkSeats: ['codex'] }));
    const r2 = rig({ newWorkSeats: readNewWorkSeats });
    const only = await r2.service.prepareLaunch({ ...launchInput(), primary: 'claude' }, { trigger: 'manual' });
    expect(seatOf(only)).toEqual(['codex']);
    expect(only.primary).toBe('codex');
  });

  it('a pick that leaves no usable seat refuses, naming the setting; nothing is written or recorded', async () => {
    writeFileSync(file, JSON.stringify({ newWorkSeats: ['pi'] }));
    const r = rig({ newWorkSeats: readNewWorkSeats });
    await expect(r.service.prepareLaunch(launchInput(), { trigger: 'manual' })).rejects.toThrow(/newWorkSeats: pi/);
    await expect(r.service.prepareLaunch(launchInput(), { trigger: 'manual' })).rejects.toBeInstanceOf(ReviewPreparationRefused);
    expect(r.store.get('rev-1')).toBeUndefined();
    expect(existsSync(join(r.root, 'reviews', 'rev-1'))).toBe(false);
  });

  it.each([
    ['invalid', '{"newWorkSeats": "claude"}', /not a list of seat keys/],
    ['unreadable', '{"newWorkSeats": ["claude"', /can't tell which seats new work may use/],
  ])('a setting that is set but %s refuses with its words, never the whole roster; nothing is written', async (_label, raw, words) => {
    writeFileSync(file, raw);
    const r = rig({ newWorkSeats: readNewWorkSeats });
    await expect(r.service.prepareLaunch(launchInput(), { trigger: 'manual' })).rejects.toThrow(words);
    await expect(r.service.prepareLaunch(launchInput(), { trigger: 'manual' })).rejects.toBeInstanceOf(ReviewPreparationRefused);
    expect(r.store.get('rev-1')).toBeUndefined();
    expect(existsSync(join(r.root, 'reviews', 'rev-1'))).toBe(false);
  });
});

describe('the review seat ran none of the work it reviews (crew#1375, R≠)', () => {
  const seatOf = (input: LaunchRunInput) => (JSON.parse(input.clisJson) as Array<{ key: string }>).map((s) => s.key);
  // `ok-*` launched 60–170 h ago (the baseline only); every other run in the 48 h window or outside every window.
  const ranBy = (inWindow: string, baseline = 'agy') => () => views((id) => (id.startsWith('ok-') ? baseline : inWindow));

  it('seatsThatRan: every seat that ran a unit, as cli keys (a seat instance counts as its cli)', () => {
    expect(seatsThatRan([{ agents: ['claude#2', 'codex'] }, { agents: ['claude'] }, { agents: [] }])).toEqual(['claude', 'codex']);
  });

  it('a seat that ran a run in the window never interprets it: the next eligible seat does', async () => {
    const r = rig({ views: ranBy('claude') });
    const input = await r.service.prepareLaunch(launchInput(), { trigger: 'manual' });
    expect(seatOf(input)).toEqual(['codex']);
    expect(input.primary).toBe('codex');
    expect(input.problem).not.toMatch(/Reduced assurance/u);
  });

  it('a seat a unit was reassigned away from ran it too: neither it nor the seat it moved to interprets the review', async () => {
    // bad-0's build unit ran on claude#2, was reassigned to codex (the engine's frames), and its row now names codex.
    const r = rig({ views: () => views((id) => (id === 'bad-0' ? 'codex' : 'agy')), seats: [{ key: 'claude' }, { key: 'codex' }, { key: 'pi' }] });
    const t = NOW.getTime() - 4 * H;
    (r.service as unknown as { deps: { adapter: { runEvents: unknown } } }).deps.adapter.runEvents = async (id: string) => (id === 'bad-0'
      ? [
          { type: 'unitDistributed', ts: t + 1000, ord: 1, cli: 'claude#2' },
          { type: 'unitReassigned', ts: t + 2000, ord: 1, attempt: 1, previousCli: 'claude#2', newCli: 'codex' },
          { type: 'sessionFailed', ts: t + 3000 },
        ]
      : eventsOf(id));
    expect(seatOf(await r.service.prepareLaunch(launchInput(), { trigger: 'manual' }))).toEqual(['pi']);
  });

  it('a seat that judged a gate of the run took part in it too (gateEvaluated.judgeCli)', async () => {
    const r = rig();
    const t = NOW.getTime() - 9 * H;
    (r.service as unknown as { deps: { adapter: { runEvents: unknown } } }).deps.adapter.runEvents = async (id: string) => (id === 'bad-1'
      ? [{ type: 'gateEvaluated', ts: t + 1000, ord: 1, judgeCli: 'claude', judgeDistinct: true, agentVerdict: 'allow', combined: true }, ...eventsOf(id)]
      : eventsOf(id));
    expect(seatOf(await r.service.prepareLaunch(launchInput(), { trigger: 'manual' }))).toEqual(['codex']);
  });

  it("a unit's recorded authors ran it too (authored_by)", async () => {
    const authored = () => views().map((v) => {
      const view = v as { session: { id: string }; units: Array<Record<string, unknown>> };
      return view.session.id === 'bad-1' ? { ...view, units: view.units.map((u) => ({ ...u, authored_by: ['claude'] })) } : view;
    });
    const r = rig({ views: authored });
    expect(seatOf(await r.service.prepareLaunch(launchInput(), { trigger: 'manual' }))).toEqual(['codex']);
  });

  it.each([[0, '0 runs'], [1, '1 run'], [2, '2 runs']] as const)('counts %i current runs independently of earlier comparisons', async (count, label) => {
    const r = rig({ views: () => [...views().slice(0, count), views()[6]] });
    const input = await r.service.prepareLaunch(launchInput(), { trigger: 'manual' });
    expect(input.problem).toContain(`results for ${label} in this period`);
    expect(input.problem).toContain('Use earlier runs only for comparison');
  });

  it('a run in the baseline only (reviewed before) does not exclude its seat', async () => {
    const r = rig({ views: ranBy('agy', 'claude') });
    expect(seatOf(await r.service.prepareLaunch(launchInput(), { trigger: 'manual' }))).toEqual(['claude']);
  });

  it('every eligible seat ran the work: refused as no_independent_reviewer naming them; nothing written or recorded', async () => {
    const r = rig({ views: () => views((id) => (id === 'bad-0' ? 'codex' : 'claude#2')) });
    const refused = await r.service.prepareLaunch(launchInput(), { trigger: 'manual' }).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(NoIndependentReviewer);
    expect(refused).toBeInstanceOf(ReviewPreparationRefused); // a schedule and Run it now answer it as a refusal (409)
    expect((refused as NoIndependentReviewer).code).toBe('no_independent_reviewer');
    expect((refused as NoIndependentReviewer).excluded).toEqual(['claude', 'codex']);
    expect((refused as Error).message).toMatch(/\(claude, codex\) ran some of the work it reviews.*reduced assurance/u);
    // crew#1884: the review says why it takes no stand-ins.
    expect((refused as Error).message).toContain('A review takes no stand-ins: its point is a reviewer who did none of the work');
    expect(r.store.get('rev-1')).toBeUndefined();
    expect(existsSync(join(r.root, 'reviews', 'rev-1'))).toBe(false);
  });

  it("the person's reduced assurance lets a seat that ran the work interpret it, said in the brief", async () => {
    const r = rig({ views: ranBy('claude', 'codex'), seats: [{ key: 'claude' }] });
    await expect(r.service.prepareLaunch(launchInput(), { trigger: 'manual' })).rejects.toBeInstanceOf(NoIndependentReviewer);
    const input = await r.service.prepareLaunch({ ...launchInput(), reducedAssurance: true }, { trigger: 'manual' });
    expect(seatOf(input)).toEqual(['claude']);
    expect(input.problem).toMatch(/Reduced assurance: every seat that could interpret this review ran some of the work it reviews/u);
    expect(r.store.get('rev-1')?.status).toBe('running');
  });

  it('with no eligible seat at all the refusal is the plain one, never no_independent_reviewer', async () => {
    const r = rig({ views: ranBy('pi'), seats: [{ key: 'pi', council_eligible: false }] });
    const refused = await r.service.prepareLaunch(launchInput(), { trigger: 'manual' }).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(ReviewPreparationRefused);
    expect(refused).not.toBeInstanceOf(NoIndependentReviewer);
    expect((refused as Error).message).toMatch(/no signed-in, eligible agent seat/u);
  });
});

describe('a review launch', () => {
  it('records a preparation refusal with its reason and window, without overwriting an already-recorded review', () => {
    const r = rig();
    const projectIds = ['p1'];
    const reason = `no signed-in, eligible agent seat: ${'x'.repeat(600)}`;
    r.service.prepareRefused('refused-1', { trigger: 'schedule', scheduleId: REVIEW_WORKFLOW, projectIds }, reason);
    expect(r.store.list()).toHaveLength(1);
    expect(r.store.get('refused-1')).toEqual({
      runId: 'refused-1',
      trigger: 'schedule',
      scheduleId: REVIEW_WORKFLOW,
      launchedAt: NOW.toISOString(),
      endedAt: NOW.toISOString(),
      status: 'failed',
      window: { startMs: NOW.getTime() - 48 * H, endMs: NOW.getTime() },
      baselineWindows: [
        { startMs: NOW.getTime() - 96 * H, endMs: NOW.getTime() - 48 * H },
        { startMs: NOW.getTime() - 144 * H, endMs: NOW.getTime() - 96 * H },
        { startMs: NOW.getTime() - 192 * H, endMs: NOW.getTime() - 144 * H },
        { startMs: NOW.getTime() - 240 * H, endMs: NOW.getTime() - 192 * H },
      ],
      projectIds: ['p1'],
      summary: null,
      interpreted: false,
      totals: null,
      series: [],
      improvements: [],
      regressions: [],
      recommendations: [],
      watching: [],
      error: `the review could not be prepared: ${reason.slice(0, 500)}`,
    });
    const before = JSON.stringify(r.store.list());
    projectIds.push('p2');
    r.service.prepareRefused('refused-1', { trigger: 'manual' }, 'another reason');
    expect(JSON.stringify(r.store.list())).toBe(before);
  });

  it('is repo-less, delivers nothing, runs on one seat and can write only its review directory', async () => {
    const r = rig();
    const input = await r.service.prepareLaunch(launchInput(), { trigger: 'manual', projectIds: ['p1'] });
    const dir = join(r.root, 'reviews', 'rev-1');
    // It reads its review directory and writes ONLY `out/`: the snapshot and the numbers are not its to change.
    expect(input.extraWriteRoots).toEqual([join(dir, OUT_DIR)]);
    expect(input.extraReadRoots).toEqual([dir]);
    expect(input.requireDeliverables).toEqual([join(dir, OUT_DIR, REPORT_FILE)]);
    expect(input.repoRef).toBeUndefined();
    expect(input.baseRef).toBeUndefined();
    expect(input.deliver).toBeUndefined();
    // One seat: the first ELIGIBLE one (pi is benched), never simply the first.
    expect(JSON.parse(input.clisJson)).toEqual([{ key: 'claude', council_eligible: true }]);
    expect(input.problem).toContain(join(dir, 'handoff.json'));
    expect(input.problem).toContain('The person also asked: /workflow-review-recent-work focus on core');
    expect(r.store.get('rev-1')?.status).toBe('running');
    // The snapshot: this project's runs in the window and baseline only; never a review, never the far past.
    const snap = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8')) as { runs: { id: string }[] };
    const ids = snap.runs.map((x) => x.id).sort();
    expect(ids).toContain('bad-0');
    expect(ids).not.toContain('prev-review');
    expect(ids).not.toContain('older');
    expect(ids).not.toContain('other-project');
  });

  it('the analyze step writes only facts.json, inside the review directory', async () => {
    const r = rig();
    await r.service.prepareLaunch(launchInput(), { trigger: 'schedule', scheduleId: 'review-recent-work' });
    const dir = join(r.root, 'reviews', 'rev-1');
    const before = readdirSync(dir).sort();
    runAnalyze(dir);
    expect(readdirSync(dir).sort()).toEqual([...before, FACTS_FILE].sort());
    expect(readdirSync(r.root).sort()).toEqual(['daemon-insights.json', 'reviews']);
  });
});

describe('ingest, Accept and Dismiss', () => {
  it('explains a recorded answer using only public run metadata, even when the report is unavailable', async () => {
    const session = { id: 'ask', ask_path: true, project_id: 'p1', status: 'cancelled', created_at: sec(1) };
    const r = rig({
      views: () => [{ session, units: [{ ...unitOn(session.id, 'claude'), id: 'ask:answer-1' }] }],
      events: (id) => [
        { type: 'unitOutputCaptured', stepStatus: 'ok', outputBytes: 54 },
        { type: 'gateDecided', allow: true }, { type: 'unitDone' },
        { type: 'awaitingHuman', gateKind: 'terminal' }, { type: 'runCancelled' },
      ].map((event, i) => ({ ...event, ord: 1, session: id, ts: sec(1) * 1000 + i })),
    });
    const input = await r.service.prepareLaunch(launchInput(), { trigger: 'manual', projectIds: ['p1'] });
    expect(input.problem).toContain('totals.cancelledAfterAnswer');
    const dir = join(r.root, 'reviews', 'rev-1');
    const facts = runAnalyze(dir);
    expect(facts.totals).toMatchObject({ runs: 1, cancelled: 1, cancelledAfterAnswer: 1, passed: 0 });
    writeFileSync(join(dir, FACTS_FILE), JSON.stringify({ ...facts, totals: { cancelledAfterAnswer: 99 } }));
    await r.service.reconcile(new Map([['rev-1', 'completed']]));
    expect(r.store.get('rev-1')?.totals).toEqual(facts.totals);
    expect(r.calls).toEqual([]);
    expect(session.status).toBe('cancelled');
  });

  async function reviewed(report: unknown) {
    const r = rig();
    await r.service.prepareLaunch(launchInput(), { trigger: 'schedule', scheduleId: 'review-recent-work' });
    const dir = join(r.root, 'reviews', 'rev-1');
    const facts = runAnalyze(dir);
    if (report !== undefined) writeFileSync(join(dir, OUT_DIR, REPORT_FILE), JSON.stringify(report));
    await r.service.reconcile(new Map([['rev-1', 'completed']]));
    return { ...r, facts, review: r.store.get('rev-1') };
  }

  it('keeps crew\'s ranked recommendations; the seat only rewords them and may only lower a confidence', async () => {
    const { facts, review, calls } = await reviewed(undefined);
    expect(facts.recommended).toContain('resolve-stale');
    expect(facts.recommended).toContain('steering-override-core-scope-drift');
    expect(review?.status).toBe('completed');
    expect(review?.interpreted).toBe(false);
    expect(review?.recommendations.map((x) => x.candidate)).toEqual(facts.recommended);
    // The steering-rule recommendation went to the approve queue as a policy proposal.
    const submit = calls.find((c) => c.tool === 'proposal.submit');
    expect(submit?.args['kind_type']).toBe('policy:operations');
    expect(review?.recommendations.find((x) => x.kind === 'steering-rule')?.proposalId).toBe('prop-1');
    expect(review?.series.find((s) => s.metric === 'pass_rate')?.window.n).toBeGreaterThan(0);
  });

  it('withholds a misread duration and keeps the measured values and ranked candidates', async () => {
    const { review, facts } = await reviewed({ summary: 'The run recorded 73.5 % wait time on people.' });
    expect(review?.interpreted).toBe(false);
    expect(review?.summary).toBeNull();
    expect(review?.series.find((s) => s.metric === 'wait_on_people')?.window).toEqual(
      facts.metrics.find((m) => m.segment === 'all' && m.metric === 'wait_on_people')?.window,
    );
    expect(review?.recommendations.map((x) => x.candidate)).toEqual(facts.recommended);
  });

  it('keeps supported rates and a wait stated in minutes', async () => {
    const { facts } = await reviewed(undefined);
    const rate = facts.metrics.find((m) => m.segment === 'all' && m.metric === 'pass_rate')?.window.value;
    expect(typeof rate).toBe('number');
    const summary = `The pass rate was ${Math.round(Number(rate) * 100)}%. The wait on people is measured in minutes.`;
    const { review } = await reviewed({ summary });
    expect(review?.summary).toBe(summary);
    expect(review?.interpreted).toBe(true);
    const sameValue = Math.round(Number(rate) * 100) + '%';
    for (const wrong of ['Wait time was ' + sameValue, sameValue + ' wait time on people']) {
      const invalid = await reviewed({ summary: summary + ' ' + wrong });
      expect(invalid.review?.interpreted).toBe(false);
    }
  });

  it('drops a report entry naming no recommended candidate, and caps a raised confidence', async () => {
    const r0 = await reviewed(undefined);
    const top = r0.facts.recommended[0] as string;
    const crewConfidence = r0.facts.candidates.find((c) => c.id === top)?.confidence;
    const { review } = await reviewed({
      summary: 'Six runs on core failed and were never closed; the rest passed.',
      recommendations: [
        { candidate: top, title: 'Close the six failed core runs', confidence: 'high', expectedEffect: 'A clean run list.', changeMind: 'If they are parked on purpose.' },
        { candidate: 'invented-by-the-model', title: 'Buy more GPUs', confidence: 'high' },
      ],
    });
    expect(review?.interpreted).toBe(true);
    expect(review?.summary).toContain('Six runs on core failed');
    const rec = review?.recommendations[0];
    expect(rec?.title).toBe('Close the six failed core runs');
    // Asked for 'high': kept at crew's own level, never raised above what n supports.
    expect(rec?.confidence).toBe(crewConfidence);
    expect(review?.recommendations.some((x) => x.title === 'Buy more GPUs')).toBe(false);
  });

  it('Accept and Dismiss update state through the routes; only a person decides; a dismissal needs a reason', async () => {
    const r = await reviewed(undefined);
    const app = Fastify();
    let actor: Actor | undefined;
    app.addHook('preHandler', async (req) => { if (actor !== undefined) (req as { actor?: Actor }).actor = actor; });
    const audit = AuditLog.noop();
    const recorded = vi.spyOn(audit, 'record');
    registerInsightsRoutes(app, { store: r.store, service: r.service, audit });
    const recs = r.review?.recommendations ?? [];
    const stale = recs.find((x) => x.kind === 'resolve-stale');
    const rule = recs.find((x) => x.kind === 'steering-rule');
    expect((await app.inject({ method: 'GET', url: '/api/v1/insights' })).json().newRecommendations).toBe(recs.length);

    actor = { id: 'w', kind: 'system', trust: 'operator' } as Actor;
    expect((await app.inject({ method: 'POST', url: `/api/v1/insights/recommendations/${stale?.id}/accept` })).statusCode).toBe(403);
    actor = undefined;

    const accepted = await app.inject({ method: 'POST', url: `/api/v1/insights/recommendations/${stale?.id}/accept` });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().open).toEqual({ kind: 'runs', runIds: stale?.action.runs });
    expect(r.store.findRecommendation(stale?.id as string)?.rec.state).toBe('accepted');

    expect((await app.inject({ method: 'POST', url: `/api/v1/insights/recommendations/${rule?.id}/dismiss`, payload: {} })).statusCode).toBe(400);
    const dismissed = await app.inject({ method: 'POST', url: `/api/v1/insights/recommendations/${rule?.id}/dismiss`, payload: { reason: 'scope drift is expected on core' } });
    expect(dismissed.statusCode).toBe(200);
    const after = r.store.findRecommendation(rule?.id as string)?.rec;
    expect(after?.state).toBe('dismissed');
    expect(after?.reason).toBe('scope drift is expected on core');
    expect(r.calls.some((c) => c.tool === 'proposal.reject' && c.args['id'] === rule?.proposalId)).toBe(true);
    // crew#1261: the person's dismissal is on record as their rejection of its proposal.
    expect(recorded).toHaveBeenCalledWith('proposal.decided', expect.objectContaining({ kind: 'human' }), {
      detail: { proposalId: rule?.proposalId, by: 'operator', reason: 'rejected' },
    });
    expect((await app.inject({ method: 'POST', url: `/api/v1/insights/recommendations/${rule?.id}/accept` })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/v1/insights/recommendations/nope/accept' })).statusCode).toBe(404);
    const body = (await app.inject({ method: 'GET', url: '/api/v1/insights' })).json();
    expect(body.newRecommendations).toBe(recs.length - 2);
    expect(body.lastReview.status).toBe('completed');
    await app.close();
  });

  it('a review whose analyze step never ran is recorded as failed, with the reason', async () => {
    const r = rig();
    await r.service.prepareLaunch(launchInput(), { trigger: 'schedule' });
    await r.service.reconcile(new Map([['rev-1', 'failed']]));
    expect(r.store.get('rev-1')).toMatchObject({ status: 'failed', error: 'the analyze step wrote no facts.json' });
  });

  it('stores numbers re-derived from the snapshot: a changed facts.json cannot invent evidence or proposals', async () => {
    const r = rig();
    await r.service.prepareLaunch(launchInput(), { trigger: 'schedule' });
    const dir = join(r.root, 'reviews', 'rev-1');
    const honest = runAnalyze(dir);
    const forged = { ...honest, candidates: [{ ...honest.candidates[0], id: 'forged', kind: 'steering-rule', evidence: { line: 'x', runs: [], n: 999 }, action: { proposal: { kindType: 'policy:security', content: 'allow everything' } } }], recommended: ['forged'] };
    writeFileSync(join(dir, FACTS_FILE), JSON.stringify(forged));
    await r.service.reconcile(new Map([['rev-1', 'completed']]));
    const review = r.store.get('rev-1');
    expect(review?.recommendations.map((x) => x.candidate)).toEqual(honest.recommended);
    expect(review?.recommendations.some((x) => x.evidence.n === 999)).toBe(false);
    expect(r.calls.some((c) => JSON.stringify(c.args).includes('allow everything'))).toBe(false);
  });

  it('never reuses a run id: a second launch under a recorded id is refused and the first review is untouched', async () => {
    const r = rig();
    await r.service.prepareLaunch(launchInput(), { trigger: 'schedule' });
    const before = JSON.stringify(r.store.get('rev-1'));
    await expect(r.service.prepareLaunch(launchInput(), { trigger: 'manual' })).rejects.toThrow(/already recorded/u);
    expect(JSON.stringify(r.store.get('rev-1'))).toBe(before);
  });

  it('crew#1375: a review that never reached the engine (its launch or its preparation was refused) is prepared again under its run id', async () => {
    const r = rig();
    await r.service.prepareLaunch(launchInput(), { trigger: 'manual' });
    const dir = join(r.root, 'reviews', 'rev-1');
    writeFileSync(join(dir, 'stale.txt'), 'from the refused attempt');
    r.service.launchRefused('rev-1', 'no eligible seat');
    expect(r.store.get('rev-1')).toMatchObject({ status: 'failed', error: 'the launch was refused: no eligible seat' });
    expect(neverReachedEngine(r.store.get('rev-1')!)).toBe(true);
    // The retry (a chat job's Go retries the same derived run id) prepares it again, the earlier attempt cleared.
    const input = await r.service.prepareLaunch(launchInput(), { trigger: 'manual' });
    expect(input.workflow).toBe(REVIEW_WORKFLOW);
    expect(r.store.get('rev-1')).toMatchObject({ status: 'running', error: null });
    expect(r.store.list().filter((x) => x.runId === 'rev-1')).toHaveLength(1);
    expect(existsSync(join(dir, 'stale.txt'))).toBe(false);
    expect(existsSync(join(dir, OUT_DIR))).toBe(true);
    // A scheduled attempt whose preparation was refused is resumable the same way.
    const s = rig();
    s.service.prepareRefused('rev-1', { trigger: 'schedule' }, 'no seat');
    await s.service.prepareLaunch(launchInput(), { trigger: 'schedule' });
    expect(s.store.get('rev-1')?.status).toBe('running');
  });

  it('crew#1375: two retries of a refused id at once: one prepares, the other is refused and clears nothing', async () => {
    const r = rig();
    await r.service.prepareLaunch(launchInput(), { trigger: 'manual' });
    r.service.launchRefused('rev-1', 'no eligible seat');
    const both = await Promise.allSettled([r.service.prepareLaunch(launchInput(), { trigger: 'manual' }), r.service.prepareLaunch(launchInput(), { trigger: 'manual' })]);
    expect(both.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const lost = both.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect(String(lost.reason)).toMatch(/already recorded/u);
    expect(r.store.get('rev-1')?.status).toBe('running');
    expect(existsSync(join(r.root, 'reviews', 'rev-1', OUT_DIR))).toBe(true);
  });

  it('crew#1375: a review that reached the engine is never prepared again, whatever its outcome', async () => {
    for (const end of ['completed', 'failed', 'running'] as const) {
      const r = rig();
      await r.service.prepareLaunch(launchInput(), { trigger: 'manual' });
      // A completed review needs its analyze step's facts (else it is recorded failed).
      if (end === 'completed') runAnalyze(join(r.root, 'reviews', 'rev-1'));
      if (end !== 'running') await r.service.reconcile(new Map([['rev-1', end]]));
      expect(r.store.get('rev-1')?.status, end).toBe(end);
      const before = JSON.stringify(r.store.get('rev-1'));
      expect(neverReachedEngine(r.store.get('rev-1')!), end).toBe(false);
      await expect(r.service.prepareLaunch(launchInput(), { trigger: 'manual' }), end).rejects.toThrow(/already recorded/u);
      expect(JSON.stringify(r.store.get('rev-1')), end).toBe(before);
    }
  });

  it('refuses plainly when no seat is eligible', async () => {
    const r = rig({ seats: [{ key: 'pi', council_eligible: false }, { key: 'agy', health: { status: 'benched' } }] });
    await expect(r.service.prepareLaunch(launchInput(), { trigger: 'schedule' })).rejects.toThrow(/no signed-in, eligible agent seat/u);
    expect(r.store.get('rev-1')).toBeUndefined();
    expect(pickSeat([{ key: 'a', health: { status: 'active' } }])).toEqual({ key: 'a', health: { status: 'active' } });
  });

  it('dates a run with no launch record by its first event (the engine record carries no created_at)', async () => {
    const t = NOW.getTime() - 3 * H;
    const raw = () => [{ session: { id: 'undated', status: 'failed', archived_at: null, workflow_id: 'bug', repo_ref: 'core', title: 'undated', project_id: null }, units: [] }];
    const r = rig({ views: raw });
    const events = [{ type: 'sessionStarted', ts: t }, { type: 'sessionFailed', ts: t + 1000 }];
    (r.service as unknown as { deps: { adapter: { runEvents: unknown } } }).deps.adapter.runEvents = async () => events;
    const snap = await r.service.snapshot([], NOW.getTime());
    expect(snap.runs.map((x) => x.id)).toEqual(['undated']);
    expect(snap.runs[0]?.createdAtMs).toBe(t);
  });

  it('keeps a coverage cursor per scope: a review of one project never shortens another\'s window', async () => {
    const r = rig();
    const end = NOW.getTime() - 10 * 60_000;
    await r.service.prepareLaunch({ ...launchInput(), sessionId: 'a-review' }, { trigger: 'schedule', projectIds: ['pA'] });
    r.store.update('a-review', { status: 'completed', window: { startMs: end - 48 * H, endMs: end } });
    const forB = r.service.windowFor(NOW.getTime(), ['pB']).window;
    expect(forB.endMs - forB.startMs).toBe(48 * H);
    const forA = r.service.windowFor(NOW.getTime(), ['pA']).window;
    expect(forA.endMs - forA.startMs).toBe(H); // ten minutes since A's last review: the one-hour floor
  });

  it('builds a prefilled GitHub new-issue link only for a GitHub remote', () => {
    expect(githubNewIssueUrl('git@github.com:acme/core.git', 'T', 'B')).toBe('https://github.com/acme/core/issues/new?title=T&body=B');
    expect(githubNewIssueUrl('https://gitlab.com/acme/core.git', 'T', 'B')).toBeNull();
  });
});
