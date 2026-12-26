/**
 * The acceptance gate: deny-dominates resolution of a workflow's acceptance
 * requirement from the QE evidence ledger (Phase 6a made crew the
 * control-plane owner of the gate; Phase 6c retired wicked-testing, so the
 * QE pipeline is garden's qe skills writing through wicked-ledger).
 *
 * A workflow DECLARES an acceptance requirement through its phases: any phase
 * carrying `verified_evidence: true` requires its "done" to be re-derived from
 * evidence rather than asserted (the same field the engine's evidence floor
 * keys on). When a governed run's workflow declares one, crew resolves it from
 * the ledger's newest verdict — deny-dominates throughout:
 *
 *   PASS                       → satisfied
 *   FAIL                       → denied (the reviewer's reason is surfaced)
 *   CONDITIONAL                → denied — garden's VERDICT_TO_STATUS maps it to
 *                                run status `partial` ("approve with listed
 *                                fixes", a deliberate ship-with-conditions
 *                                outcome, distinct from PASS and FAIL). Under
 *                                deny-dominates a conditional approval does not
 *                                satisfy the gate on its own: the conditions
 *                                are unmet work, and the hold stands until a
 *                                clean PASS is recorded or a human approves at
 *                                the crew gate with the conditions in view.
 *   PARTIAL                    → denied (some criteria met — not all)
 *   INCONCLUSIVE / N-A / SKIP  → denied (evidence missing or not evaluated —
 *                                map to `inconclusive`, the `?? 'inconclusive'`
 *                                fallback of garden's convention)
 *
 *   Verdict vocabulary (garden ≥ 12.37.0, fixall L6): a garden evaluator's
 *   OUTPUT line is `VERDICT: PASS` or `VERDICT: FAIL` only — the engine's
 *   evaluator gate reads the LAST such line and passes on the token PASS
 *   alone, so CONDITIONAL, PARTIAL, INCONCLUSIVE, N-A and SKIP are legacy
 *   RECORD values that older ledgers (and the specialists' DomainStore
 *   records) still carry. This mapping keeps resolving them 1:1 — the enum
 *   and the table are unchanged — so a ledger written by any generation
 *   reads the same here.
 *   missing ledger / verdict   → denied (no evidence is never a pass)
 *   unreadable ledger          → denied, naming the read failure
 *
 * The verdict enum and the status mapping follow garden's qe `accept` action
 * (VERDICT_TO_STATUS) and wicked-ledger's `RunStatus` — this module maps 1:1
 * and never collapses distinct non-PASS outcomes into one another; only the
 * GATE decision collapses (everything not PASS denies), and each denial keeps
 * its own reason.
 */

import type { Verdict } from 'wicked-ledger/manifest';
import { VERDICT_VALUES } from 'wicked-ledger/manifest';
import type {
  GovernanceClaim,
  RecordedEvent,
  RepoEntry,
  SessionView,
  WorkflowDef,
} from '../core/types.js';
import { runIdentityOf, runWorkflowDef } from '../core/run-identity.js';
import { basename } from 'node:path';
import type {
  EngineBoundVerdict,
  EngineRetiredQeRun,
  QeAcceptanceState,
  QeAttemptWindow,
  QeAttribution,
  QeManifestSummary,
  ReadSubject,
  RunLinkage,
} from './ledger.js';
import { describeAttribution, readLedgerAcceptanceState, runQeLedgerRoot, summarizeManifest } from './ledger.js';
import type { RunConformance } from './conformance.js';
import { resolveConformance, type EnforcementContext } from './conformance.js';
import type { RunAcceptanceSummary, RunAcceptanceWalkthrough, WalkthroughStepState } from 'wicked-crew-api-types';
import type { WalkthroughGate } from './walkthrough-acceptance.js';
import { lostFrom, lostRecordsMessage } from '../core/run-history.js';

/**
 * Verdict → run-status, 1:1 with garden's qe `accept` action (VERDICT_TO_STATUS)
 * extended over the full ledger enum: N-A and SKIP take the convention's
 * `?? 'inconclusive'` fallback ("couldn't evaluate"), exactly as the accept
 * action computes `runStatus`. CONDITIONAL → `partial` is deliberate — a
 * ship-with-conditions outcome, not a clean pass and not a failure.
 */
export const VERDICT_TO_STATUS: Record<Verdict, string> = {
  PASS: 'passed',
  FAIL: 'failed',
  PARTIAL: 'partial',
  CONDITIONAL: 'partial',
  INCONCLUSIVE: 'inconclusive',
  'N-A': 'inconclusive',
  SKIP: 'inconclusive',
};

/** Ids of a workflow's phases that declare the acceptance requirement (`verified_evidence: true`). */
export function acceptancePhaseIds(workflow: WorkflowDef | null): string[] {
  if (workflow === null) return [];
  return workflow.phases.filter((p) => p.verified_evidence === true).map((p) => p.id);
}

/**
 * A run's acceptance requirement, read from what the run CONTAINS (seam X2, round 2).
 *
 *   - A preset or user-plan run: its units whose catalog entry declares `verified_evidence`
 *     (`test`, `walkthrough_review`, `domain_coverage` today — read from the engine's
 *     `Core.catalog()`, never a list here). No registered def is consulted, so a preset whose def
 *     is deleted, and a user plan (which has none), declare exactly what they will run.
 *   - A non-team run of a registered workflow: that def's `verified_evidence` phases.
 *   - A free-text run: nothing.
 *   - Anything the daemon cannot read — an UNKNOWN run, a plan run whose steps carry no catalog
 *     ids yet, an engine whose catalog does not say which entries carry verified evidence, a
 *     workflow run whose def is no longer registered — is DECLARED and fails closed: `failClosed`
 *     names why, and the gate denies with that reason whatever the ledger holds.
 */
export interface AcceptanceRequirement {
  declared: boolean;
  phases: string[];
  /** Set when the requirement could not be read: the gate denies with this reason. */
  failClosed?: string;
}

