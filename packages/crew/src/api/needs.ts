/**
 * The one "needs you" rule (`GET /system.attention[]`, api-types 0.140.0) and its companion,
 * `unresolved[]`.
 *
 * The operator's rule: anything that is work stuck (the system slowing or preventing it, work that
 * cannot move) is counted, prioritized by impact. So `attention[]` holds one item per ROOT CAUSE
 * holding work up right now:
 *
 * - `prevents`: work cannot move until a person acts (an open gate, a stalled run, a recent
 *   failure, a down component, a seat gap with no alternative);
 * - `slows`: the system itself slows work (host load).
 *
 * One cause that holds several runs is ONE item, naming them in `blockedRunIds`. A merge needs
 * evidence, never a similar label: the same repo failing the same check on a base that fails it
 * too (plus the run whose stated problem IS that red base, when it waits at a gate: its gate is the
 * item's action); the same down component a held run's denial names; the same seats leaving runs
 * with no distinct judge. Seat problems fold into the run item they block.
 *
 * What is NOT stuck never counts, and is never hidden either (operator, 2026-10-27: "don't let
 * the system go green with stale jobs"): superseded runs, failed runs older than 7 days and asks
 * parked at their turn gate past a day move to `unresolved[]`, each with what it cost and how to
 * resolve it. Answered asks are not stuck. Pending proposals are `toReview`.
 *
 * Order (DEFINITION §4): runs held, then prevents before slows, then a component before one run's own
 * cause (a component also holds every new run), then the longest wait (the gate's arrival, never the
 * run's launch), then the units left.
 *
 * Pure: every input is a reading the route already made.
 */

import type {
  SessionView,
  SystemAttentionItem,
  SystemCli,
  SystemInfraKey,
  SystemInfraRow,
  SystemResolveKind,
  SystemRun,
  SystemTarget,
  SystemUnresolvedItem,
} from '../core/types.js';
import { gatewayNotReadyFix, NO_ENGINE, type EngineSpot } from './cluster-status.js';
import { HOST_FLOOR_BENCH_COPY, HOST_FLOOR_UNKNOWN_COPY, isHostFloorBenchCopy } from './seat-standing.js';
import { lostFrom } from '../core/run-history.js';

const DAY_MS = 86_400_000;
/** A failed run launched longer ago than this is history to resolve, not a need. */
export const FAILED_FRESH_MS = 7 * DAY_MS;
/** An ask parked at its turn gate longer than this is unresolved work. */
export const PARKED_AFTER_MS = DAY_MS;

/** The live components whose `down` (or silence) holds every live run. */
const WORK_PATH: ReadonlySet<SystemInfraKey> = new Set(['daemon', 'gateway', 'broker', 'cluster']);
/** What `down` means in words for the rows where "down" reads oddly. */
const DOWN_WORD: Partial<Record<SystemInfraKey, string>> = { load: 'saturated', disk: 'nearly full', state_home: 'refusing launches', skills: 'refusing launches', repos: 'folder missing' };
/** A held run's denial names the component it died on. */
const CITES: Partial<Record<SystemInfraKey, RegExp>> = {
  gateway: /\b(inference gateway|agw[:\s]|gateway)\b/i,
  broker: /\bbroker\b/i,
  // The k8s runner's refusal kinds (wicked-core FloorUnarmed): a run held on one is the cluster's.
  cluster: /\b(?:no_cluster|cluster_unreachable|controller_missing|pids_unlimited|policy_refused|admission_pending|image_unavailable|exec_stream_lost)\b/,
};

/** crew#1845: a gateway pod still not serving this long after it first read `starting` is not starting normally: the
 *  engine reads a pod that keeps crashing, or one whose image cannot be pulled, as `starting` for ever. A first image
 *  pull on a slow network fits inside it. */
export const GATEWAY_START_BOUND_MS = 10 * 60_000;

/**
 * crew#1845: since when the model gateway has read `starting`, across this daemon's reads. A read that says the
 * gateway serves, is stopped or is not started yet ends the run of `starting` reads; a read that could not see the
 * gateway (the cluster did not answer) neither starts nor ends it. A read older than one already seen (a slow
 * snapshot's second needs pass) changes nothing.
 */
export class GatewayStartWatch {
  private since: number | null = null;
  private seenAt = -Infinity;

  /** The time the gateway first read `starting` in this run of reads, or null when it does not read `starting` now. */
  observe(row: SystemInfraRow | undefined, now: number): number | null {
    // A snapshot's `now` is taken once, before its reads: both of its needs passes carry it.
    const readAt = now;
    const seen = row?.key === 'gateway' ? (row.details as { gateway?: unknown } | undefined)?.gateway : undefined;
    if (readAt < this.seenAt) return seen === 'starting' ? this.since : null;
    this.seenAt = readAt;
    if (seen === 'starting') {
      if (this.since === null || readAt < this.since) this.since = readAt;
      return this.since;
    }
    if (seen === 'serving' || seen === 'stopped' || seen === 'absent' || row?.state === 'off' || row?.state === 'ok') this.since = null;
    return null;
  }
}
/** This daemon's watch (one gateway per daemon). */
const DAEMON_GATEWAY_WATCH = new GatewayStartWatch();

/** crew#1845: the CLIs whose broker credential refresh is failing (the broker row's per-CLI readings). */
export function brokerRefreshFailing(row: SystemInfraRow): string[] {
  if (row.key !== 'broker' || row.state !== 'degraded') return [];
  const byCli = (row.details as { byCli?: unknown } | undefined)?.byCli;
  if (byCli === null || typeof byCli !== 'object') return [];
  return Object.entries(byCli as Record<string, unknown>)
    .filter(([, r]) => (r as { state?: unknown } | null)?.state === 'refresh_failing')
    .map(([cli]) => cli);
}

/** A floor denial whose base fails the same check: the red-base evidence. */
const BASE_RED = /base_red_unseparated|the run base [0-9a-f]{6,40} fails this check too|base fails (this check )?too/i;
/** The first failing check a floor denial names (`test: exit 101`). */
const CHECK_NAME = /(?:^|[\s(\]—-])([A-Za-z][\w.-]*): exit -?\d+/;
/** A run whose own stated problem is that its repo's base is red (the fix the group waits on). */
const STATES_RED_BASE = /\bbase\b[^.\n]{0,40}\bred\b|\bred base\b/i;
/** A denial that IS the missing judge (the evaluator ran on the creator's seat, or none could judge). */
const JUDGE_DENIAL = /distinct[_ ]evaluator|no distinct judge|could not be judged|no (seat|judge) (can|could) judge/i;
/** A dead-seat denial: every eligible seat failed the unit. */
const DEAD_SEAT = /dead seat|every eligible seat has (now )?failed/i;

/** A seat's CLI identity: `codex#2` is a second codex seat, not a distinct judge for codex work. */
export const cliKeyOf = (seat: string): string => seat.split('#', 1)[0] ?? seat;

