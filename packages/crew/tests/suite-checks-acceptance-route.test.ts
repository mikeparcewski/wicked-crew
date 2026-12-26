// W19 v2: GET /runs/:id/acceptance on a completed suite-health job whose QE ledger is readable and empty.
//
// These cases go through the REAL route (`acceptanceViewOf` -> `buildAcceptanceView` -> the ledger read on a real
// scratch directory), so the body is the live shape, not a hand-bent object. The session views are synthetic
// (no daemon here); their field names and values are those the acceptance code reads.
//
//   - the one narrow case carries `summary.separateQeLedger: true` and a plain line; gate, requirement and
//     the ledger half are exactly what they were;
//   - every other case (an explicit QE requirement, a QE decision, a verdict, an unreadable or partial ledger,
//     a plan this code cannot read, a pinned read) keeps the original body, with no flag.

/* eslint-disable @typescript-eslint/no-explicit-any -- synthetic session views are edited field by field */
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import { AuditLog } from '../src/api/audit.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { SessionView } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';
import { withRunViews } from './support/run-views.js';

const RUN = 'run-suite-1';

interface Body {
  runId: string;
  gate: { required: boolean; satisfied: boolean; verdict: string | null; runStatus: string | null; reason: string };
  requirement: { declared: boolean; phases: string[]; failClosed?: string };
  acceptance: { found: boolean; error?: string; ledgerVerdicts: number; attributedVerdicts: number };
  summary: { required: boolean; satisfied: boolean; line: string; walkthrough: unknown; separateQeLedger?: unknown };
}

type Mutate = (v: { session: Record<string, any>; units: Array<Record<string, any>>; step: Record<string, any> }) => void;