/** The unit's phase id — the `<run>:<phase>` suffix. */
function unitPhaseId(unitId: string): string {
  const at = unitId.indexOf(':');
  return at >= 0 ? unitId.slice(at + 1) : unitId;
}

/**
 * Resolve {@link AcceptanceRequirement} for a run. `verifiedCatalog` is the set of catalog ids whose
 * entry declares `verified_evidence` (`null`: the engine's catalog does not say — fail closed for a
 * plan run). Pure.
 */
export function acceptanceRequirementOf(
  view: SessionView,
  workflows: WorkflowDef[],
  verifiedCatalog: ReadonlySet<string> | null,
  /**
   * Every catalog id the engine defines (WT-W2, S12). A plan step naming one outside it fails the
   * requirement closed — an engine downgrade must never shrink what a run has to prove. `null` /
   * omitted: the engine's full list is not known, and the verified-set rule alone applies.
   */
  knownCatalog: ReadonlySet<string> | null = null,
): AcceptanceRequirement {
  const identity = runIdentityOf(view);
  const closed = (why: string): AcceptanceRequirement => ({
    declared: true,
    phases: [],
    failClosed: `${why} (unknown ⇒ deny)`,
  });
  switch (identity.kind) {
    case 'unknown':
      return closed(
        "the run's identity is unknown — the daemon has no record of what its launch named, so its acceptance requirement cannot be read",
      );
    case 'free_text':
      return { declared: false, phases: [] };
    case 'workflow': {
      const def = runWorkflowDef(view, workflows);
      if (def === null) {
        return closed(`the run's workflow \`${identity.name ?? '?'}\` is not registered, so its acceptance requirement cannot be read`);
      }
      const phases = acceptancePhaseIds(def);
      return { declared: phases.length > 0, phases };
    }
    case 'preset':
    case 'user_plan': {
      // X1 (wicked-core#633): while the PA scopes a plan that declared no `touch`, the run's only
      // unit is the read-only `pa-scope` step — what it will contain is not decided yet, so reading
      // its units now would declare no requirement (fail OPEN).
      if (view.session.team_plan?.scope != null) {
        return closed("the run's plan is still being scoped by its PA, so its steps are not decided yet");
      }
      const units = [...(view.units ?? [])].sort((a, b) => a.ord - b.ord);
      if (units.length === 0) return closed("the run's plan has no planned steps yet");
      if (units.some((u) => typeof u.catalog !== 'string' || u.catalog === '')) {
        return closed("the run's steps do not all carry a catalog id, so which of them re-verify evidence cannot be read");
      }
      if (knownCatalog !== null) {
        const unknown = units.find((u) => !knownCatalog.has(u.catalog as string));
        if (unknown !== undefined) {
          return closed(
            `step \`${unitPhaseId(unknown.id)}\` names catalog \`${unknown.catalog as string}\`, which this engine does not define`,
          );
        }
      }
      if (verifiedCatalog === null) {
        return closed(
          "the engine's phase catalog does not say which entries declare verified evidence (an engine before `CatalogEntry.verified_evidence`)",
        );
      }
      // A step may also RAISE `verified_evidence` itself (wicked-core PlanStep, DES-TEAMING-002
      // M10: qe-author-tests' `verify` is a `run` Tool step that keeps crew's acceptance
      // declaration). The accepted plan carries the flag; the catalog alone would drop it.
      const raised = stepsDeclaringVerified(view);
      if (raised === null) {
        return closed("the run's plan is not accepted yet, so which of its steps re-verify evidence cannot be read");
      }
      const unitPhases = new Set(units.map((u) => unitPhaseId(u.id)));
      const missing = [...raised].find((id) => !unitPhases.has(id));
      if (missing !== undefined) {
        return closed(`the accepted plan's step \`${missing}\` re-verifies evidence but the run planned no such unit`);
      }
      const phases = units
        .filter((u) => verifiedCatalog.has(u.catalog as string) || raised.has(unitPhaseId(u.id)))
        .map((u) => unitPhaseId(u.id));
      return { declared: phases.length > 0, phases };
    }
  }
}


/** The ids of the accepted plan's steps that raise `verified_evidence` themselves (wicked-core
 *  persists the accepted plan as `team_plan.accepted.steps.steps`). `null` when the run's plan is
 *  held for approval, or its accepted plan's steps cannot be read: the caller fails closed (codex
 *  r2: an unreadable plan must never shrink the requirement). */
function stepsDeclaringVerified(view: SessionView): Set<string> | null {
  const plan = (view.session as { team_plan?: { accepted?: { steps?: { steps?: unknown } } | null; pending?: unknown } })
    .team_plan;
  const out = new Set<string>();
  const accepted = plan?.accepted;
  if (accepted === undefined || accepted === null) {
    // A plan held for approval has its composed units but no accepted steps yet: unreadable.
    // A record with neither (an engine before the accepted plan was persisted) keeps the
    // catalog-only rule.
    return plan?.pending !== undefined && plan.pending !== null ? null : out;
  }
  // An accepted plan recorded without its steps (an older record) carries no raised flags; one
  // whose steps are present but unreadable fails closed.
  if (accepted.steps === undefined) return out;
  const steps = accepted.steps?.steps;
  if (!Array.isArray(steps)) return null;
  for (const s of steps) {
    if (s !== null && typeof s === 'object') {
      const step = s as { id?: unknown; catalog?: unknown; verified_evidence?: unknown };
      if (step.verified_evidence === true) {
        const id = typeof step.id === 'string' && step.id !== '' ? step.id : step.catalog;
        if (typeof id === 'string' && id !== '') out.add(id);
      }
    }
  }
  return out;
}

/**
 * A built-in suite-health job requires a judge and an evaluator. Its test step also
 * triggers the separate catalog-based ledger read. Explain an empty ledger only on
 * an unambiguous, completed job. Never change the ledger, evidence or gate result.
 */
