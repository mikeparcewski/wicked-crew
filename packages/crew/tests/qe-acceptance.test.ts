// Deny-dominates resolution of the acceptance requirement (Phase 6a).
//
// The gate's one rule: nothing but an affirmative PASS satisfies a declared requirement. Every
// other state — FAIL, CONDITIONAL, PARTIAL, INCONCLUSIVE, N-A, SKIP, a missing ledger, a missing
// verdict, an unreadable store, a repo-less run — denies, each with its OWN reason, because the
// remedies differ (re-run QE, fix the store, clear the conditions, register a repo) and one
// collapsed message would hide which remedy applies. The verdict→status mapping is pinned 1:1
// against garden's qe accept action (VERDICT_TO_STATUS) so the two products cannot drift on what
// CONDITIONAL means.

import { describe, expect, it } from 'vitest';
import type { Verdict } from 'wicked-ledger';
import {
  type AcceptanceView,
  explainSuiteLedger,
  acceptancePhaseIds,
  resolveAcceptanceGate,
  runWindowFromEvents,
  FINAL_EVENT_TYPES,
  REOPEN_EVENT_TYPES,
  TERMINAL_EVENT_TYPES,
  VERDICT_TO_STATUS,
} from '../src/qe/acceptance.js';
import type { QeAcceptanceState } from '../src/qe/ledger.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import type { RecordedEvent, RunIdentity, SessionView, WorkflowDef } from '../src/core/types.js';
import { runWorkflowDef } from '../src/core/run-identity.js';

/** A minimal ledger state carrying one verdict. */
function stateWith(verdict: string, reason: string | null = null): QeAcceptanceState {
  return {
    root: '/repo/.wicked-qe',
    found: true,
    run: null,
    verdict: {
      id: 'v-1',
      run_id: 'r-1',
      verdict: verdict as Verdict,
      reviewer: 'reviewer-x',
      reason,
      created_at: '2026-08-12T00:00:00Z',
      updated_at: '2026-08-12T00:00:00Z',
      deleted: 0,
      deleted_at: null,
    },
    manifest: null,
    manifestPath: null,
    attribution: { kind: 'run-window', qeRunId: 'r-1', qeRunStartedAt: '2026-08-12T00:00:00Z' },
    ledgerVerdicts: 1,
    attributedVerdicts: 1,
  };
}

describe('VERDICT_TO_STATUS', () => {
  // Garden's qe accept action, verbatim, extended over the full enum via its own
  // `?? 'inconclusive'` fallback. A drift here means crew and garden disagree on
  // what a verdict MEANS, which is worse than either being wrong alone.
  it('matches the garden convention 1:1 across the whole verdict enum', () => {
    expect(VERDICT_TO_STATUS).toEqual({
      PASS: 'passed',
      FAIL: 'failed',
      PARTIAL: 'partial',
      CONDITIONAL: 'partial',
      INCONCLUSIVE: 'inconclusive',
      'N-A': 'inconclusive',
      SKIP: 'inconclusive',
    });
  });
});

describe('acceptancePhaseIds', () => {
  it('reads the requirement off verified_evidence phases of the built-ins', () => {
    const byId = new Map(BUILTIN_WORKFLOWS.map((w) => [w.id, w]));
    expect(acceptancePhaseIds(byId.get('feature') ?? null)).toEqual(['test']);
    expect(acceptancePhaseIds(byId.get('bug') ?? null)).toEqual(['verify']);
    expect(acceptancePhaseIds(byId.get('migration') ?? null)).toEqual(['verify']);
    expect(acceptancePhaseIds(byId.get('capture-learnings') ?? null)).toEqual([]);
    expect(acceptancePhaseIds(null)).toEqual([]);
  });
});

