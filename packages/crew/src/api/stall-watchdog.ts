// Worker stall watchdog (crew#287 detection + crew#341 escalation): platform-native liveness
// for executing runs, and — armed by default since perf#4 — recovery when liveness is gone.
//
// A wedged worker emits nothing — no unitOutputDelta, no gate frames — and its run sits in
// `executing` until an operator notices by absence (run 8aa1cd42: a design unit burned 3+ hours
// with zero output before anyone looked). The daemon already observes every engine event on its
// single CoreEvent relay, so "time since the last event" is cheap to compute right here:
//
// - `ingest` stamps the run's last-observed-event time on EVERY frame carrying a `session`
//   (any CoreEvent counts, `unitOutputDelta` included) EXCEPT a heartbeat (`isHeartbeatFrame`):
//   a live but wedged seat heartbeats every 15 s and must still read as stalled (crew#1501) and RE-ARMS the alert for that run.
//   A `cliOutputDelta` (the raw copy of a seat's output) stamps it too, unless it is a reconnect line (crew#2057).
// - a periodic sweep lists the runs whose engine status is `executing` (`awaiting_human` is
//   quiet BY DESIGN and never counts) and, when a run has been silent past the threshold
//   (`workerStallMinutes` setting, default 15), broadcasts ONE synthetic frame on /ws —
//   `{ type: "workerStalled", session, ord?, quietForMs }` — and logs it at warn.
// - once per quiet period: after the frame fires, the run stays alerted until a NEW event for
//   it arrives; a second quiet period then emits a second frame.
// - host sleep advances quiet clocks by the wall/monotonic gap: sleep is not worker silence.
//
// THE ESCALATION LADDER (crew#341, armed by default since perf#4) — detection drives action:
//
//   notify (always)  →  act (default-ON, `workerStallEscalateMinutes`, 0 disarms)  →  fail loud
//
// - ON BY DEFAULT (perf#4). crew#341 shipped the ladder OFF, and run 616c8661 then burned the
//   full 2h turn ceiling (106 min of output silence) while the watchdog fired once and watched.
//   `reassignUnit` is safe on a merely-slow run — the superseded turn is not folded as a
//   failure, its late output drops on the attempt guard, queued injects survive — so acting at
//   `DEFAULT_WORKER_STALL_ESCALATE_MINUTES` (30 — ~55% headroom over the recon's slowest
//   legitimate first output of ~19.4 min, still ~4x faster than the 2h ceiling) of TOTAL
//   silence is strictly better than watching. An explicit `workerStallEscalateMinutes: 0`
//   restores detection-only.
// - When armed, a run still silent past the escalation threshold (never before the detection
//   threshold — the ladder notifies before it acts) gets ONE escalation per quiet period:
//   - action `reassign` (default): recycle the wedged cursor unit via the engine's
//     `reassignUnit` — the stale turn is superseded (not folded as a failure), the worker
//     session closed, the attempt bumped, the unit re-dispatched; queued operator injects
//     survive into the fresh turn. The re-dispatch is routed to a DIFFERENT seat from the
//     run's own pool when one is available (perf#4): a seat that just sat silent past the
//     escalation threshold is the last seat to hand the retry to. Seats already stall-reassigned away from
//     on this run are skipped too; a single-seat pool falls back to the in-place recycle.
//     NOTE the seat memory is WATCHDOG-LOCAL and per-run: a stalled seat is NOT an errored
//     seat. It is never written to the engine's `worker_failed_clis` (which the resume path
//     reads to permanently exclude seats) and never folded into the SeatHealthTracker — a
//     seat that stalled once under load stays fully eligible for other runs and for resume.
//   - action `notify`: the fail-loud rung — surface a `needsYou` frame + an audit entry and
//     leave the run alone.
// - THE SILENT-TURN RUNG (crew#972): a cursor seat that has streamed NO output at all since its
//   dispatch is acted on at `workerSilentTurnMinutes` (default 8) instead of 15/30 — notify and act
//   in one sweep, same action and budget, the frame flagged `silentTurn: true`. Rig run 115fabdb:
//   a codex review sat 30 min silent with ~1 s of seat CPU (waiting on its model), and pi then did
//   it in 2. Never for a tool unit or a worker that returned, never after a restart lost the count,
//   and never while the run's processes or seat containers are busy (the busy read re-arms first).
// - A per-run budget (`workerStallMaxEscalations`, default 2) caps AUTOMATIC reassigns: a
//   worker that wedges deterministically must reach a human, not loop through re-dispatches
//   forever. A spent budget answers further quiet periods with `outcome: "exhausted"`.
// - Every escalation is REPORTED on its own distinctly-named /ws frame —
//   `workerStallEscalated` (`workerStalled` is already two producers deep: the daemon's
//   synthetic detection frame AND the engine's PTY-path event) — and AUDITED via the crew
//   audit trail (`run.stall.escalated`), because an automated actor touching a run is a
//   privileged action exactly like an operator doing it.
// - EVERY frame this watchdog broadcasts — detections included — goes to the `onFrame` recorder
//   as well (wicked-studio#284). The daemon writes it to the audit trail and keeps it in
//   `api/stall-frame-index.ts`, which is what `GET /runs/:id/events` serves a reloaded page. This
//   class remembers nothing itself: a run leaving the executing listing, or this process exiting,
//   must not take the "needs you" history with it.
//
// The synthetic frames go straight to the /ws fan-out, never back through the engine relay, so
// they cannot stamp or re-arm the watchdog themselves. A SUCCESSFUL reassign, by contrast,
// makes the engine emit real events (workerSessionClosed, unitReassigned, unitDispatched, …),
// which restamp the clock and re-arm both stages — a re-wedged fresh turn walks the same ladder
// with the remaining budget.

import type { CoreEvent, WorkerStallEscalatedFrame, WorkerStalledFrame } from '../core/types.js';
import { shareLogin } from '../core/seat-login.js';
import { BUSY_UNKNOWN_PREFIX } from './run-liveness.js';
import {
  DEFAULT_WORKER_STALL_ESCALATE_ACTION,
  DEFAULT_WORKER_STALL_MAX_ESCALATIONS,
  DEFAULT_WORKER_STALL_MINUTES,
} from '../core/types.js';

// Published contract shapes (api-types 0.18.0 — previously daemon-local here). Re-exported so
// existing importers of this module keep compiling.
export type { WorkerStalledFrame, WorkerStallEscalatedFrame };

/**
 * A frame that proves the seat's process is alive but carries no output: the engine's liveness
 * `heartbeat` and the 15-second `toolActivity` `working` frame of a quiet seat (core#1207). It keeps
 * the run listed as live; it never resets the stall clock (crew#1501: a wedged seat that still
 * heartbeats read "working · last event just now" forever).
 */