export function explainSuiteLedger(view: SessionView, result: AcceptanceView): AcceptanceView {
  const { session, units } = view;
  const { run_identity: identity, team_plan: plan, assurance } = session;
  const { requirement, acceptance, gate, summary } = result;
  if (
    session.id !== result.runId || session.status !== 'completed' || session.workflow_id !== 'suite-health' ||
    identity?.kind !== 'preset' || identity.name !== 'suite-health' || identity.user_plan !== false || identity.system !== false ||
    assurance?.mode !== 'full' || !Array.isArray(assurance.required) || assurance.required.length !== 2 ||
    !assurance.required.includes('distinct_evaluator') || !assurance.required.includes('judge') ||
    assurance.qe !== undefined || (assurance.floorOverrides?.length ?? 0) !== 0 ||
    plan?.preset !== 'suite-health' || plan.scope != null || plan.rev !== plan.accepted_rev || !(plan.accepted_rev > 0)
  ) return result;

  // Keep the same conservative read for older, edited or unreadable plans.
  const saved = plan as typeof plan & {
    requires_qe?: unknown;
    pending?: unknown;
    accepted?: { rev?: number; floor_override?: unknown; steps?: { steps?: unknown } };
  };
  const steps = saved.accepted?.steps?.steps;
  if (
    saved.pending != null || saved.requires_qe === true || saved.accepted?.rev !== plan.accepted_rev ||
    saved.accepted.floor_override !== null || !Array.isArray(steps) || steps.length !== units.length ||
    stepsDeclaringVerified(view)?.size !== 0 ||
    units.some((unit, index) => {
      const step: unknown = steps[index];
      return unit.status !== 'done' || unit.repo_checks?.waived?.length ||
        ('qe_acceptance' in unit && unit.qe_acceptance != null) || ('qe_review' in unit && unit.qe_review != null) ||
        !step || typeof step !== 'object' || !('id' in step) || step.id !== unitPhaseId(unit.id) ||
        !('catalog' in step) || step.catalog !== unit.catalog ||
        ('qe_acceptance' in step && step.qe_acceptance !== false) ||
        ('verified_evidence' in step && step.verified_evidence !== false);
    })
  ) return result;
  const verify = units.find((unit) => unitPhaseId(unit.id) === 'verify');
  if (
    verify?.catalog !== 'test' || !verify.repo_checks_floor || verify.repo_checks?.passed !== true ||
    !Array.isArray(verify.repo_checks.skipped) || verify.repo_checks.skipped.length !== 0 ||
    !requirement.declared || requirement.phases.length !== 1 || requirement.phases[0] !== 'verify' ||
    !gate.required || gate.satisfied !== false || gate.verdict !== null || gate.runStatus !== null ||
    !summary.required || summary.satisfied !== false || summary.walkthrough !== null || result.walkthrough !== undefined ||
    acceptance?.found !== true || acceptance.error !== undefined || acceptance.qeRun !== null ||
    acceptance.verdict !== null || acceptance.attribution.kind !== 'none' ||
    acceptance.ledgerVerdicts !== 0 || acceptance.attributedVerdicts !== 0
  ) return result;

  return {
    ...result,
    summary: {
      ...summary,
      separateQeLedger: true,
      line: 'The job completed. Its plan required an evaluator and a judge. A separate QE verdict was neither required by the plan nor recorded in the ledger.',
    },
  };
}

/** The gate's resolution of one run's acceptance requirement. */
export interface AcceptanceGateResolution {
  /** Whether the run's workflow declares an acceptance requirement at all. */
  required: boolean;
  /** Deny-dominates decision. `true` only for a clean PASS (or when nothing is required). */
  satisfied: boolean;
  /** The governing ledger verdict, when one was read. */
  verdict: Verdict | null;
  /** That verdict mapped through {@link VERDICT_TO_STATUS} (null when no verdict). */
  runStatus: string | null;
  /** Why the gate decided what it decided — always populated, never empty. */
  reason: string;
}

/** Narrow an arbitrary string from the store to the ledger's verdict enum. */
function asVerdict(value: string): Verdict | null {
  return (VERDICT_VALUES as readonly string[]).includes(value) ? (value as Verdict) : null;
}

/**
 * Resolve the acceptance requirement for one run — pure, deny-dominates.
 *
 * `state === null` means the run has no repo context at all (a repo-less run
 * has nowhere a ledger could live), which is its own denial reason: evidence
 * that cannot be LOCATED is indistinguishable from evidence that does not
 * exist, and neither satisfies a gate.
 */