describe('resolveAcceptanceGate', () => {
  it('holds an open QE attempt when the displayed PASS predates it', () => {
    const previous = stateWith('PASS');
    const dispatchedAt = Date.parse('2026-08-12T00:05:00Z');
    const pending = resolveAcceptanceGate(true, previous, undefined, dispatchedAt);
    expect(pending).toMatchObject({ required: true, satisfied: false, verdict: null, runStatus: null });
    expect(pending.reason).toContain('an earlier attempt');
    expect(resolveAcceptanceGate(true, previous).satisfied).toBe(true);
    expect(resolveAcceptanceGate(true, stateWith('FAIL'), undefined, dispatchedAt).verdict).toBe('FAIL');
    const current = stateWith('PASS');
    current.verdict!.created_at = '2026-08-12T00:06:00Z';
    expect(resolveAcceptanceGate(true, current, undefined, dispatchedAt).satisfied).toBe(true);
  });

  it('is vacuously satisfied when nothing is required — and says so', () => {
    const res = resolveAcceptanceGate(false, null);
    expect(res).toMatchObject({ required: false, satisfied: true });
    expect(res.reason).toMatch(/no acceptance requirement/);
  });

  it('denies a repo-less run: evidence that cannot be located is missing evidence', () => {
    const res = resolveAcceptanceGate(true, null);
    expect(res.satisfied).toBe(false);
    expect(res.reason).toMatch(/no repo context/);
  });

  it('denies a missing ledger, naming the path it probed', () => {
    const res = resolveAcceptanceGate(true, {
      root: '/repo/.wicked-qe',
      found: false,
      run: null,
      verdict: null,
      manifest: null,
      manifestPath: null,
      attribution: { kind: 'none', reason: 'no ledger' },
      ledgerVerdicts: 0,
      attributedVerdicts: 0,
    });
    expect(res.satisfied).toBe(false);
    // F-E2E-034 (L8-8C): the reason names what THIS gate reads — the QE ledger — and points at the
    // run's own evidence; it no longer claims "no acceptance evidence recorded" for a bug run whose
    // repo-check/evaluator evidence lives on GET /runs/:id/evidence. Verdict unchanged (deny).
    expect(res.reason).toContain('no QE run has recorded a verdict for this repository');
    expect(res.reason).toContain('this gate reads the QE ledger only');
    expect(res.reason).toContain('GET /runs/:id/evidence');
    expect(res.reason).not.toContain('no acceptance evidence recorded');
    expect(res.reason).toContain('/repo/.wicked-qe');
    expect(res.reason).toMatch(/missing ⇒ deny/);
  });

  it('denies an unreadable ledger with the read failure, not "absent"', () => {
    // Unreadable and absent have different remedies (fix the store vs run QE);
    // conflating them sends the operator to the wrong one.
    const res = resolveAcceptanceGate(true, {
      root: '/repo/.wicked-qe',
      found: true,
      run: null,
      verdict: null,
      manifest: null,
      manifestPath: null,
      attribution: { kind: 'none', reason: 'the ledger could not be read' },
      ledgerVerdicts: 0,
      attributedVerdicts: 0,
      error: 'verdicts/7ae4f27c.json: not valid JSON (Unexpected end of JSON input)',
    });
    expect(res.satisfied).toBe(false);
    expect(res.reason).toContain('verdicts/7ae4f27c.json: not valid JSON');
    expect(res.reason).toMatch(/unreadable ⇒ deny/);
  });

  it('denies a ledger with no verdict rows', () => {
    const res = resolveAcceptanceGate(true, {
      root: '/repo/.wicked-qe',
      found: true,
      run: null,
      verdict: null,
      manifest: null,
      manifestPath: null,
      attribution: { kind: 'none', reason: 'the ledger records no verdict' },
      ledgerVerdicts: 0,
      attributedVerdicts: 0,
    });
    expect(res.satisfied).toBe(false);
    expect(res.reason).toMatch(/records no verdict/);
  });

  it("denies a ledger whose verdicts are none of THIS run's, naming what it holds (F-E2E-013)", () => {
    // The regression: a repo's committed legacy ledger held a two-month-old PASS, and a run that
    // recorded no evidence was served it as its own. "Has verdicts" and "has this run's verdict"
    // are different facts, and the denial must say which one failed.
    const res = resolveAcceptanceGate(true, {
      root: '/repo/.wicked-testing',
      found: true,
      run: null,
      verdict: null,
      manifest: null,
      manifestPath: null,
      attribution: {
        kind: 'none',
        reason:
          'the ledger holds 1 verdict, newest PASS (v-old) at 2026-07-15T22:00:00.000Z, recorded ' +
          'before this run started (2026-09-12T04:17:21.914Z); none is stamped with run 4f67808a',
      },
      ledgerVerdicts: 1,
      attributedVerdicts: 0,
    });
    expect(res).toMatchObject({ satisfied: false, verdict: null, runStatus: null });
    expect(res.reason).toMatch(/no verdict attributed to this run/);
    expect(res.reason).toContain('before this run started');
    expect(res.reason).toMatch(/unattributed ⇒ deny/);
    // Not the "empty ledger" wording — that remedy (run QE) is the wrong one here.
    expect(res.reason).not.toMatch(/records no verdict/);
  });

  it('satisfies on a clean PASS, citing the verdict', () => {
    const res = resolveAcceptanceGate(true, stateWith('PASS'));
    expect(res).toMatchObject({ satisfied: true, verdict: 'PASS', runStatus: 'passed' });
    expect(res.reason).toContain('v-1');
    expect(res.reason).toContain('reviewer-x');
  });

  it('denies FAIL and surfaces the reviewer reason', () => {
    const res = resolveAcceptanceGate(true, stateWith('FAIL', 'step 3 asserted 200, got 500'));
    expect(res).toMatchObject({ satisfied: false, verdict: 'FAIL', runStatus: 'failed' });
    expect(res.reason).toContain('step 3 asserted 200, got 500');
  });

  it('denies CONDITIONAL: ship-with-conditions maps to partial and does not pass on its own', () => {
    const res = resolveAcceptanceGate(true, stateWith('CONDITIONAL', 'fix the flaky retry first'));
    expect(res).toMatchObject({ satisfied: false, verdict: 'CONDITIONAL', runStatus: 'partial' });
    expect(res.reason).toMatch(/partial/);
    expect(res.reason).toMatch(/human approves/);
    expect(res.reason).toContain('fix the flaky retry first');
  });

  it.each(['PARTIAL', 'INCONCLUSIVE', 'N-A', 'SKIP'] as const)(
    'denies %s — anything not affirmatively PASS holds the gate',
    (verdict) => {
      const res = resolveAcceptanceGate(true, stateWith(verdict));
      expect(res.satisfied).toBe(false);
      expect(res.verdict).toBe(verdict);
      expect(res.runStatus).toBe(VERDICT_TO_STATUS[verdict]);
    },
  );

  it('denies an out-of-enum verdict value instead of crashing or passing', () => {
    const res = resolveAcceptanceGate(true, stateWith('BOGUS'));
    expect(res.satisfied).toBe(false);
    expect(res.verdict).toBeNull();
    expect(res.reason).toContain("'BOGUS'");
  });
});

