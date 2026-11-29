/**
 * The acceptance view's CONFORMANCE section (AW-14 / arch-R13a + arch-R16).
 *
 * `GET /runs/:id/acceptance` used to resolve ONLY the QE ledger verdict, while
 * governance conformance claims were served on a separate route
 * (`/governance/claims`) nobody stands in front of — so a wiki-rule violation
 * never appeared where humans actually look at a run's "is it done?". This
 * module derives the missing half and `buildAcceptanceView` serves it BESIDE
 * the QE gate: two verdicts, one page, deny-dominates on both.
 *
 * Three honesty rules, all deny-dominant:
 *
 * 1. **Run-scoped claims, cited.** Claims are filtered to THIS run's scope
 *    (`wicked-agent/<runId>/shared` | `wicked-agent/<runId>/unit/<u>`, the
 *    engine's `scope.rs` grammar) and each `conform:` obligation is parsed
 *    back into the wiki/conformance rule it cites (severity, rule id,
 *    statement — the `attach_recalled_rules` format), so a denial names the
 *    rule that was violated instead of an opaque string.
 *
 * 2. **"Guardrailed" is a verified claim, never a default.** A run whose
 *    workflow declared governed units but whose CLI has no gate-hook adapter
 *    runs with UNCHECKED tool calls and only leaves a `governanceUnenforced` (or an
 *    `evaluatorMutatedWorktree` — an evaluator that rewrote the code it was reviewing, F-036)
 *    event behind (gate-hook injection is claude-only — FINDING-063,
 *    `execute_wrapped.rs`). This section reads the run's durable event log and
 *    reports `enforcement.status` accordingly; `guardrailed` is true ONLY when
 *    enforcement was positively observed armed and nothing reported unenforced.
 *    An unreadable event log is `unverifiable` — unknown is never guardrailed.
 *
 * 3. **Unreadable is not clean.** A claims wire that cannot be read yields
 *    `claimsAvailable: false` plus the error — never an empty list wearing a
 *    "no denials" face.
 *
 * COVERAGE BOUNDARY (write-it-down half of arch-R16): deterministic per-tool-
 * call input governance exists for claude only. Units routed to any other CLI
 * (Antigravity, Codex, local, …) get phase-boundary coverage only — the
 * in-process `apply_unit` output gate and the deliverable floor — which
 * evaluates the unit's OUTPUT after the fact and cannot block a tool call
 * mid-flight. A governed unit on a non-claude CLI is therefore reported here
 * as `unenforced`, not silently folded into "guardrailed". The same boundary
 * is documented in the README's acceptance section.
 *
 * Coordinates crew#311 (vacuous unit completion passes gates): same
 * gate-honesty seam, different defect — #311 is about "done" being asserted
 * from an empty turn; this section is about governance claims/enforcement
 * being invisible or overclaimed. Neither fix closes the other.
 */

import type { GovernanceClaim, RecordedEvent } from '../core/types.js';
import { lostFrom } from '../core/run-history.js';
import {
  seatGovernanceMode,
  type GovernanceModeKind,
  type GovernanceModeSource,
  type GovernanceSeatInput,
  type SeatGovernanceFence,
} from '../api/seat-governance.js';

/** Scope prefix the engine stamps on every run-scoped governance artifact (`scope.rs`). */
const RUN_SCOPE_PREFIX = 'wicked-agent/';

/** Evaluator identity of filesystem-boundary denies (`gate_hook.rs` BOUNDARY_EVALUATOR). */
const BOUNDARY_EVALUATOR = 'wicked-governance-boundary';
/** Claim-id prefix of an ADVISORY boundary READ deny (`gate_hook.rs` BOUNDARY_READ_DENY_PREFIX). */
const BOUNDARY_READ_DENY_PREFIX = 'boundary-read-deny:';

/** A wiki/conformance rule cited by a claim's `conform:` obligation. */
export interface ConformanceRuleCitation {
  /** `Critical` | `Error` | `Warn` | `Info` — the rule's `ConfSeverity`, as serialized. */
  severity: string;
  /** The conformance-rule id (`PAT-*` / `POL-*`) — the wiki rule the claim cites. */
  ruleId: string;
  /** The rule's prescriptive statement. */
  statement: string;
}

