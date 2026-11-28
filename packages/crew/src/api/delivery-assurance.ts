/**
 * What assures a DELIVERY (wicked-core#850, codex audit EX-03 / EX-04) — pure helpers the deliver
 * paths in `routes.ts` share.
 *
 * EX-03: a run whose assurance contract requires `qe_acceptance` (a workflow's
 * `required_instruments`; the engine carries it on `AgentSession.assurance.required` and leaves the
 * enforcement to the launcher) delivers ONLY on a QE verdict that is a PASS attributed to the run.
 * A FAIL, any other verdict, no verdict, an unattributed verdict or an unreadable ledger refuses the
 * delivery — at the deliver gate's approve, at a gated resume, and at a post-hoc lift. Nothing is
 * pushed, and a deliver gate stays open for the approve to be retried once the PASS is recorded.
 *
 * QE-IN-APP-WORKFLOWS (wicked-core-ts >= 0.7.49): the contract also carries the run's DECISION
 * (`assurance.qe`): `required`, `waived` (the run's diff scored in the lowest band on every
 * dimension) or `skipped` (the operator's explicit word at launch, with a reason). Only `required`
 * reads the ledger; a waived or skipped delivery is not refused, and its check says which and why.
 * A contract with no decision (an older engine) that requires `qe_acceptance` is `required`.
 *
 * EX-04: a post-hoc lift (`POST /runs/:id/deliver`) has no engine verification behind the tree it
 * pushes, so it is labelled UNVERIFIED with the run's tree before and after the lift — in the PR
 * body (the deliver script, `DELIVER_UNVERIFIED_MARKER`) and in the run record
 * (`AgentSession.delivery_assurance`, rehydrated from the `run.delivered` audit entry).
 */

import type {
  QeAcceptanceDecision,
  AssuranceInstrument,
  AssuranceReceipt,
  AssuranceSkip,
  DeliveryAssurance,
  OperatorJudgment,
  QeAcceptanceCheck,
  QeAcceptanceRefusal,
  RuleVerdict,
  SessionView,
  WorkUnit,
} from '../core/types.js';
import { QE_ACCEPTANCE } from '../core/qe-acceptance-setting.js';
import type { AcceptanceView } from '../qe/acceptance.js';

// The contract token and the built-in QE presets live with the daemon's QE acceptance setting (the
// adapter applies it at launch); re-exported here for the deliver paths.
export { QE_ACCEPTANCE, QE_PRESETS } from '../core/qe-acceptance-setting.js';
/** `QeAcceptanceRefusal.code`. */
export const QE_ACCEPTANCE_REQUIRED_CODE = 'qe_acceptance_required' as const;

/** Whether the run's persisted contract requires a QE acceptance PASS before delivery. A run from an
 *  engine without the contract carries none and requires nothing here (its gate is the old one). */
export function requiresQeAcceptance(view: SessionView): boolean {
  return qeDecisionOf(view) !== null;
}

/** The run's QE decision when its contract requires `qe_acceptance` (else `null`): the engine's
 *  `assurance.qe`, or — on an engine that records no decision — a plain `required`. */
export function qeDecisionOf(view: SessionView): QeAcceptanceDecision | null {
  const a = view.session.assurance;
  if (a === undefined || a === null || !(a.required ?? []).includes(QE_ACCEPTANCE)) return null;
  return (
    a.qe ?? {
      status: 'required',
      basis: 'plan',
      score: null,
      threshold: 0,
      reason: 'required: this engine records no QE decision',
      reasons: [],
      ord: null,
      tree: null,
    }
  );
}

/** Whether a decision lets a delivery go WITHOUT a ledger PASS: only a waiver the engine made from
 *  the run's diff (`waived` + `basis: 'diff'`) or the operator's explicit skip (`skipped` + `basis:
 *  'operator'`, with a reason). Anything else — `required`, an unknown status, a mismatched basis, a
 *  malformed record — reads the ledger (codex r1 on the crew PR: fail closed). */
export function qeDecisionBypasses(decision: QeAcceptanceDecision): boolean {
  if (typeof decision.reason !== 'string' || decision.reason.trim() === '') return false;
  return (decision.status === 'waived' && decision.basis === 'diff')
    || (decision.status === 'skipped' && decision.basis === 'operator');
}

/** A delivery's check when the decision is NOT `required`: satisfied, no verdict read, and it says
 *  which (`waived` by the score, `skipped` by the operator) in the decision's own words. */