describe('runWorkflowDef — the def registered under the run\'s recorded name (seam X2)', () => {
  const USER_WF: WorkflowDef = {
    id: 'qe-accept',
    phases: [
      { id: 'accept', kind: 'test', gate_type: 'execution', gate: 'auto', executes_code: false, verified_evidence: true, required_deliverables: [], depends_on: [], role: 'evaluator', skill_ref: null, allowed_skills: [], validator_pin: null },
    ],
  };
  const registry = [...BUILTIN_WORKFLOWS, USER_WF];

  function view(workflowId: string, unitPhaseIds: string[], identity?: RunIdentity): SessionView {
    return {
      session: { id: 'run-1', workflow_id: workflowId, ...(identity !== undefined ? { run_identity: identity } : {}) },
      units: unitPhaseIds.map((p, i) => ({ id: `run-1:${p}`, ord: i + 1 })),
    } as unknown as SessionView;
  }
  const named = (kind: RunIdentity['kind'], name: string | null): RunIdentity => ({
    kind,
    name,
    user_plan: kind === 'user_plan',
    system: false,
  });

  it('resolves a recorded built-in name directly', () => {
    expect(runWorkflowDef(view('feature', []), registry)?.id).toBe('feature');
  });

  it("resolves a user workflow's instance-id run from the identity the adapter resolved", () => {
    const wf = runWorkflowDef(view('wf-abc123', ['accept'], named('workflow', 'qe-accept')), registry);
    expect(wf?.id).toBe('qe-accept');
  });

  it('resolves a preset run to the def carrying its name, whatever units the floor added', () => {
    const units = ['clarify', 'test_plan', 'design', 'build', 'adversarial-review', 'test', 'review'];
    expect(runWorkflowDef(view('wf-abc123', units, named('preset', 'feature')), registry)?.id).toBe('feature');
  });

  it('a composed per-run delivery def reads as its base', () => {
    expect(runWorkflowDef(view('qe-accept-deliver-run-1', ['accept', 'deliver']), registry)?.id).toBe('qe-accept');
  });

  it('resolves nothing for a user plan, a free-text run, or a run the daemon has no record of', () => {
    expect(runWorkflowDef(view('wf-abc123', ['build'], named('user_plan', null)), registry)).toBeNull();
    expect(runWorkflowDef(view('wf-abc123', ['u1', 'u2'], named('free_text', null)), registry)).toBeNull();
    // No record: the unit sequence (which matches `qe-accept`) is NOT read.
    expect(runWorkflowDef(view('wf-abc123', ['accept']), registry)).toBeNull();
  });

  it('resolves nothing for a name the registry does not hold', () => {
    expect(runWorkflowDef(view('not-registered', ['accept']), registry)).toBeNull();
  });
});