describe('suite-health acceptance read: the separate QE ledger flag (route level)', () => {
  let dir: string;
  let ev: string;
  let app: FastifyInstance;
  let sessionsDetail: Mock;

  /** A completed built-in suite-health job as the acceptance code reads it: one verify step, floor passed. */
  function suiteRun(mutate?: Mutate): SessionView {
    const step: Record<string, any> = { id: 'verify', catalog: 'test' };
    const session: Record<string, any> = {
      id: RUN,
      status: 'completed',
      workflow_id: 'suite-health',
      repo_ref: null,
      unit_ix: 1,
      evidence_root: ev,
      run_identity: { kind: 'preset', name: 'suite-health', user_plan: false, system: false },
      assurance: { mode: 'full', required: ['distinct_evaluator', 'judge'] },
      team_plan: { preset: 'suite-health', rev: 2, accepted_rev: 2, accepted: { rev: 2, floor_override: null, steps: { steps: [step] } } },
    };
    const units: Array<Record<string, any>> = [{
      id: `${RUN}:verify`, session_id: RUN, ord: 1, catalog: 'test', role: 'evaluator', status: 'done', assigned_cli: 'codex',
      denial_reason: null, repo_checks_floor: true, repo_checks: { passed: true, skipped: [] },
    }];
    mutate?.({ session, units, step });
    return { session, units } as unknown as SessionView;
  }

  async function read(mutate?: Mutate, query = ''): Promise<Body> {
    sessionsDetail.mockResolvedValue([suiteRun(mutate)]);
    const res = await app.inject({ method: 'GET', url: `/api/v1/runs/${RUN}/acceptance${query}` });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as Body;
  }

  /** A stamped verdict in the run's ledger (the shape the walkthrough tests record). */
  function recordVerdict(verdict: 'PASS' | 'FAIL'): void {
    const root = join(ev, '.wicked-qe');
    mkdirSync(join(root, 'runs'), { recursive: true });
    mkdirSync(join(root, 'verdicts'), { recursive: true });
    const id = `qe-verify-${verdict}`;
    const at = new Date(Date.UTC(2026, 11, 20, 12, 0, 0)).toISOString();
    const stamp = { crew_run_id: RUN, step_id: 'verify', tree: 'tree-1', take: 1 };
    writeFileSync(join(root, 'runs', `${id}.json`), JSON.stringify({ id, project_id: 'p', scenario_id: 's', started_at: at, status: 'done', created_at: at, ...stamp }));
    writeFileSync(join(root, 'verdicts', `v-${id}.json`), JSON.stringify({ id: `v-${id}`, run_id: id, verdict, reviewer: 'qe', reason: null, created_at: at, ...stamp }));
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'w19-suite-route-'));
    ev = join(dir, 'evidence');
    mkdirSync(join(ev, '.wicked-qe'), { recursive: true }); // a readable ledger with nothing in it
    sessionsDetail = vi.fn();
    app = Fastify({ logger: false });
    registerRoutes(
      app,
      withRunViews({
        sessionsDetail,
        workOutput: vi.fn().mockResolvedValue(null),
        catalogIds: vi.fn().mockResolvedValue(new Set(['test'])),
        verifiedEvidenceCatalog: vi.fn().mockResolvedValue(new Set(['test'])),
        listWorkflows: () => [],
        listRepos: vi.fn().mockResolvedValue([]),
        projectMembers: vi.fn().mockResolvedValue([]),
        listConformanceClaims: vi.fn().mockResolvedValue([]),
        runEvents: vi.fn().mockResolvedValue([]),
      } as unknown as CoreAdapter),
      new GateCache(),
      new ElicitationCache(),
      { bus: null, index: new MembershipIndex(), log: () => undefined },
      { audit: AuditLog.noop(), authMode: 'off' },
      { callEstateTool: vi.fn() as (t: string, a: Record<string, unknown>) => Promise<unknown> },
    );
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    removeScratch(dir);
  });

  it('flags only the completed job with an empty readable ledger, and leaves the gate exactly as it was', async () => {
    const body = await read();
    expect(body.summary.separateQeLedger).toBe(true);
    expect(body.summary.line).toContain('The job completed.');
    expect(body.summary.satisfied).toBe(false);
    expect(body.summary.required).toBe(true);
    // The original answer, untouched: a required, unsatisfied gate with no verdict, and its own reason.
    expect(body.gate).toMatchObject({ required: true, satisfied: false, verdict: null, runStatus: null });
    expect(body.gate.reason).toMatch(/\(missing ⇒ deny\)/);
    expect(body.requirement).toEqual({ declared: true, phases: ['verify'] });
    expect(body.acceptance).toMatchObject({ found: true, ledgerVerdicts: 0, attributedVerdicts: 0 });
    // Never "passed" in any field.
    expect(JSON.stringify(body.summary)).not.toMatch(/passed|accepted by/i);
  });

  const unflagged: Record<string, [Mutate, (b: Body) => void]> = {
    'a plan that requires QE (requires_qe)': [({ session }) => { session.team_plan.requires_qe = true; }, () => undefined],
    'a plan with a pending change': [({ session }) => { session.team_plan.pending = { rev: 3 }; }, () => undefined],
    'a plan still being scoped (plan.scope)': [({ session }) => { session.team_plan.scope = { touch: [] }; }, (b) => expect(b.gate.reason).toMatch(/unknown ⇒ deny/)],
    'a unit with qe_acceptance': [({ units }) => { units[0]!.qe_acceptance = { decision: 'required' }; }, () => undefined],
    'a unit with a recorded QE review': [({ units }) => { units[0]!.qe_review = { verdict: 'FAIL' }; }, () => undefined],
    'an assurance that names QE': [({ session }) => { session.assurance.required.push('qe_acceptance'); }, () => undefined],
    'an operator QE decision': [({ session }) => { session.assurance.qe = { kind: 'skipped' }; }, () => undefined],
    'an unknown run identity': [({ session }) => { session.run_identity = { kind: 'unknown', name: null, user_plan: false, system: false }; }, (b) => expect(b.gate.reason).toMatch(/unknown ⇒ deny/)],
    'an unreadable accepted plan': [({ session }) => { session.team_plan.accepted.steps = null; }, () => undefined],
    'an unknown plan shape (no accepted record)': [({ session }) => { delete session.team_plan.accepted; }, () => undefined],
    'a plan whose step demands evidence': [({ step }) => { step.verified_evidence = true; }, () => undefined],
    'a job that is not completed': [({ session }) => { session.status = 'executing'; }, () => undefined],
    'a step that was rejected': [({ units }) => { units[0]!.status = 'rejected'; }, () => undefined],
    'a floor that failed': [({ units }) => { units[0]!.repo_checks.passed = false; }, () => undefined],
    'a floor with a skipped check': [({ units }) => { units[0]!.repo_checks.skipped = ['test']; }, () => undefined],
  };
  it.each(Object.keys(unflagged))('keeps the original body for %s', async (name) => {
    const [mutate, extra] = unflagged[name]!;
    const body = await read(mutate);
    expect(body.summary.separateQeLedger).toBeUndefined();
    expect(body.summary.line).not.toContain('The job completed.');
    expect(body.summary.satisfied).toBe(false);
    extra(body);
  });

  it('keeps the original body when the ledger holds a negative verdict', async () => {
    recordVerdict('FAIL');
    const body = await read();
    expect(body.summary.separateQeLedger).toBeUndefined();
    expect(body.acceptance.ledgerVerdicts).toBeGreaterThan(0);
    expect(body.summary.satisfied).toBe(false);
    expect(body.gate.verdict).not.toBe('PASS');
  });

  it('keeps the original body when the ledger holds a passing verdict', async () => {
    recordVerdict('PASS');
    const body = await read();
    expect(body.summary.separateQeLedger).toBeUndefined();
    expect(body.acceptance.ledgerVerdicts).toBeGreaterThan(0);
  });

  it('keeps the original body when the ledger is not readable', async () => {
    writeFileSync(join(ev, '.wicked-qe', 'verdicts'), 'not a directory');
    const body = await read();
    expect(body.summary.separateQeLedger).toBeUndefined();
    expect(body.summary.satisfied).toBe(false);
  });

  it('keeps the original body when the ledger is only partly there (a damaged verdict file)', async () => {
    mkdirSync(join(ev, '.wicked-qe', 'verdicts'), { recursive: true });
    writeFileSync(join(ev, '.wicked-qe', 'verdicts', 'v-broken.json'), '{ not json');
    const body = await read();
    expect(body.summary.separateQeLedger).toBeUndefined();
    expect(body.summary.satisfied).toBe(false);
  });

  it('keeps the original body when there is no ledger at all', async () => {
    removeScratch(join(ev, '.wicked-qe'));
    const body = await read();
    expect(body.acceptance.found).toBe(false);
    expect(body.summary.separateQeLedger).toBeUndefined();
  });

  it('a read pinned to one QE run (?qeRun=) is never flagged', async () => {
    const body = await read(undefined, '?qeRun=qe-other');
    expect(body.summary.separateQeLedger).toBeUndefined();
    expect(body.summary.line).not.toContain('The job completed.');
  });
});