export function resolveAcceptanceGate(
  required: boolean,
  state: QeAcceptanceState | null,
  failClosed?: string,
  openAttemptStartedAt?: number,
): AcceptanceGateResolution {
  const verdictValue = state?.verdict?.verdict ?? null;
  const verdict = verdictValue !== null ? asVerdict(verdictValue) : null;
  const runStatus = verdict !== null ? (VERDICT_TO_STATUS[verdict] ?? 'inconclusive') : null;
  const base = { required: required || failClosed !== undefined, verdict, runStatus };

  if (failClosed !== undefined) {
    // The requirement itself could not be read: deny, naming why — never a vacuous pass.
    return { ...base, satisfied: false, reason: failClosed };
  }

  if (!required) {
    // Vacuous, and labeled as such: nothing was required, so nothing is held.
    // NOT a statement that evidence exists — the acceptance body says what was found.
    return {
      ...base,
      satisfied: true,
      reason: 'workflow declares no acceptance requirement (no verified_evidence phase)',
    };
  }
  if (state === null) {
    return {
      ...base,
      satisfied: false,
      reason: 'run has no repo context — acceptance evidence cannot be located (missing ⇒ deny)',
    };
  }
  if (!state.found) {
    // F-E2E-034: say what THIS gate reads — the QE ledger — and only that. `required` is true for
    // engine-gated defs too (`bug.verify`, `feature.test`), so "no acceptance evidence recorded"
    // was false for a bug run whose repo-check and evaluator evidence sits on GET /runs/:id/evidence.
    // Verdict unchanged: missing ⇒ deny (deny-dominates).
    return {
      ...base,
      satisfied: false,
      reason:
        `no QE ledger at ${state.root} — no QE run has recorded a verdict for this repository; ` +
        'this gate reads the QE ledger only (the run\'s own repo-check and evaluator evidence is on ' +
        'GET /runs/:id/evidence) (missing ⇒ deny)',
    };
  }
  if (state.error !== undefined) {
    // Unreadable is NOT "absent": the remedy is fixing the store, not running QE again.
    return {
      ...base,
      satisfied: false,
      reason: `QE ledger at ${state.root} could not be read: ${state.error} (unreadable ⇒ deny)`,
    };
  }
  if (state.verdict === null) {
    if (state.ledgerVerdicts === 0) {
      return {
        ...base,
        satisfied: false,
        reason: `QE ledger at ${state.root} records no verdict (missing ⇒ deny)`,
      };
    }
    // The ledger has verdicts — none of them is THIS run's (F-E2E-013). A verdict that
    // predates the run, or belongs to a QE run nothing ties to it, is evidence about the repo's
    // past, not about this run; serving it as the run's PASS was the regression.
    const why = state.attribution.kind === 'none' ? state.attribution.reason : 'not attributed';
    return {
      ...base,
      satisfied: false,
      reason: `QE ledger at ${state.root} holds no verdict attributed to this run — ${why} (unattributed ⇒ deny)`,
    };
  }
  if (verdict === null) {
    // A verdict row outside the enum should be impossible (the store enforces
    // the enum pre-write and via CHECK constraint) — but an impossible row is
    // still not a PASS, and saying which row broke beats crashing the route.
    return {
      ...base,
      satisfied: false,
      reason: `verdict ${state.verdict.id} carries an out-of-enum value '${verdictValue}' (unrecognized ⇒ deny)`,
    };
  }
  if (verdict === 'PASS' && openAttemptStartedAt !== undefined &&
      !(Date.parse(state.verdict.created_at) >= openAttemptStartedAt)) {
    return {
      required: true,
      satisfied: false,
      verdict: null,
      runStatus: null,
      reason: 'The current QE attempt has no recorded verdict. The displayed PASS belongs to an earlier attempt.',
    };
  }

  // HOW the verdict is this run's rides the reason (review of #539, F6): an inferred lifetime
  // linkage must read differently from a writer's stamp or a caller's pin — and when several QE
  // runs are attributed, the reader must know the answer was resolved deny-dominates across them.
  const breadth =
    (state.attributedVerdicts > 1
      ? `; ${state.attributedVerdicts} QE runs are attributed to this run — deny-dominates across their newest verdicts`
      : '') +
    // (j4-gates) The latest QE attempt on the delivered tree governs: say what it superseded.
    (state.supersededByLatest !== undefined && state.supersededByLatest > 0
      ? `; ${state.supersededByLatest} earlier verdict${state.supersededByLatest === 1 ? '' : 's'} on this tree, recorded before its latest QE attempt, no longer count${state.supersededByLatest === 1 ? 's' : ''}`
      : '') +
    // (crew#1560) …and when the engine named the QE run its latest attempt bound, what predates it.
    (state.supersededByEngine !== undefined
      ? `; ${state.supersededByEngine.count} verdict${state.supersededByEngine.count === 1 ? '' : 's'} the engine superseded (on a redone QE run, before the bound verdict of the run it re-bound, or outside its attempt windows) no longer count${state.supersededByEngine.count === 1 ? 's' : ''} (the engine bound the latest attempt's on ${state.supersededByEngine.qeRunIds.join(', ')})`
      : '');
  const cite = `verdict ${state.verdict.id} by ${state.verdict.reviewer} (${describeAttribution(state.attribution)}${breadth})`;
  switch (verdict) {
    case 'PASS':
      return { ...base, satisfied: true, reason: `PASS — ${cite}` };
    case 'FAIL':
      return {
        ...base,
        satisfied: false,
        reason: `FAIL — ${cite}${state.verdict.reason ? `: ${state.verdict.reason}` : ''}`,
      };
    case 'CONDITIONAL':
      return {
        ...base,
        satisfied: false,
        reason:
          `CONDITIONAL (run status 'partial') — approve-with-listed-fixes does not satisfy the gate on its own; ` +
          `hold until a clean PASS or a human approves with the conditions in view. ${cite}` +
          `${state.verdict.reason ? `: ${state.verdict.reason}` : ''}`,
      };
    case 'PARTIAL':
      return {
        ...base,
        satisfied: false,
        reason: `PARTIAL — some criteria met, not all; not a pass. ${cite}`,
      };
    default:
      // INCONCLUSIVE / N-A / SKIP — could not be (or was not) evaluated.
      return {
        ...base,
        satisfied: false,
        reason: `${verdict} — evidence was not conclusively evaluated; not a pass. ${cite}`,
      };
  }
}