describe('runWindowFromEvents — the run lifetime the ledger read links against (review of #539: F1, F4, F5)', () => {
  const T = (iso: string): number => Date.parse(iso);
  const ev = (type: string, ts: number, seq: number): RecordedEvent =>
    ({ type, session: 'r', ts, seq }) as unknown as RecordedEvent;

  it("pins the engine's terminal frames from its source — runCancelled, never a `sessionCancelled` it does not emit", () => {
    // wicked-core domain.rs: terminal SessionStatus = Completed | Failed | Cancelled;
    // event.rs event_to_json: sessionCompleted | sessionFailed | runCancelled. runOrphaned is
    // NOT terminal (the run is still executing and resumable).
    expect([...TERMINAL_EVENT_TYPES].sort()).toEqual(['runCancelled', 'sessionCompleted', 'sessionFailed']);
    expect(TERMINAL_EVENT_TYPES.has('sessionCancelled')).toBe(false);
    expect(TERMINAL_EVENT_TYPES.has('runOrphaned')).toBe(false);
  });

  it("closes the window at the engine's real cancel frame (F1)", () => {
    // The observed failure: a run cancelled at 01:05 kept an OPEN window, so a QE PASS recorded
    // at 02:17 was attributed to it.
    const w = runWindowFromEvents(
      [ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1), ev('runCancelled', T('2026-08-12T01:05:00Z'), 2)],
      'r',
    );
    expect(w).toEqual({ runId: 'r', startedAt: T('2026-08-12T01:00:00Z'), finishedAt: T('2026-08-12T01:05:00Z') });
  });

  it('a straggling non-terminal frame after the terminal one does not reopen the window (F4)', () => {
    const w = runWindowFromEvents(
      [
        ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1),
        ev('sessionFailed', T('2026-08-12T01:05:00Z'), 2),
        ev('heartbeat', T('2026-08-12T01:06:00Z'), 3),
        ev('unitDone', T('2026-08-12T01:07:00Z'), 4),
      ],
      'r',
    );
    expect(w.startedAt).toBe(T('2026-08-12T01:00:00Z'));
    expect(w.finishedAt).toBe(T('2026-08-12T01:05:00Z'));
  });

  it('a FAILED run that is RESUMED is live again until its next terminal frame (r2 N1)', () => {
    // POST /runs/:id/resume on a failed run → engine resume_run_inner re-dispatches the SAME run on
    // to sessionCompleted. The window must reach that completion, not stop at the failure — QE
    // evidence recorded after the rescue is this run's. (A `resumed` frame is what gate approval
    // emits; the resume path itself emits none — see the engine-shape cases below.)
    const w = runWindowFromEvents(
      [
        ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1),
        ev('sessionFailed', T('2026-08-12T01:05:00Z'), 2),
        ev('resumed', T('2026-08-12T02:00:00Z'), 3),
        ev('unitExecuting', T('2026-08-12T02:01:00Z'), 4),
        ev('sessionCompleted', T('2026-08-12T03:00:00Z'), 5),
      ],
      'r',
    );
    expect(w).toEqual({ runId: 'r', startedAt: T('2026-08-12T01:00:00Z'), finishedAt: T('2026-08-12T03:00:00Z') });
  });

  it("the engine's REAL rescue shape emits no `resumed`: the rescued run's first execution frame reopens the window (r3 N3)", () => {
    // resume_run_inner emits nothing of its own; the next frames are dispatch_unit's
    // (unitDispatched → unitExecuting → toolExecutorDispatched). While the rescued run is still
    // executing there is no later terminal frame to overwrite the failure with — the reopen has to
    // come from the execution frame itself, or the live segment reads "finished <fail time>".
    expect([...REOPEN_EVENT_TYPES].sort()).toEqual([
      'resumed',
      'toolExecutorDispatched',
      'unitDispatched',
      'unitDistributed',
      'unitExecuting',
    ]);
    const live = runWindowFromEvents(
      [
        ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1),
        ev('sessionFailed', T('2026-08-12T01:05:00Z'), 2),
        ev('unitDispatched', T('2026-08-12T02:00:00Z'), 3),
        ev('unitExecuting', T('2026-08-12T02:00:01Z'), 4),
      ],
      'r',
    );
    expect(live).toEqual({ runId: 'r', startedAt: T('2026-08-12T01:00:00Z'), finishedAt: null });
    // …and once that rescued run completes, the window closes at ITS completion.
    const done = runWindowFromEvents(
      [
        ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1),
        ev('sessionFailed', T('2026-08-12T01:05:00Z'), 2),
        ev('unitExecuting', T('2026-08-12T02:01:00Z'), 3),
        ev('sessionCompleted', T('2026-08-12T03:00:00Z'), 4),
      ],
      'r',
    );
    expect(done.finishedAt).toBe(T('2026-08-12T03:00:00Z'));
    // A tool-phase rescue reopens on toolExecutorDispatched just the same.
    const tool = runWindowFromEvents(
      [
        ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1),
        ev('sessionFailed', T('2026-08-12T01:05:00Z'), 2),
        ev('toolExecutorDispatched', T('2026-08-12T02:00:00Z'), 3),
      ],
      'r',
    );
    expect(tool.finishedAt).toBeNull();
  });

  it('a failure followed by NOTHING stays closed at the failure', () => {
    const w = runWindowFromEvents(
      [ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1), ev('sessionFailed', T('2026-08-12T01:05:00Z'), 2)],
      'r',
    );
    expect(w.finishedAt).toBe(T('2026-08-12T01:05:00Z'));
  });

  it('a resumed run with no terminal frame yet is live (window open)', () => {
    const w = runWindowFromEvents(
      [
        ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1),
        ev('sessionFailed', T('2026-08-12T01:05:00Z'), 2),
        ev('resumed', T('2026-08-12T02:00:00Z'), 3),
      ],
      'r',
    );
    expect(w.finishedAt).toBeNull();
  });

  it('sessionCompleted and runCancelled are FINAL — the engine refuses to resume either, so nothing after them reopens', () => {
    expect([...FINAL_EVENT_TYPES].sort()).toEqual(['runCancelled', 'sessionCompleted']);
    const cancelled = runWindowFromEvents(
      [
        ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1),
        ev('runCancelled', T('2026-08-12T01:05:00Z'), 2),
        ev('resumed', T('2026-08-12T02:00:00Z'), 3),
        ev('sessionCompleted', T('2026-08-12T03:00:00Z'), 4),
      ],
      'r',
    );
    expect(cancelled.finishedAt).toBe(T('2026-08-12T01:05:00Z'));
    // Execution frames after a FINAL frame do not reopen either (the engine never emits them
    // there; a corrupt or replayed log must not be able to revive a cancelled run).
    const cancelledThenUnit = runWindowFromEvents(
      [
        ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1),
        ev('runCancelled', T('2026-08-12T01:05:00Z'), 2),
        ev('unitExecuting', T('2026-08-12T02:00:00Z'), 3),
      ],
      'r',
    );
    expect(cancelledThenUnit.finishedAt).toBe(T('2026-08-12T01:05:00Z'));
    const completed = runWindowFromEvents(
      [
        ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1),
        ev('sessionCompleted', T('2026-08-12T01:05:00Z'), 2),
        ev('resumed', T('2026-08-12T02:00:00Z'), 3),
      ],
      'r',
    );
    expect(completed.finishedAt).toBe(T('2026-08-12T01:05:00Z'));
    // A `resumed` with nothing to reopen (a gate approval on a live run) is a no-op.
    const gated = runWindowFromEvents(
      [ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1), ev('resumed', T('2026-08-12T01:10:00Z'), 2)],
      'r',
    );
    expect(gated.finishedAt).toBeNull();
  });

  it('keeps the window open for a live run (no terminal frame yet)', () => {
    const w = runWindowFromEvents(
      [ev('sessionStarted', T('2026-08-12T01:00:00Z'), 1), ev('unitExecuting', T('2026-08-12T01:01:00Z'), 2)],
      'r',
    );
    expect(w).toEqual({ runId: 'r', startedAt: T('2026-08-12T01:00:00Z'), finishedAt: null });
  });

  it('falls back to the earliest frame when the log carries no sessionStarted', () => {
    const w = runWindowFromEvents(
      [ev('unitPlanned', T('2026-08-12T01:02:00Z'), 1), ev('unitExecuting', T('2026-08-12T01:01:00Z'), 2)],
      'r',
    );
    expect(w.startedAt).toBe(T('2026-08-12T01:01:00Z'));
  });

  it('an absent or empty log places the run nowhere — and is not "unreadable"', () => {
    expect(runWindowFromEvents(null, 'r')).toEqual({ runId: 'r', startedAt: null, finishedAt: null });
    expect(runWindowFromEvents([], 'r')).toEqual({ runId: 'r', startedAt: null, finishedAt: null });
  });

  it('an UNREADABLE log carries its cause instead of masquerading as an empty one (F5)', () => {
    const w = runWindowFromEvents(null, 'r', 'event-log read binding missing (older addon)');
    expect(w).toEqual({
      runId: 'r',
      startedAt: null,
      finishedAt: null,
      logUnreadable: 'event-log read binding missing (older addon)',
    });
  });
});