/** One of this run's governance decisions, run-scoped and with its rule citations parsed. */
export interface RunConformanceClaimView {
  claimId: string;
  scope: string;
  phase: string;
  decision: 'allow' | 'deny' | 'allow_with_conditions';
  policyIds: string[];
  /** Wiki/conformance rules cited by `conform:` obligations — the ruleset the output had to meet. */
  rules: ConformanceRuleCitation[];
  /** Every obligation, verbatim (includes the unparsed originals of `rules`). */
  obligations: string[];
  evaluator: string;
  /** Unix-seconds timestamp of evaluation. */
  evaluatedAt: number;
  /**
   * True for an ADVISORY boundary READ deny: the tool call WAS blocked, but a blocked read leaks
   * nothing, so it is audit-only and not unit-fatal (core#219). Mirrors the engine's
   * `is_advisory_boundary_read_deny` exactly — evaluator identity AND claim-id prefix, so a policy
   * deny can never be downgraded to advisory.
   */
  advisory: boolean;
}

/** A unit the workflow declared governed that ran with UNCHECKED tool calls (FINDING-063). */
export interface UnenforcedUnit {
  ord: number;
  attempt: number;
  cli: string;
  reason: string;
  /**
   * Which enforcement failure this is: `unchecked_tool_calls` — a governed unit ran on a seat with
   * no input-governance adapter (`governanceUnenforced`); `worktree_mutation` — an
   * `executes_code: false` unit changed the worktree it was reviewing (`evaluatorMutatedWorktree`
   * with a denying `changed`/`headMoved`, wicked-core F-036). Classification rides here, never on
   * the reason text (Copilot on #507).
   */
  kind: 'unchecked_tool_calls' | 'worktree_mutation';
}

/** What the run's durable event log says about whether governance was actually IN FORCE. */
export interface GovernanceEnforcementView {
  /**
   * - `enforced`     — enforcement positively observed armed; nothing reported unenforced.
   * - `contained`    — (IG1-crew-2) no unit ran unchecked, but ≥1 unit was held by an OS-sandbox
   *                    floor (or, on a bound run, the repository boundary) rather than a per-call
   *                    gate: its writes were fenced to the roots `units[].fence` names. Between
   *                    `enforced` and `unenforced`; never "guardrailed".
   * - `unenforced`   — ≥1 governed unit ran with unchecked tool calls (`governanceUnenforced` on
   *                    a run bound to no repository) or an evaluator mutated the worktree.
   * - `ungoverned`   — the log is readable and carries no governance signal at all: the run never
   *                    asked for governance. Not a failure — but never "guardrailed" either.
   * - `unverifiable` — the event log could not be read; unknown is never guardrailed.
   */
  status: 'enforced' | 'contained' | 'unenforced' | 'ungoverned' | 'unverifiable';
  /** The governed-but-unchecked units, verbatim from their events. Empty unless `unenforced`. */
  unenforced: UnenforcedUnit[];
  /** Ords of units whose governance context was confirmed armed (`governanceContextArmed`). */
  armedUnits: number[];
  /** Why the status is what it is — always populated. */
  reason: string;
  /** (IG1-crew-2) What fenced each governed unit's tool calls, per attempt, oldest first. */
  units: GovernedUnitRecord[];
}

/** (IG1-crew-2) One governed unit attempt's governance record, derived from frames only. */
export interface GovernedUnitRecord {
  ord: number;
  attempt: number;
  cli: string;
  mode: GovernanceModeKind;
  source: GovernanceModeSource;
  fence: SeatGovernanceFence;
  reason: string;
  /** `undisclosed`: the unit reported `governanceUnenforced` on a bound run — the repository
   *  boundary held its writes, but no armed floor was disclosed for it. */
  enforced?: 'undisclosed';
}

/** What the per-unit record needs beyond the log: the run's binding and the seats' records. */
export interface EnforcementContext {
  /** The run is bound to one repository (a worktree). */
  bound: boolean;
  /** The bound run's worktree (`AgentSession.workdir`). */
  worktree?: string | null;
  extraWriteRoots?: readonly string[];
  /** The roster's record for a seat key (its `governance_class`, `acp`, `trust_flags`). */
  seatOf?: (cli: string) => GovernanceSeatInput | undefined;
}