export function qeAcceptanceNotRequired(decision: QeAcceptanceDecision): QeAcceptanceCheck {
  return {
    status: decision.status,
    satisfied: true,
    reason: decision.reason,
    verdictId: null,
    reviewer: null,
  };
}

/** The check a delivery ran, from the acceptance view resolved with the requirement FORCED on (a
 *  contract that requires QE acceptance owes a verdict even when no phase raises `verified_evidence`).
 *  (crew#1950) Only the gate and the attributed verdict are read, so the ledger half of the view
 *  (`readAcceptanceLedger`) is enough. */
export function qeAcceptanceFromView(view: {
  gate: AcceptanceView['gate'];
  acceptance: { verdict: Pick<NonNullable<NonNullable<AcceptanceView['acceptance']>['verdict']>, 'id' | 'verdict' | 'reviewer'> | null } | null;
}): QeAcceptanceCheck {
  const verdict = view.acceptance?.verdict ?? null;
  // The gate combines walkthrough seals with the repo ledger, and a walkthrough-only requirement
  // leaves the ledger optional there. `qe_acceptance` is the LEDGER's attributed PASS: the gate must
  // hold AND that verdict must be a PASS (codex r1 on the EX-03 PR).
  const ledgerPass = verdict?.verdict === 'PASS';
  return {
    status: 'required',
    satisfied: view.gate.satisfied && ledgerPass,
    reason:
      view.gate.satisfied && !ledgerPass
        ? `the QE ledger holds no PASS attributed to this run (${view.gate.reason}); walkthrough evidence alone does not satisfy qe_acceptance`
        : view.gate.reason,
    verdictId: verdict?.id ?? null,
    reviewer: verdict?.reviewer ?? null,
  };
}

/** (j4-gates) The check of a delivery the operator approved WITH a QE skip at the deliver gate
 *  (`action: 'skip_qe'`): satisfied, no verdict read, in the engine's own words for the skip. */
export function qeAcceptanceSkippedAtGate(reason: string): QeAcceptanceCheck {
  return {
    status: 'skipped',
    satisfied: true,
    reason: `QE acceptance skipped by operator: ${reason.trim()}`,
    verdictId: null,
    reviewer: null,
  };
}

/** A check that could not be read at all is a refusal, naming why (deny-dominates). */
export function unreadableQeAcceptance(err: unknown): QeAcceptanceCheck {
  return {
    status: 'required',
    satisfied: false,
    reason: `the QE acceptance answer could not be read: ${err instanceof Error ? err.message : String(err)} (unreadable ⇒ deny)`,
    verdictId: null,
    reviewer: null,
  };
}

/** The 409 body of a delivery the QE acceptance requirement refused. */
export function qeAcceptanceRefusal(
  runId: string,
  check: QeAcceptanceCheck,
  assurance: AssuranceReceipt | null,
  where: 'gate' | 'post_hoc',
): QeAcceptanceRefusal {
  return {
    code: QE_ACCEPTANCE_REQUIRED_CODE,
    error:
      `run ${runId} requires QE acceptance (qe_acceptance) and its delivery is refused: ${check.reason}. ` +
      (where === 'gate'
        ? 'Nothing was pushed and the deliver gate stays open — record a PASS attributed to this run in its QE ledger (garden qe accept), then approve again.'
        : 'Nothing was pushed — record a PASS attributed to this run in its QE ledger (garden qe accept), then deliver again.'),
    acceptance: check,
    assurance,
  };
}

/** A unit's persisted receipt (`WorkUnit.assurance`), or `null`. */
export function receiptOf(unit: WorkUnit | undefined): AssuranceReceipt | null {
  return unit?.assurance ?? null;
}

/**
 * The run's receipts aggregated for a delivery no engine lift preceded (a post-hoc one): the
 * contract from the session (else the first receipt), every instrument any gate ran, every skip
 * (first reason per instrument), the delivered `tree`. The who-fields are per-gate facts with no
 * single answer across a run, so they are `null` here — each unit's receipt keeps its own.
 * `null` when the run carries neither a contract nor a receipt (an engine before the contract).
 */