describe('resolveAcceptanceGate — the linkage rides the reason (review of #539: F6, F2)', () => {
  it('labels an inferred lifetime linkage as INFERRED, not stamped', () => {
    const res = resolveAcceptanceGate(true, stateWith('PASS'));
    expect(res.satisfied).toBe(true);
    expect(res.reason).toContain("INFERRED from this run's lifetime");
    expect(res.reason).toContain('not stamped by the writer');
    expect(res.reason).not.toContain('QE runs are attributed');
  });

  it("names a writer's stamp and a caller's pin for what they are", () => {
    const stamped = resolveAcceptanceGate(true, {
      ...stateWith('PASS'),
      attribution: { kind: 'stamped', qeRunId: 'r-1' },
    });
    expect(stamped.reason).toContain('stamped crew_run_id');
    expect(stamped.reason).not.toContain('INFERRED');
    const pinned = resolveAcceptanceGate(true, {
      ...stateWith('PASS'),
      attribution: { kind: 'pinned', qeRunId: 'r-1' },
    });
    expect(pinned.reason).toContain('caller-asserted linkage');
    expect(pinned.reason).not.toContain('INFERRED');
  });

  it('says when the answer was resolved deny-dominates across several attributed QE runs (F2)', () => {
    const res = resolveAcceptanceGate(true, {
      ...stateWith('FAIL', 'scenario X: step 3 asserted 200, got 500'),
      attributedVerdicts: 2,
    });
    expect(res).toMatchObject({ satisfied: false, verdict: 'FAIL' });
    expect(res.reason).toContain('2 QE runs are attributed to this run');
    expect(res.reason).toContain('deny-dominates across their newest verdicts');
    expect(res.reason).toContain('scenario X');
  });
});