/** The conformance half of the acceptance view — served beside the QE gate. */
export interface RunConformance {
  /** Whether the claims wire could be read at all. False is NOT "no denials". */
  claimsAvailable: boolean;
  /** The read failure, when `claimsAvailable` is false for a reason other than a missing binding. */
  claimsError?: string;
  /** This run's claims (run-scope filtered), oldest first. */
  claims: RunConformanceClaimView[];
  /** Non-advisory deny claims — the ones that stand against the run. */
  denials: number;
  /** Advisory boundary-read denies — blocked, audited, not unit-fatal. */
  advisoryDenials: number;
  /** Deny-dominates over the run's READ claims: true when any non-advisory deny stands. */
  denied: boolean;
  enforcement: GovernanceEnforcementView;
  /**
   * The ONE headline, deny-dominates across everything above: true ONLY when the claims wire was
   * readable, no non-advisory denial stands, AND enforcement was positively verified. An
   * unenforced, ungoverned, or unverifiable run is NEVER guardrailed (arch-R16).
   */
  guardrailed: boolean;
  /** One honest sentence for the surface beside the QE verdict. */
  summary: string;
}

/** Whether `scope` belongs to run `runId` under the engine's scope grammar. */
export function isRunScope(scope: string, runId: string): boolean {
  if (!scope.startsWith(RUN_SCOPE_PREFIX)) return false;
  const rest = scope.slice(RUN_SCOPE_PREFIX.length);
  // `<runId>/shared` or `<runId>/unit/<discriminator>` — exact segment match, so run id `r-1`
  // can never claim `r-10`'s scope by prefix accident.
  return rest === `${runId}/shared` || rest.startsWith(`${runId}/unit/`);
}

/**
 * Parse one `conform:<Severity>:<id>:<statement>` obligation (the `attach_recalled_rules` format)
 * into its rule citation. Statements may contain `:` freely — only the first three separators
 * split. Returns null for any obligation that is not a rule citation (boundary reasons, policy
 * obligations, free text): those stay visible verbatim in `obligations`.
 */
export function parseRuleCitation(obligation: string): ConformanceRuleCitation | null {
  if (!obligation.startsWith('conform:')) return null;
  const rest = obligation.slice('conform:'.length);
  const sevEnd = rest.indexOf(':');
  if (sevEnd <= 0) return null;
  const idEnd = rest.indexOf(':', sevEnd + 1);
  if (idEnd <= sevEnd + 1) return null;
  const severity = rest.slice(0, sevEnd);
  const ruleId = rest.slice(sevEnd + 1, idEnd);
  const statement = rest.slice(idEnd + 1);
  if (statement === '') return null;
  return { severity, ruleId, statement };
}

/** Mirror of the engine's `is_advisory_boundary_read_deny` (`gate_hook.rs`). */
export function isAdvisoryBoundaryReadDeny(claim: GovernanceClaim): boolean {
  return (
    claim.decision === 'deny' &&
    claim.evaluator_identity === BOUNDARY_EVALUATOR &&
    claim.claim_id.startsWith(BOUNDARY_READ_DENY_PREFIX)
  );
}

/** Map one store claim to its view row (citations parsed, advisory flagged). */
function toClaimView(claim: GovernanceClaim): RunConformanceClaimView {
  const rules: ConformanceRuleCitation[] = [];
  for (const ob of claim.obligations) {
    const cite = parseRuleCitation(ob);
    if (cite !== null) rules.push(cite);
  }
  return {
    claimId: claim.claim_id,
    scope: claim.scope,
    phase: claim.phase,
    decision: claim.decision,
    policyIds: claim.policy_ids,
    rules,
    obligations: claim.obligations,
    evaluator: claim.evaluator_identity,
    evaluatedAt: claim.evaluated_at,
    advisory: isAdvisoryBoundaryReadDeny(claim),
  };
}

/** Safe field reads off the loose `RecordedEvent` bag. */
function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : -1;
}
function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * Derive the enforcement view from the run's durable event log.
 *
 * `events === null` means the log could NOT be read (no binding, or the loader was not wired) —
 * which is `unverifiable`, never a quiet "enforced". An empty log is a real answer: no governance
 * signal ⇒ `ungoverned`.
 */
