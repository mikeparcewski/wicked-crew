/**
 * The ONE roster accessor every launch path shares: the registry roster decorated with crew's
 * STANDING (F-2R2-009) — runtime `health`, `signed_in`, `auth`, `council_eligible` + its reason —
 * so `engineRosterJson` (core/engine-roster.ts) can bench a seat the daemon already knows is
 * unusable before the engine convenes it. (R5b: crew keeps no council bench of its own.)
 *
 * F-RECON-002 / F-RECON-003: this used to be a closure inside `registerRoutes`, so ONLY the routes
 * (`POST /runs`, `/testing/*`, campaigns, steering) launched with standing. The interactive seams
 * (draft/edit/chat/demo subscribers), the adapter's onboarding launch (`seatsForWorkflow`) and
 * `wicked-crew start` handed the engine `CoreAdapter.roster()` RAW — every interactive council
 * convened codex/pi/copilot although the roster reported them `signed_out` (9–19 councilSeatFailed,
 * 57–112 s of dead ballots per run), and one council ELECTED signed-out pi, which then failed its
 * unit and fell over to claude. The factory below is what all of those now call; `createServer`
 * builds exactly one over its `SeatHealthTracker` and hands the same function everywhere.
 *
 * Standing is read at CALL time (the tracker's live state, the LIVE `WICKED_WORKER_HOME`), never
 * captured — a seat signed in from the Agents page is eligible on the very next launch.
 */

import { createRequire } from 'node:module';

import { RUNTIME_DOWN_REASON, RuntimeState, type RuntimeStateReader } from './runtime-state.js';

import { CoreAdapter } from '../core/adapter.js';
import { defaultLaunchRoster, isOptInSeat } from '../core/opt-in-seats.js';
import type { RosterSeat } from '../core/types.js';
import { isPublishingPlaceholder } from '../skills/runtime.js';
import { hostSandboxLauncher, seatVersionPins, type SeatVersionPinCache } from './diagnostics.js';
import {
  liveCheckLiftsBench,
  qeReviewer,
  recentBenchWire,
  seatAccount,
  seatIssues,
  workAdmission,
  type QeReviewer,
  type WorkAdmission,
} from './seat-agents.js';
import { SEAT_ANSWER_WINDOW_MS, type SeatHealthTracker, type SeatLastAnswer } from './seat-health.js';
import { signedInHeuristic } from './seat-signin.js';
import { SeatProbe, type SeatProbeReading } from './seat-probe.js';
import { SeatContainerStatus, containerSignInOn, isContainerLoginCli, isContainerSeatFloor, isHostSeatFloor, isNativeAgyHostLogin, type BrokerReading } from './seat-container-login.js';
import { seatGovernanceModes, type GovernanceScopeKind, type SeatGovernanceMode } from './seat-governance.js';
import { LOCAL_MODEL_SEATS, localModelsServing } from '../local-models/store.js';
import { HOST_FLOOR_UNKNOWN_COPY, recentBenchReason, seatStanding, chatSeatAdmission, type StandingSeat, type SeatStanding } from './seat-standing.js';
import { seatVersion, seatVersions, type SeatVersionCache } from './seat-version.js';
import { SeatImageReading, seatImageStatusVia, type UnbuildableSeatImage } from './seat-images.js';
import type { WorkerChecks } from './seat-compatibility.js';
import type { ManagedSeats } from './managed-seats.js';

// The adapter loads this same addon module. Keep the optional 0.11.1 static local until the
// adapter's surface catches up; detect it at read time, not when the daemon factory is built.
const require = createRequire(import.meta.url);
const { Core } = require('wicked-core-ts') as {
  Core: { qeReviewersAdmitted?: (seatsJson: string) => Promise<string> };
};
/** `identity` (the registry record's binary / ACP adapter / invocation) keys the memo only: the engine's predicate reads the
 *  live registry record, so a changed binary under the same key is a different seat (codex on #1027). */
/** The addon surface the async QE batch is read from (injectable: the real napi static is not configurable). */
type QeAddon = { qeReviewersAdmitted?: (seatsJson: string) => Promise<string> };
type QeAdmissionSeat = { key: string; invocation?: string; identity?: string };

function nativeQeAdmissionBatch(core: QeAddon = Core): RosterStandingDeps['qeAdmittedBatch'] {
  const batch = core.qeReviewersAdmitted;
  if (typeof batch !== 'function') return null;
  return async (seats) => {
    const rows = JSON.parse(await batch.call(core, JSON.stringify(seats.map(({ key, invocation }) => ({ key, invocation: invocation ?? null }))))) as Array<{ key: string; admitted: boolean }>;
    return new Map(rows.map(({ key, admitted }) => [key, admitted]));
  };
}

/** (crew#2165) What a seat with no sign-in but a local model backend reads: ready, on a local model, with reduced assurance. */
export const LOCAL_ONLY_NOTE = 'Ready on a local model (no sign-in): a local model is usually less capable than an online one, and the receipt says so';

const ANSWER_WINDOW_MIN = SEAT_ANSWER_WINDOW_MS / 60_000;