/** The body `GET /runs/:id/acceptance` serves. */
export interface AcceptanceView {
  runId: string;
  repo: { id: string; name: string; rootPath: string } | null;
  requirement: { declared: boolean; phases: string[] };
  acceptance: {
    ledgerDir: string;
    ledgerRoot: string;
    found: boolean;
    qeRun: {
      id: string;
      status: string;
      startedAt: string;
      finishedAt: string | null;
      projectId: string;
      scenarioId: string;
    } | null;
    verdict: {
      id: string;
      verdict: string;
      reviewer: string;
      reason: string | null;
      createdAt: string;
      qeRunId: string;
    } | null;
    manifest: QeManifestSummary | null;
    /**
     * How `verdict` was tied to THIS run (`pinned` by `?qeRun`, `stamped` with the run id by the
     * writer, or a QE run inside the run's lifetime) — or `none`, with the reason naming what the
     * ledger does hold. The body never serves a repo-wide "newest verdict" as the run's (F-E2E-013).
     */
    attribution: QeAttribution;
    /** How many live verdicts the whole ledger holds, attributed or not. */
    ledgerVerdicts: number;
    /**
     * How many QE runs are attributed to this run — the deny-dominates set `verdict` was resolved
     * over (each contributes its newest verdict; any non-PASS among them denies). 0 when none.
     */
    attributedVerdicts: number;
    error?: string;
  } | null;
  gate: AcceptanceGateResolution;
  /**
   * The walkthrough half (WT-W2, DES-walkthrough-proof §4.9): one row per `walkthrough_review` step the
   * requirement names, each re-verified against its seal at this read; `sealed` = every such step's
   * seal held; `steps` = the per-creator-step `checkState` from the newest walkthrough. ABSENT when the
   * run's requirement names no walkthrough step.
   */
  walkthrough?: RunAcceptanceWalkthrough;
  /** (WT-W3, api-types 0.82.0) The deliver card's acceptance line. Always present. */
  summary: RunAcceptanceSummary;
  /**
   * The governance half, BESIDE the QE gate (AW-14 / arch-R13a + R16): this run's conformance
   * claims (wiki rule ids cited), its enforcement status, and the deny-dominates `guardrailed`
   * headline. Never claims guardrailed for an unenforced, ungoverned, or unverifiable run.
   */
  conformance: RunConformance;
}

/**
 * The frames that close a run's lifetime — one per terminal `SessionStatus` the engine defines
 * (wicked-core `src/domain.rs`: `Completed`, `Failed`, `Cancelled`), spelled as the engine emits
 * them (`src/event.rs` `event_to_json`: `sessionCompleted`, `sessionFailed`, `runCancelled`).
 * Pinned from the source, not from memory: the first cut named a `sessionCancelled` frame the
 * engine never emits, so a CANCELLED run's window never closed and any later QE PASS on the repo
 * was attributed to it (review of #539, F1). `runOrphaned` is deliberately absent — an orphaned
 * run is still `executing` and resumable, not finished.
 */
export const TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  'sessionCompleted',
  'sessionFailed',
  'runCancelled',
]);

/**
 * The terminal frames the engine will NOT resume from: `resume_run_inner` returns a `Completed` or
 * `Cancelled` run's status unchanged (wicked-core `src/actor.rs`, the `Completed | Cancelled`
 * early return) and re-dispatches only a `Failed` one. So once one of these is recorded the window
 * is closed for good; `sessionFailed` alone can be followed by a `resumed` frame (r2 review, N1).
 */
export const FINAL_EVENT_TYPES: ReadonlySet<string> = new Set(['sessionCompleted', 'runCancelled']);

/**
 * The frames that prove a run is LIVE AGAIN after a non-final terminal frame — the engine emits
 * each of them only for a run it is actively driving (wicked-core `src/event.rs` `event_to_json`):
 *   - `resumed` — emitted by `confirm_gate` when a human approves a gate (`src/actor.rs`, the only
 *     `CoreEvent::Resumed` emission). NOT by the failed-run resume path: `resume_run_inner` emits
 *     no frame of its own (r3 review, N3 — an earlier comment here claimed otherwise);
 *   - `unitDispatched` / `unitExecuting` / `toolExecutorDispatched` — `dispatch_unit`'s frames, the
 *     first thing a rescued run records after `POST /runs/:id/resume` re-dispatches its cursor unit;
 *   - `unitDistributed` — a (re)distribution for a unit, run-scoped and live-only as well.
 * `unitDone` / `unitDenied` / `unitPlanned` are deliberately NOT here: a straggling completion or
 * denial frame after a failure is not evidence the run went on (F4).
 */
export const REOPEN_EVENT_TYPES: ReadonlySet<string> = new Set([
  'resumed',
  'unitDispatched',
  'unitExecuting',
  'toolExecutorDispatched',
  'unitDistributed',
]);

/**
 * The crew run's lifetime as its durable event log records it — the window a QE run must have
 * started inside to count as this run's evidence (F-E2E-013).
 *
 * `startedAt` is the capture time of the `sessionStarted` frame (the earliest frame's, for a log
 * that lacks one). `finishedAt` follows the frames IN LOG ORDER: a terminal frame closes the window
 * at its capture time; a later {@link REOPEN_EVENT_TYPES} frame reopens it — a FAILED run is
 * resumable under the same id (`POST /runs/:id/resume` → engine `resume_run_inner`, which
 * re-dispatches the cursor unit and runs the run on to its own `sessionCompleted`), so QE evidence
 * recorded after the rescue is that run's, whether the run is still executing (its execution
 * frames reopen the window — r3 review, N3) or has since completed (r2 review, N1).
 * `sessionCompleted` / `runCancelled` are FINAL: the engine refuses to resume either, so nothing
 * after them reopens the window. Any other frame is ignored — a straggling non-terminal frame
 * after the end does not reopen anything (F4). A log with no terminal frame (or one whose last
 * terminal frame was followed by execution) belongs to a live run, whose window stays open. A
 * `null` or empty log places the run nowhere in time, so it can link nothing — and when the log
 * could not be READ (`unreadable`), the linkage carries that cause so the denial names it instead
 * of "no sessionStarted" (F5).
 *
 * Chosen over gating on `session.status`: the log is what the route already reads for this
 * purpose, it needs no second engine call, and it yields the same answer — a rescued run's
 * persisted status is non-terminal from its re-dispatch until its next terminal frame, which is
 * exactly the span between the reopening frame and the frame that closes the scan again.
 */