export function resolveEnforcement(events: RecordedEvent[] | null, ctx?: EnforcementContext): GovernanceEnforcementView {
  if (events === null) {
    return {
      status: 'unverifiable',
      unenforced: [],
      armedUnits: [],
      units: [],
      reason:
        'run event log unavailable — enforcement cannot be verified (unknown is never guardrailed)',
    };
  }
  // crew#2044: records the log lost may be an unenforced unit or a mutated worktree: a clean fold of the rest is no
  // verification.
  const lost = lostFrom(events);
  if (lost.length > 0) {
    return {
      status: 'unverifiable',
      unenforced: [],
      armedUnits: [],
      units: [],
      reason: `run event log lost ${lost.reduce((a, g) => a + (g.dropped ?? 0), 0) || 'some'} record(s) (eventLogGap) — enforcement cannot be verified (unknown is never guardrailed)`,
    };
  }

  const unenforced: UnenforcedUnit[] = [];
  const armed = new Set<number>();
  let governedSignal = false;
  // IG1-crew-2: per-attempt facts for the unit records.
  const cliByOrd = new Map<number, string>();
  const postureByOrd = new Map<number, string>();
  const facts = new Map<string, UnitFacts>();
  const factsOf = (ord: number, attempt: number): UnitFacts => {
    const key = `${ord}:${attempt}`;
    let f = facts.get(key);
    if (f === undefined) {
      f = { ord, attempt, cli: cliByOrd.get(ord) ?? '', posture: postureByOrd.get(ord), hook: false, governed: false };
      facts.set(key, f);
    }
    return f;
  };

  for (const ev of events) {
    switch (ev.type) {
      case 'unitDistributed':
        if (str(ev['cli']) !== '') cliByOrd.set(num(ev['ord']), str(ev['cli']));
        break;
      case 'unitReassigned':
        if (str(ev['newCli']) !== '') cliByOrd.set(num(ev['ord']), str(ev['newCli']));
        break;
      case 'sandboxPosture':
        if (str(ev['cli']) !== '') cliByOrd.set(num(ev['ord']), str(ev['cli']));
        postureByOrd.set(num(ev['ord']), str(ev['posture']));
        break;
      case 'governanceUnenforced': {
        const f = factsOf(num(ev['ord']), num(ev['attempt']));
        f.unenforced = str(ev['reason']);
        if (str(ev['cli']) !== '') f.cli = str(ev['cli']);
        if (ctx?.bound === true) break; // the repository boundary held it: a `contained` unit record
        unenforced.push({
          ord: num(ev['ord']),
          attempt: num(ev['attempt']),
          cli: str(ev['cli']),
          reason: str(ev['reason']),
          kind: 'unchecked_tool_calls',
        });
        break;
      }
      case 'evaluatorMutatedWorktree': {
        // wicked-core F-036: an `executes_code: false` phase (an evaluator, a recon rung) CHANGED
        // the worktree it was reviewing. The engine denied its gate; for the acceptance view it is
        // the same class of fact as an unchecked unit — evaluator ≠ creator did not hold for this
        // unit, so the run cannot be called guardrailed. The engine has NO exemptions (codex on
        // wicked-core#414): a documentation write and a declared deliverable deny like any other
        // path, so every emitted event is a denial — `changed` non-empty and/or `headMoved`. The
        // guard below is the defensive spelling of that fact, never a policy of its own.
        const changed = Array.isArray(ev['changed']) ? (ev['changed'] as unknown[]) : [];
        const headMoved = ev['headMoved'] === true;
        if (changed.length > 0 || headMoved) {
          const paths = changed
            .map((c) => {
              const r = c as Record<string, unknown>;
              return `${str(r['status'])} ${str(r['path'])}`;
            })
            .join(', ');
          unenforced.push({
            ord: num(ev['ord']),
            attempt: num(ev['attempt']),
            cli: str(ev['cli']),
            kind: 'worktree_mutation',
            reason:
              `evaluator≠creator violated: phase \`${str(ev['phase'])}\` (executes_code: false) ` +
              `changed the worktree it was reviewing` +
              (paths.length > 0 ? ` — ${changed.length} path(s): ${paths}` : '') +
              (headMoved ? ' — HEAD moved' : ''),
          });
        }
        // Gate EVIDENCE, not a governance signal (Copilot on #507): the guard runs for every
        // seat whether or not input governance was armed, so this event must never be what
        // flips an otherwise ungoverned run to `enforced`. A denying mutation lands above as
        // `unenforced` on its own; the event never adds a governed signal.
        break;
      }
      case 'governanceContextArmed':
        armed.add(num(ev['ord']));
        governedSignal = true;
        factsOf(num(ev['ord']), num(ev['attempt'])).hook = true;
        break;
      case 'governanceHookFired':
        governedSignal = true;
        factsOf(num(ev['ord']), num(ev['attempt'])).hook = true;
        break;
      case 'validationPinAttached':
        governedSignal = true;
        break;
      case 'unitOutputCaptured':
        if (ev['governed'] === true) {
          governedSignal = true;
          factsOf(num(ev['ord']), num(ev['attempt'])).governed = true;
        }
        break;
      default:
        break;
    }
  }
  const armedUnits = [...armed].sort((a, b) => a - b);
  const units = [...facts.values()]
    .map((f) => unitRecord(f, ctx))
    .filter((u): u is GovernedUnitRecord => u !== null)
    .sort((a, b) => a.ord - b.ord || a.attempt - b.attempt);

  if (unenforced.length > 0) {
    // Deny-dominates: ONE unchecked governed unit breaks the whole run's guardrail claim, even
    // when every other unit was armed — a chain with a named missing link.
    // Classified by `kind`, never by parsing the reason text (Copilot on #507), and each class
    // names ONLY its own seats — an unchecked codex unit and a mutating pi evaluator must not
    // read as "unchecked tool calls on codex, pi".
    const clisOf = (units: UnenforcedUnit[]): string =>
      [...new Set(units.map((u) => u.cli).filter((c) => c.length > 0))].join(', ');
    const mutated = unenforced.filter((u) => u.kind === 'worktree_mutation');
    const unchecked = unenforced.filter((u) => u.kind === 'unchecked_tool_calls');
    const parts: string[] = [];
    if (unchecked.length > 0) {
      const clis = clisOf(unchecked);
      parts.push(
        `${unchecked.length} governed unit(s) ran with UNCHECKED tool calls` +
          (clis.length > 0 ? ` on ${clis}` : '') +
          ' (gate-hook injection is claude-only; phase-boundary output gating still applied)',
      );
    }
    if (mutated.length > 0) {
      const clis = clisOf(mutated);
      parts.push(
        `${mutated.length} executes_code:false unit(s) CHANGED the worktree under review` +
          (clis.length > 0 ? ` on ${clis}` : '') +
          ' (evaluator≠creator violated; the engine denied the gate — wicked-core F-036)',
      );
    }
    return {
      status: 'unenforced',
      unenforced,
      armedUnits,
      reason: parts.join('; '),
      units,
    };
  }
  const contained = units.filter((u) => u.mode === 'os_sandbox');
  if (contained.length > 0) {
    const roots = [...new Set(contained.flatMap((u) => u.fence.write_roots))];
    return {
      status: 'contained',
      unenforced: [],
      armedUnits,
      units,
      reason:
        `${contained.length} governed unit(s) on ${[...new Set(contained.map((u) => u.cli).filter((c) => c !== ''))].join(', ') || 'a floor seat'} ` +
        `ran under an OS-sandbox floor, not a per-call gate — writes fenced to ${roots.length > 0 ? roots.join(', ') : 'the seat\'s own sandbox roots'}` +
        (contained.some((u) => u.enforced === 'undisclosed') ? ' (the floor did not arm on a unit; the repository boundary held it)' : ''),
    };
  }
  if (governedSignal) {
    return {
      status: 'enforced',
      unenforced: [],
      armedUnits,
      units,
      reason:
        armedUnits.length > 0
          ? `input governance confirmed armed for unit(s) ${armedUnits.join(', ')}; none reported unenforced`
          : 'governance activity recorded and no unit reported unenforced',
    };
  }
  return {
    status: 'ungoverned',
    unenforced: [],
    armedUnits: [],
    units,
    reason:
      'the run recorded no governance signal — nothing was enforced, so nothing is claimed guardrailed',
  };
}