export function aggregateReceipt(view: SessionView, tree: string | null): AssuranceReceipt | null {
  const receipts = (view.units ?? [])
    .slice()
    .sort((a, b) => a.ord - b.ord)
    .map((u) => u.assurance)
    .filter((r): r is AssuranceReceipt => r !== undefined && r !== null);
  const contract = view.session.assurance ?? (receipts[0] !== undefined ? { mode: receipts[0].mode, required: receipts[0].required } : null);
  if (contract === null) return null;
  const ran: AssuranceInstrument[] = [];
  const skipped: AssuranceSkip[] = [];
  // The run's CURRENT QE decision speaks for the delivery: a gate receipt cut while a since-revoked
  // waiver stood must not carry its skip here (the engine's delivery receipt does the same).
  const qe = view.session.assurance?.qe;
  if (qe !== undefined && qe.status !== 'required') {
    skipped.push({
      instrument: QE_ACCEPTANCE,
      reason: qe.status === 'waived' ? 'qe_waived_by_score' : 'qe_skipped_by_operator',
      detail: qe.reason,
    });
  }
  // Who decided the run's disputes (wicked-core#888): every council any gate recorded, in order.
  const councils = receipts.flatMap((r) => r.councils ?? []);
  // …and every gate a FALLBACK judge ruled on (wicked-core judge fallback, api-types 0.121.0), in order.
  const judgeFallbacks = receipts.flatMap((r) => r.judgeFallbacks ?? []);
  // …and every gate the operator judged — a judge-unavailable judgment, or (api-types 0.135.0) a
  // failed floor overridden ("floor overridden by operator") — so a post-hoc delivery says so too.
  // The run's own record of each overridden floor joins them (a later rework of that unit cuts a
  // fresh receipt without it), once each.
  const operatorJudges: OperatorJudgment[] = [];
  for (const j of [...receipts.flatMap((r) => r.operatorJudges ?? []), ...(view.session.assurance?.floorOverrides ?? [])]) {
    if (!operatorJudges.some((o) => o.by === j.by && o.at === j.at && o.floorOverride?.resultId === j.floorOverride?.resultId)) operatorJudges.push(j);
  }
  for (const r of receipts) {
    for (const i of r.ran) if (!ran.includes(i)) ran.push(i);
    for (const s of r.skipped) {
      if (s.instrument === QE_ACCEPTANCE) continue;
      if (!skipped.some((k) => k.instrument === s.instrument)) skipped.push(s);
    }
  }
  if (operatorJudges.length > 0 && !ran.includes('operator_judge')) ran.push('operator_judge');
  // (DES-RULE-CHECK-001 S4) Every steering rule's verdict across the gates, the worst row per rule
  // (deny-dominates), as the engine's delivery receipt aggregates it; a skip keeps its reason.
  const rules = worstRulePerRule(receipts.flatMap((r) => r.rules ?? []));
  return {
    mode: contract.mode,
    required: [...contract.required],
    ran,
    skipped,
    creator: null,
    evaluator: null,
    judge: null,
    tree,
    attempt: 0,
    ...(qe !== undefined ? { qe } : {}),
    ...(councils.length > 0 ? { councils } : {}),
    ...(judgeFallbacks.length > 0 ? { judgeFallbacks } : {}),
    ...(operatorJudges.length > 0 ? { operatorJudges } : {}),
    ...(rules.length > 0 ? { rules } : {}),
  };
}

// The engine's own ranking (core `RuleStatus::severity`): a `disputed` row holds like an unchecked one, so a later
// gate's kept row never hides it. A status this crew does not know yet ranks as a hold too.
const RULE_RANK: Record<RuleVerdict['status'], number> = { broken: 5, unchecked: 4, waived: 4, disputed: 4, skipped: 3, kept: 2, n_a: 1, deferred: 0 };
const UNKNOWN_RULE_RANK = 4;

/** (DES-RULE-CHECK-001 S4) One row per rule, the worst status winning, in first-seen order. */
export function worstRulePerRule(rows: readonly RuleVerdict[]): RuleVerdict[] {
  const out: RuleVerdict[] = [];
  for (const r of rows) {
    const i = out.findIndex((o) => o.ruleId === r.ruleId);
    if (i < 0) out.push(r);
    else if ((RULE_RANK[r.status] ?? UNKNOWN_RULE_RANK) > (RULE_RANK[out[i]!.status] ?? UNKNOWN_RULE_RANK)) out[i] = r;
  }
  return out;
}

/** The post-hoc delivery's assurance (EX-04): never verified, both trees named. */
export function postHocDeliveryAssurance(
  view: SessionView,
  trees: { treeBefore: string | null; treeAfter: string | null } | null,
  qeAcceptance: QeAcceptanceCheck | null,
): DeliveryAssurance {
  const treeAfter = trees?.treeAfter ?? null;
  return {
    verified: false,
    via: 'post_hoc',
    receipt: aggregateReceipt(view, treeAfter),
    treeBefore: trees?.treeBefore ?? null,
    treeAfter,
    qeAcceptance,
  };
}