export function runWindowFromEvents(
  events: RecordedEvent[] | null,
  runId: string,
  unreadable?: string,
  currentTree?: string | null,
  qeUnitOrds?: number[],
): RunLinkage {
  if (unreadable !== undefined) return { runId, startedAt: null, finishedAt: null, logUnreadable: unreadable };
  if (events === null || events.length === 0) return { runId, startedAt: null, finishedAt: null };
  // crew#2044: records the log lost may be a bound, a reopening or a QE attempt: the window is unknown (links nothing).
  const lost = lostFrom(events);
  if (lost.length > 0) return { runId, startedAt: null, finishedAt: null, logUnreadable: lostRecordsMessage(runId, lost) };
  const at = (e: RecordedEvent): number | null =>
    typeof e.ts === 'number' && Number.isFinite(e.ts) ? e.ts : null;
  const started = events.find((e) => e.type === 'sessionStarted');
  let startedAt = started !== undefined ? at(started) : null;
  if (startedAt === null) {
    for (const e of events) {
      const t = at(e);
      if (t !== null && (startedAt === null || t < startedAt)) startedAt = t;
    }
  }
  let finishedAt: number | null = null;
  for (const e of events) {
    if (TERMINAL_EVENT_TYPES.has(e.type)) {
      finishedAt = at(e) ?? finishedAt;
      if (FINAL_EVENT_TYPES.has(e.type)) break; // nothing the engine emits after these reopens the run
    } else if (REOPEN_EVENT_TYPES.has(e.type) && finishedAt !== null) {
      finishedAt = null; // a failed run rescued and executing again: live until its next terminal frame
    }
  }
  const qeAttempts = qeAttemptsFromEvents(events, qeUnitOrds);
  // The deliverable tree: ONLY the engine's verified tree the caller hands in. None ⇒ no scoping
  // (every verdict counts, the conservative reading — codex r2 on #973: a log-derived fallback
  // re-enabled scoping on exactly the paths that must stay unscoped).
  const tree: string | null = typeof currentTree === 'string' && currentTree !== '' ? currentTree : null;
  return { runId, startedAt, finishedAt, ...(qeAttempts.length > 0 ? { qeAttempts, currentTree: tree } : {}) };
}

/**
 * (crew#971) The run's QE attempts: every dispatch of the QE unit (the ords `qeAcceptanceDecided`
 * names) up to that attempt's `gateEvaluated`, with the tree the gate judged. A dispatch whose
 * gate never ran stays open (`end: null`, `tree: null`) — it judged no tree yet.
 */
export function qeAttemptsFromEvents(events: RecordedEvent[], qeUnitOrds?: number[]): QeAttemptWindow[] {
  // The QE unit(s): the run's units that carry a QE decision when the caller has them — a
  // `qeAcceptanceDecided` also names a CREATOR that revoked a waiver (codex r1 on #973), whose
  // interval is no QE attempt. Without the units, the event's ords are the best the log says.
  const ords = new Set<number>(qeUnitOrds ?? []);
  if (qeUnitOrds === undefined) {
    for (const e of events) {
      const ord = (e as { ord?: unknown }).ord;
      if (e.type === 'qeAcceptanceDecided' && typeof ord === 'number') ords.add(ord);
    }
  }
  const out: QeAttemptWindow[] = [];
  let open: QeAttemptWindow | null = null;
  for (const e of events) {
    const ord = (e as { ord?: unknown }).ord;
    if (typeof ord !== 'number' || !ords.has(ord) || typeof e.ts !== 'number') continue;
    if (e.type === 'unitDispatched') {
      // (j4-gates) A dispatch whose gate never ran (a daemon restart orphaned it) ends where the
      // next dispatch of the QE unit begins: it judged no tree, and it no longer runs.
      if (open !== null && open.end === null) open.end = e.ts;
      open = { start: e.ts, end: null, tree: null };
      out.push(open);
    } else if (e.type === 'gateEvaluated' && open !== null && open.end === null) {
      const t = (e as { assurance?: { tree?: unknown } }).assurance?.tree;
      open.end = e.ts;
      open.tree = typeof t === 'string' && t !== '' ? t : null;
    }
  }
  return out;
}

/** What {@link buildAcceptanceView} reads. */
export interface AcceptanceViewOptions {
  runId: string;
  repo: RepoEntry | null;
  /**
   * The run's evidence root (`session.evidence_root`), when it has one: its QE ledger is then
   * `<evidence root>/.wicked-qe` and nothing else ({@link runQeLedgerRoot}, crew#951).
   */
  evidenceRoot?: string | null;
  /**
   * (crew#971) The run's deliverable tree (`session.verified_tree`): only QE verdicts that judged
   * this tree count. Absent/null ⇒ no tree scoping (every verdict counts).
   */
  deliverableTree?: string | null;
  /** (crew#971) The ords of the run's QE unit(s) — the units carrying a QE decision. */
  qeUnitOrds?: number[];
  /** (crew#1560) The verdicts the engine bound on its latest QE attempt ({@link RunLinkage.engineBound}). */
  engineBound?: EngineBoundVerdict[];
  /** (crew#1560) The QE runs a redo retired ({@link RunLinkage.engineRetiredQeRuns}). */
  engineRetiredQeRuns?: EngineRetiredQeRun[];
  /** What the run must prove ({@link acceptanceRequirementOf}). */
  requirement: AcceptanceRequirement;
  qeRunId?: string;
  /**
   * Loader for the conformance store's claims (the adapter's `listConformanceClaims`). Optional so
   * older callers keep compiling — but ABSENT reads as "claims unreadable", never as "no claims":
   * the conformance section reports `claimsAvailable: false` rather than a clean empty list.
   */
  claims?: () => Promise<GovernanceClaim[]>;
  /**
   * Loader for the run's durable event log (the adapter's `runEvents`; `null` = no binding).
   * Optional with the same contract: absent or failing reads as `unverifiable` enforcement — an
   * unknown enforcement state is never reported guardrailed (arch-R16).
   */
  events?: (runId: string) => Promise<RecordedEvent[] | null>;
  /**
   * WT-W2: the run's walkthrough steps the requirement names, each resolved against its proof root and
   * seal ({@link WalkthroughGate}), and the per-step check states. Their step ids are taken OUT of the
   * repo ledger's share of the requirement: a walkthrough's verdicts live in its proof root.
   * `ownedByYou`: the accepted plan's floor override removed the pair (§4.9, #791) — the block is
   * served with no roots so the `owned_by_you` steps reach the wire.
   */
  walkthroughs?: { gates: WalkthroughGate[]; steps: WalkthroughStepState[]; newest?: WalkthroughGate | null; ownedByYou?: boolean };
  /** IG1-crew-2: the run's binding and seat records — `conformance.enforcement.units`. */
  enforcementContext?: EnforcementContext;
}