interface UnitFacts {
  ord: number;
  attempt: number;
  cli: string;
  posture: string | undefined;
  /** A per-call gate spoke for this attempt (`governanceContextArmed` / `governanceHookFired`). */
  hook: boolean;
  governed: boolean;
  /** `governanceUnenforced.reason`, when the attempt reported one. */
  unenforced?: string;
}

/**
 * One attempt's record (IG1-crew-2). No frame names the ARMED marker's carrier, so the mode is
 * read from what the frames do carry: a per-call gate ⇒ `admitted`; `governed: true` with no gate
 * on a floor-class seat (or `sandboxPosture{posture: 'os'}`) ⇒ `os_sandbox` (`seat_record` /
 * `self` per the seat record, else `repo_boundary`); `governanceUnenforced` on a bound run ⇒
 * `os_sandbox / repo_boundary`, `enforced: 'undisclosed'`; on an unbound run ⇒ `none`.
 */
function unitRecord(f: UnitFacts, ctx: EnforcementContext | undefined): GovernedUnitRecord | null {
  const bound = ctx?.bound === true;
  const seat = f.cli !== '' ? ctx?.seatOf?.(f.cli) : undefined;
  const scopeMode = seatGovernanceMode(seat ?? { key: f.cli }, bound ? 'scoped_bound' : 'scoped', {
    ...(typeof ctx?.worktree === 'string' && ctx.worktree !== '' ? { worktree: ctx.worktree } : {}),
    ...(ctx?.extraWriteRoots !== undefined ? { extraWriteRoots: ctx.extraWriteRoots } : {}),
  });
  const base = { ord: f.ord, attempt: f.attempt, cli: f.cli, fence: scopeMode.fence };
  if (f.unenforced !== undefined) {
    if (bound) {
      return {
        ...base,
        mode: 'os_sandbox',
        source: 'repo_boundary',
        enforced: 'undisclosed',
        reason: `no floor armed (${f.unenforced}); the run is bound, so the repository boundary held its writes to the worktree`,
      };
    }
    return { ...base, mode: 'none', source: 'none', reason: f.unenforced };
  }
  const admitted = { ...base, mode: 'admitted' as const, source: 'acp_input_governance' as const, reason: "a per-call gate (the engine's governance hook) held its tool calls" };
  if (f.hook) return admitted;
  if (f.posture === 'os' || (f.governed && scopeMode.class === 'os_sandbox')) {
    const source: GovernanceModeSource = scopeMode.mode === 'os_sandbox' ? scopeMode.source : 'repo_boundary';
    return {
      ...base,
      mode: 'os_sandbox',
      source,
      reason:
        (f.posture === 'os' ? 'the engine predicted the OS floor (`sandboxPosture: os`)' : 'the engine reported it governed with no per-call gate') +
        ` — ${scopeMode.mode === 'os_sandbox' ? scopeMode.reason : "its writes were fenced to the run's worktree"}`,
    };
  }
  // `governed: true` on a seat not on the floor: the engine armed input governance (the pre-IG1
  // meaning of the flag).
  if (f.governed) return admitted;
  return null;
}