export function isHeartbeatFrame(event: { type?: unknown; state?: unknown; kind?: unknown }): boolean {
  return (
    event.type === 'heartbeat' ||
    (event.type === 'toolActivity' && (event.state === 'working' || event.kind === 'working'))
  );
}

/**
 * A seat CLI's own "cannot reach my model" line, as RECORDED from each CLI with its model gateway
 * scaled away mid-turn (crew#2007; `tests/fixtures/reconnect-frames-2026-11-28.json`). Only
 * codex prints one: `Reconnecting... waiting for network (Connection failed: <why>)`, once a minute,
 * cut across `unitOutputDelta` frames at any point (`…(Connection failed: ` | `error sending
 * request)Reconnecting... ` | `waiting for network (…`). claude stays silent (heartbeats only); opencode
 * (after ~100 s) and pi (after ~30 s) print one error and exit, which fails the step: none of them loops on
 * text. A new CLI's wording is a new recorded fixture first, then one entry here.
 */
const RECONNECT_OPENERS: readonly string[] = ['Reconnecting... waiting for network (Connection failed: '];
/** Bound on the open (unclosed) reconnect text carried from one frame to the next. */
const RECONNECT_OPEN_MAX = 400;
/** The reason text an opener runs to: no newline, no bracket. */
const RECONNECT_REASON = /^[^\n()]*/;

/** What one `unitOutputDelta` is, read against the open reconnect text the run's previous delta left. */
export interface ReconnectRead {
  /** The text after the last complete line, still open at the frame's end (the next frame continues it); `undefined` when none. */
  open: string | undefined;
  /** The newest complete reconnect line in the text, or the open fragment when none completed. */
  line: string;
}

/**
 * crew#2007: is this delta's text NOTHING BUT a seat's reconnect message? `open` is the unclosed reconnect
 * text the same run's previous delta ended with (`undefined` when it ended clean or was output). The text
 * is read as `open + text`: whitespace, complete reconnect lines, and at most one unclosed line at the end.
 * Anything else in it, even one character, makes it output (`null`), so a real frame is never swallowed and
 * a mixed frame counts as work. An unclosed end only counts once its opener has reached `Reconnecting...`.
 *
 * With no open text (a restart mid-reconnect, or a lost frame), the frame may still start with the tail of a
 * line it never saw (`error sending request)`), but only when a reconnect opener follows it: the steady-state
 * frame resynchronises on its own, while a lone `done)` stays output.
 */
export function readReconnectNoise(text: string, open: string | undefined): ReconnectRead | null {
  const read = readReconnectText((open ?? '') + text);
  if (read !== null || open !== undefined) return read;
  const tail = /^[^\n()]*\)/.exec(text);
  if (tail === null) return null;
  const after = text.slice(tail[0].length);
  return after.trimStart().startsWith('Reconnecting...') ? readReconnectText(after) : null;
}

function readReconnectText(text: string): ReconnectRead | null {
  let rest = text;
  let line: string | undefined;
  for (;;) {
    const ws = /^\s+/.exec(rest);
    if (ws !== null) rest = rest.slice(ws[0].length);
    if (rest === '') break;
    const opener = RECONNECT_OPENERS.find((o) => rest.startsWith(o));
    if (opener !== undefined) {
      const reason = RECONNECT_REASON.exec(rest.slice(opener.length))?.[0] ?? '';
      const end = opener.length + reason.length;
      if (rest[end] === ')') {
        line = rest.slice(0, end + 1);
        rest = rest.slice(end + 1);
        continue;
      }
      if (end === rest.length && rest.length <= RECONNECT_OPEN_MAX) return { open: rest, line: line ?? rest };
      return null;
    }
    // An opener cut at the frame's end (`Reconnecting... `): open, once it reaches `Reconnecting...`.
    if (rest.startsWith('Reconnecting...') && RECONNECT_OPENERS.some((o) => o.startsWith(rest))) {
      return { open: rest, line: line ?? rest };
    }
    return null;
  }
  return line !== undefined ? { open: undefined, line } : null;
}

/** Default sweep cadence — frequent enough that `quietForMs` is at most ~30s stale. */
export const DEFAULT_SWEEP_INTERVAL_MS = 30_000;

/** Ignore small wall/monotonic clock differences when accounting for host sleep. */
export const SLEEP_SLACK_MS = 5_000;

/**
 * Bound on a single sweep's engine round-trip (`listExecuting()`, `reassign()`), comfortably
 * under the sweep cadence (crew#442): the re-entrancy guard's `finally` only releases once its
 * awaited call SETTLES, so an engine call that never settles — plausible while a run is
 * genuinely wedged, or during a governed-run council's capacity spike — used to pin the guard
 * forever, silently killing detection AND escalation for every run the daemon watches. A bounded
 * timeout guarantees the guard always releases, degrading a hang to one skipped/failed attempt.
 */
export const SWEEP_ENGINE_TIMEOUT_MS = 10_000;

/** Bound on the `error` excerpt an escalation frame / audit entry carries. */
const ESCALATION_ERROR_EXCERPT_CHARS = 300;

/** A run is sampled for process liveness once it has been quiet this long (crew#629). */
export const LIVENESS_SAMPLE_AFTER_MS = 60_000;

/**
 * Races `promise` against a timer so a hung engine call can never pin the sweep's re-entrancy
 * guard forever (crew#442). Rejects with a distinct, greppable message on timeout; the timer is
 * always cleared so a fast-settling promise leaves nothing armed.
 */
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timedOut]);
  } finally {
    clearTimeout(timer!);
  }
}

/** ` (reason)` for a benched seat's log mention, when the run listing carried the reason. */
function benchReason(run: ExecutingRun, cli: string): string {
  const reason = run.benched?.find((b) => b.cli === cli)?.reason;
  return reason !== undefined && reason !== '' ? ` (${reason})` : '';
}

/** The slice of a run the sweep needs; the server maps it from `sessionsDetail()`. */
export interface ExecutingRun {
  id: string;
  /** The run's CURSOR unit ord when the caller knows it — what `reassignUnit` must name. */
  ord?: number;
  /** The cursor unit's assigned seat — the seat a reassign moves AWAY from. Absent = unknown
   *  (a reassign then lets the engine's council pick). */
  cli?: string;
  /** A gate review requires this exact CLI. */
  selectedReviewer?: string;
  /** The run's own seat pool (`session.clis`), in roster order — the failover candidates a
   *  reassign may route to (perf#4). Absent/empty = no pool known: reassign in place. */
  seats?: string[];
  /** Seats a failover must NOT land on, so evaluator ≠ creator holds across a stall reassign
   *  (DES-L3 PR-3E; crew#638, crew#583): an EVALUATOR cursor avoids the seats that built the
   *  work it reviews, a CREATOR cursor avoids the run's evaluator seats, and a unit the engine
   *  routed `evaluator_distinct` avoids the seat it was routed away from. Absent/empty = no
   *  constraint (a free-text unit carries no role). */
  avoid?: string[];
  /** Seats THIS RUN benched (`session.benched_seats`, crew#833): a seat the engine already failed
   *  over away from — quota exhausted, signed out, dead — is never a failover target in the same
   *  run, whatever the evaluator ≠ creator read says. With the reason, so the needs-you frame's log
   *  can say why. Absent/empty = nothing benched (or an older engine). */
  benched?: Array<{ cli: string; reason: string }>;
  /** What runs the cursor unit (crew #580 / #581): a `tool` unit is the engine's own command —
   *  there is no seat to fail over to, so the escalation stage NOTIFIES instead of reassigning.
   *  Absent = unknown (older engine views): today's ladder. */
  executor?: 'tool' | 'agent';
  /** True when the chat's current answering seat uses managed local inference. */
  managedLocalTurn?: boolean;
}