/**
 * A container seat's sign-in reading: the credential broker's status, verified live by the seat's
 * own latest step on this floor. The container floor sends no live request of its own (its status
 * reads the broker, not the CLI), so the live check is the run path itself: a unit whose output
 * came back ok (a chat's answer is one) within {@link SEAT_ANSWER_WINDOW_MS} is `live`; a step that did not answer
 * (timed out, the CLI failed) stays `status` with `via: 'no_answer'`, which the roster warns about;
 * no step in the window is `status` with `via: 'broker'`, no warning: nothing was asked yet.
 */
export function containerLoginReading(broker: BrokerReading, last: SeatLastAnswer | null): SeatProbeReading {
  const words = broker.reason ?? `broker credential ${broker.state}`;
  if (broker.signed_in !== true) return { signedIn: broker.signed_in, check: 'status', probedAt: broker.probedAt, detail: words, via: 'broker' };
  if (last === null) {
    return { signedIn: true, check: 'status', probedAt: broker.probedAt, detail: `${words}; no step has run on it in the last ${ANSWER_WINDOW_MIN} minutes`, via: 'broker' };
  }
  if (last.answered) return { signedIn: true, check: 'live', probedAt: last.at, detail: `its last step answered at ${last.at.slice(11, 16)}Z`, via: 'step' };
  const why = last.why === 'timed_out' ? 'it timed out' : 'its CLI failed';
  return { signedIn: true, check: 'status', probedAt: last.at, detail: `${words}; its last step did not answer (${why})`, via: 'no_answer' };
}

/** The accessor: the registry roster WITH crew's standing, freshly read on every call. `ready`
 *  (crew#645), awaited by a launch before it reads the roster, waits — bounded — for every seat's
 *  missing or stale login check, so an expired login reads `signed_out` before work is routed. */
export type RosterWithStanding = ((opts?: { launch: true }) => RosterSeat[]) & {
  containerStatus?: SeatContainerStatus;
  workerChecks?: WorkerChecks;
  close?: () => void;
  ready?: () => Promise<void>;
  /** crew#615: re-run one seat's credential probe now (after a sign-in / sign-out terminal). */
  reprobe?: (seatKey: string) => void;
  /** A3b (`GET /roster?refresh=<key>`): re-run one seat's sign-in check now and wait for it, at most
   *  `waitMs`. `probed` — the fresh answer is in; `timed_out` — no fresh answer: still running, or
   *  finished without being able to tell (the read serves the last answer); `not_probed` — the seat
   *  has no sign-in check (pi, copilot, opencode). */
  recheck?: (seatKey: string, waitMs: number) => Promise<RecheckOutcome>;
};

export type RecheckOutcome = 'probed' | 'timed_out' | 'not_probed';

/** A3b: how long `GET /roster?refresh=<key>` waits for the seat's sign-in check — the status
 *  command (about a second) plus its one live request (a CLI start and a one-word reply). Past it
 *  the read answers with the last reading and `timed_out`; the check keeps running. */
export const ROSTER_REFRESH_WAIT_MS = 20 * 1000;