describe('Separate QE ledger for completed suite health jobs', () => {
  function example() {
    const steps = [{ id: 'verify', catalog: 'test' }];
    const view = {
      session: {
        id: 'run-1', workflow_id: 'suite-health', status: 'completed',
        run_identity: { kind: 'preset', name: 'suite-health', system: false, user_plan: false },
        assurance: { mode: 'full', required: ['distinct_evaluator', 'judge'] },
        team_plan: {
          preset: 'suite-health', rev: 2, accepted_rev: 2,
          accepted: { rev: 2, floor_override: null, steps: { steps } },
        },
      },
      units: [{
        id: 'run-1:verify', ord: 1, catalog: 'test', status: 'done',
        repo_checks_floor: true, repo_checks: { passed: true, skipped: [] },
      }],
    };
    const read = {
      runId: 'run-1',
      gate: { required: true, satisfied: false, verdict: null, runStatus: null, reason: 'missing verdict' },
      requirement: { declared: true, phases: ['verify'] },
      acceptance: {
        found: true, error: undefined, ledgerVerdicts: 0, attributedVerdicts: 0,
        attribution: { kind: 'none' }, qeRun: null, verdict: null,
      },
      summary: { required: true, satisfied: false, line: 'Not accepted yet', walkthrough: null },
    };
    return { view, read, session: view.session, unit: view.units[0]!, step: steps[0]! };
  }
  type Input = ReturnType<typeof example>;
  function explain({ view, read }: Input) {
    return explainSuiteLedger(view as unknown as SessionView, read as unknown as AcceptanceView);
  }
  it('only clarifies the summary and preserves the exact negative gate', () => {
    const input = example();
    const before = structuredClone(input);
    const result = explain(input);
    expect(result).toEqual({
      ...before.read,
      summary: { ...before.read.summary, separateQeLedger: true, line: expect.stringContaining('The job completed.') },
    });
    expect(result.gate).toBe(input.read.gate);
    expect(input).toEqual(before);
  });
  const other: Record<string, (x: Input) => void> = {
    'wrong run': ({ read }) => { read.runId = 'elsewhere'; },
    'unfinished job': ({ session }) => { session.status = 'executing'; },
    'unknown identity': ({ session }) => { session.run_identity.kind = 'unknown'; },
    'user-authored plan': ({ session }) => { session.run_identity.user_plan = true; },
    'different preset': ({ session }) => { session.run_identity.name = 'bug'; },
    'system job': ({ session }) => { session.run_identity.system = true; },
    'different workflow': ({ session }) => { session.workflow_id = 'release'; },
    'reduced review': ({ session }) => { session.assurance.mode = 'reduced'; },
    'required QE': ({ session }) => { session.assurance.required.push('qe_acceptance'); },
    'operator decision': ({ session }) => { Object.assign(session.assurance, { qe: { kind: 'skipped' } }); },
    'overridden floor': ({ session }) => { Object.assign(session.assurance, { floorOverrides: [{}] }); },
    'overridden plan': ({ session }) => { Object.assign(session.team_plan.accepted, { floor_override: {} }); },
    'plan still changing': ({ session }) => { session.team_plan.rev++; },
    'plan not readable': ({ session }) => { Object.assign(session.team_plan.accepted, { steps: null }); },
    'plan demands evidence': ({ step }) => { Object.assign(step, { verified_evidence: true }); },
    'plan requires QE (requires_qe)': ({ session }) => { Object.assign(session.team_plan, { requires_qe: true }); },
    'plan has a pending change': ({ session }) => { Object.assign(session.team_plan, { pending: { rev: 3 } }); },
    'plan still being scoped (scope)': ({ session }) => { Object.assign(session.team_plan, { scope: { touch: [] } }); },
    'unit carries qe_acceptance': ({ unit }) => { Object.assign(unit, { qe_acceptance: { decision: 'required' } }); },
    'step asks for qe_acceptance': ({ step }) => { Object.assign(step, { qe_acceptance: true }); },
    'no accepted record': ({ session }) => { delete (session.team_plan as { accepted?: unknown }).accepted; },
    'unexpected step': ({ step }) => { step.id = 'other'; },
    'rejected step': ({ unit }) => { unit.status = 'rejected'; },
    'QE recorded': ({ unit }) => { Object.assign(unit, { qe_review: { verdict: 'FAIL' } }); },
    'failed checks': ({ unit }) => { unit.repo_checks.passed = false; },
    'skipped check': ({ unit }) => { Object.assign(unit.repo_checks, { skipped: ['test'] }); },
    'waived check': ({ unit }) => { Object.assign(unit.repo_checks, { waived: ['test'] }); },
    'different phases': ({ read }) => { read.requirement.phases.push('extra'); },
    'ledger missing': ({ read }) => { read.acceptance.found = false; },
    'ledger error': ({ read }) => { Object.assign(read.acceptance, { error: 'could not read' }); },
    'older ledger verdict': ({ read }) => { read.acceptance.ledgerVerdicts = 1; },
    'QE run underway': ({ read }) => { Object.assign(read.acceptance, { qeRun: {} }); },
    'negative verdict': ({ read }) => { Object.assign(read.gate, { verdict: 'FAIL' }); },
    'satisfied gate': ({ read }) => { read.gate.satisfied = true; },
    'walkthrough': ({ read }) => { Object.assign(read, { walkthrough: {} }); },
  };
  it.each(Object.keys(other))('preserves the original response for %s', (name) => {
    const input = example();
    other[name]!(input);
    expect(explain(input)).toBe(input.read);
  });
});