/** THE SEAT-POOL RULE (evaluator ≠ creator): some seat that can work, and a seat that can judge it
 *  distinct from it — or `null` when none (fewer than two distinct CLIs can take part). */
export function distinctJudgePair(clis: readonly SystemCli[]): { creator: string; judge: string } | null {
  for (const c of clis) {
    if (!c.workEligible || c.state === 'signed_out' || c.state === 'benched') continue;
    const j = clis.find((x) => x.councilEligible && cliKeyOf(x.cli) !== cliKeyOf(c.cli));
    if (j !== undefined) return { creator: c.cli, judge: j.cli };
  }
  return null;
}

/** The headline for "too few signed-in seats": what the person does about it, in one line. */
export const SECOND_AGENT_TITLE = 'Sign in a second agent so a different one can review';

export interface RunCost {
  costUsd: number | null;
  tokens: { input: number; output: number } | null;
}

export interface NeedsInput {
  now: number;
  /** Every run the engine lists (terminal and archived ones too), decorated. */
  views: readonly SessionView[];
  /** `runs[]`: the unfinished runs with computed liveness and their open gate. */
  runs: readonly SystemRun[];
  infra: readonly SystemInfraRow[];
  clis: readonly SystemCli[];
  /** Runs with no distinct judge in their pool (`judgeGaps`). */
  gaps: ReadonlyArray<{ run: SystemRun; creator: string | null; blockedBy: SystemCli[] }>;
  /** Whether a down component holds every live run (the container floor's gateway, …). */
  infraHoldsLive: (key: SystemInfraKey) => boolean;
  /** Per-run cost, when its log was read; absent ⇒ unknown. */
  costOf?: (runId: string) => RunCost | undefined;
  /** How long the gateway has read `starting` (crew#1845); this daemon's own watch when absent. */
  gatewayWatch?: GatewayStartWatch;
  /** (crew#1851) The engine CLI and state home the cluster rows were read with, so a fix names commands that run. */
  engine?: EngineSpot;
}

export interface Needs {
  attention: SystemAttentionItem[];
  unresolved: SystemUnresolvedItem[];
  unresolvedSpend: { costUsd: number | null; tokens: { input: number; output: number } | null; costKnown: number };
}