export interface RosterStandingDeps {
  managedSeats?: ManagedSeats;
  /** Cached runtime reachability; null disables background checks for isolated callers. */
  runtimeState?: RuntimeStateReader | null;
  /** The daemon's state home (its store's parent), where the engine reads its cluster credential;
   *  the same home `/system` and the sign-in routes read. Default: crew's configured state home. */
  stateHome?: string;
  containerStatus?: SeatContainerStatus;
  workerChecks?: WorkerChecks;
  /** The daemon's per-seat runtime health + council evidence (councilSeatFailed, auth refusals). */
  seatHealth: SeatHealthTracker;
  /** Seat sign-in presence probe — injectable so tests never read the developer's dotfiles.
   *  Defaults to the file/env heuristic in seat-signin.ts. */
  signedIn?: (seatKey: string, workerConfigRoot?: string) => boolean | null;
  /** The registry roster (default: the engine's production roster via `CoreAdapter.roster()`).
   *  Injectable so a test decorates its own seats without the native addon. */
  registry?: () => unknown[];
  /** Where `WICKED_WORKER_HOME` is read from at call time (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** wicked-crew#1705: roster admissions stay unknown until the daemon's skills ladder settles. */
  skillsLanded?: () => boolean;
  /** The live seat credential probe (crew#630, `seat-probe.ts`). Default: a real one when neither
   *  `signedIn` nor `registry` is injected (the daemon), none otherwise — a test that fixes the
   *  sign-in reading gets exactly that reading. `null` turns it off. */
  probe?: SeatProbe | null;
  /** The seats' ACP version-pin readings (core#581, `diagnostics.ts`). Default: the daemon's
   *  shared cache under the same rule as `probe`; `null` turns it off. */
  versionPins?: SeatVersionPinCache | null;
  /** (A1) Every seat's `--version` reading (`seat-version.ts`). Default: the daemon's cache under
   *  the same rule as `probe`; `null` turns it off. */
  versions?: SeatVersionCache | null;
  /** (A5, core#920) The engine's worktree bench for a bound run: seat key → reason, or `null` when
   *  the engine cannot answer (an addon before the predicate). Default: `CoreAdapter.worktreeBenched`
   *  under the same rule as `probe`; `null` (or a test that injects a registry) turns it off, and
   *  then `work_admission` and `qe_reviewer` are absent. */
  worktreeBench?: ((engineSeats: readonly unknown[]) => Map<string, string> | null) | null;
  /** (wicked-core#976) The engine's host-floor bench: seat key → reason for every seat the engine
   *  refuses governed work on this host's floor, or `null` when the engine cannot answer. Default:
   *  `CoreAdapter.hostFloorBenched` under the same rule as `worktreeBench`; `null` turns it off. It
   *  is stamped as `host_floor_bench` and read by the chat and work admissions — never by
   *  `council_eligible`, which becomes the engine's `health` and would also bench the seat from
   *  judging and voting, calls the host floor does not refuse. */
  hostFloorBench?: ((engineSeats: readonly unknown[]) => Map<string, string> | null) | null;
  /** (A4) The engine's QE reviewer admission for one seat (`Core.qeReviewerAdmitted`), `null` when
   *  the engine cannot answer. Default under the same rule as `worktreeBench`; without it (or with
   *  `worktreeBench` absent) `qe_reviewer` is absent. */
  qeAdmitted?: ((key: string, invocation: string | undefined) => boolean | null) | null;
  /** crew#1021: whole-roster admission off the daemon thread. The daemon feature-detects the
   *  addon's async static on each read. A null entry/result uses the memoized sync fallback
   *  (older addons block only on a miss); a batch miss serves the seat's last answer or null. */
  qeAdmittedBatch?: ((seats: Array<{ key: string; invocation?: string }>) => Promise<Map<string, boolean>> | null) | null;
  /** crew#1021: the addon the daemon default reads `Core.qeReviewersAdmitted` from at each read (default: wicked-core-ts's `Core`). */
  qeAddon?: QeAddon;
  /** crew#1021: clock for the mutable skills fallback admission memo (30 s). */
  nowMs?: () => number;
  /** (A6) The OS launcher the repository boundary arms with (`hostSandboxLauncher`). */
  hostBoundary?: () => string | null;
  /** (A6) The home directory a command's display writes as `$HOME` (default `os.homedir()`). */
  home?: string;
  /** (crew#1097) The container floor's seat images that cannot be had, CLI → why (`seat-images.ts`
   *  `unbuildableSeatImages`, the rule the `seat_images` row reads `down` on), or `null` when not known. Default:
   *  the daemon's own background reading of `seat-image status` on the container floor; `null` turns it off. */
  seatImages?: { unbuildable(): ReadonlyMap<string, UnbuildableSeatImage> | null } | null;
}

/**
 * Build the accessor. Each seat's registry fields ride through verbatim — the spread is
 * deliberately NOT a field whitelist, which is what lets the engine's `login_invocation` pass
 * untouched — and gains `health`, `signed_in`, and the standing readings (`auth`, `free_tier*`,
 * `council_eligible`, `council_ineligible_reason`, `auth_source/evidence`).
 */