/**
 * The escalation stage's per-sweep configuration (crew#341), resolved live so a PUT /settings
 * change applies without a restart. `minutes` absent/0/invalid = escalation OFF (the default).
 */
export interface StallEscalationConfig {
  /** Quiet minutes before the watchdog ACTS. Clamped to at least the detection threshold. */
  minutes?: number | undefined;
  /** What an armed escalation does (default `reassign`). */
  action?: 'reassign' | 'notify' | undefined;
  /** Automatic reassigns per run before fail-loud (default 2; clamped to ≥ 1). */
  maxPerRun?: number | undefined;
  /**
   * The SILENT-TURN rung (crew#972): quiet minutes after which an armed watchdog acts early on a
   * cursor unit whose seat has streamed NO output since its dispatch. Absent/0/invalid = off (the
   * daemon wires the `workerSilentTurnMinutes` setting, default 8). Never applies to a tool unit, to
   * a worker that returned, or while the run's processes or seat containers are busy.
   */
  silentTurnMinutes?: number | undefined;
}

export interface StallWatchdogDeps {
  /** Runs whose engine status is `executing`, right now. Read per sweep, never cached. */
  listExecuting: () => Promise<ExecutingRun[]>;
  /** The /ws fan-out for the synthetic frames (`events/bus.ts` `broadcast` in the daemon). */
  broadcast: (frame: WorkerStalledFrame | WorkerStallEscalatedFrame) => void;
  /** Threshold resolver, minutes — read per sweep so a PUT /settings change applies live. */
  stallMinutes?: () => number | Promise<number | undefined> | undefined;
  /**
   * The escalation stage (crew#341). Absent = the watchdog is detection-only (crew#287),
   * regardless of settings — a server that does not wire recovery cannot perform it.
   */
  escalation?: {
    /** Resolved per sweep; `minutes` absent/0/invalid keeps escalation OFF. */
    config: () => StallEscalationConfig | undefined | Promise<StallEscalationConfig | undefined>;
    /**
     * Recycle the wedged cursor unit (the daemon wires `adapter.reassignUnit`). `cli` names
     * the seat to re-dispatch to — the watchdog passes its failover TARGET (a different seat
     * from the run's pool when one exists, else the current seat recycled in place); absent =
     * the engine re-runs the council.
     */
    reassign: (runId: string, ord: number, cli?: string) => Promise<void>;
  };
  /**
   * Every frame this watchdog broadcasts, handed over for RECORDING (wicked-studio#284): the daemon
   * writes one audit line per frame (`run.stall.detected` / `run.stall.escalated`) and fills the
   * index `GET /runs/:id/events` reads. Absent = frames are live-only (`/ws`), the pre-#284
   * behaviour — a directly-driven watchdog in a test records nothing.
   */
  onFrame?: (frame: WorkerStalledFrame | WorkerStallEscalatedFrame) => void;
  /**
   * Called when a relayed `unitOutputCaptured` carries `stepStatus: "timed_out"` — the ENGINE's
   * own turn ceiling fired (the run is terminating; the last-resort backstop the silence ladder
   * exists to preempt). The server wires an audit entry + warn log so the timeout is
   * operator-visible as WHAT IT IS rather than as an anonymous cancel. Versioned safely: an
   * older engine never sends the value, so this never fires — and `"cancelled"` (ambiguous on
   * old engines: operator OR timeout) deliberately triggers NOTHING, because acting on an
   * operator's cancel is the failure mode this whole seam exists to prevent.
   */
  onTurnTimeout?: (info: { session: string; ord?: number; attempt?: number }) => void;
  /**
   * Process liveness (crew#629): for the given quiet runs, the ones whose own processes (the
   * worker, a test runner or build it started, the checks floor) burned CPU since the last sweep,
   * mapped to a short description of the busiest process. A busy run is not silent: its clock
   * re-arms exactly as an event would. The daemon wires `RunLivenessSampler`; absent = the
   * frame-only clock.
   */
  busy?: (runIds: string[]) => Promise<ReadonlyMap<string, string>>;
  /** Clock (tests stub it). */
  now?: () => number;
  /** Sleep-excluding clock. Defaults to performance.now only when `now` is not stubbed. */
  monoNow?: () => number;
  /** Wired to the daemon's warn logger — a stall is an operator-attention signal. */
  log?: (m: string) => void;
}

/**
 * What this watchdog has emitted for one run's current quiet period. Detection and action are
 * deliberately separate latches: a notification at 15 minutes must not make the 30-minute
 * escalation look as though it has already happened (crew#442).
 */
interface QuietPeriodState {
  detectionEmitted: boolean;
  escalationTriggered: boolean;
}