const short = (id: string): string => id.slice(0, 8);
/** "1 job", "4 jobs": a count in words, never "job(s)". */
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
/** A job title as a person reads it: identifiers' underscores become spaces. */
const readable = (t: string): string => t.replace(/_/g, ' ');
const isoOf = (ms: number | null): string | null => (ms === null || !Number.isFinite(ms) ? null : new Date(ms).toISOString());
const secsToMs = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v * 1000 : null);
const msOf = (v: string | null | undefined): number | null => {
  if (typeof v !== 'string' || v === '') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
const norm = (s: unknown): string => (typeof s === 'string' ? s.trim().replace(/\s+/g, ' ').toLowerCase() : '');
const titleOf = (v: SessionView): string => (typeof v.session.title === 'string' && v.session.title !== '' ? v.session.title : v.session.problem.slice(0, 60));
const repoOf = (v: SessionView): string | null => (typeof v.session.repo_ref === 'string' && v.session.repo_ref !== '' ? v.session.repo_ref : null);
const unitsLeftOf = (v: SessionView | undefined): number => (v === undefined ? 0 : v.units.filter((u) => u.status !== 'done').length);
const isAskRun = (v: SessionView): boolean => v.session.ask_path === true || /^ask\//.test(v.session.workflow_id ?? '');
const DELIVERED = new Set(['delivered', 'pushed']);

/**
 * Which run replaced this one, if any: a run naming it in `retry_of`, or a LATER run with the same
 * repo, workflow and title that completed or delivered. A failed run with a retry is resolved by
 * that retry (`retried`); anything else superseded is still the operator's to close.
 */
export function supersession(views: readonly SessionView[]): Map<string, { by: string; retried: boolean }> {
  const out = new Map<string, { by: string; retried: boolean }>();
  for (const v of views) {
    const r = v.session.retry_of;
    // A cancelled retry carries nothing: the work it was meant to redo is still the original's.
    if (v.session.status === 'cancelled') continue;
    if (typeof r === 'string' && r !== '' && r !== v.session.id && !out.has(r)) out.set(r, { by: v.session.id, retried: true });
  }
  const done = views
    .filter((v) => v.session.status === 'completed' || DELIVERED.has(v.session.delivery ?? ''))
    .map((v) => ({ v, at: secsToMs(v.session.created_at) }))
    .filter((x): x is { v: SessionView; at: number } => x.at !== null)
    .sort((a, b) => a.at - b.at);
  for (const v of views) {
    if (out.has(v.session.id)) continue;
    const at = secsToMs(v.session.created_at);
    const title = norm(titleOf(v));
    if (at === null || title === '') continue;
    const same = done.filter(
      (d) =>
        d.v.session.id !== v.session.id &&
        d.at > at &&
        repoOf(d.v) === repoOf(v) &&
        d.v.session.workflow_id === v.session.workflow_id &&
        norm(titleOf(d.v)) === title,
    );
    // The completed successor first (a run that delivered and then failed is a weaker link).
    const later = same.find((d) => d.v.session.status === 'completed') ?? same[0];
    if (later !== undefined) out.set(v.session.id, { by: later.v.session.id, retried: false });
  }
  return out;
}

/** An ask's TURN gate (answered by the chat's next message): a terminal gate with every unit done.
 *  An ask held at an escalation is a real gate (68c26704). */
export function isAnsweredAsk(v: SessionView, run: SystemRun | undefined): boolean {
  if (v.session.status !== 'awaiting_human' || !isAskRun(v)) return false;
  const kind = run?.gate?.kind ?? null;
  if (kind === 'escalation') return false;
  return v.session.ask_turn === true && v.units.length > 0 && v.units.every((u) => u.status === 'done');
}

interface Member {
  runId: string;
  view: SessionView | undefined;
  run: SystemRun | undefined;
  severity: 'red' | 'yellow';
  waitedMs: number | null;
}

interface Group {
  key: string;
  members: Member[];
  build: (members: Member[]) => Omit<SystemAttentionItem, 'blocks' | 'blockedRunIds' | 'waitedSince' | 'unitsLeft' | 'severity'> & { severity?: 'red' | 'yellow' };
}

function gateTarget(run: SystemRun | undefined, runId: string): SystemTarget {
  return {
    kind: 'run',
    runId,
    ...(run?.gate?.ord != null ? { gateOrd: run.gate.ord } : {}),
    ...(run?.gate?.interactionId != null ? { interactionId: run.gate.interactionId } : {}),
  };
}

/** The unit a held run's gate is about, and the words it was denied with. */
function denialOf(v: SessionView | undefined, run: SystemRun | undefined): string {
  if (v === undefined) return '';
  // A live run's cause is its CURRENT gate's denial, and only while it is held there: an earlier
  // unit's old denial (retried, overridden) never re-labels a deliver gate or a stalled run.
  if (run !== undefined) {
    if (run.liveness !== 'held') return '';
    const ord = run.gate?.ord ?? null;
    const at = ord !== null ? v.units.find((u) => u.ord === ord) : undefined;
    if (at !== undefined) return typeof at.denial_reason === 'string' ? at.denial_reason : '';
  }
  return v.units.map((u) => u.denial_reason ?? '').find((d) => d !== '') ?? '';
}

/** The seats in a run's pool that cannot take its work, in words ("pi signed out, copilot benched"). */
function seatsOut(v: SessionView | undefined, clis: readonly SystemCli[]): string[] {
  const pool = v?.session.clis !== undefined && v.session.clis.length > 0 ? new Set(v.session.clis.map((k) => k.split('#', 1)[0])) : null;
  return clis
    .filter((c) => (pool === null || pool.has(c.cli.split('#', 1)[0]!)) && (c.state === 'signed_out' || c.state === 'benched'))
    .map((c) => `${c.cli} ${c.state === 'benched' ? `benched${c.benchedUntil !== undefined ? ` until ${c.benchedUntil.slice(11, 16)} UTC` : ''}` : 'signed out'}`);
}

/** No helper's sign-in could be read at all (the cluster or the broker did not answer), and no seat has a host-floor reason. */
function noneChecked(clis: readonly SystemCli[]): boolean {
  return clis.every((c) => c.state === 'unknown' && !isHostFloorBenchCopy(c.stateReason) && c.stateReason !== HOST_FLOOR_UNKNOWN_COPY);
}

/** The components a sign-in check goes through, the likeliest cause first. */
const SIGN_IN_CHECK_PATH: readonly SystemInfraKey[] = ['cluster', 'gateway', 'broker'];

/**
 * Why no helper can take work (first-run-2 N4), true for every roster that reaches it: with Docker down
 * every seat reads "unknown" (there is no one to name, never "()"); a roster that mixes states names
 * each seat with its own state, never a false "every".
 */
function noneReason(clis: readonly SystemCli[]): string {
  // A seat the engine gives no work on this floor keeps its real reason: the shortcuts below would lose it.
  const hostReason = clis.some((c) => isHostFloorBenchCopy(c.stateReason) || c.stateReason === HOST_FLOOR_UNKNOWN_COPY);
  if (noneChecked(clis)) return 'No helper’s sign-in can be confirmed right now';
  const out = seatsOut(undefined, clis);
  if (!hostReason && out.length === clis.length) return `Every helper is signed out or benched (${out.join(', ')})`;
  const words = clis.map((c) => {
    if (c.stateReason === HOST_FLOOR_UNKNOWN_COPY) return `${c.cli} work eligibility unknown`;
    if (isHostFloorBenchCopy(c.stateReason)) return `${c.cli} not taking work`;
    if (c.state === 'signed_out' || c.state === 'benched') return seatsOut(undefined, [c])[0]!;
    return `${c.cli} ${c.state === 'unknown' ? 'sign-in not confirmed' : 'not taking work'}`;
  });
  // crew#1818: a policy-silenced claude says its own reason, once, and the generic line then leaves claude out of it.
  const policies = [...new Set(clis.flatMap((c) => isHostFloorBenchCopy(c.stateReason) && c.stateReason !== HOST_FLOOR_BENCH_COPY ? [c.stateReason!] : []))];
  const policy = policies.map((r) => `; ${r}`).join('');
  const onHost = clis.some((c) => c.stateReason === HOST_FLOOR_BENCH_COPY)
    ? (policies.length > 0 ? '; on this computer only Codex gets work' : '; on this computer only Claude Code and Codex get work')
    : '';
  const unread = clis.some((c) => c.stateReason === HOST_FLOOR_UNKNOWN_COPY) ? '; crew could not read which agents get work on this computer' : '';
  return `No helper is free to take work (${words.join(', ')})${onHost}${policy}${unread}`;
}

/**
 * crew#1818: what can bring a helper back when none can take work: a sign-in (a signable seat), a bench that lifts by
 * itself (any bench but the host floor's), both, or neither: then the reason above is the remedy. A roster with no
 * host-floor reason keeps the one sentence it always had. When no sign-in could be read (crew#2170), a sign-in is not
 * the fix: the remedy says so and names the component that is not answering, when one is.
 */
function noneRemedy(clis: readonly SystemCli[], signable: boolean, infra: readonly SystemInfraRow[]): string {
  if (noneChecked(clis)) {
    const cause = SIGN_IN_CHECK_PATH.map((k) => infra.find((r) => r.key === k)).find((r) => r !== undefined && r.state !== 'ok' && r.state !== 'off');
    return `Crew could not check the helpers, which does not mean they are signed out. Wait, then re-check${cause !== undefined ? `; see ${cause.label} for what is not answering` : ''}.`;
  }
  const hostFloor = clis.some((c) => isHostFloorBenchCopy(c.stateReason) || c.stateReason === HOST_FLOOR_UNKNOWN_COPY);
  const lifts = clis.some((c) => c.state === 'benched' && !isHostFloorBenchCopy(c.stateReason) && c.stateReason !== HOST_FLOOR_UNKNOWN_COPY);
  if (!hostFloor || (signable && lifts)) return 'Sign a CLI in, or wait for a bench to lift.';
  if (signable) return 'Sign a CLI in.';
  if (lifts) return 'Wait for a bench to lift.';
  return 'Do what the reason says for each helper, or set up another helper on the Helpers page.';
}

/** Why a held run is held, in a person's words (the denial's category, never its raw text). */
function heldWords(denial: string, dead: boolean, noFailover: boolean): string {
  if (dead) return noFailover ? 'No other helper can take over' : 'Its helper stopped unexpectedly';
  if (JUDGE_DENIAL.test(denial)) return 'It needs a reviewer other than the helper that built it';
  // Enforcement that never ran is not a refusal: the calls went unchecked (core#653).
  if (/governance_unproven|gate-hook never ran|went unchecked/i.test(denial)) return 'Its tool calls ran without the required checks';
  if (/boundary-deny|denied a tool[- ]call|tool call was refused|refused (a |the )?tool/i.test(denial)) return 'A tool call was refused by the job’s rules';
  if (/input governance/i.test(denial)) return 'Its input was refused by the job’s rules';
  if (/floor failed|repo checks/i.test(denial)) return 'Its checks failed';
  return 'It stopped and waits for your decision';
}

/** What a gate that waits on you asks, in a person's words. */
function waitingWords(kind: string | null | undefined): string {
  if (kind === 'deliver') return 'Ready to deliver';
  if (kind === 'plan_approval' || kind === 'plan') return 'Waiting for you to approve its plan';
  if (kind === 'question') return 'It asks you a question';
  if (kind === 'terminal') return 'Waiting for you to accept it';
  return 'Waiting for your decision';
}

function runItem(m: Member, clis: readonly SystemCli[]): ReturnType<Group['build']> {
  const r = m.run;
  const v = m.view;
  const title = readable(v !== undefined ? titleOf(v) : `job ${short(m.runId)}`);
  if (r === undefined) {
    // A recent failed run: it stopped, and a person decides what happens to the work.
    return {
      id: `run:${m.runId}`,
      source: 'run',
      kind: 'prevents',
      title,
      reason: 'It failed',
      remedy: 'Open the job: retry it, or archive it with a reason.',
      target: { kind: 'run', runId: m.runId },
      action: { kind: 'open_run', label: 'Open the job' },
    };
  }
  const denial = denialOf(v, r);
  const dead = r.liveness === 'held' && DEAD_SEAT.test(denial);
  const out = dead ? seatsOut(v, clis) : [];
  const signIn = out.filter((x) => x.endsWith('signed out')).map((x) => x.split(' ')[0]);
  return {
    id: `run:${m.runId}`,
    source: 'run',
    kind: 'prevents',
    title: dead ? `A job lost its helper: ${title}` : title,
    reason:
      r.liveness === 'waiting_on_you' ? waitingWords(r.gate?.kind)
        : r.liveness === 'held' ? heldWords(denial, dead, out.length > 0)
          : `${r.reason.charAt(0).toUpperCase()}${r.reason.slice(1)}`,
    remedy:
      r.liveness === 'waiting_on_you'
        ? 'Answer the gate.'
        : r.liveness === 'held'
          ? dead
            ? `Approve the retry${signIn.length > 0 ? `; sign in ${signIn.join(' and ')} so another helper can take over` : ''}${out.length > signIn.length ? ` (${out.filter((x) => !x.endsWith('signed out')).join(', ')})` : ''}.`
            : 'Open the gate and decide: retry with a note, reassign, or stop.'
          : 'Open the job: reassign the step or stop it. The watchdog re-dispatches a silent step on its own after its threshold.',
    target: gateTarget(r, m.runId),
    action: r.gate !== undefined ? { kind: 'open_gate', label: 'Open the gate' } : { kind: 'open_run', label: 'Open the job' },
  };
}

export function buildNeeds(input: NeedsInput): Needs {
  const { now } = input;
  const byId = new Map(input.views.map((v) => [v.session.id, v]));
  const runById = new Map(input.runs.map((r) => [r.runId, r]));
  const sup = supersession(input.views);
  const unresolved: SystemUnresolvedItem[] = [];
  const members: Member[] = [];
  /** Runs that are not stuck (answered asks): no later pass (judge gaps, no worker, load) brings them back. */
  const notStuck = new Set<string>();
  const eligible = (runId: string): boolean => !notStuck.has(runId) && !sup.has(runId) && byId.get(runId)?.session.archived_at == null;

  const costFor = (v: SessionView): SystemUnresolvedItem['cost'] => {
    const c = input.costOf?.(v.session.id);
    const start = secsToMs(v.session.created_at);
    const end = secsToMs(v.session.ended_at) ?? (v.session.status === 'failed' || v.session.status === 'completed' || v.session.status === 'cancelled' ? null : now);
    return { costUsd: c?.costUsd ?? null, tokens: c?.tokens ?? null, wallMs: start !== null && end !== null ? Math.max(0, end - start) : null };
  };
  const pushUnresolved = (v: SessionView, why: SystemUnresolvedItem['why'], reason: string, since: number | null, actions: SystemResolveKind[], by?: string): void => {
    unresolved.push({
      id: `unresolved:${v.session.id}`,
      runId: v.session.id,
      title: readable(titleOf(v)),
      repo: repoOf(v),
      workflow: v.session.workflow_id ?? null,
      status: v.session.status,
      why,
      reason,
      ...(by !== undefined ? { supersededBy: by } : {}),
      since: isoOf(since),
      cost: costFor(v),
      actions,
    });
  };

  for (const v of input.views) {
    if (v.session.archived_at != null) continue; // resolved on the record
    const id = v.session.id;
    const run = runById.get(id);
    const s = sup.get(id);
    const status = v.session.status;
    const gateAt = msOf(run?.gate?.receivedAt ?? null);
    const endedAt = secsToMs(v.session.ended_at);
    if (status === 'failed') {
      if (s?.retried === true) continue; // retried: the retry carries the work
      // Aged from the FAILURE (its end); a run with no end on record is aged from its launch.
      const failedAt = endedAt ?? secsToMs(v.session.created_at);
      if (s !== undefined) {
        const d = byId.get(s.by);
        pushUnresolved(v, 'superseded', `failed; superseded by ${short(s.by)}, which ${d !== undefined && DELIVERED.has(d.session.delivery ?? '') ? 'delivered' : 'completed'}`, failedAt, ['close_superseded', 'archive'], s.by);
        continue;
      }
      if (failedAt !== null && now - failedAt > FAILED_FRESH_MS) {
        pushUnresolved(v, 'failed', `failed ${plural(Math.round((now - failedAt) / DAY_MS), 'day')} ago and was never retried or archived`, failedAt, ['retry', 'archive']);
        continue;
      }
      members.push({ runId: id, view: v, run: undefined, severity: 'red', waitedMs: failedAt });
      continue;
    }
    if (run === undefined) continue; // completed / cancelled: resolved
    // An open run is superseded only while it is parked at a gate (resolve can close it) and its
    // successor did not itself fail or get cancelled (then this run is still the work).
    const successor = s !== undefined ? byId.get(s.by) : undefined;
    const replaced = s !== undefined && status === 'awaiting_human' && successor?.session.status !== 'failed' && successor?.session.status !== 'cancelled';
    if (s !== undefined && !replaced) sup.delete(id);
    if (s !== undefined && replaced) {
      const d = byId.get(s.by);
      const how = s.retried ? `retried as ${short(s.by)}` : `superseded by ${short(s.by)}`;
      const what = d === undefined ? '' : d.session.status === 'completed' || DELIVERED.has(d.session.delivery ?? '') ? `, which ${DELIVERED.has(d.session.delivery ?? '') ? 'delivered' : 'completed'}` : `, which is ${d.session.status.replace(/_/g, ' ')}`;
      pushUnresolved(v, 'superseded', `still open at its ${run.gate?.kind?.replace(/_/g, ' ') ?? 'last'} gate; ${how}${what}`, gateAt, ['close_superseded', 'archive'], s.by);
      continue;
    }
    if (isAnsweredAsk(v, run)) {
      notStuck.add(id);
      if (gateAt !== null && now - gateAt > PARKED_AFTER_MS) {
        pushUnresolved(v, 'parked', `an answered ask parked at its turn for ${Math.round((now - gateAt) / 3_600_000)} h`, gateAt, ['archive']);
      }
      continue;
    }
    if (run.liveness === 'working' || run.liveness === 'quiet') continue;
    members.push({ runId: id, view: v, run, severity: run.liveness === 'waiting_on_you' ? 'yellow' : 'red', waitedMs: gateAt });
  }

  const groups = new Map<string, Group>();
  const join = (key: string, m: Member, build: Group['build']): void => {
    const g = groups.get(key);
    if (g === undefined) groups.set(key, { key, members: [m], build });
    else if (!g.members.some((x) => x.runId === m.runId)) g.members.push(m);
  };

  // Down (or silent) components first: a held run whose denial names one joins it.
  const infraItems: Array<{ row: SystemInfraRow; kind: 'prevents' | 'slows'; word?: string; cli?: string }> = [];
  const gatewayRow = input.infra.find((r) => r.key === 'gateway');
  const startingSince = (input.gatewayWatch ?? DAEMON_GATEWAY_WATCH).observe(gatewayRow, now);
  for (const row of input.infra) {
    // crew#1845: a gateway still `starting` past its bound, or with a live run already stalled behind it, does not
    // serve: it is down for every seat and claims the stalled runs behind it. A fresh install's gateway (`absent`,
    // started before the first seat) stays quiet.
    if (row.key === 'gateway' && row.state === 'degraded' && startingSince !== null) {
      const startingFor = Math.max(0, now - startingSince);
      const stalledBehind = input.infraHoldsLive('gateway') && input.runs.some((r) => r.liveness === 'stalled' && eligible(r.runId));
      if (startingFor >= GATEWAY_START_BOUND_MS || stalledBehind) {
        const minutes = Math.round(startingFor / 60_000);
        infraItems.push({
          row: {
            ...row,
            state: 'down',
            reason: `Its pod has not become ready${minutes > 0 ? ` in ${minutes} min` : ''}, so seats have no route to their models (a pod that keeps crashing, or an image the cluster cannot pull, stays like this)`,
            remedy: gatewayNotReadyFix(input.engine ?? NO_ENGINE),
          },
          kind: 'prevents',
          word: 'not ready',
        });
        continue;
      }
    }
    // crew#1845: a failing credential refresh is a slowdown ahead of the work: the credential is served until it
    // expires, then the CLI can take no work. It names the CLI, and signing it in again is the fix.
    const failing = brokerRefreshFailing(row);
    if (failing.length > 0) {
      infraItems.push({ row, kind: 'slows', word: `can't refresh ${failing.join(' and ')}'s sign-in`, cli: failing[0]! });
      continue;
    }
    if (row.state === 'down') infraItems.push({ row, kind: 'prevents' });
    // crew#1126: a disk running low is said while there is still room to clear, before a write fails.
    else if (row.state === 'degraded' && row.key === 'disk') infraItems.push({ row, kind: 'slows', word: 'running low' });
    else if (row.state === 'degraded' && (row.key === 'load' || row.key === 'daemon' || row.key === 'seat_images' || (row.key === 'skills' && /launches wait/i.test(row.reason)))) infraItems.push({ row, kind: 'slows' });
    else if (row.state === 'unknown' && WORK_PATH.has(row.key)) infraItems.push({ row, kind: 'slows' });
  }
  // A down component claims the held runs whose denial names it, and the stalled runs on its path
  // (a stalled run behind a dead gateway is the gateway's, not a cause of its own).
  const claimed = new Set<string>();
  for (const { row } of infraItems) {
    if (row.state !== 'down') continue;
    const cites = CITES[row.key];
    const onPath = input.infraHoldsLive(row.key);
    for (const m of members) {
      if (m.run === undefined) continue;
      if ((cites !== undefined && cites.test(denialOf(m.view, m.run))) || (onPath && m.run.liveness === 'stalled')) claimed.add(`${row.key}\u0000${m.runId}`);
    }
  }

  // Red base: same repo, same failing check, a base that fails it too.
  const baseKey = (m: Member): string | null => {
    if (m.run === undefined || m.view === undefined) return null;
    const d = denialOf(m.view, m.run);
    if (!BASE_RED.test(d)) return null;
    const repo = repoOf(m.view);
    if (repo === null) return null;
    return `base:${repo}:${CHECK_NAME.exec(d)?.[1] ?? 'checks'}`;
  };
  const rest: Member[] = [];
  for (const m of members) {
    if ([...claimed].some((c) => c.endsWith(`\u0000${m.runId}`))) continue;
    const k = baseKey(m);
    if (k !== null) {
      join(k, m, (ms) => baseRedItem(k, ms));
      continue;
    }
    rest.push(m);
  }
  // The fix the red base waits on: a run in that repo whose own problem is the red base.
  const left: Member[] = [];
  for (const m of rest) {
    const repo = m.view !== undefined ? repoOf(m.view) : null;
    // The fix waits at its DELIVER gate (its own work is done); one fix per red base.
    const target = m.run !== undefined && m.run.gate?.kind === 'deliver' && repo !== null && STATES_RED_BASE.test(m.view?.session.problem ?? '')
      ? [...groups.values()].filter((g) => g.key.startsWith(`base:${repo}:`) && !g.members.some(baseKeyless)).sort((a, b) => b.members.length - a.members.length)[0]
      : undefined;
    if (target !== undefined) target.members.push(m);
    else left.push(m);
  }
  // Runs with no distinct judge and nothing else holding them: one item per set of missing seats.
  const gapByRun = new Map(input.gaps.map((g) => [g.run.runId, g]));
  const seatKey = (gap: { creator: string | null; blockedBy: SystemCli[] }): string => `seat:${gap.creator ?? ''}:${gap.blockedBy.map((c) => c.cli).sort().join('+')}`;
  const seatGroup = (key: string, gap: { creator: string | null; blockedBy: SystemCli[] }): Group['build'] => (ms) => {
    const who = gap.blockedBy.map((c) => `${c.cli} ${c.state === 'benched' ? 'benched' : c.state.replace('_', ' ')}`);
    return {
      id: ms.length === 1 ? `judge:${ms[0]!.runId}` : key,
      severity: 'red',
      source: 'run',
      kind: 'prevents',
      title: ms.length === 1 ? 'A job has no independent reviewer' : `${ms.length} jobs have no independent reviewer`,
      reason: `No helper in the pool can review ${gap.creator ?? 'the creator'}’s work${who.length > 0 ? ` (${who.join(', ')})` : ''}`,
      remedy: 'Sign in another helper in the job’s pool, or reassign the step to a helper whose work another helper can review.',
      target: gateTarget(ms[0]!.run, ms[0]!.runId),
      action: ms[0]!.run?.gate !== undefined ? { kind: 'open_gate', label: 'Open the gate' } : { kind: 'open_run', label: 'Open the job' },
    };
  };
  for (const m of left) {
    const gap = gapByRun.get(m.runId);
    // A held run whose own denial IS the missing judge joins the other runs missing the same seats;
    // a run held by its own failure keeps its item, the seat gap named in it.
    if (gap !== undefined && JUDGE_DENIAL.test(denialOf(m.view, m.run))) {
      const key = seatKey(gap);
      join(key, m, seatGroup(key, gap));
      continue;
    }
    join(`run:${m.runId}`, m, (ms) => {
      const base = runItem(ms[0]!, input.clis);
      if (gap === undefined) return base;
      const who = gap.blockedBy.map((c) => `${c.cli} ${c.state === 'benched' ? 'benched' : c.state.replace('_', ' ')}`);
      return { ...base, severity: 'red', reason: `${base.reason}; no independent reviewer for ${gap.creator ?? 'its creator'}’s work${who.length > 0 ? ` (${who.join(', ')})` : ''}` };
    });
  }
  const memberIds = new Set(members.map((m) => m.runId));
  for (const gap of input.gaps) {
    if (memberIds.has(gap.run.runId) || !eligible(gap.run.runId)) continue;
    const key = seatKey(gap);
    join(key, { runId: gap.run.runId, view: byId.get(gap.run.runId), run: gap.run, severity: 'red', waitedMs: msOf(gap.run.gate?.receivedAt ?? null) }, seatGroup(key, gap));
  }
  // No seat can take any work at all: that is its own item, holding every run.
  const anyWorker = input.clis.some((c) => c.workEligible && c.state !== 'signed_out' && c.state !== 'benched');
  if (input.clis.length > 0 && !anyWorker) {
    // A signed-out seat that could take work here after sign-in: never a host-benched one (signing in changes nothing).
    const signable = input.clis.find((c) => c.canSignIn && c.state === 'signed_out' && !isHostFloorBenchCopy(c.stateReason) && c.stateReason !== HOST_FLOOR_UNKNOWN_COPY);
    const live = input.runs.filter((r) => eligible(r.runId)).map((r) => ({ runId: r.runId, view: byId.get(r.runId), run: r, severity: 'red' as const, waitedMs: msOf(r.gate?.receivedAt ?? null) }));
    groups.set('cli:none', {
      key: 'cli:none',
      members: live,
      build: () => ({
        id: 'cli:none',
        severity: 'red',
        source: 'cli',
        kind: 'prevents',
        title: 'No helper can take work',
        reason: noneReason(input.clis),
        remedy: noneRemedy(input.clis, signable !== undefined, input.infra),
        target: { kind: 'cli', cli: (signable ?? input.clis[0]!).cli },
        action: signable !== undefined ? { kind: 'sign_in', label: 'Sign in' } : null,
      }),
    });
  }

  // Seats are a fix the person can make only when the work needs them (operator 2026-11-05: a CLI
  // someone never set up is not yellow). So a signed-out seat counts only when it is
  //  - the reason no second agent can review (fewer than two distinct seats can take part), or
  //  - named in the pool of a job that still needs seats (its explicit pick, not the default roster).
  // Every other signed-out CLI is optional, said quietly by the skin, never an item.
  // Fewer than two distinct CLIs signed in (a second seat of one CLI is not a second agent; a benched
  // one is still signed in, and its bench lifts by itself). A job already held for want of a reviewer
  // says it in its own item: one cause, one item.
  const signedKeys = [...new Set(input.clis.filter((c) => (c.state === 'benched' ? !isHostFloorBenchCopy(c.stateReason) && c.stateReason !== HOST_FLOOR_UNKNOWN_COPY : c.state === 'signed_in' && c.workEligible)).map((c) => cliKeyOf(c.cli)))];
  if (anyWorker && signedKeys.length < 2 && distinctJudgePair(input.clis) === null && !input.gaps.some((g) => eligible(g.run.runId))) {
    const only = [...new Set(input.clis.filter((c) => c.workEligible && c.state === 'signed_in').map((c) => cliKeyOf(c.cli)))];
    const signable = input.clis.find((c) => c.canSignIn && c.state === 'signed_out' && !only.includes(cliKeyOf(c.cli)) && !isHostFloorBenchCopy(c.stateReason) && c.stateReason !== HOST_FLOOR_UNKNOWN_COPY);
    groups.set('cli:one-reviewer', {
      key: 'cli:one-reviewer',
      members: [],
      build: () => ({
        id: 'cli:one-reviewer',
        severity: 'yellow',
        source: 'cli',
        kind: 'slows',
        title: SECOND_AGENT_TITLE,
        reason: `${only.length === 1 ? `Only ${only[0]} is signed in` : 'Only one agent is signed in'}, so no different agent can review its work: governed jobs would need reduced assurance`,
        remedy: signable !== undefined ? 'Sign in another helper on the Helpers page.' : 'Set up another helper on the Helpers page.',
        target: { kind: 'cli', cli: (signable ?? input.clis[0]!).cli },
        action: signable !== undefined ? { kind: 'sign_in', label: 'Sign in' } : null,
      }),
    });
  }
  const outSeats = input.clis.filter((c) => c.state === 'signed_out');
  // With no seat able to work at all, `cli:none` is the one cause.
  if (anyWorker && outSeats.length > 0) {
    // A job NEEDS a seat when its work is on it: a step not yet done (running or waiting) assigned to it. Pool membership is not need (a default launch's pool lists every
    // seat but the opt-in ones, signed in or not). Exact seat keys: `pi#2` is not `pi`. The jobs:
    // unfinished, not superseded, not an answered ask, not at the terminal gate (its work is done).
    // A job with its own item (held, waiting on you) is counted here too: its item says why it
    // waits, this one says the seat its next step needs is signed out.
    // A job held for want of a reviewer already names the seats in its judge item: one cause, one item.
    const needing = input.runs.filter((r) => eligible(r.runId) && r.gate?.kind !== 'terminal' && !gapByRun.has(r.runId));
    // The unit is the evidence (`run.seat` can be a finished step's, at a deliver gate).
    const onSeat = (r: SystemRun, seat: string): boolean =>
      (byId.get(r.runId)?.units ?? []).some((u) => u.assigned_cli === seat && (u.status === 'pending' || u.status === 'distributed'));
    for (const c of outSeats) {
      const named = needing.filter((r) => onSeat(r, c.cli));
      if (named.length === 0) continue;
      // crew#1818: a seat the engine gives no work on this floor is not fixed by a sign-in: its reason, and reassign.
      const benched = isHostFloorBenchCopy(c.stateReason) ? c.stateReason! : null;
      groups.set(`cli:out:${c.cli}`, {
        key: `cli:out:${c.cli}`,
        members: named.map((r) => ({ runId: r.runId, view: byId.get(r.runId), run: r, severity: 'yellow' as const, waitedMs: null })),
        build: (ms) => ({
          id: `cli:out:${c.cli}`,
          severity: 'yellow',
          source: 'cli',
          kind: 'slows',
          title: benched === null ? `${c.label} is signed out` : `${c.label} gets no work here`,
          reason: benched === null
            ? `${plural(ms.length, 'job')} ${ms.length === 1 ? 'has' : 'have'} work on it, and it can’t take that work until it is signed in again`
            : `${plural(ms.length, 'job')} ${ms.length === 1 ? 'has' : 'have'} work on it, and ${benched}`,
          remedy: benched === null ? `Sign ${c.label} in again, or reassign the step to another agent.` : 'Reassign the step to another agent.',
          target: { kind: 'cli', cli: c.cli },
          action: c.canSignIn && benched === null ? { kind: 'sign_in', label: 'Sign in' } : null,
        }),
      });
    }
  }

  const items: SystemAttentionItem[] = [];
  const finish = (g: { members: Member[] }, body: ReturnType<Group['build']>): void => {
    const ms = g.members;
    const waits = ms.map((m) => m.waitedMs).filter((x): x is number => x !== null);
    items.push({
      ...body,
      severity: body.severity ?? (ms.some((m) => m.severity === 'red') ? 'red' : 'yellow'),
      blocks: ms.length,
      blockedRunIds: ms.map((m) => m.runId),
      // A slowdown has no wait of its own: the runs it slows wait on their own causes.
      waitedSince: body.kind === 'slows' ? null : isoOf(waits.length > 0 ? Math.min(...waits) : null),
      unitsLeft: ms.reduce((a, m) => a + unitsLeftOf(m.view), 0),
    });
  };
  for (const g of groups.values()) finish(g, g.build(g.members));

  // Components: a down one holds the runs whose denial names it (and every live run when it is on
  // their path); host load slows the held runs whose next step is real work, and every new run.
  const heldMembers = members.filter((m) => m.run !== undefined);
  for (const { row, kind, word, cli } of infraItems) {
    const held: Member[] = [];
    const add = (m: Member): void => {
      if (!held.some((x) => x.runId === m.runId)) held.push(m);
    };
    if (row.key === 'load') {
      for (const m of heldMembers) if (m.run!.gate?.kind === 'escalation' && m.view !== undefined && !isAskRun(m.view)) add(m);
      for (const r of input.runs) if ((r.liveness === 'working' || r.liveness === 'quiet' || r.liveness === 'stalled') && eligible(r.runId)) add({ runId: r.runId, view: byId.get(r.runId), run: r, severity: 'yellow', waitedMs: null });
    } else if (cli === undefined) {
      for (const m of heldMembers) if (claimed.has(`${row.key}\u0000${m.runId}`)) add(m);
      if (input.infraHoldsLive(row.key)) {
        for (const r of input.runs) if ((r.liveness === 'working' || r.liveness === 'quiet' || r.liveness === 'stalled') && eligible(r.runId)) add({ runId: r.runId, view: byId.get(r.runId), run: r, severity: 'red', waitedMs: null });
      }
    }
    // A slowdown that slows no work is not stuck work (a down component still prevents new runs).
    // The one exception: a run list that could not be read, so nothing proves there is no work.
    // The seat images warn ahead of the work: a missing image costs the next unit a build, and a
    // filling runtime disk is said before a kubelet's image cleanup runs.
    // A failing credential refresh (`cli`) warns before the credential expires and every seat of that CLI stops.
    // A disk running low (crew#1126) warns while there is still room to clear.
    if (kind === 'slows' && held.length === 0 && !(row.key === 'daemon' && row.state === 'degraded') && row.key !== 'seat_images' && !(row.key === 'disk' && row.state === 'degraded') && cli === undefined) continue;
    const down = row.state === 'down';
    finish(
      { members: held },
      {
        id: `infra:${row.key}`,
        severity: down ? 'red' : 'yellow',
        source: 'infra',
        kind,
        title: `${row.label}: ${word ?? (row.state === 'unknown' ? 'not answering' : down ? (DOWN_WORD[row.key] ?? 'down') : 'degraded')}`,
        reason: `${row.reason}${held.length > 0 ? `; it ${kind === 'slows' ? 'slows the next step of' : 'holds'} ${plural(held.length, 'job')}${row.key === 'load' ? ' and every new one' : ''}` : ''}`,
        remedy: row.remedy ?? 'Re-check.',
        target: cli !== undefined ? { kind: 'cli', cli } : { kind: 'infra', key: row.key },
        action: cli !== undefined ? { kind: 'sign_in', label: 'Sign in' } : seatImagesRebuildFixes(row) ? { kind: 'rebuild_seat_images', label: 'Rebuild seat images' } : clusterInstallFixes(row) ? { kind: 'install_cluster', label: 'Install cluster' } : { kind: 'recheck', label: 'Re-check' },
      },
    );
  }

  const KIND_RANK = { prevents: 0, slows: 1 } as const;
  items.sort(
    (a, b) =>
      b.blocks - a.blocks ||
      KIND_RANK[a.kind ?? 'prevents'] - KIND_RANK[b.kind ?? 'prevents'] ||
      // A component also holds every NEW run: on a tie it outranks one run's own cause.
      (a.source !== 'run' ? 0 : 1) - (b.source !== 'run' ? 0 : 1) ||
      (msOf(a.waitedSince ?? null) ?? Infinity) - (msOf(b.waitedSince ?? null) ?? Infinity) ||
      (b.unitsLeft ?? 0) - (a.unitsLeft ?? 0) ||
      a.id.localeCompare(b.id),
  );

  const costed = unresolved.filter((u) => u.cost.costUsd !== null);
  const tokened = unresolved.filter((u) => u.cost.tokens !== null);
  unresolved.sort(
    (a, b) =>
      (b.cost.costUsd ?? -1) - (a.cost.costUsd ?? -1) ||
      (msOf(a.since) ?? Infinity) - (msOf(b.since) ?? Infinity) ||
      a.runId.localeCompare(b.runId),
  );
  return {
    attention: items,
    unresolved,
    unresolvedSpend: {
      costUsd: costed.length > 0 ? Math.round(costed.reduce((s, u) => s + (u.cost.costUsd ?? 0), 0) * 10_000) / 10_000 : null,
      tokens: tokened.length > 0 ? tokened.reduce((t, u) => ({ input: t.input + u.cost.tokens!.input, output: t.output + u.cost.tokens!.output }), { input: 0, output: 0 }) : null,
      costKnown: costed.length,
    },
  };
}

function baseRedItem(key: string, ms: Member[]): ReturnType<Group['build']> {
  const [, repo, check] = key.split(':') as [string, string, string];
  const fix = ms.find((m) => STATES_RED_BASE.test(m.view?.session.problem ?? '') && baseKeyless(m));
  const floors = ms.filter((m) => m !== fix);
  const fixTitle = fix?.view !== undefined ? titleOf(fix.view) : '';
  return {
    id: key,
    source: 'run',
    kind: 'prevents',
    title: `${readable(repo)}'s base is red inside the floor sandbox`,
    // The fix is named once (the remedy), never in both lines.
    // Delivery opens the fix's PR (merge stays a person's), and nothing retries the held jobs on its
    // own: the sentence says all three steps.
    reason: `${plural(floors.length, 'job')} ${floors.length === 1 ? 'fails' : 'fail'} \`${check}\` on a base that fails it too.${fix !== undefined ? ' The fix is ready: approve its delivery and merge it, then retry the held jobs.' : ''}`,
    remedy:
      fix !== undefined
        ? `Deliver “${readable(fixTitle)}”.`
        : 'Make the base green (or use the floor override), then retry the held jobs.',
    target: gateTarget((fix ?? ms[0])!.run, (fix ?? ms[0])!.runId),
    action: { kind: 'open_gate', label: fix !== undefined ? 'Open the fix’s gate' : 'Open the gate' },
  };
}

/** A run that joined a red-base group as its fix (it has no red-base denial of its own). */
function baseKeyless(m: Member): boolean {
  return !BASE_RED.test(denialOf(m.view, m.run));
}

/** The level: `red` when an attention item is red; `yellow` when anything needs a look OR is
 *  unresolved; `green` only when both are empty. */
export function needsLevel(attention: readonly SystemAttentionItem[], unresolved: readonly SystemUnresolvedItem[] = []): 'green' | 'yellow' | 'red' {
  if (attention.some((a) => a.severity === 'red')) return 'red';
  return attention.length > 0 || unresolved.length > 0 ? 'yellow' : 'green';
}

/** Fold one run's event log into what it cost (`cliUsage` frames). `null` fields when none carried it. */
export function foldRunCost(events: ReadonlyArray<{ type?: unknown; [k: string]: unknown }>): RunCost {
  // crew#2044: records the log lost may be usage frames: unknown (null), never an undercount.
  if (lostFrom(events).length > 0) return { costUsd: null, tokens: null };
  let input = 0;
  let output = 0;
  let tokens = false;
  let cost = 0;
  let costed = false;
  for (const e of events) {
    if (e.type !== 'cliUsage') continue;
    const i = typeof e['inputTokens'] === 'number' ? (e['inputTokens'] as number) : undefined;
    const o = typeof e['outputTokens'] === 'number' ? (e['outputTokens'] as number) : undefined;
    if (i !== undefined || o !== undefined) {
      tokens = true;
      input += i ?? 0;
      output += o ?? 0;
    }
    if (typeof e['costUsd'] === 'number' && Number.isFinite(e['costUsd'])) {
      costed = true;
      cost += e['costUsd'] as number;
    }
  }
  return { costUsd: costed ? Math.round(cost * 10_000) / 10_000 : null, tokens: tokens ? { input, output } : null };
}

/** Per-run cost, read once per terminal run (it cannot change) and briefly for an open one. The
 *  snapshot never waits past its bound: a run not read yet reads unknown, and the next read has it. */
export class RunCostCache {
  private readonly done = new Map<string, { at: number; cost: RunCost; final: boolean; stamp: string }>();
  private inFlight: Promise<void> | null = null;

  constructor(private readonly ttlMs = 60_000, private readonly now: () => number = Date.now) {}

  get(runId: string): RunCost | undefined {
    return this.done.get(runId)?.cost;
  }

  /** Read every listed run not cached, stale, or whose `stamp` moved (a failed run resumed and ended
   *  again has a new end: its cost is read again); resolves when all are read. */
  fill(runs: ReadonlyArray<{ id: string; final: boolean; stamp?: string }>, read: (id: string) => Promise<ReadonlyArray<{ type?: unknown; [k: string]: unknown }> | null>): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    const t = this.now();
    const todo = runs.filter((r) => {
      const c = this.done.get(r.id);
      return c === undefined || c.stamp !== (r.stamp ?? '') || (!c.final && t - c.at > this.ttlMs);
    });
    if (todo.length === 0) return Promise.resolve();
    this.inFlight = (async () => {
      for (const r of todo) {
        try {
          const events = await read(r.id);
          if (events !== null) this.done.set(r.id, { at: this.now(), cost: foldRunCost(events), final: r.final, stamp: r.stamp ?? '' });
        } catch {
          // unreadable: unknown until a read succeeds, retried next read. A cost the refresh was for (a new end, an
          // open run past its TTL) is dropped, never served as known spend (crew#2024).
          this.done.delete(r.id);
        }
      }
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }
}

/** Whether the seat images row is one "Rebuild seat images" fixes: a roster image or the floor image
 *  is missing, an image is not yet held, or the base is missing and has a recipe (a rebuild builds
 *  and holds them). Not while a rebuild runs, not with the VM disk past the warning line (a rebuild
 *  writes gigabytes; the disk comes first), and not when a missing image cannot be built (an operator
 *  base with no recipe, an operator's own image). */
/** The cluster row is down only because this daemon's cluster install is missing, and none is running. */
export function clusterInstallFixes(row: SystemInfraRow): boolean {
  if (row.key !== 'cluster' || row.state !== 'down') return false;
  const d = row.details as { installable?: unknown; install?: { running?: unknown } | null };
  return d.installable === true && d.install?.running !== true;
}

export function seatImagesRebuildFixes(row: SystemInfraRow): boolean {
  if (row.key !== 'seat_images' || (row.state !== 'down' && row.state !== 'degraded')) return false;
  const d = row.details as {
    missing?: unknown;
    unheld?: unknown;
    disk?: { usedPct?: unknown } | null;
    rebuild?: { running?: unknown } | null;
    images?: { floor?: { present?: unknown }; base?: { present?: unknown } | null; baseRecipe?: unknown; seats?: Array<{ present?: unknown; operatorImage?: unknown }> };
  };
  if (d.rebuild?.running === true) return false;
  if (typeof d.disk?.usedPct === 'number' && d.disk.usedPct >= SEAT_DISK_WARN_PCT) return false;
  const n = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
  const baseGone = d.images?.base?.present === false;
  const baseRebuildable = baseGone && d.images?.baseRecipe === true;
  // A base nothing can rebuild: a build of any engine seat image fails on it.
  if (baseGone && !baseRebuildable) return false;
  if ((d.images?.seats ?? []).some((x) => x.present === false && x.operatorImage === true)) return false;
  return n(d.missing) > 0 || n(d.unheld) > 0 || d.images?.floor?.present === false || baseRebuildable;
}

/** VM disk used, % (seat-images.ts `SEAT_DISK_WARN_PCT`), from which a rebuild is not offered. */
const SEAT_DISK_WARN_PCT = 75;