/**
 * (crew#1950) The ledger half of {@link buildAcceptanceView}, and all a delivery's QE acceptance check reads
 * (`qeAcceptanceFromView` reads `gate` and the verdict only): the run's event log, its ledger scoped to the run,
 * and the gate. No conformance claims are read here; the view adds them.
 */
export interface AcceptanceLedgerRead {
  eventRows: RecordedEvent[] | null;
  state: QeAcceptanceState | null;
  gate: AcceptanceGateResolution;
}

/** (crew#1950) Read the {@link AcceptanceLedgerRead} for one run: one event-log read, one ledger read. */
export async function readAcceptanceLedger(
  opts: Omit<AcceptanceViewOptions, 'claims' | 'enforcementContext'>,
): Promise<AcceptanceLedgerRead> {
  const { phases, failClosed } = opts.requirement;
  const walkGates = opts.walkthroughs?.gates ?? [];
  const walkIds = new Set(walkGates.map((g) => g.stepId));
  // The repo ledger owes evidence for every required phase that is not a walkthrough. This is the
  // repo ledger's share only; the run-level declaration stays `opts.requirement.declared` (Copilot on #759).
  const repoRequired = opts.requirement.declared && (walkIds.size === 0 || phases.some((p) => !walkIds.has(p)));

  // The run's durable event log, read FIRST: it is both the conformance section's enforcement
  // record and the ledger read's linkage — a verdict is this run's only if its QE run falls inside
  // the lifetime the log records (or the writer stamped the run id). An unreadable or absent log
  // means an unknown window, and an unknown window links nothing (F-E2E-013).
  let eventRows: RecordedEvent[] | null = null;
  let eventsError: string | undefined;
  if (opts.events !== undefined) {
    try {
      eventRows = await opts.events(opts.runId);
    } catch (err) {
      eventRows = null; // unreadable log ⇒ unverifiable enforcement, by resolveConformance's rule
      eventsError = err instanceof Error ? err.message : String(err);
    }
  }
  const subject: ReadSubject =
    opts.qeRunId !== undefined
      ? { qeRunId: opts.qeRunId }
      : {
          run: {
            ...runWindowFromEvents(eventRows, opts.runId, eventsError, opts.deliverableTree ?? null, opts.qeUnitOrds),
            ...(opts.engineBound !== undefined && opts.engineBound.length > 0 ? { engineBound: opts.engineBound } : {}),
            ...(opts.engineRetiredQeRuns !== undefined && opts.engineRetiredQeRuns.length > 0
              ? { engineRetiredQeRuns: opts.engineRetiredQeRuns }
              : {}),
          },
        };

  // The run's ONE ledger (crew#951): its evidence root's when it has one, else its repo's.
  const ledgerRoot = runQeLedgerRoot({ evidence_root: opts.evidenceRoot ?? null }, opts.repo?.root_path ?? null);
  const state = ledgerRoot !== null ? await readLedgerAcceptanceState(ledgerRoot, subject) : null;
  // Deny-dominates across the repo ledger too: on a run whose requirement is walkthroughs only, a
  // verdict the repo ledger DOES attribute to this run still counts — a FAIL there denies.
  // An unreadable repo ledger counts too: it cannot say whether it attributes a denial (Copilot on #759).
  const repoCounts = repoRequired || (walkIds.size > 0 && (state?.verdict != null || state?.error !== undefined));
  const latestAttempt = 'run' in subject ? subject.run?.qeAttempts?.at(-1) : undefined;
  const openAttemptStartedAt = latestAttempt?.end === null ? latestAttempt.start : undefined;
  const gate = combineWalkthroughGates(
    resolveAcceptanceGate(repoCounts, state, failClosed, openAttemptStartedAt),
    walkGates, opts.requirement.declared, failClosed,
  );
  return { eventRows, state, gate };
}

/**
 * Assemble the acceptance view for one crew run: read the run's event log,
 * read the ledger SCOPED TO THIS RUN (a read-only canonical-JSON read — the
 * read that needs no bus) and resolve the gate ({@link readAcceptanceLedger}), then the conformance half.
 */