export function rosterWithStandingFactory(deps: RosterStandingDeps): RosterWithStanding {
  const { seatHealth } = deps;
  const signedIn = deps.signedIn ?? signedInHeuristic;
  const env = deps.env ?? process.env;
  const readRegistry = deps.registry ?? (() => CoreAdapter.roster());
  // Builds can pause AGY until managed sign-in and a first response work together.
  // Filter before probes and managed seats so connections and new launches see the same providers.
  const registry = (): RosterSeat[] => {
    const seats = readRegistry() as RosterSeat[];
    return env['WICKED_AGY_PAUSED'] === '1' ? seats.filter((seat) => seat.key !== 'agy') : seats;
  };
  const skillsLanded = (): boolean =>
    (deps.skillsLanded?.() ?? true) && !isPublishingPlaceholder(env['WICKED_SKILLS_SNAPSHOT'] ?? '');
  const containerMode = (): boolean => isContainerSeatFloor(env);
  const containerStatus = deps.containerStatus ?? new SeatContainerStatus();
  const probe =
    deps.probe !== undefined ? deps.probe : deps.signedIn === undefined && deps.registry === undefined ? new SeatProbe() : null;
  const versionPins =
    deps.versionPins !== undefined
      ? deps.versionPins
      : deps.signedIn === undefined && deps.registry === undefined
        ? seatVersionPins
        : null;
  const daemon = deps.signedIn === undefined && deps.registry === undefined;
  const ownedRuntime = deps.runtimeState === undefined && daemon && containerMode()
    ? new RuntimeState({ env, ...(deps.stateHome !== undefined ? { home: () => deps.stateHome as string } : {}) })
    : null;
  const runtimeState = deps.runtimeState ?? ownedRuntime;
  let runtimeChangedAt = new Date((deps.nowMs ?? Date.now)()).toISOString();
  const stopRuntime = runtimeState?.onChange((next, previous) => {
    runtimeChangedAt = new Date((deps.nowMs ?? Date.now)()).toISOString();
    if (!containerMode() || next === previous) return;
    // One refresh per container-login seat on each reachability transition, even with no roster requests
    // (only those read the broker; pi r1).
    try {
      for (const key of new Set(registry().map((seat) => String(seat.key)).filter(isContainerLoginCli))) {
        containerStatus.invalidate(key);
        void containerStatus.refresh(key);
      }
    } catch { /* A registry not ready at boot will be probed on its first read. */ }
  });
  const versions = deps.versions !== undefined ? deps.versions : daemon ? seatVersions : null;
  // (crew#1097) Owned only by the daemon, made on the first container-floor read.
  let ownedImages: SeatImageReading | null = null;
  const seatImages = (): { unbuildable(): ReadonlyMap<string, UnbuildableSeatImage> | null } | null => {
    if (deps.seatImages !== undefined) return deps.seatImages;
    if (!daemon) return null;
    ownedImages ??= new SeatImageReading(seatImageStatusVia(() => env['WICKED_CORE_EXE'] || null)).start();
    return ownedImages;
  };
  const worktreeBench =
    deps.worktreeBench !== undefined ? deps.worktreeBench : daemon ? (seats: readonly unknown[]) => CoreAdapter.worktreeBenched(seats) : null;
  const hostFloorBench =
    deps.hostFloorBench !== undefined ? deps.hostFloorBench : daemon ? (seats: readonly unknown[]) => CoreAdapter.hostFloorBenched(seats) : null;
  // The last host-floor bench the engine answered, with the floor and roster it was read for: a read
  // that fails later keeps it only for that same floor and roster (a seat added or re-pointed since
  // is unknown until the engine answers again).
  let lastHostFloor: { identity: string; bench: Map<string, string> } | null = null;
  const qeAdmitted =
    deps.qeAdmitted !== undefined ? deps.qeAdmitted : daemon ? (key: string, inv: string | undefined) => CoreAdapter.qeReviewerAdmitted(key, inv) : null;
  // Published generations are immutable; the mutable HOME-derived fallback expires after 30 s.
  const nowMs = deps.nowMs ?? Date.now;
  const generationToken = (): string => JSON.stringify([
    env['WICKED_SKILLS_SNAPSHOT'] || undefined, env['CLAUDE_CONFIG_DIR'], env['HOME'], env['USERPROFILE'],
  ]);
  let generation = '';
  const qeMemo = new Map<string, { admitted: boolean | null; at: number }>();
  const qeAdmission = (key: string, invocation: string | undefined, identity = ''): boolean | null => {
    if (!skillsLanded()) return null;
    // crew#1021: core filters empty snapshot values and home_dir falls back to USERPROFILE.
    const snapshot = env['WICKED_SKILLS_SNAPSHOT'] || undefined;
    const token = generationToken();
    if (token !== generation) {
      generation = token;
      qeMemo.clear();
    }
    const memoKey = JSON.stringify([key, invocation, identity]);
    const now = nowMs();
    const cached = qeMemo.get(memoKey);
    if (cached !== undefined && (snapshot !== undefined || now - cached.at < 30_000)) return cached.admitted;
    let admitted: boolean | null = null;
    try {
      admitted = qeAdmitted === null ? null : qeAdmitted(key, invocation);
    } catch {
      admitted = null;
    }
    qeMemo.set(memoKey, { admitted, at: now });
    return admitted;
  };
  let batchToken = '';
  let batchEpoch = 0;
  const batchesInFlight = new Set<string>();
  const batchMemo = new Map<string, { admitted: boolean; at: number }>();
  // Served while a refresh is in flight (the token, which carries each seat's identity, triggers it).
  const lastAdmission = new Map<string, boolean>();
  const qeAdmissions = (seats: QeAdmissionSeat[]): Map<string, boolean | null> => {
    // wicked-crew#1705: a read during publishing neither resolves the ladder nor memoizes unknown.
    if (!skillsLanded()) return new Map(seats.map(({ key }) => [key, lastAdmission.get(key) ?? null]));
    const batch = deps.qeAdmittedBatch !== undefined ? deps.qeAdmittedBatch : daemon ? nativeQeAdmissionBatch(deps.qeAddon) : null;
    if (batch != null) {
      const generation = generationToken();
      const token = JSON.stringify([generation, seats]);
      if (token !== batchToken) {
        batchToken = token;
        batchEpoch++;
        batchMemo.clear();
      }
      const now = nowMs();
      const fresh = (key: string): boolean => {
        const cached = batchMemo.get(key);
        return cached !== undefined && (!!env['WICKED_SKILLS_SNAPSHOT'] || now - cached.at < 30_000);
      };
      if (seats.some(({ key }) => !fresh(key)) && !batchesInFlight.has(token)) {
        const epoch = batchEpoch;
        let pending: Promise<Map<string, boolean>> | null;
        try {
          pending = batch(seats.map(({ key, invocation }) => (invocation !== undefined ? { key, invocation } : { key })));
        } catch {
          // A batch failure says nothing; it must never fall back to blocking native work.
          pending = Promise.resolve(new Map());
        }
        if (pending === null) return new Map(seats.map(({ key, invocation, identity }) => [key, qeAdmission(key, invocation, identity)]));
        batchesInFlight.add(token);
        void pending.then((admissions) => {
          // A publish can move the env even without another roster read. Also reject A→B→A
          // completions from an earlier epoch, and results for an obsolete invocation roster.
          if (!skillsLanded() || epoch !== batchEpoch || generation !== generationToken()) return;
          const at = nowMs();
          for (const { key } of seats) {
            const admitted = admissions.get(key);
            if (admitted === undefined) continue;
            batchMemo.set(key, { admitted, at });
            lastAdmission.set(key, admitted);
          }
        }, () => { /* retain the last admission; a later read can retry */ }).finally(() => {
          batchesInFlight.delete(token);
        });
      }
      return new Map(seats.map(({ key }) => [key, batchMemo.get(key)?.admitted ?? lastAdmission.get(key) ?? null]));
    }
    return new Map(seats.map(({ key, invocation, identity }) => [key, qeAdmission(key, invocation, identity)]));
  };
  const hostBoundary = deps.hostBoundary ?? (() => hostSandboxLauncher());
  const liveRoot = (): string | undefined => {
    const workerRoot = env['WICKED_WORKER_HOME'];
    return workerRoot === '' ? undefined : workerRoot;
  };
  const accessor: RosterWithStanding = (opts): RosterSeat[] => {
    const root = liveRoot();
    const container = containerMode();
    const seats = registry();
    const admissions = qeAdmissions(seats.map((seat) => ({
      key: String(seat.key),
      ...(typeof seat.headless_invocation === 'string' ? { invocation: seat.headless_invocation } : {}),
      identity: JSON.stringify([(seat as { binary?: unknown }).binary ?? null, (seat as { acp?: unknown }).acp ?? null, seat.headless_invocation ?? null]),
    })));
    // A5: one engine call per read — the predicate takes the whole (engine-shaped) registry roster.
    let benchedOnBound: Map<string, string> | null = null;
    try {
      benchedOnBound = worktreeBench === null ? null : worktreeBench(seats);
    } catch {
      benchedOnBound = null; // an engine that cannot answer says nothing, never a guessed bench
    }
    // wicked-core#976: `null` = an addon without the predicate (nothing benched, as before it).
    // A read that FAILS is not "no bench": off the host floor the engine benches nothing, so
    // nothing is missed; on it the last reading stands, and with none every seat's admission is
    // unavailable, said so (fail closed) — never a guessed "admitted".
    let benchedOnHost: Map<string, string> | null = null;
    let hostFloorUnknown: string | null = null;
    if (hostFloorBench !== null) {
      const identity = JSON.stringify([env['WICKED_SEAT_FLOOR'] ?? null, seats]);
      try {
        benchedOnHost = hostFloorBench(seats);
        if (benchedOnHost !== null) lastHostFloor = { identity, bench: benchedOnHost };
      } catch {
        if (!isHostSeatFloor(env)) benchedOnHost = new Map();
        else if (lastHostFloor !== null && lastHostFloor.identity === identity) benchedOnHost = lastHostFloor.bench;
        else hostFloorUnknown = HOST_FLOOR_UNKNOWN_COPY;
      }
    }
    const boundary = hostBoundary();
    // How each container seat's live check was read ({@link containerLoginReading}).
    const vias = new Map<string, NonNullable<SeatProbeReading['via']>>();
    // (crew#1097) Read once per roster read, never awaited: a stale reading refreshes in the background.
    const unbuildable = container ? seatImages()?.unbuildable() ?? null : null;
    const decorated = seats.map((seat) => {
      const key = String(seat.key);
      const runtimeDown = container && runtimeState?.state() === 'down';
      const reason = runtimeState?.reason?.() ?? RUNTIME_DOWN_REASON;
      let health = runtimeDown ? { status: 'inactive' as const, message: reason, since: runtimeChangedAt } : seatHealth.healthFor(key);
      // (crew#1097) This seat's image is missing and cannot be built: it cannot run anything here.
      const baseCli = key.split(/[#~]/, 1)[0] ?? key;
      const imageCannot = runtimeDown ? undefined : unbuildable?.get(baseCli);
      const compatibility = container ? deps.workerChecks?.read(baseCli) : undefined;
      // crew#630: the seat's own auth-status answer (cached; never awaited here). A probed seat
      // whose probe has not answered yet does not read `signed_in` off its file — a credential
      // file is not a working login (a moved worker home keeps `.claude.json` and loses the
      // keychain token) — it reads `unknown` until the probe answers.
      // Only a seat with a container login reads the broker (agy crew-r1: any other seat keeps its
      // own check rather than waiting forever on a broker reading it can never get).
      const containerSeat = container && isContainerLoginCli(key);
      const broker = containerSeat && !runtimeDown ? containerStatus.read(key) : undefined;
      // (crew#2165) A seat that a declared local model backend serves (opencode, pi) runs on it with NO sign-in:
      // wicked-core's roster names its `local_models` (an engine that carries core#2215), else this daemon's own
      // declaration says so. Such a seat is ready, said plainly, and a signed-in one keeps its sign-in reading.
      const engineLocal = (seat as { local_models?: unknown }).local_models;
      // Only the CLIs the engine admits to local routes (LOCAL_MODEL_SEATS) can be ready on one: a roster that names
      // `local_models` for any other container seat gives it nothing.
      const localCli = (LOCAL_MODEL_SEATS as readonly string[]).includes(key.split('#', 1)[0] ?? key);
      const localIds = containerSeat && !runtimeDown && localCli
        ? Array.isArray(engineLocal) && engineLocal.length > 0 ? engineLocal.filter((m): m is string => typeof m === 'string') : localModelsServing(key.split('#', 1)[0] ?? key)
        : [];
      // Only a broker that READS signed out. An expired sign-in, a failing refresh or a status the broker could not
      // read (`unknown`, an error) is never overridden to ready: the person is told what is wrong with the sign-in.
      const localOnly = localIds.length > 0 && broker !== undefined && broker.state === 'signed_out';
      const probed = runtimeDown ? undefined : containerSeat
        ? broker === undefined
          ? undefined
          : localOnly
            ? ({ signedIn: true, check: 'status', probedAt: broker.probedAt, detail: LOCAL_ONLY_NOTE, via: 'broker' } as SeatProbeReading)
            : containerLoginReading(broker, seatHealth.lastAnswerFor(key))
        : probe?.read(key, root, opts?.launch === true);
      // A seat's own "no credential" report that its LIVE sign-in check answered AFTER is stale: the
      // operator signed in since (codex r1 on #996 — it otherwise outranked the fresh probe for 30 min).
      if (probed !== undefined && probed.signedIn === true && probed.check === 'live') {
        seatHealth.clearAuthFailureBefore(key, Date.parse(probed.probedAt));
      }
      const authFailure = runtimeDown ? null : seatHealth.authFailureFor(key);
      // A3: an account bench (signed out, out of quota) the seat's own LIVE sign-in check disproved
      // after it landed is lifted here, as an ok turn would lift it.
      let recentBench = runtimeDown ? null : seatHealth.recentBenchFor(key);
      if (recentBench !== null && liveCheckLiftsBench(recentBench, probed)) {
        seatHealth.clearRecentBench(key);
        recentBench = null;
      } else if (recentBench === null && probed !== undefined && probed.signedIn === true && probed.check === 'live') {
        // (J4) …and the quota strikes an already-lifted bench left behind.
        seatHealth.clearQuotaStrikesAfterLiveCheck(key, Date.parse(probed.probedAt));
      }
      const heuristic = containerSeat || runtimeDown ? null : signedIn(key, root);
      const signed =
        runtimeDown ? null : containerSeat
          ? localOnly ? true : broker?.signed_in ?? null
          : probed !== undefined && probed.signedIn !== null
            ? probed.signedIn
            : probe?.probes(key) === true && heuristic === true
              ? null
              : heuristic;
      // (R5b, DES-L3 PR-3D) No crew-side council bench any more: the engine's per-run ballot ledger
      // (`session.benched_seats`) is the one bench, so there is no bench reading to pass and no
      // health reading to weigh — the roster's standing is the auth picture alone.
      const standing = seatStanding(
        seat as { key: string; enabled_for_council?: boolean; seat_eligible_for_work?: boolean; credential?: string; free_tier?: string },
        signed,
        // F-A45-006: the seat's OWN "no credential" report (a ballot's "No API key found", a
        // worker's 401, an auth ACP fallback) overrides the file probe — `auth` flips, not only
        // `council_eligible`, and the evidence rides on the wire.
        authFailure,
        probed ?? (containerSeat || probe?.probes(key) === true ? 'pending' : undefined),
        // The engine's own in-run bench of the seat, carried to this launch for a bounded window
        // (`seatBenched`, SEAT_BENCH_WINDOW_MS): a seat that reads signed in but refused its work
        // in a recent run is benched up front instead of being handed a unit again.
        recentBench,
      );
      if (runtimeDown) Object.assign(standing, {
        auth: 'unknown', auth_source: 'probe', auth_evidence: reason,
        login_check: 'unverified', login_note: reason,
        council_eligible: false, council_ineligible_reason: reason,
        work_eligible: false, work_ineligible_reason: reason,
      });
      // (crew#1097) Unusable, with the cause and its remedy: the engine is handed `health.usable: false`
      // (`toEngineSeat`), so distribution, judging and launch coverage keep work off it; the chat, work and QE
      // admissions refuse it from `seat_image_unavailable`. A signed-out seat needs no image until it is signed
      // in (as the `seat_images` row says), and an ineligible field keeps its own reason.
      const incompatible = !runtimeDown && compatibility?.status === 'failed'
        ? compatibility.reason ?? 'The active worker failed its compatibility check.' : null;
      const imageReason = standing.auth === 'signed_out' ? null : imageCannot?.reason ?? incompatible;
      if (imageReason !== null) {
        if (standing.council_eligible === true) Object.assign(standing, { council_eligible: false, council_ineligible_reason: imageReason });
        if (standing.work_eligible === true) Object.assign(standing, { work_eligible: false, work_ineligible_reason: imageReason });
        health = { status: 'inactive' as const, message: imageReason, since: health.since };
      }
      // F-W1-005 (wave-1 P6): the chat admission verdict the daemon itself applies when `POST /chats`
      // picks its default seats — the SAME `chatSeatAdmission` call, for both scope modes — so the
      // studio's picker offers exactly the seats an open would seat, from one source of truth (no
      // client-side copy of the rule). Additive on the wire (`RosterSeat` index signature until
      // api-types 0.39.0 types it).
      const hostFloor = benchedOnHost?.get(key) ?? null;
      const googleTextOnly = key === 'agy' && broker?.google_profile === true;
      if (googleTextOnly) {
        const reason = 'the managed Google profile can answer a text-only chat without workspace access';
        Object.assign(standing, { work_eligible: false, work_ineligible_reason: reason,
          council_eligible: false, council_ineligible_reason: reason });
      }
      const standingSeat = {
        ...(seat as unknown as StandingSeat),
        ...(googleTextOnly ? { managed_google_text_only: true as const } : {}),
        ...(hostFloor !== null ? { host_floor_bench: hostFloor } : {}),
        ...(hostFloorUnknown !== null ? { host_floor_unknown: hostFloorUnknown } : {}),
        ...(imageReason !== null ? { seat_image_unavailable: imageReason } : {}),
        // crew#1071: an ask does not seat a seat under the engine's active bench.
        ...(recentBench !== null ? { recent_bench: recentBenchWire(recentBench) } : {}),
      };
      // On the container floor the CLI on PATH is only for sign-in. Its old ACP
      // pin cannot describe the active worker. Keep it for legacy and host reads.
      const versionPin = compatibility ? undefined : versionPins?.read(key);
      // IG1-crew-1: the mode each scope kind runs this seat under, read from the engine's
      // `governance_class` plus the pin reading above (seat-governance.ts).
      const governanceMode = seatGovernanceModes({
        ...(seat as { key: string }),
        key,
        ...(versionPin !== undefined ? { version_pin: versionPin } : {}),
      });
      const govSeat = { ...standingSeat, ...(versionPin !== undefined ? { version_pin: versionPin } : {}) };
      const chatAdmission = {
        unscoped: chatSeatAdmission(govSeat, standing.auth, false, 'path'),
        scoped: chatSeatAdmission(govSeat, standing.auth, true, 'path'),
        scoped_bound: chatSeatAdmission(govSeat, standing.auth, true, 'path-bound'),
      };
      if (runtimeDown) {
        for (const scope of ['unscoped', 'scoped', 'scoped_bound'] as const) {
          chatAdmission[scope] = { ok: false, reason, source: 'auth' };
        }
      }
      // A1: every seat's installed version, beside the pin reading.
      // Keep the host executable reading for CLI sign-in, separately from container checks.
      const version = seatVersion(
        compatibility ? {} : seat as { acp?: { verified_version?: unknown } | null }, versions?.read(key), versionPin,
      );
      const account = seatAccount(standing.auth, probed?.account);
      // A4: the engine's QE skill admission for this seat (`null` when it cannot answer).
      const skillAdmitted = admissions.get(key) ?? null;
      // A4 / A5: only when the engine can say whether it benches the seat on a bound run.
      // …and whether it benches it on the host floor: unread there, the admissions are absent.
      const inputs =
        benchedOnBound === null || hostFloorUnknown !== null
          ? null
          : {
              enabled_for_council: (seat as { enabled_for_council?: boolean }).enabled_for_council,
              seat_eligible_for_work: (seat as { seat_eligible_for_work?: boolean }).seat_eligible_for_work,
              standing,
              recentBench,
              loginPending: runtimeDown || (probed === undefined && (containerSeat || probe?.probes(key) === true) && authFailure === null),
              chatAdmission,
              worktreeBench: benchedOnBound.get(key) ?? null,
              hostFloorBench: hostFloor,
              seatImage: imageReason,
            };
      if (probed?.via !== undefined) vias.set(key, probed.via);
      return {
        ...seat,
        health,
        signed_in: signed,
        ...(isNativeAgyHostLogin(key, env) ? { sign_in: 'container' as const, sign_in_on: 'host' as const }
          : containerSeat ? { sign_in: 'container' as const, sign_in_on: containerSignInOn(key) } : {}),
        ...(key === 'agy' && containerSeat && env['WICKED_AGY_MANAGED_GOOGLE_LOGIN'] === '1'
          ? { sign_in_method: 'google_oauth' as const } : {}),
        ...(googleTextOnly ? { managed_google_text_only: true as const } : {}),
        ...(hostFloor !== null ? { host_floor_bench: hostFloor } : {}),
        ...(hostFloorUnknown !== null ? { host_floor_unknown: hostFloorUnknown } : {}),
        ...(imageReason !== null ? { seat_image_unavailable: imageReason } : {}),
        ...(versionPin !== undefined ? { version_pin: versionPin } : {}),
        ...standing,
        ...(localIds.length > 0 ? { local_models: localIds, ...(localOnly ? { local_only: true, login_note: LOCAL_ONLY_NOTE } : {}) } : {}),
        // ASK-C2: the admission an ASK applies (every chat is a path after ASK-C1): `unscoped` =
        // standing only; `scoped` = the wider-scope rule (several repos / a project); `scoped_bound` =
        // a single-repo ask (bound run — standing only). The picker offers from these.
        governance_mode: governanceMode,
        chat_admission: chatAdmission,
        ...(compatibility ? { compatibility } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(account !== undefined ? { account } : {}),
        ...(recentBench !== null ? { recent_bench: recentBenchWire(recentBench) } : {}),
        // (J4) The active bench, flat, for the Nerve Center (`SystemCli.benchedUntil` /
        // `stateReason`): when it lifts and why, in the operator's words.
        ...(recentBench !== null ? { benchedUntil: recentBench.until, benchReason: recentBenchReason(recentBench) } : {}),
        ...(inputs !== null ? { work_admission: workAdmission(inputs) } : {}),
        ...(inputs !== null && skillAdmitted !== null ? { qe_reviewer: qeReviewer(inputs, skillAdmitted) } : {}),
      };
    });
    // A6: the issues read the whole roster once — can any seat a DEFAULT launch holds run QE now?
    // The default launch roster leaves opt-in seats out unless they are all it could convene
    // (`defaultLaunchRoster`), so this follows the same rule (codex r1 on #996).
    const qeKnown = decorated.some((s) => s.qe_reviewer !== undefined);
    const rosterQe = !qeKnown ? undefined : defaultLaunchRoster(decorated).some((s) => (s.qe_reviewer as QeReviewer | undefined)?.ok === true);
    const roster = decorated.map((s) => ({
      ...s,
      issues: seatIssues({
        key: String(s.key),
        display_name: typeof s.display_name === 'string' ? s.display_name : String(s.key),
        binary: typeof s.binary === 'string' ? s.binary : String(s.key),
        ...(typeof s.login_invocation === 'string' ? { login_invocation: s.login_invocation } : {}),
        ...(typeof s.logout_invocation === 'string' ? { logout_invocation: s.logout_invocation } : {}),
        optIn: isOptInSeat(s.key),
        standing: s as unknown as SeatStanding,
        ...(s.version !== undefined ? { version: s.version } : {}),
        governance: s.governance_mode as Record<GovernanceScopeKind, SeatGovernanceMode>,
        hostBoundary: boundary,
        recentBench: s.recent_bench,
        hostFloorBench: typeof s.host_floor_bench === 'string' ? s.host_floor_bench : null,
        hostFloorUnknown: typeof s.host_floor_unknown === 'string' ? s.host_floor_unknown : null,
        ...(s.work_admission !== undefined ? { workAdmission: s.work_admission as Record<GovernanceScopeKind, WorkAdmission> } : {}),
        ...(s.qe_reviewer !== undefined ? { qeReviewer: s.qe_reviewer as QeReviewer } : {}),
        rosterQe,
        ...(vias.has(String(s.key)) ? { containerCheck: vias.get(String(s.key))! } : {}),
        ...(deps.home !== undefined ? { home: deps.home } : {}),
      }),
    }));
    return deps.managedSeats?.addToRoster(roster) ?? roster;
  };
  accessor.containerStatus = containerStatus;
  if (deps.workerChecks) accessor.workerChecks = deps.workerChecks;
  accessor.close = () => { stopRuntime?.(); ownedRuntime?.close(); ownedImages?.close(); };
  if (probe !== null || containerMode()) {
    accessor.ready = async () => {
      let keys: string[];
      try {
        keys = registry().map((s) => String(s.key));
      } catch {
        return; // no roster: the launch reads (and reports) the same failure itself
      }
      if (containerMode()) {
        await Promise.all(keys.filter(isContainerLoginCli).map((key) => containerStatus.refresh(key)));
      } else {
        await probe?.ensureFresh(keys, liveRoot());
      }
    };
    accessor.reprobe = (seatKey: string) => {
      if (containerMode()) {
        containerStatus.invalidate(seatKey);
        void containerStatus.refresh(seatKey);
      } else {
        void probe?.refresh(seatKey, liveRoot());
      }
    };
    accessor.recheck = async (seatKey: string, waitMs: number): Promise<RecheckOutcome> => {
      if (containerMode()) {
        if (!isContainerLoginCli(seatKey)) return 'not_probed';
        containerStatus.invalidate(seatKey);
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<'timed_out'>((resolve) => {
          timer = setTimeout(() => resolve('timed_out'), waitMs);
          timer.unref();
        });
        const outcome = await Promise.race([containerStatus.refreshFresh(seatKey).then(() => 'probed' as const), deadline]);
        clearTimeout(timer);
        return outcome;
      }
      if (probe === null) return 'not_probed';
      if (!probe.probes(seatKey)) return 'not_probed';
      const deadlineAt = Date.now() + waitMs;
      // `probed` must describe the worker home the answer is READ under: if `worker_config_root`
      // changed while the check ran, check the new home too, inside the same bound (codex r1 #996).
      for (let root = liveRoot(); ; ) {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) return 'timed_out';
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<'timed_out'>((resolve) => {
          timer = setTimeout(() => resolve('timed_out'), remaining);
          timer.unref();
        });
        // A check that could not tell (its status command timed out) is not a fresh answer: the roster
        // keeps showing the last one, which is what `timed_out` says.
        const done = probe.refreshFresh(seatKey, root).then((r) => (r === undefined || r.signedIn === null ? ('timed_out' as const) : ('probed' as const)));
        const outcome = await Promise.race([done, deadline]);
        clearTimeout(timer);
        if (outcome === 'timed_out') return outcome;
        const now = liveRoot();
        if (now === root) return 'probed';
        root = now;
      }
    };
  }
  // Warm the probe at boot, so the first launch after a restart already routes on the seat's own
  // answer (a probe runs in the background; the roster read itself never waits on one).
  if (probe !== null) {
    setImmediate(() => {
      try {
        accessor();
      } catch {
        /* no roster yet: the first real read probes */
      }
    }).unref();
  }
  return accessor;
}