/**
 * Assemble the conformance section: run-scoped claims + enforcement, resolved deny-dominates.
 *
 * `claims === null` means the claims wire could not be read (`claimsError` says why when known) —
 * reported as unavailable, never as an empty clean list.
 */
export function resolveConformance(opts: {
  runId: string;
  claims: GovernanceClaim[] | null;
  claimsError?: string;
  events: RecordedEvent[] | null;
  /** IG1-crew-2: the run's binding and seat records for the per-unit record. */
  enforcementContext?: EnforcementContext;
}): RunConformance {
  const enforcement = resolveEnforcement(opts.events, opts.enforcementContext);

  const claimsAvailable = opts.claims !== null;
  const claims = (opts.claims ?? [])
    .filter((c) => isRunScope(c.scope, opts.runId))
    .sort((a, b) => a.evaluated_at - b.evaluated_at)
    .map(toClaimView);

  const denials = claims.filter((c) => c.decision === 'deny' && !c.advisory).length;
  const advisoryDenials = claims.filter((c) => c.decision === 'deny' && c.advisory).length;
  const denied = denials > 0;

  // The headline. Every conjunct is a positive verification; absence of evidence never passes.
  const guardrailed = claimsAvailable && !denied && enforcement.status === 'enforced';

  let summary: string;
  if (!claimsAvailable) {
    summary = `conformance claims unreadable${opts.claimsError !== undefined ? `: ${opts.claimsError}` : ''} — not claimed clean (unreadable is not clean)`;
  } else if (denied) {
    const cited = claims
      .filter((c) => c.decision === 'deny' && !c.advisory)
      .flatMap((c) => c.rules.map((r) => r.ruleId));
    summary =
      `${denials} governance denial(s) stand against this run` +
      (cited.length > 0 ? ` (rules cited: ${[...new Set(cited)].join(', ')})` : '') +
      ` — deny-dominates`;
  } else if (enforcement.status === 'enforced') {
    summary = `guardrailed — enforcement verified and ${claims.length} claim(s) carry no standing denial`;
  } else {
    // No denial read, but enforcement not verified: the enforcement reason IS the story.
    summary = `no standing denial, but NOT guardrailed — ${enforcement.reason}`;
  }

  return {
    claimsAvailable,
    ...(opts.claimsError !== undefined ? { claimsError: opts.claimsError } : {}),
    claims,
    denials,
    advisoryDenials,
    denied,
    enforcement,
    guardrailed,
    summary,
  };
}