export class WorkerStallWatchdog {
  /** run id → epoch ms of the last engine event observed for it (or the seed, see sweep). */
  private readonly lastEventAt = new Map<string, number>();
  /** DES-SYSTEM-VIEW: the newest EVIDENCE of life per run — a relay frame, or a busy child process.
   *  Kept apart from `lastEventAt`, which a first observation also seeds with "now" (a clock start,
   *  not evidence), so the system snapshot never reads a seeded clock as a sign of work. */
  private readonly evidenceAt = new Map<string, { at: number; source: 'relay' | 'process' }>();
  /** run id → last unit ord any of its events named. */
  private readonly lastOrd = new Map<string, number>();
  /** Latest dispatched attempt by run and unit. Superseded workers can still drain their output. */
  private readonly dispatchedAttempts = new Map<string, Map<number, number>>();
  /** Per-run notification/action latches for the CURRENT quiet period (cleared by any event). */
  private readonly quietPeriods = new Map<string, QuietPeriodState>();
  /** run id → automatic reassigns consumed (the crew#341 budget). Pruned with the run. */
  private readonly escalationCount = new Map<string, number>();
  /**
   * run id → seats already stall-reassigned AWAY from on this run, so consecutive escalations
   * rotate through the pool instead of bouncing back to a seat that already wedged (perf#4).
   * WATCHDOG-LOCAL BY DESIGN: a stalled seat is not an errored seat — this memory must never
   * reach the engine's `worker_failed_clis` (resume-path exclusion) or the SeatHealthTracker.
   * Pruned with the run, like the budget.
   */
  private readonly stalledSeats = new Map<string, Set<string>>();
  /**
   * Run id → the unit whose executor returned and whose result is still under review or in the
   * gate fold. Cleared by the next dispatch. Notify rather than running the executor again.
   */
  private readonly evaluating = new Map<string, number>();
  /** run id → `unitOutputDelta` frames since the last dispatch: ≤ 1 is a startup banner, no work
   *  (crew#638), which is how an exhausted budget names a seat that produced nothing. */
  private readonly outputSinceDispatch = new Map<string, number>();
  /** Runs whose current attempt reported model usage, even if the seat has emitted no prose. */
  private readonly modelProgress = new Set<string>();
  /** crew#2007: run id → the unclosed reconnect text its last delta ended with (the next delta continues it). */
  private readonly reconnectOpen = new Map<string, string>();
  /** crew#2057: the same for the run's `cliOutputDelta` copies, which arrive cut where the seat's writes were. */
  private readonly rawOpen = new Map<string, string>();
  /** crew#2007: run id → since when its seat has printed only reconnect lines, and the newest one. Cleared by
   *  any other frame (heartbeats aside) and when the run leaves `executing`. */
  private readonly reconnectingRuns = new Map<string, { since: number; line: string }>();
  private readonly now: () => number;
  private readonly monoNow: (() => number) | undefined;
  private previousSweepClocks: { wall: number; mono: number } | undefined;
  private readonly log: (m: string) => void;
  private handle: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(private readonly deps: StallWatchdogDeps) {
    this.now = deps.now ?? Date.now;
    this.monoNow = deps.monoNow ?? (deps.now === undefined ? () => performance.now() : undefined);
    this.log = deps.log ?? ((): void => undefined);
  }

  /** Fold one relay frame: any event for a run is proof of life — stamp its clock and RE-ARM.
   *  studio#1522: `relayAt` is the relay time the daemon stamped on the frame it sends to `/ws` (its `relayAt`),
   *  so this run's evidence and the browser's frame carry one server instant. Absent, the watchdog reads its own clock. */
  ingest(event: CoreEvent, relayAt?: number): void {
    const session =
      typeof event.session === 'string' && event.session.length > 0 ? event.session : undefined;
    if (session === undefined) return;
    // A heartbeat is not output: it never stamps the clock, never re-arms a quiet period.
    if (isHeartbeatFrame(event as { type?: unknown; state?: unknown; kind?: unknown })) return;
    const { attempt } = event as { attempt?: unknown };
    if (typeof event.ord === 'number' && typeof attempt === 'number' && Number.isInteger(attempt)) {
      const attempts = this.dispatchedAttempts.get(session);
      const current = attempts?.get(event.ord);
      if (current !== undefined && attempt < current) return;
      if (event.type === 'unitDispatched' || event.type === 'unitReassigned') {
        if (attempts === undefined) {
          this.dispatchedAttempts.set(session, new Map([[event.ord, attempt]]));
        } else {
          attempts.set(event.ord, attempt);
        }
      }
    }
    // crew#2057: a `cliOutputDelta` is the raw copy of a seat's output, sent as it comes in. Core sends each chunk again
    // as a `unitOutputDelta` after its per-unit throttle, which has no timer (core src/output_throttle.rs:90-99): a
    // chunk that comes under 500 ms after the last release waits for a later chunk or the fold, however long that is.
    // So the copy is read with the same classifier, on its own open text: a reconnect line does nothing (a copy of one
    // used to stamp the clock and clear the reading, so a seat with no gateway read Working), and real output stamps
    // the clock and ends the reading, so a seat back from a reconnect reads live while its first words are held. The
    // copy never counts as output and never sets the reading: those come from the delta.
    if (event.type === 'cliOutputDelta') {
      const chunk = (event as { chunk?: unknown }).chunk;
      const noise = typeof chunk === 'string' ? readReconnectNoise(chunk, this.rawOpen.get(session)) : null;
      if (noise !== null) {
        if (noise.open !== undefined) this.rawOpen.set(session, noise.open);
        else this.rawOpen.delete(session);
        return;
      }
      this.rawOpen.delete(session);
    }
    // crew#2007: nor is a seat's reconnect line ("cannot reach my model"): no stamp, no re-arm, no output count.
    if (event.type === 'unitOutputDelta') {
      const text = (event as { text?: unknown }).text;
      const noise = typeof text === 'string' ? readReconnectNoise(text, this.reconnectOpen.get(session)) : null;
      if (noise !== null) {
        if (noise.open !== undefined) this.reconnectOpen.set(session, noise.open);
        else this.reconnectOpen.delete(session);
        const since = this.reconnectingRuns.get(session)?.since ?? relayAt ?? this.now();
        this.reconnectingRuns.set(session, { since, line: noise.line });
        return;
      }
    }
    this.reconnectOpen.delete(session);
    this.reconnectingRuns.delete(session);
    const at = relayAt ?? this.now();
    this.lastEventAt.set(session, at);
    this.evidenceAt.set(session, { at, source: 'relay' });
    if (typeof event.ord === 'number') this.lastOrd.set(session, event.ord);
    this.quietPeriods.delete(session);
    if (event.type === 'unitDispatched' || event.type === 'unitReassigned') {
      this.evaluating.delete(session);
      this.outputSinceDispatch.set(session, 0);
      this.modelProgress.delete(session);
    } else if (event.type === 'unitOutputDelta') {
      this.outputSinceDispatch.set(session, (this.outputSinceDispatch.get(session) ?? 0) + 1);
    } else if (event.type === 'usageProgress') {
      this.modelProgress.add(session);
    } else if (
      (event.type === 'unitReviewStarted' || event.type === 'unitOutputCaptured' || event.type === 'acpTurnSettled') &&
      typeof event.ord === 'number'
    ) {
      // QE runs its isolated reviewer before folding the executor's output, so the engine
      // explicitly marks that transition. ACP can also settle an executor before the fold.
      this.evaluating.set(session, event.ord);
    }
    // The engine's own turn ceiling fired (perf#4: `stepStatus: "timed_out"` — a NEW value; the
    // old shared "cancelled" spelling deliberately triggers nothing, because on an old engine it
    // is indistinguishable from an operator's Ctrl-C). Surface it as what it is: the last-resort
    // backstop this ladder exists to preempt.
    if (
      event.type === 'unitOutputCaptured' &&
      (event as { stepStatus?: unknown }).stepStatus === 'timed_out'
    ) {
      const ord = typeof event.ord === 'number' ? event.ord : undefined;
      const attempt = typeof event.attempt === 'number' ? event.attempt : undefined;
      this.log(
        `[stall-watchdog] run ${session}${ord !== undefined ? ` (unit ${ord})` : ''} hit the ` +
          `engine's turn ceiling (stepStatus timed_out) — this was the platform's own timeout, ` +
          `NOT an operator cancel; the run is terminating`,
      );
      try {
        this.deps.onTurnTimeout?.({
          session,
          ...(ord !== undefined ? { ord } : {}),
          ...(attempt !== undefined ? { attempt } : {}),
        });
      } catch (err) {
        this.log(`[stall-watchdog] turn-timeout sink failed: ${String(err)}`);
      }
    }
  }