export async function buildAcceptanceView(opts: AcceptanceViewOptions): Promise<AcceptanceView> {
  const { phases } = opts.requirement;
  const walkGates = opts.walkthroughs?.gates ?? [];
  const { eventRows, state, gate } = await readAcceptanceLedger(opts);

  // The conformance half. Loader failures are NAMED, not flattened into an empty list — the
  // section's own resolution turns "unreadable" into "not claimed clean" (deny-dominates).
  let claimRows: GovernanceClaim[] | null = null;
  let claimsError: string | undefined;
  if (opts.claims !== undefined) {
    try {
      claimRows = await opts.claims();
    } catch (err) {
      claimsError = err instanceof Error ? err.message : String(err);
    }
  } else {
    claimsError = 'claims loader not wired';
  }
  const conformance = resolveConformance({
    runId: opts.runId,
    claims: claimRows,
    ...(claimsError !== undefined ? { claimsError } : {}),
    events: eventRows,
    ...(opts.enforcementContext !== undefined ? { enforcementContext: opts.enforcementContext } : {}),
  });

  return {
    runId: opts.runId,
    repo:
      opts.repo !== null
        ? { id: opts.repo.id, name: opts.repo.name, rootPath: opts.repo.root_path }
        : null,
    requirement: { declared: opts.requirement.declared, phases },
    acceptance:
      state !== null
        ? {
            // The dirname actually resolved (dual-read may have picked the
            // legacy `.wicked-testing` root) — not the configured default.
            ledgerDir: basename(state.root),
            ledgerRoot: state.root,
            found: state.found,
            qeRun:
              state.run !== null
                ? {
                    id: state.run.id,
                    status: state.run.status,
                    startedAt: state.run.started_at,
                    finishedAt: state.run.finished_at ?? null,
                    projectId: state.run.project_id,
                    scenarioId: state.run.scenario_id,
                  }
                : null,
            verdict:
              state.verdict !== null
                ? {
                    id: state.verdict.id,
                    verdict: state.verdict.verdict,
                    reviewer: state.verdict.reviewer,
                    reason: state.verdict.reason ?? null,
                    createdAt: state.verdict.created_at,
                    qeRunId: state.verdict.run_id,
                  }
                : null,
            manifest: state.manifest !== null ? summarizeManifest(state.manifest) : null,
            attribution: state.attribution,
            ledgerVerdicts: state.ledgerVerdicts,
            attributedVerdicts: state.attributedVerdicts,
            ...(state.error !== undefined ? { error: state.error } : {}),
          }
        : null,
    gate,
    ...(walkGates.length > 0 || opts.walkthroughs?.ownedByYou === true
      ? {
          walkthrough: {
            roots: walkGates.map((g) => ({ stepId: g.stepId, sealed: g.sealed, satisfied: g.satisfied, reason: g.reason })),
            sealed: walkGates.every((g) => g.sealed),
            steps: opts.walkthroughs?.steps ?? [],
          },
        }
      : {}),
    summary: acceptanceSummary(
      gate,
      walkGates,
      opts.walkthroughs?.steps ?? [],
      opts.walkthroughs?.newest,
      opts.walkthroughs?.ownedByYou === true,
    ),
    conformance,
  };
}

const SUMMARY_REASON_MAX = 200;

/**
 * WT-W3: the deliver card's one acceptance line (`RunAcceptanceSummary`), from the resolved gate and
 * the newest walkthrough — "Checked by a walkthrough: 3 of 3 steps at a1b2c3d." The deliver text cites
 * the counts and the tree, never a root path (DES-walkthrough-proof §7, N6).
 */
export function acceptanceSummary(
  gate: AcceptanceGateResolution,
  walkGates: readonly WalkthroughGate[],
  steps: readonly WalkthroughStepState[],
  /** The walkthrough `steps` were computed from (the newest AUTHOR's pair); defaults to the last gate. */
  newestGate?: WalkthroughGate | null,
  /** The accepted plan's override removed the pair (§4.9, #791): no walkthrough ran; the steps are the operator's. */
  pairRemoved = false,
): RunAcceptanceSummary {
  const newest = newestGate ?? walkGates.at(-1);
  const count = (s: WalkthroughStepState['checkState']): number => steps.filter((x) => x.checkState === s).length;
  const walkthrough =
    newest !== undefined || pairRemoved
      ? {
          checked: count('checked'),
          failed: count('failed'),
          ownedByYou: count('owned_by_you'),
          steps: steps.length,
          sealed: walkGates.every((g) => g.sealed),
          tree: newest?.tree ?? null,
        }
      : null;
  const yours = walkthrough !== null && walkthrough.ownedByYou > 0 ? `; ${walkthrough.ownedByYou} left to your own testing` : '';
  let line: string;
  if (!gate.required) {
    line = `No acceptance evidence was required${yours}.`;
  } else if (gate.satisfied && walkthrough !== null && newest !== undefined) {
    const at = walkthrough.tree !== null ? ` at ${walkthrough.tree.slice(0, 7)}` : '';
    line = `Checked by a walkthrough: ${walkthrough.checked} of ${walkthrough.steps} step${walkthrough.steps === 1 ? '' : 's'}${at}${yours}.`;
  } else if (gate.satisfied) {
    line = `Required acceptance checks passed${yours}.`;
  } else {
    // The deliver text never names a path (§7 N6): ledger reasons carry the ledger root; drop them.
    const pathless = gate.reason.replace(/(?:[A-Za-z]:)?[\\/](?:[^\s`'"(),;]+[\\/])+[^\s`'"(),;]*/g, '…');
    const reason = pathless.length > SUMMARY_REASON_MAX ? `${pathless.slice(0, SUMMARY_REASON_MAX - 1)}…` : pathless;
    line = `Not accepted yet: ${reason}`;
  }
  return { required: gate.required, satisfied: gate.satisfied, line, walkthrough };
}

/**
 * Deny-dominates across the repo ledger's gate and every walkthrough step's (WT-W2): satisfied only
 * when each is; the reason is every denial, in that order, or the passes when nothing denies. A
 * requirement that could not be read (`failClosed`) keeps its own resolution.
 */
export function combineWalkthroughGates(
  repo: AcceptanceGateResolution,
  walkthroughs: WalkthroughGate[],
  declared: boolean,
  failClosed?: string,
): AcceptanceGateResolution {
  if (walkthroughs.length === 0 || failClosed !== undefined) return repo;
  const repoCounts = repo.required;
  const denials = [
    ...(repoCounts && !repo.satisfied ? [repo.reason] : []),
    ...walkthroughs.filter((w) => !w.satisfied).map((w) => w.reason),
  ];
  if (denials.length > 0) return { ...repo, required: declared, satisfied: false, reason: denials.join('; ') };
  const passes = [...(repoCounts ? [repo.reason] : []), ...walkthroughs.map((w) => w.reason)];
  return { ...repo, required: declared, satisfied: true, reason: passes.join('; ') };
}