  /** The newest evidence of life this process saw for `runId` (a relay frame or a busy child), or
   *  `undefined` when it saw none — never the seeded clock of a first observation. */
  evidence(runId: string): { at: number; source: 'relay' | 'process' } | undefined {
    return this.evidenceAt.get(runId);
  }

  /** wicked-crew#2293: the run's worker returned and its gate evaluation (the checks floor, the validator, the judge) is in
   *  flight: the step in flight is the engine's check, not a seat's turn. Cleared when the next unit is dispatched. */
  isEvaluating(runId: string): boolean {
    return this.evaluating.has(runId);
  }

  /** crew#2007: since when the run's seat has printed nothing but reconnect lines, and the newest line (CLI
   *  text, unescaped); `undefined` when it is not reconnecting. */
  reconnecting(runId: string): { since: number; line: string } | undefined {
    return this.reconnectingRuns.get(runId);
  }

  /** When this process started the run's quiet clock without any output seen (first sweep after a
   *  restart), or the last output time; `undefined` before the first sweep observed the run. A
   *  fallback for a run with no evidence: the log file's mtime cannot stand in, heartbeats write it. */
  clockStart(runId: string): number | undefined {
    return this.lastEventAt.get(runId);
  }

  /** One detection pass. Public so tests drive it directly; the armed interval calls it too. */
  async sweep(): Promise<void> {
    // Account for sleep before any await or the in-flight guard: even a short DarkWake or a
    // skipped/failed listing must move the quiet clocks. Save the pair synchronously so an
    // overlapping sweep cannot apply the same gap twice. Evidence timestamps stay factual.
    if (this.monoNow !== undefined) {
      const wallNow = this.now();
      const monoNow = this.monoNow();
      const previous = this.previousSweepClocks;
      this.previousSweepClocks = { wall: wallNow, mono: monoNow };
      if (previous !== undefined) {
        const wallElapsed = wallNow - previous.wall;
        const monoElapsed = monoNow - previous.mono;
        const slept = wallElapsed - monoElapsed;
        if (slept > SLEEP_SLACK_MS) {
          for (const [id, last] of this.lastEventAt) {
            this.lastEventAt.set(id, Math.min(wallNow, last + slept));
          }
          this.log(
            `[stall-watchdog] the host slept ~${Math.round(slept / 60_000)} min ` +
              `(wall clock moved ${(wallElapsed / 60_000).toFixed(1)} min, the monotonic clock ${(monoElapsed / 1_000).toFixed(0)} s): ` +
              'quiet clocks moved forward; sleep is not worker silence',
          );
        }
      }
    }
    if (this.sweeping) {
      // Loud, not silent (crew#442): with the timeout below, this should be rare and
      // self-resolving — but a stuck sweep with no signal at all is exactly what let the
      // original deadlock run for 58 minutes unnoticed.
      this.log(
        '[stall-watchdog] sweep SKIPPED — a previous sweep is still in flight (a slow or hung engine call?)',
      );
      return;
    }
    this.sweeping = true;
    try {
      let executing: ExecutingRun[];
      try {
        executing = await withTimeout(
          this.deps.listExecuting(),
          SWEEP_ENGINE_TIMEOUT_MS,
          'listExecuting()',
        );
      } catch (err) {
        this.log(`[stall-watchdog] run listing failed, skipping sweep: ${String(err)}`);
        return;
      }
      const ids = new Set(executing.map((r) => r.id));
      // Prune state for runs no longer executing (completed / cancelled / awaiting_human):
      // their silence is not a stall, and a later return to executing starts a fresh clock —
      // and a fresh escalation budget (the run left the wedge; a NEW wedge is a new fact).
      for (const key of [...this.lastEventAt.keys()]) {
        if (!ids.has(key)) {
          this.lastEventAt.delete(key);
          this.evidenceAt.delete(key);
          this.lastOrd.delete(key);
          this.dispatchedAttempts.delete(key);
          this.quietPeriods.delete(key);
          this.escalationCount.delete(key);
          this.stalledSeats.delete(key);
          this.evaluating.delete(key);
          this.outputSinceDispatch.delete(key);
          this.modelProgress.delete(key);
        }
      }
      // A noise-only run (a restart mid-reconnect) has no clock entry yet: prune its reconnect state on its own keys.
      for (const key of [...this.reconnectOpen.keys(), ...this.rawOpen.keys(), ...this.reconnectingRuns.keys()]) {
        if (!ids.has(key)) {
          this.reconnectOpen.delete(key);
          this.rawOpen.delete(key);
          this.reconnectingRuns.delete(key);
        }
      }
      const thresholdMs = await this.thresholdMs();
      const escalation = await this.escalationArmed(thresholdMs);
      const { busy, ok: busyRead } = await this.busyRuns(executing, escalation?.silentTurnMs ?? 0);
      const now = this.now();
      for (const run of executing) {
        const last = this.lastEventAt.get(run.id);
        if (last === undefined) {
          // First observation with no event on record — e.g. the run was already executing
          // (and possibly already wedged) before this daemon booted. Silence before the relay
          // existed is unknowable, so the quiet clock starts HERE; the threshold still trips
          // one full quiet period later, which is exactly the restart-survival the issue asks.
          this.lastEventAt.set(run.id, now);
          continue;
        }
        const read = busy.get(run.id);
        // crew#972: an UNKNOWN reading (the seat containers could not be read) is no proof of life.
        const unknown = read !== undefined && read.startsWith(BUSY_UNKNOWN_PREFIX);
        const reading = unknown ? undefined : read;
        if (reading !== undefined) {
          // crew#629: the run's own processes are working (a test runner, a build, the floor).
          // A running child is not a stall: re-arm the clock as an event would.
          if (now - last >= thresholdMs) {
            this.log(
              `[stall-watchdog] run ${run.id} quiet on the relay for ${((now - last) / 60_000).toFixed(1)} min ` +
                `but busy (${reading}) — not a stall`,
            );
          }
          this.lastEventAt.set(run.id, now);
          this.evidenceAt.set(run.id, { at: now, source: 'process' });
          this.quietPeriods.delete(run.id);
          continue;
        }
        const quietForMs = now - last;
        // crew#972 — the SILENT-TURN rung: a seat that has streamed nothing at all since its
        // dispatch is acted on at `silentTurnMs` instead of the 15/30 ladder (rig run 115fabdb: a
        // codex review sat 30 min with ~1 s of seat CPU; pi did it in 2). The busy read above has
        // already re-armed a run whose processes or seat containers are working.
        // Only a rung SHORTER than the ladder's own act threshold is a silent-turn rung (xreview).
        const silent =
          escalation !== undefined &&
          escalation.silentTurnMs > 0 &&
          escalation.silentTurnMs < escalation.thresholdMs &&
          busyRead &&
          !unknown &&
          this.silentTurn(run);
        const detectMs = silent ? Math.min(thresholdMs, escalation.silentTurnMs) : thresholdMs;
        const actMs =
          escalation === undefined
            ? undefined
            : silent
              ? Math.min(escalation.thresholdMs, escalation.silentTurnMs)
              : escalation.thresholdMs;
        // ── stage 1: detect + notify (crew#287, always on) ──────────────────────────────
        const period = this.quietPeriods.get(run.id);
        if (quietForMs >= detectMs && !period?.detectionEmitted) {
          this.quietPeriod(run.id).detectionEmitted = true;
          const ord = this.lastOrd.get(run.id) ?? run.ord;
          const detected: WorkerStalledFrame = {
            type: 'workerStalled',
            session: run.id,
            ...(ord !== undefined ? { ord } : {}),
            quietForMs,
          };
          this.emit(detected);
          this.log(
            `[stall-watchdog] run ${run.id}${ord !== undefined ? ` (unit ${ord})` : ''} silent for ` +
              `${(quietForMs / 60_000).toFixed(1)} min — workerStalled frame broadcast` +
              (escalation === undefined || actMs === undefined
                ? ` (detection only: the run was NOT touched; the operator decides)`
                : ` (escalation armed at ${(actMs / 60_000).toFixed(1)} min${silent ? ': the seat has streamed no output since its dispatch' : ''})`),
          );
        }
        // ── stage 2: act (crew#341, default-ON since perf#4) — never before stage 1 ─────
        if (
          escalation !== undefined &&
          actMs !== undefined &&
          quietForMs >= actMs &&
          !this.quietPeriods.get(run.id)?.escalationTriggered
        ) {
          this.quietPeriod(run.id).escalationTriggered = true;
          // The frame says `silentTurn` only when this rung, not the ladder, is what acted.
          await this.escalate(run, quietForMs, escalation, silent && quietForMs < escalation.thresholdMs);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  /** Arm the periodic sweep. Unref'd — the daemon's server lifecycle owns shutdown. */
  start(intervalMs = DEFAULT_SWEEP_INTERVAL_MS): void {
    if (this.handle !== null) return;
    this.handle = setInterval(() => {
      this.sweep().catch((err: unknown) => {
        this.log(`[stall-watchdog] sweep failed: ${String(err)}`);
      });
    }, intervalMs);
    this.handle.unref?.();
  }

  stop(): void {
    if (this.handle !== null) clearInterval(this.handle);
    this.handle = null;
  }

  /**
   * The runs quiet for at least a minute whose processes are busy (crew#629). Sampled every sweep
   * while any run is quiet, so the CPU comparison spans one sweep interval. A failing or slow
   * probe reads as "no run busy": the frame-only clock, never a false proof of life.
   */
  private async busyRuns(
    executing: ExecutingRun[],
    silentTurnMs: number,
  ): Promise<{ busy: ReadonlyMap<string, string>; ok: boolean }> {
    const empty = new Map<string, string>();
    // No liveness read wired: the frame-only clock, and the silent-turn rung has no busy proof
    // either way — it may act (a directly-driven watchdog in a test).
    if (this.deps.busy === undefined) return { busy: empty, ok: true };
    const now = this.now();
    // crew#972: the busy read compares CPU against the previous sample, so a run is sampled from
    // half its silent-turn threshold at the latest — the sweep that reaches the threshold has a
    // baseline (and a process seen for the first time reads as an unknown, never as idle).
    const sampleAfter =
      silentTurnMs > 0 ? Math.min(LIVENESS_SAMPLE_AFTER_MS, silentTurnMs / 2) : LIVENESS_SAMPLE_AFTER_MS;
    const quiet = executing
      .map((r) => r.id)
      .filter((id) => {
        const last = this.lastEventAt.get(id);
        return last !== undefined && now - last >= sampleAfter;
      });
    if (quiet.length === 0) return { busy: empty, ok: true };
    try {
      return {
        busy: await withTimeout(this.deps.busy(quiet), SWEEP_ENGINE_TIMEOUT_MS, 'process liveness'),
        ok: true,
      };
    } catch (err) {
      // A failed read is no proof of life for the ladder, and no proof of silence for the
      // silent-turn rung (crew#972): `ok: false` keeps that rung from acting this sweep.
      this.log(`[stall-watchdog] process liveness read failed: ${String(err)}`);
      return { busy: empty, ok: false };
    }
  }

  /** Threshold in ms — an unset/invalid setting falls back to the 15-minute default. */
  private async thresholdMs(): Promise<number> {
    let minutes: number | undefined;
    try {
      minutes = await this.deps.stallMinutes?.();
    } catch (err) {
      this.log(`[stall-watchdog] threshold read failed, using default: ${String(err)}`);
      minutes = undefined;
    }
    const m =
      typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0
        ? minutes
        : DEFAULT_WORKER_STALL_MINUTES;
    return m * 60_000;
  }

  /**
   * Resolve the escalation stage for THIS sweep, or `undefined` while it is off. Fail-safe on
   * a throwing config read: acting on a run is exactly the wrong response to uncertainty, so a
   * failed read logs and keeps this sweep detection-only.
   */
  private async escalationArmed(detectMs: number): Promise<
    | {
        thresholdMs: number;
        action: 'reassign' | 'notify';
        maxPerRun: number;
        /** crew#972: the silent-turn rung, ms; 0 = off. */
        silentTurnMs: number;
      }
    | undefined
  > {
    if (this.deps.escalation === undefined) return undefined;
    let cfg: StallEscalationConfig | undefined;
    try {
      cfg = await this.deps.escalation.config();
    } catch (err) {
      this.log(
        `[stall-watchdog] escalation config read failed, staying detection-only this sweep: ${String(err)}`,
      );
      return undefined;
    }
    const minutes = cfg?.minutes;
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) {
      return undefined; // OFF — the crew#341 default
    }
    const action = cfg?.action === 'notify' ? 'notify' : DEFAULT_WORKER_STALL_ESCALATE_ACTION;
    const rawMax = cfg?.maxPerRun;
    // Same 1..10 envelope the settings route enforces — the createServer override seam must
    // not admit a budget large enough to hammer reassignUnit on a deterministically wedging run.
    const maxPerRun =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && Math.floor(rawMax) >= 1
        ? Math.min(Math.floor(rawMax), 10)
        : DEFAULT_WORKER_STALL_MAX_ESCALATIONS;
    const rawSilent = cfg?.silentTurnMinutes;
    const silentTurnMs =
      typeof rawSilent === 'number' && Number.isFinite(rawSilent) && rawSilent > 0
        ? Math.min(rawSilent, 1440) * 60_000
        : 0;
    // The ladder notifies before it acts: an escalation threshold set below the detection
    // threshold acts AT the detection threshold, never before it. (The silent-turn rung notifies
    // and acts in the same sweep, the detection frame first.)
    return { thresholdMs: Math.max(minutes * 60_000, detectMs), action, maxPerRun, silentTurnMs };
  }

  /**
   * (crew#972) Whether `run`'s cursor seat has shown no model progress or output since its dispatch: an agent unit
   * (never a tool command), dispatched while this process watched (a count of 0 — unknown after a
   * restart reads as not silent), whose worker has not returned (no gate evaluation in flight).
   */
  private silentTurn(run: ExecutingRun): boolean {
    // Queueing and the first local inference can legitimately outlast the early silent-turn rung.
    if (run.executor === 'tool' || run.managedLocalTurn) return false;
    if (this.evaluating.has(run.id) || this.modelProgress.has(run.id)) return false;
    return this.outputSinceDispatch.get(run.id) === 0;
  }

  /** Perform one escalation for `run`, emit its `workerStallEscalated` frame, audit, log. */
  private async escalate(
    run: ExecutingRun,
    quietForMs: number,
    escalation: { action: 'reassign' | 'notify'; maxPerRun: number },
    silent = false,
  ): Promise<void> {
    // Prefer the cursor ord read from the engine THIS sweep (`run.ord`) over the last event's
    // ord: `reassignUnit` validates against the live cursor, and events can predate a rework.
    const ord = run.ord ?? this.lastOrd.get(run.id);
    const base = {
      type: 'workerStallEscalated' as const,
      session: run.id,
      ...(ord !== undefined ? { ord } : {}),
      quietForMs,
      ...(silent ? { silentTurn: true as const } : {}),
    };
    let frame: WorkerStallEscalatedFrame;
    if (run.executor === 'tool') {
      // crew #580 / #581 (F-BM-004 / F-BM-010): the cursor is a TOOL unit — the engine's own
      // command (a deliver script, an index) — and there is no seat to fail over to. A reassign
      // would spawn a second copy of the same command into the same worktree (run 6: three
      // deliver scripts raced on one branch); the engine now kills the running child on a
      // supersede, so an automatic reassign would only be a kill-and-retry loop burning the
      // budget. Surface it for a human instead; no budget consumed, `stalledSeats` untouched.
      frame = { ...base, action: 'notify', outcome: 'ok', needsYou: true, reason: 'tool_unit' };
      this.deps.log?.(
        `stall watchdog: run ${run.id} unit ${ord ?? '?'} is a tool command running for ` +
          `${Math.round(quietForMs / 60_000)} min — no seat to fail over to; Cancel run stops it, ` +
          `POST /runs/${run.id}/reassign re-runs it`,
      );
    } else if (ord !== undefined && this.evaluating.get(run.id) === ord) {
      // crew#581: the worker returned and its gate evaluation (floor, validator, judge) is in
      // flight. A reassign would start a second creator over finished work in the same worktree.
      frame = { ...base, action: 'notify', outcome: 'ok', needsYou: true, reason: 'evaluating' };
    } else if (run.selectedReviewer !== undefined) {
      frame = {
        ...base, action: 'notify', outcome: 'ok', needsYou: true, reason: 'selected_reviewer',
        previousCli: run.selectedReviewer,
      };
    } else if (escalation.action === 'notify') {
      // The fail-loud rung: surface for a human, touch nothing. No budget — notifying is free.
      frame = { ...base, action: 'notify', outcome: 'ok', needsYou: true };
    } else {
      const used = this.escalationCount.get(run.id) ?? 0;
      const pick = this.pickFailoverSeat(run);
      if (used >= escalation.maxPerRun) {
        // crew#638: the automatic attempts produced nothing past a startup banner — say so, so the
        // human reads "the seat produced no output", not a generic stall.
        const noOutput = used > 0 && (this.outputSinceDispatch.get(run.id) ?? 0) <= 1;
        frame = {
          ...base,
          action: 'reassign',
          outcome: 'exhausted',
          needsYou: true,
          escalations: used,
          ...(noOutput ? { reason: 'no_output' as const } : {}),
        };
      } else if (ord === undefined) {
        // Cannot name the cursor unit — the engine would reject any ord we invent. Loud, no
        // budget consumed: nothing was attempted.
        frame = {
          ...base,
          action: 'reassign',
          outcome: 'failed',
          needsYou: true,
          escalations: used,
          error: 'cursor unit unknown: the run listing carried no ord for this run',
        };
      } else if (pick.target === undefined && (pick.avoided.length > 0 || pick.benched.length > 0)) {
        // crew#638 / crew#583: every other seat is one evaluator ≠ creator forbids — moving the unit
        // there would let one seat create and evaluate the same work. crew#833: or one this run
        // already BENCHED (quota exhausted, signed out) — dispatching there is a 13-second death on
        // the same error that benched it. Either way a human decides; the frame names both lists.
        frame = {
          ...base,
          action: 'notify',
          outcome: 'ok',
          needsYou: true,
          reason: pick.benched.length > 0 ? 'no_eligible_seat' : 'evaluator_distinct',
          ...(pick.avoided.length > 0 ? { avoided: pick.avoided } : {}),
          ...(pick.benched.length > 0 ? { benched: pick.benched } : {}),
          ...(run.cli !== undefined ? { previousCli: run.cli } : {}),
        };
      } else {
        // Budget is consumed by the ATTEMPT, success or not — a rejecting engine call must not
        // be retried indefinitely on the platform's own initiative.
        this.escalationCount.set(run.id, used + 1);
        // Route the re-dispatch to a DIFFERENT seat when the run's pool offers one (perf#4):
        // the current seat just sat silent past the escalation threshold, and seats this run
        // already stall-reassigned away from are skipped too. No distinct candidate (single-seat
        // pool, or the pool is exhausted) falls back to the in-place recycle — still safe, the
        // engine supersedes the stale turn either way. `run.cli` unknown keeps today's shape:
        // pass nothing and let the engine's council pick.
        const target = pick.target;
        if (run.cli !== undefined) {
          // Remember the stalled seat — watchdog-local, per-run; NEVER an error record (a
          // stalled seat must not be conflated with an errored one for resume exclusion).
          let stalled = this.stalledSeats.get(run.id);
          if (stalled === undefined) {
            stalled = new Set<string>();
            this.stalledSeats.set(run.id, stalled);
          }
          stalled.add(run.cli);
        }
        const seat = target ?? run.cli;
        try {
          const reassign = this.deps.escalation?.reassign(run.id, ord, seat);
          if (reassign !== undefined) {
            await withTimeout(reassign, SWEEP_ENGINE_TIMEOUT_MS, `reassignUnit(${run.id}, ord ${ord})`);
          }
          frame = {
            ...base,
            action: 'reassign',
            outcome: 'ok',
            needsYou: false,
            escalations: used + 1,
            ...(seat !== undefined ? { cli: seat } : {}),
            ...(run.cli !== undefined ? { previousCli: run.cli } : {}),
            ...(pick.avoided.length > 0 ? { avoided: pick.avoided } : {}),
            ...(pick.benched.length > 0 ? { benched: pick.benched } : {}),
          };
        } catch (err) {
          frame = {
            ...base,
            action: 'reassign',
            outcome: 'failed',
            needsYou: true,
            escalations: used + 1,
            error: String(err instanceof Error ? err.message : err).slice(
              0,
              ESCALATION_ERROR_EXCERPT_CHARS,
            ),
          };
        }
      }
    }
    this.emit(frame);
    const where = `run ${run.id}${ord !== undefined ? ` (unit ${ord})` : ''}`;
    const quiet =
      `${(quietForMs / 60_000).toFixed(1)} min silent` +
      (silent ? ' (no output from the seat since its dispatch: the silent-turn rung)' : '');
    if (frame.action === 'notify') {
      const why =
        frame.reason === 'evaluator_distinct'
          ? ` (every other seat is one evaluator ≠ creator forbids: ${(frame.avoided ?? []).join(', ')})`
          : frame.reason === 'no_eligible_seat'
            ? ` (no eligible seat: ${[
                ...(frame.benched ?? []).map((s) => `${s} benched by this run${benchReason(run, s)}`),
                ...(frame.avoided ?? []).map((s) => `${s} forbidden by evaluator ≠ creator`),
              ].join('; ')})`
          : frame.reason === 'evaluating'
            ? ' (the worker returned; its gate evaluation is in flight)'
            : frame.reason === 'selected_reviewer'
              ? ` (this gate requires the selected reviewer ${run.selectedReviewer})`
            : '';
      this.log(
        `[stall-watchdog] ESCALATED ${where}: ${quiet} — action notify (fail-loud)${why}: ` +
          `needs-you frame broadcast, the run was NOT touched`,
      );
    } else if (frame.outcome === 'ok') {
      const routing =
        frame.cli !== undefined && frame.previousCli !== undefined && frame.cli !== frame.previousCli
          ? `failed over ${frame.previousCli} → ${frame.cli}`
          : frame.cli !== undefined
            ? `reassigned in place (seat ${frame.cli})`
            : `reassigned (council re-picks the seat)`;
      this.log(
        `[stall-watchdog] ESCALATED ${where}: ${quiet} — ${routing} ` +
          `(automatic recovery ${frame.escalations}/${escalation.maxPerRun}; the stale turn is ` +
          `superseded and the unit re-dispatched)`,
      );
    } else if (frame.outcome === 'exhausted') {
      this.log(
        `[stall-watchdog] ESCALATION EXHAUSTED for ${where}: ${quiet} and the per-run budget ` +
          `(${escalation.maxPerRun}) is spent` +
          (frame.reason === 'no_output' ? ' — the reassigned seat produced no output' : '') +
          ` — needs-you frame broadcast; a human must intervene`,
      );
    } else {
      this.log(
        `[stall-watchdog] ESCALATION FAILED for ${where}: ${quiet} — the reassign did not ` +
          `happen (${frame.error ?? 'unknown error'}); needs-you frame broadcast`,
      );
    }
  }

  /**
   * Put a frame on `/ws` and hand it to the recorder — the ONE place a watchdog frame leaves this
   * class. The recorder (the daemon's `onFrame`) writes the durable audit line and fills the index
   * `GET /runs/:id/events` serves; a throwing recorder is logged and swallowed, because recording
   * a stall must never break detecting the next one.
   */
  private emit(frame: WorkerStalledFrame | WorkerStallEscalatedFrame): void {
    this.deps.broadcast(frame);
    try {
      this.deps.onFrame?.(frame);
    } catch (err) {
      this.log(`[stall-watchdog] frame recorder failed: ${String(err)}`);
    }
  }

  /**
   * The failover TARGET for a stall reassign (perf#4): the first seat of the run's own pool
   * that is neither the currently-stalled seat, nor one this run already stall-reassigned away
   * from, nor one this run BENCHED (crew#833 — `benched` lists the pool seats the bench excluded). `undefined` = no distinct candidate (no pool known, a single-seat pool, or every
   * other seat already stalled here) — the caller then recycles in place, which is today's
   * (still safe) behaviour. Pool order is `session.clis` order: deterministic, no health
   * heuristics — the per-run budget bounds how far the rotation can walk.
   *
   * `avoided` lists the candidates `run.avoid` excluded (evaluator ≠ creator). When it is
   * non-empty and no target is left, the caller escalates to a human instead of recycling in
   * place (crew#638).
   */
  private pickFailoverSeat(run: ExecutingRun): { target: string | undefined; avoided: string[]; benched: string[] } {
    if (run.cli === undefined) return { target: undefined, avoided: [], benched: [] }; // council re-pick
    const stalled = this.stalledSeats.get(run.id);
    const avoid = run.avoid ?? [];
    const bench = new Set((run.benched ?? []).map((b) => b.cli));
    const candidates = (run.seats ?? []).filter((s) => s !== run.cli && !(stalled?.has(s) ?? false));
    // A benched seat is out before the evaluator ≠ creator read: it is not a candidate for anything
    // in this run, so it is named under `benched` even when the avoid list would also exclude it.
    const eligible = candidates.filter((s) => !bench.has(s));
    return {
      target: eligible.find((s) => !avoid.some((a) => shareLogin(a, s))),
      avoided: eligible.filter((s) => avoid.some((a) => shareLogin(a, s))),
      benched: candidates.filter((s) => bench.has(s)),
    };
  }

  /** Returns the independent detection/action latches for this quiet period. */
  private quietPeriod(runId: string): QuietPeriodState {
    let period = this.quietPeriods.get(runId);
    if (period === undefined) {
      period = { detectionEmitted: false, escalationTriggered: false };
      this.quietPeriods.set(runId, period);
    }
    return period;
  }
}
