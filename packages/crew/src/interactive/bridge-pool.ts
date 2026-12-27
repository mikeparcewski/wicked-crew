/**
 * The wicked-interactive bridge pool — discovery, health, reuse-or-start (DES-MERGE-001 §5.3/§5.6).
 *
 * A bridge is a local `wicked-interactive serve` process that records itself in
 * `<root>/.wi-serve.json` = `{ port, host, pid, startedAt, version }` (ADR-0022). Its port is
 * DYNAMIC — the first free port above its base — which is precisely why crew, a server process
 * that can read that lockfile, proxies it instead of the browser dialling a port literal.
 *
 * LOCAL-ONLY BY DESIGN. Every mechanism here (a pid, a file in a directory, spawning a child)
 * is single-host. That is the slice-1 posture, not an oversight: when the execution seam goes
 * remote, this module is the seam that gets a remote implementation, and the proxy above it
 * does not change.
 *
 * Pooling is keyed by the RESOLVED root (see `bridge-root.ts`), so two projects that share the
 * default root share one bridge and one port; projects bound to different roots get their own.
 *
 * Health follows ADR-0025's hardened reuse check, and the ORDER matters: a recorded pid that is
 * alive but slow (cold first hit, busy materializing) must be REUSED, not duplicated — so a
 * live pid earns three 1.5 s attempts before the bridge is declared dead. Identity is checked
 * too: `/api/health` must report THIS root, or a recycled port belonging to some other service
 * would be proxied as if it were ours.
 *
 * On start/adopt the pool also records the daemon's own origin with the bridge (crew#298,
 * `POST /api/studio-origin`, interactive ≥ 0.8.0) so the bridge's `GET /` redirects a direct
 * visitor into studio instead of its API-only fallback page. Fire-and-forget, once per pooled
 * bridge: recording can never fail — or slow down — a proxied request.
 *
 * THE SPAWN ENV (acceptance findings F-042 + F-043). The bridge validates and registers a doc's
 * project against `WICKED_CREW_API` — until interactive 0.9.3 defaulting to `http://127.0.0.1:7701`
 * when unset; since 0.9.3 it FAILS CLOSED instead (R-L7-a: binding, picker and the runs probe are
 * off and name the variable) — and emits onto the wicked-bus at `WICKED_BUS_DATA_DIR`, defaulting
 * to `~/.something-wicked/wicked-bus`. A bridge spawned with the daemon's bare env therefore talked
 * to whatever daemon owned :7701 (a
 * daemon on any other port could not create a single project-bound document) and shared ONE bus
 * with every other daemon on the host (two daemons' durable cursors racing for one `doc.created`).
 * So the spawn now exports BOTH: `WICKED_CREW_API` = this daemon's own bound origin, and
 * `WICKED_BUS_DATA_DIR` = the directory of the bus this daemon's interactive seams read. The pair
 * is written beside the lockfile (`.wi-serve.crew.json`) so an ADOPTED bridge can be checked: one
 * this daemon (or a sibling) started with a DIFFERENT pair is recycled — restarted with the right
 * env — and one nobody recorded (an operator-run `wicked-interactive serve`, a pre-upgrade bridge)
 * is adopted with a warning that names the fix. A bridge is only useful to the daemon whose bus it
 * emits to; sharing one across daemons is exactly the isolation break F-043 recorded.
 *
 * RECYCLING FAILS CLOSED (codex r4 on crew#506). Stopping a mismatched bridge is only "done" when
 * its pid is DEMONSTRABLY gone: a refused signal (EPERM — a bridge running as another user) or a
 * pid that survives SIGTERM, the grace and SIGKILL refuses the start, naming the pid and the daemon
 * that owned it, and leaves the sidecar untouched — a replacement is never started beside a bridge
 * that may still be running. The replacement itself must prove it is OURS before it is recorded as
 * crew's: the lockfile pid has to be the child this daemon spawned or one of its descendants
 * (`npx` → shell → node), it must differ from the pid just recycled, and a bridge whose lineage
 * cannot be read is used but never written into the sidecar. A sidecar entry is a claim of
 * ownership that licenses a later kill, so it is only ever written for a pid this daemon spawned.
 *
 * LIFETIME (F-W1-103, FIX-IT-ALL wave 1): a crew-spawned bridge lives exactly as long as a crew
 * daemon OWNS it — adopt-or-kill, never leak. The sidecar's `ownerPid` + `ownerStartedAt` is that
 * daemon — one process incarnation, so a recycled pid never reads as a live owner — the spawner, or
 * the daemon that last adopted the bridge (adoption stamps the adopter). The daemon's shutdown
 * reaps the bridges it spawned (the npm wrapper AND its server child), and every daemon's boot and
 * periodic sweeps reap a bridge tree reparented to init whose sidecar owner is gone
 * (`core/bridge-reaper.ts`). Two bridges on ports nothing would ever look up again, ~20 h after
 * their daemon exited, were the finding.
 */

import type { Actor } from '../core/types.js';
import { BRIDGE_PATH_PREFIX, scrubRecentBreadcrumbs, type BridgeCredentials } from './bridge-credential.js';
import { spawn as nodeSpawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants as fsConstants, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { delimiter, dirname, join, resolve } from 'node:path';
import semver from 'semver';
import { childEnvWithBootEstateDb } from '../core/governance-store.js';
import { withoutAdoCredential } from '../core/exec.js';
import { bridgeNpmCachePath, recorderBrowsersPath } from './bridge-root.js';

export const LOCK_NAME = '.wi-serve.json';
/** Crew's sidecar beside the bridge's lockfile: which pid crew started, and with which env (F-042/F-043). */
export const CREW_SIDECAR_NAME = '.wi-serve.crew.json';
/** How long a recycled bridge gets to exit on SIGTERM before SIGKILL. */
export const RECYCLE_GRACE_MS = 3000;
/** How long after SIGKILL the pid gets to leave the process table before the recycle is refused. */
export const RECYCLE_HARD_MS = 1000;
/** Parent hops walked when proving a lockfile pid descends from the child this daemon spawned. */
export const LINEAGE_MAX_HOPS = 16;

/**
 * The wicked-interactive range crew will start, as an npm spec.
 *
 * The spawn used to be a bare `npx --yes wicked-interactive`, which resolves whatever the public
 * registry calls `latest` AT RUNTIME — no lockfile entry, no integrity hash, no floor. Three things
 * follow from that, and none of them are theoretical:
 *
 *  - a breaking wicked-interactive release changes crew's behaviour with no crew change, no review,
 *    and nothing in crew's history to point at during the incident;
 *  - crew has no way to REQUIRE a route it depends on. The learned-theme readback
 *    (`GET /d/:docId/api/theme/learned`, interactive#181) shipped in 0.8.1; against 0.8.0 the
 *    brand-learn surface polls forever and degrades silently. A floor turns that into a resolvable
 *    version, not a mystery;
 *  - the resolution is a network fetch from a public registry into a long-lived daemon.
 *
 * A caret floor is the smallest fix that closes the first two: it pins the MAJOR-compatible range so
 * a 0.9.0 cannot arrive unannounced, and it states the minimum crew actually needs. It does NOT make
 * the fetch reproducible — that needs a real dependency with a lockfile entry, which is the
 * follow-up this comment exists to keep visible.
 *
 * Bump this when crew starts depending on a newer interactive route, and say which route in the
 * commit.
 *
 * F-081 (acceptance): the `^0.8.1` floor was a COMPILED constant, so the daemon never picked up
 * wicked-interactive 0.9.0 (2026-09-02) and would not have picked up 0.9.1 — a silent freeze the
 * caret was never meant to be. The default range moved to 0.9.1 then (the exporter honours the
 * author's page geometry — F-050; `DELETE /api/docs/:doc` retire exists), and an operator or a test
 * rig can override the RANGE with `WICKED_INTERACTIVE_SPEC` (a semver range — `^0.9.2`, `0.9.2`,
 * `>=0.9.2 <1.0.0`; never a tag, a path or a different package), validated at resolution and
 * reported on the boot line. An invalid value is IGNORED with a named warning — the default floor
 * is the safe reading, and a daemon must not start bridges against `latest` because a variable
 * was mistyped.
 *
 * 0.9.2 (wicked-interactive #224 — F-RECON-012 / F-RECON-014): the default range follows 0.9.2
 * because crew's demo seam now READS the recorder's typed contract, which 0.9.1 does not speak.
 * The recorder preflights and PROVISIONS its Playwright browser (a missing executable is a typed,
 * terminal error — never the 3-retries-in-4-seconds dead-letter loop), and every recorder failure
 * is a `RecorderError` on the wire: `wicked.interactive.status.posted {state: "error", source:
 * "recorder", code, error, remedy, install_command, step?, retryable: false}` with the stable codes
 * `recorder_browser_missing` · `recorder_browser_install_failed` · `recorder_launch_failed` ·
 * `recording_spec_missing` · `recording_spec_invalid` · `recording_step_failed` · `recording_failed`
 * · `recording_in_flight` — the frame the former demo seam relayed to
 * `GET /diagnostics.recentErrors` (F-RECON-013 companion). `POST /api/events` refuses a second
 * `demo.requested` for a doc mid-recording (`409 recording_in_flight`), `GET /api/preflight` carries
 * the recorder snapshot, and `wicked-interactive doctor [--install]` is the operator remedy. A 0.9.1
 * bridge answers the same routes WITHOUT the typed frames, so a daemon pinned back through
 * `WICKED_INTERACTIVE_SPEC` gets the boot warning and an untyped thread on recorder failure.
 *
 * 0.9.3 (wicked-interactive #229 — FIX-IT-ALL L7-I1, F-RC1-120/121/122): the floor follows 0.9.3
 * because the bridge's BUS IDENTITY is now per served root (`wi-service-*@<h8>`) — two bridges on
 * one bus db no longer share a cursor, so a project partition's `demo.requested` is never drained
 * (and silently acked) by the default root's bridge; a frame for a doc outside a bridge's root is
 * refused loudly (`/api/health.unknown_doc_refused`, `plugin`). It also fails CLOSED on an unset
 * `WICKED_CREW_API` (crew always sets it) and its remedies carry `PLAYWRIGHT_BROWSERS_PATH` — the
 * third {@link BridgeEnv} key this pool now hands every bridge, which is ALSO the rollout vehicle:
 * a running 0.9.2 bridge's sidecar lacks the key, {@link bridgeEnvMatches} says no, and the pool
 * recycles it into `npx wicked-interactive@^0.9.3`.
 *
 * 0.9.4 (wicked-interactive #243 — crew#565/#500): the floor follows 0.9.4 because the demo seam's
 * spec run ended in a DRY RUN (`npx <this spec> dry-run <spec> --json`, the former demo seam's
 * `demoDryRunCheck`, deleted with M9b — studio#373) that 0.9.3 does not have — against it the phase fails closed ("without a
 * verdict") — and 0.9.4's recorder is READ-ONLY (every non-GET request and every page → server
 * WebSocket frame is blocked and fails its step as `side_effect_blocked`). A bridge already running
 * 0.9.3 is still adopted until it restarts; the dry run, which always resolves this range, is what
 * keeps a mutating spec from ever being installed for it to record.
 */
/** The package crew starts as the interactive bridge — named in CODE exactly once. */
const INTERACTIVE_PACKAGE = 'wicked-interactive';
/** The range crew needs when nothing overrides it (see F-081 above). */
/**
 * 0.10.0 (EP-I1 + EP-I2, R-I): CREW may emit `review.completed`, and `PUT /d/:doc/api/theme/learned`
 * exists — the route crew's theme seam (EP-C4) writes through. A 0.9.x bridge has no such route, so
 * a validated theme would fail at the bridge (codex r1 on EP-C4): the floor follows.
 */
/**
 * 0.11.1 (wicked-interactive#272, crew#509): `serve` echoes the crew-issued
 * `WICKED_BRIDGE_SPAWN_TOKEN` into `.wi-serve.json` as `spawnToken`, so {@link tokenLineage} proves
 * ownership without the process table; below it the pool takes the ps-walk fallback (#882).
 */
/**
 * 0.12.0 (codex audit EXP-03, wicked-interactive#287): export asset reads are confined, by realpath,
 * to the document's root and `WI_EXPORT_ASSET_ROOTS`, so a relative, absolute or symlinked reference
 * can no longer inline a host file into an export. Below it a bridge reads whatever path a document
 * names: the floor follows the security fix.
 */
/**
 * 0.14.1: a demo run's import (`PUT /d/:doc/api/demo/import/:chapter` + `POST …/demo/import`, which
 * `api/recording.ts` calls) shipped in 0.13.0, and studio's "Learn from a brand" upload
 * (`PUT /d/:doc/api/theme/source`) in 0.14.0, which was tagged but never published; 0.14.1 is the first
 * build with both. A caret on 0.x pins the minor, so `^0.12.0` spawned 0.12.x, which has neither route.
 */
/**
 * 0.15.0 (wicked-interactive#323, slice I1): a `draft.completed` with `expect_head` lands only on that
 * head (a moved head lands nothing and emits `draft.conflict`), and every landed version records
 * `kind` + `run_id`. A chat-made document's draft (A3) sends `expect_head`; a 0.14.x bridge ignores it
 * and lands on whatever the head is, over a person's edit. The caret pins the minor, so `^0.14.1` never
 * spawned 0.15.0: the floor follows. As with every floor that adds no env key, a 0.14.x bridge that is
 * adopted (a sidecar that names it, a matching env) keeps serving until it restarts; the previous
 * daemon's shutdown reaps the bridges it spawned, so a normal upgrade starts a 0.15.x one.
 */
/**
 * 0.16.0 (wicked-interactive#341): a demo cut keeps its history, `GET /d/:doc/api/demo/cut?version=N`
 * reads an earlier cut and `POST /d/:doc/api/demo/restore` renders it as a new version; studio's
 * "Make this the working version" and Undo on a cut call it through crew's proxy, and `POST /api/fork`
 * refuses a document with a cut. A 0.15.x bridge has no restore route (404) and still forks a cut. The
 * caret pins the minor, so `^0.15.0` never spawned 0.16.0: the floor follows. As with every floor that adds no env key,
 * a 0.15.x bridge that is adopted keeps serving until it restarts (crew#1288); the previous daemon's shutdown reaps
 * the bridges it spawned, so a normal upgrade starts a 0.16.x one.
 */
/**
 * 0.16.1 (wicked-interactive#344): the bridge listens on loopback only (127.0.0.1, plus ::1 when the host has IPv6),
 * never every interface; 0.16.0 served documents and the bridge API to the local network. Crew reaches the bridge on
 * 127.0.0.1 (readLock's default host), so nothing else changes. The floor follows so neither the npx spawn nor a
 * PATH binary resolves to 0.16.0; as before, a 0.16.0 bridge that is adopted keeps serving until it restarts
 * (crew#1288).
 */
/**
 * 0.16.2 (wicked-interactive#349): a demo's recorded video, captions and poster stream when the documents live under a
 * dot directory, which crew's default docs root (`~/.wicked-crew`) is; 0.16.1 refused the dot segment, so an edited cut
 * stopped playing. The floor follows so neither the npx spawn nor a PATH binary resolves to 0.16.1; as before, a 0.16.1
 * bridge that is adopted keeps serving until it restarts (crew#1288).
 * 0.17.0 (wicked-interactive#351, studio#1140 (a)): the recut takes chapter ops with `expect_head` and `request_id`,
 * answers a request's version (or that it is still rendering), and `GET cut` says the document's head: what a chat's
 * cut card needs. An older bridge this daemon owns is recycled to it; one nobody recorded is told apart by its answers.
 * 0.18.0 (wicked-interactive#367, #378): a document's `artifact_kind` (its editor) is saved and listed, and a PDF export
 * contacts no outside host unless the request says `allow_remote`. 0.17.0 saved no editor, and its export contacted those hosts.
 */
export const INTERACTIVE_DEFAULT_RANGE = '^0.18.0';
/** The env override of the RANGE (not the package). */
export const INTERACTIVE_SPEC_ENV = 'WICKED_INTERACTIVE_SPEC';
/** The default spec — what the daemon spawns with no override. */
export const INTERACTIVE_SPEC = `${INTERACTIVE_PACKAGE}@${INTERACTIVE_DEFAULT_RANGE}`;

/** One comparator: optional `^` `~` `>=` `<=` `>` `<` `=` then `MAJOR.MINOR.PATCH[-prerelease]`. */
const SEMVER_COMPARATOR = /^(?:\^|~|>=?|<=?|=)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** A semver RANGE this daemon will resolve: one comparator, or a space-separated intersection of
 *  them (`>=0.9.1 <1.0.0`). Tags (`latest`), `x`-ranges, `||` unions, paths and `pkg@range` spellings
 *  are refused — the override names a floor within the package, nothing else. */
export function validInteractiveRange(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed !== '' && trimmed.split(/\s+/).every((part) => SEMVER_COMPARATOR.test(part));
}

export interface InteractiveSpecResolution {
  /** The npm spec to spawn: `wicked-interactive@<range>`. */
  spec: string;
  range: string;
  source: 'default' | 'env';
  /** Present when the env variable was set but is not a semver range — ignored, default used. */
  rejected?: string;
  /** Present when an ACCEPTED override's floor is below crew's default floor (#533 review, F-7): the
   *  override is honoured — a pin-back is the operator's call — but routes crew calls may be missing
   *  (0.8.x lacks `DELETE /api/docs/:doc`), so the boot line warns. */
  belowFloor?: true;
}

/** `MAJOR.MINOR.PATCH` of the first floor-bearing comparator in a range (`^`, `~`, `>=`, `=`, bare);
 *  `null` when the range has only upper bounds. */
export function rangeFloor(range: string): [number, number, number] | null {
  for (const part of range.trim().split(/\s+/)) {
    const m = /^(?:\^|~|>=|=)?(\d+)\.(\d+)\.(\d+)/.exec(part);
    if (m !== null) return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  return null;
}

function floorBelow(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]!;
  }
  return false;
}

/** Resolve the spec from `env` — pure, so the boot line, the spawn and the hint agree. */
export function resolveInteractiveSpec(env: NodeJS.ProcessEnv = process.env): InteractiveSpecResolution {
  const raw = env[INTERACTIVE_SPEC_ENV];
  if (raw === undefined || raw.trim() === '') {
    return { spec: INTERACTIVE_SPEC, range: INTERACTIVE_DEFAULT_RANGE, source: 'default' };
  }
  if (!validInteractiveRange(raw)) {
    return { spec: INTERACTIVE_SPEC, range: INTERACTIVE_DEFAULT_RANGE, source: 'default', rejected: raw };
  }
  const range = raw.trim();
  const floor = rangeFloor(range);
  const need = rangeFloor(INTERACTIVE_DEFAULT_RANGE);
  const belowFloor = floor !== null && need !== null && floorBelow(floor, need);
  return { spec: `${INTERACTIVE_PACKAGE}@${range}`, range, source: 'env', ...(belowFloor ? { belowFloor: true as const } : {}) };
}

/** The spec the daemon spawns and the hint names — resolved from the live env at each use. */
export function interactiveSpec(env: NodeJS.ProcessEnv = process.env): string {
  return resolveInteractiveSpec(env).spec;
}

/** The installed bridge binary crew prefers over npx (crew#499). */
export interface InteractiveBinary {
  /** The PATH entry (what a shell would run), not its symlink target. */
  path: string;
  /** The installed package's `version`. */
  version: string;
}

/** How far up from the binary's real path the package's own `package.json` may sit. */
const PACKAGE_WALK_MAX = 6;

/**
 * crew#499 (F-044, F-W4-110): the FIRST `wicked-interactive` on `PATH` — what a shell would run —
 * when its installed package version satisfies the spec's range (the default or the operator's
 * `WICKED_INTERACTIVE_SPEC`), else `null` and the spawn falls back to npx. The version is read from
 * the package's own `package.json` beside the binary's real path (an npm global install links
 * `<prefix>/bin/<name>` into `<prefix>/lib/node_modules/<name>/…`); nothing is executed. A binary
 * whose package cannot be found, or a platform whose shims are not links (Windows `.cmd`), falls
 * back to npx too.
 */
export function resolveInteractiveBinary(env: NodeJS.ProcessEnv = process.env): InteractiveBinary | null {
  if (process.platform === 'win32') return null;
  const range = resolveInteractiveSpec(env).range;
  const dirs = (env['PATH'] ?? '').split(delimiter).filter((d) => d !== '');
  for (const dir of dirs) {
    const candidate = join(dir, INTERACTIVE_PACKAGE);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
    } catch {
      continue;
    }
    // The first executable on PATH decides: in range → it; out of range or unreadable → npx.
    let d: string;
    try {
      d = dirname(realpathSync(candidate));
    } catch {
      return null;
    }
    for (let i = 0; i < PACKAGE_WALK_MAX; i += 1) {
      try {
        const pkg = JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
        if (pkg.name === INTERACTIVE_PACKAGE && typeof pkg.version === 'string') {
          return semver.satisfies(pkg.version, range, { includePrerelease: true }) ? { path: candidate, version: pkg.version } : null;
        }
      } catch {
        /* no package.json here: keep walking */
      }
      const up = dirname(d);
      if (up === d) break;
      d = up;
    }
    return null;
  }
  return null;
}
/** ADR-0025: 1.5 s × 3 while the pid lives. */
export const HEALTH_TIMEOUT_MS = 1500;
export const HEALTH_ATTEMPTS = 3;
/** A cold `npx wicked-interactive serve` may have to resolve and fetch the package first. */
export const START_TIMEOUT_MS = 60_000;
/** crew#2225: how long a bridge request made before the daemon is bound waits for the bind. */
export const ORIGIN_WAIT_MS = 60_000;

/** A bridge that answered `/api/health` for its root. */
export interface LiveBridge {
  /** crew#1288: the lockfile's `version`, when it records one; outside the interactive range it is never adopted. */
  version?: string | null;
  host: string;
  port: number;
  pid: number;
  /** The lockfile's own `startedAt` (ADR-0022), when it carries one: the bridge INSTANCE marker a
   *  sidecar is checked against, so a reused pid is never mistaken for the bridge crew recorded
   *  (crew#510). Null when the lockfile predates the field or does not carry it. */
  startedAt?: string | null;
  /** crew#509: the `WICKED_BRIDGE_SPAWN_TOKEN` the bridge was started with, as its lockfile echoes it
   *  (`spawnToken`). Null when the lockfile does not carry one (an interactive before the echo, or a
   *  bridge started without a token — an operator's own `serve`). */
  spawnToken?: string | null;
}

/** crew#509: the per-spawn token crew hands a bridge it starts; a token-aware bridge writes it back
 *  into its lockfile as `spawnToken`, which proves the bridge is the one THIS spawn started — no
 *  process-table walk. NOT part of {@link BridgeEnv}: it differs per spawn by design, and the env
 *  match is about configuration. */
export const SPAWN_TOKEN_ENV = 'WICKED_BRIDGE_SPAWN_TOKEN';

/** The 503 the proxy renders as `{"code":"bridge_unavailable","hint":...}` (§5.6). */
export class BridgeUnavailableError extends Error {
  /** An ACTIONABLE command an operator can actually run — never a bare "try again". */
  readonly hint: string;
  constructor(message: string, hint: string) {
    super(message);
    this.name = 'BridgeUnavailableError';
    this.hint = hint;
  }
}

/** The one command that reproduces a failed start in a terminal, where its output is visible. */
function serveCommand(root: string): string {
  const bin = resolveInteractiveBinary();
  if (bin !== null) return `${bin.path} serve --root ${root}`;
  return `npx ${interactiveSpec()} serve --root ${root}`;
}

/** The variables Crew hands the bridge it spawns (F-042/F-043, BC-50). Absent = not set —
 *  the bridge falls back to its own defaults, which is exactly the pre-fix behavior this exists to
 *  end (since interactive 0.9.3 an unset `WICKED_CREW_API` fails CLOSED there — R-L7-a). */
export interface BridgeEnv {
  /** Only a single-user daemon can enable the host folder picker in a managed service. */
  WICKED_BRIDGE_LOCAL_PICKER?: '1';
  /** The daemon's own origin — where the bridge validates/registers project bindings. */
  WICKED_CREW_API?: string;
  /** The directory holding the `bus.db` this daemon's interactive seams read. */
  WICKED_BUS_DATA_DIR?: string;
  /** Where the recorder's Playwright browser is provisioned AND looked for:
   *  `<state home>/interactive/recorder-browsers` (BC-50 / R-L7-d), never the global cache. */
  PLAYWRIGHT_BROWSERS_PATH?: string;
  /** (crew#2206) Auth-required daemons only: the short non-secret id of the per-spawn credential the bridge's
   *  `WICKED_CREW_API` carries. Recorded in the sidecar, never exported; a bridge whose id this daemon no longer
   *  holds (an earlier daemon's) is recycled so it gets a live one. */
  credId?: string;
}

/** What crew writes beside the lockfile after IT starts a bridge. */
export interface CrewSidecar {
  /** The bridge's pid (the lockfile's). */
  pid: number;
  env: BridgeEnv;
  startedBy: 'wicked-crew';
  startedAt: string;
  /** The DAEMON that owns it: the spawner, or the daemon that last ADOPTED it (F-W1-103 — adoption
   *  stamps the adopter, so the orphan sweeps see a bridge in use). A bridge whose owner is still
   *  alive is that daemon's to stop — never this one's (codex on crew#506). */
  ownerPid?: number;
  /** The owner's process start time as the process table reports it ({@link processStartedAt}), so
   *  `ownerPid` names ONE incarnation of that pid: a recycled pid reads as "owner gone" instead of
   *  keeping the bridge alive for as long as the pid stays taken (crew #606 review, MED-2). Absent
   *  on a sidecar written before this field existed — pid liveness is all those can be checked by. */
  ownerStartedAt?: string;
  /** The BRIDGE instance this sidecar is about: the lockfile's own `startedAt` at the moment crew
   *  recorded it (crew#510). A pid alone does not identify a process for longer than that pid
   *  stays taken, so `pid` + this marker is what licenses an adopt or a recycle; a live lockfile
   *  that does not carry the same marker is a DIFFERENT bridge that merely inherited the pid.
   *  Absent on a sidecar written before this field existed (checked the legacy way — see
   *  {@link sidecarNamesBridge} — and upgraded on the next adopt). */
  bridgeStartedAt?: string;
  /** crew#509: the spawn token this bridge echoed when crew recorded it. With the lockfile's own
   *  `spawnToken` it names ONE bridge instance regardless of pid reuse. Absent on a sidecar written
   *  before the field, or for a bridge that does not echo the token. */
  spawnToken?: string;
}

/** Injectable IO — the integration suite substitutes a fake bridge for the real `npx` spawn. */
export interface BridgePoolIo {
  allowLocalFilePicker?: boolean;
  /** The spawn; the second argument is the FULL child env (the daemon's, plus {@link BridgeEnv}). */
  spawn?: (root: string, env: NodeJS.ProcessEnv) => ChildProcess;
  /** Signal delivery for a recycle (tests inject a refusal). Default `process.kill`. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Liveness probe while waiting for a recycled bridge to leave. Default {@link pidAlive}. */
  alive?: (pid: number) => boolean;
  /** Parent-pid lookup for the spawn-lineage proof (tests inject). Default {@link parentPidOf}. */
  parentOf?: (pid: number) => number | null;
  /** Recycle timing overrides (tests); defaults {@link RECYCLE_GRACE_MS} / {@link RECYCLE_HARD_MS}. */
  recycleGraceMs?: number;
  recycleHardMs?: number;
  startTimeoutMs?: number;
  /** Tests: how long `ensure` waits for the daemon's origin before refusing; default {@link ORIGIN_WAIT_MS}. */
  originWaitMs?: number;
  healthTimeoutMs?: number;
  log?: (msg: string) => void;
  /** Lower-severity channel for EXPECTED skips (a pre-0.8.0 bridge without the endpoint, #298). */
  debug?: (msg: string) => void;
  /**
   * The daemon's own origin (`http://<bound host>:<bound port>`), resolved LAZILY — the pool is
   * built before `listen`, but only consulted while serving a request, i.e. after the address is
   * bound. Null (or absent) means "nothing to record" and the pool never POSTs (#298). It is also
   * the `WICKED_CREW_API` the spawned bridge gets (F-042) — the bridge must talk to THIS daemon.
   */
  studioOrigin?: () => string | null;
  /**
   * The directory of the bus db this daemon's interactive seams read — exported to the spawned
   * bridge as `WICKED_BUS_DATA_DIR` so both meet on one bus (F-043), and recorded in the sidecar so
   * an adopted bridge can be checked against it. Null/absent = not exported (the bridge keeps
   * wicked-bus's own default): the CLI passes null only when `--bus-db` names a file wicked-bus
   * cannot be pointed at through a data dir, or wicked-bus is not importable at all.
   */
  busDataDir?: string | null;
  /**
   * (crew#2206) Present only when the daemon requires auth. The bridge calls back into the daemon without any
   * Authorization header, so each bridge it starts gets a per-spawn credential carried in the path of its
   * `WICKED_CREW_API` (see `bridge-credential.ts`). Absent (auth off): the bridge gets the bare origin, as before.
   */
  credentials?: BridgeCredentials;
}

/** The {@link BridgeEnv} this pool hands a bridge it starts, from its io. Only DEFINED values ride;
 *  the browsers path always does — it is crew's placement, under the daemon's own state home. */
export function bridgeEnvFor(io: Pick<BridgePoolIo, 'studioOrigin' | 'busDataDir' | 'credentials' | 'allowLocalFilePicker'>, root?: string): BridgeEnv {
  const origin = io.studioOrigin?.() ?? null;
  const busDir = io.busDataDir ?? null;
  return {
    ...(io.allowLocalFilePicker === true && io.credentials === undefined ? { WICKED_BRIDGE_LOCAL_PICKER: '1' as const } : {}),
    ...(origin !== null ? { WICKED_CREW_API: origin } : {}),
    ...(busDir !== null ? { WICKED_BUS_DATA_DIR: busDir } : {}),
    PLAYWRIGHT_BROWSERS_PATH: recorderBrowsersPath(),
    ...(io.credentials !== undefined && root !== undefined ? { credId: io.credentials.idFor(root) } : {}),
  };
}

export { busDataDirOf } from './bus-location.js';

/** `true` when two bridge envs agree on every variable either one sets. A sidecar written before
 *  the browsers-path key existed (crew ≤ 0.7.34) does NOT match — that mismatch is the recycle
 *  that carries a live bridge onto interactive 0.9.3 (see the 0.9.3 note above). */
export function bridgeEnvMatches(a: BridgeEnv, b: BridgeEnv): boolean {
  return (
    a.WICKED_BRIDGE_LOCAL_PICKER === b.WICKED_BRIDGE_LOCAL_PICKER &&
    a.WICKED_CREW_API === b.WICKED_CREW_API &&
    a.WICKED_BUS_DATA_DIR === b.WICKED_BUS_DATA_DIR &&
    a.PLAYWRIGHT_BROWSERS_PATH === b.PLAYWRIGHT_BROWSERS_PATH &&
    a.credId === b.credId
  );
}

/** `<root>/.wi-serve.crew.json`, or null when absent/unparseable/incomplete. */
export function readCrewSidecar(root: string): CrewSidecar | null {
  try {
    const raw = JSON.parse(readFileSync(join(root, CREW_SIDECAR_NAME), 'utf8')) as Partial<CrewSidecar>;
    if (typeof raw.pid !== 'number' || typeof raw.env !== 'object' || raw.env === null) return null;
    const env: BridgeEnv = {
      ...(raw.env.WICKED_BRIDGE_LOCAL_PICKER === '1' ? { WICKED_BRIDGE_LOCAL_PICKER: '1' as const } : {}),
      ...(typeof raw.env.WICKED_CREW_API === 'string' ? { WICKED_CREW_API: raw.env.WICKED_CREW_API } : {}),
      ...(typeof raw.env.WICKED_BUS_DATA_DIR === 'string' ? { WICKED_BUS_DATA_DIR: raw.env.WICKED_BUS_DATA_DIR } : {}),
      ...(typeof raw.env.PLAYWRIGHT_BROWSERS_PATH === 'string' ? { PLAYWRIGHT_BROWSERS_PATH: raw.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
      ...(typeof raw.env.credId === 'string' ? { credId: raw.env.credId } : {}),
    };
    return {
      pid: raw.pid,
      env,
      startedBy: 'wicked-crew',
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
      ...(typeof raw.ownerPid === 'number' ? { ownerPid: raw.ownerPid } : {}),
      ...(typeof raw.ownerStartedAt === 'string' ? { ownerStartedAt: raw.ownerStartedAt } : {}),
      ...(typeof raw.bridgeStartedAt === 'string' && raw.bridgeStartedAt !== ''
        ? { bridgeStartedAt: raw.bridgeStartedAt }
        : {}),
      ...(typeof raw.spawnToken === 'string' && raw.spawnToken !== '' ? { spawnToken: raw.spawnToken } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Clock slack on the legacy (pre-{@link CrewSidecar.bridgeStartedAt}) instance check, in ms.
 *
 * Crew writes the sidecar only after the bridge answered `/api/health`, so the bridge's own
 * lockfile `startedAt` always PRECEDES the sidecar's `startedAt` — by the health round trip. The
 * two timestamps are written by two processes, so a millisecond of non-monotonicity is possible;
 * one second absorbs that without weakening the check, because the stale sidecar this catches
 * names a bridge that started after crew recorded a DIFFERENT one on that pid.
 */
export const SIDECAR_LOCK_SKEW_MS = 1_000;

/** What a sidecar says about the bridge whose lockfile is live right now. */
export type SidecarMatch =
  /** This sidecar is about THIS bridge instance: it may be adopted, claimed, or recycled. */
  | 'names-it'
  /** It names this pid, but the live bridge is a different INSTANCE — the recorded bridge died and
   *  its pid was reused. Never an adopt-silently and never a kill licence (crew#510). */
  | 'stale'
  /** It is about some other pid entirely. */
  | 'other-pid';

/**
 * Is `sidecar` about the bridge `live`'s lockfile names (crew#510)?
 *
 * A pid identifies a process only for as long as that pid stays taken. `writeSidecar` records the
 * bridge's lockfile `startedAt` beside the pid, so the pair names ONE bridge instance: a lockfile
 * whose marker differs was written by a different bridge that inherited the pid — an operator's
 * `wicked-interactive serve`, another daemon's pool — and crew must neither adopt it as its own
 * nor recycle (SIGTERM/SIGKILL) it, which is the "never kill a process crew did not start" rule.
 *
 * A sidecar written before the marker existed is checked the only way it can be: the bridge's
 * lockfile cannot have been written AFTER crew recorded the sidecar (crew records it once the
 * bridge is already answering), so a lockfile that started later is a different bridge. When
 * neither side carries a timestamp there is nothing to check and the pid stands alone — today's
 * behaviour, and the next adopt upgrades the sidecar with the marker.
 */
export function sidecarNamesBridge(sidecar: CrewSidecar, live: LiveBridge): SidecarMatch {
  if (sidecar.pid !== live.pid) return 'other-pid';
  // crew#509: both sides carry the spawn token — that alone decides (a reused pid has another).
  if (sidecar.spawnToken !== undefined && typeof live.spawnToken === 'string') {
    return sidecar.spawnToken === live.spawnToken ? 'names-it' : 'stale';
  }
  const liveStart = live.startedAt ?? null;
  if (sidecar.bridgeStartedAt !== undefined) {
    return liveStart === sidecar.bridgeStartedAt ? 'names-it' : 'stale';
  }
  if (liveStart === null) return 'names-it'; // nothing to compare (pre-marker lockfile)
  const lockMs = Date.parse(liveStart);
  const recordedMs = Date.parse(sidecar.startedAt);
  if (!Number.isFinite(lockMs) || !Number.isFinite(recordedMs)) return 'names-it';
  return lockMs > recordedMs + SIDECAR_LOCK_SKEW_MS ? 'stale' : 'names-it';
}

function describeEnv(env: BridgeEnv): string {
  const parts = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  return parts.length > 0 ? parts.join(' ') : '(no env)';
}

/**
 * The daemon's own http origin from its bound server address, or null before `listen`. Wildcard
 * binds (`0.0.0.0` / `::`) are not dialable from a browser, so they normalize to loopback — the
 * bridge is local-only anyway, so whoever hits its port can reach the daemon at 127.0.0.1 too.
 */
export function boundOrigin(addr: AddressInfo | string | null): string | null {
  if (addr === null || typeof addr === 'string') return null;
  const host =
    addr.address === '' || addr.address === '0.0.0.0' || addr.address === '::'
      ? '127.0.0.1'
      : addr.address.includes(':')
        ? `[${addr.address}]`
        : addr.address;
  return `http://${host}:${addr.port}`;
}

/** `<root>/.wi-serve.json`, or null when absent/unparseable/incomplete. */
export function readLock(root: string): LiveBridge | null {
  try {
    const raw = JSON.parse(readFileSync(join(root, LOCK_NAME), 'utf8')) as Partial<LiveBridge>;
    if (typeof raw.port !== 'number' || typeof raw.pid !== 'number') return null;
    return {
      host: typeof raw.host === 'string' && raw.host !== '' ? raw.host : '127.0.0.1',
      port: raw.port,
      pid: raw.pid,
      startedAt: typeof raw.startedAt === 'string' && raw.startedAt !== '' ? raw.startedAt : null,
      // crew#509: present only when the lockfile echoes one (the shape of a pre-token lockfile is unchanged).
      ...(typeof raw.spawnToken === 'string' && raw.spawnToken !== '' ? { spawnToken: raw.spawnToken } : {}),
      // crew#1288: the bridge's version, when the lockfile records one (a lockfile without it reads as before).
      ...(typeof raw.version === 'string' && raw.version !== '' ? { version: raw.version } : {}),
    };
  } catch {
    return null;
  }
}

/** Signal 0 probes existence without delivering: EPERM means alive-but-not-ours. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The start time of `pid` as the process table reports it, or null when it cannot be read. Together
 * with the pid it identifies ONE process incarnation — a recycled pid has a different start — which
 * is what a sidecar's `ownerPid` needs to mean "that daemon" on a host that stays up for weeks.
 * POSIX asks `ps -o lstart=` (the same spelling on macOS and procps); Windows asks CIM. Read once
 * per bridge start / adoption and once per orphan candidate — never on a hot path.
 */
export function processStartedAt(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const res =
      process.platform === 'win32'
        ? spawnSync(
            'powershell',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString('o')`,
            ],
            { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', windowsHide: true, env: childEnvWithBootEstateDb() },
          )
        : // One pid, one row — cheap; the SIGKILL makes the 5 s cap a guarantee (crew#806).
          spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', env: childEnvWithBootEstateDb() });
    if (res.error || res.status !== 0) return null;
    const out = String(res.stdout).trim();
    return out === '' ? null : out;
  } catch {
    return null;
  }
}

let ownStartedAt: string | null | undefined;

/** This daemon's own start time, read once — what it writes into every sidecar it owns. */
export function daemonStartedAt(): string | null {
  if (ownStartedAt === undefined) ownStartedAt = processStartedAt(process.pid);
  return ownStartedAt;
}

/** The owner identity this daemon stamps into a sidecar it spawns or adopts: its pid, and its start
 *  time when the process table gave one. */
function ownerIdentity(): Pick<CrewSidecar, 'ownerPid' | 'ownerStartedAt'> {
  const started = daemonStartedAt();
  return { ownerPid: process.pid, ...(started !== null ? { ownerStartedAt: started } : {}) };
}

/**
 * Is the daemon a sidecar names as owner still THAT daemon? Alive means the pid is in the table AND,
 * when the sidecar recorded the owner's start time, the pid's start time today is the same one — a
 * recycled pid is "owner gone" (crew #606 review, MED-2). A sidecar without `ownerStartedAt` can only
 * be checked by pid (disclosed gap); an UNREADABLE start time today reads as alive — a possibly-live
 * daemon's bridge is never treated as reapable on uncertainty. No owner at all is "not alive".
 * `io` is for tests (a fake table); production uses the real one.
 */
export function ownerAlive(
  sidecar: Pick<CrewSidecar, 'ownerPid' | 'ownerStartedAt'>,
  io: { alive?: (pid: number) => boolean; startedAt?: (pid: number) => string | null } = {},
): boolean {
  const owner = sidecar.ownerPid;
  if (owner === undefined || !Number.isInteger(owner) || owner <= 0) return false;
  if (!(io.alive ?? pidAlive)(owner)) return false;
  if (sidecar.ownerStartedAt === undefined) return true;
  const now = (io.startedAt ?? processStartedAt)(owner);
  return now === null || now === sidecar.ownerStartedAt;
}

/**
 * The parent pid of `pid`, or null when it cannot be read (no such process, no `ps` / PowerShell,
 * an unparseable answer). POSIX asks `ps`; Windows asks CIM. Only consulted once per bridge start.
 */
export function parentPidOf(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const res =
      process.platform === 'win32'
        ? spawnSync(
            'powershell',
            ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`],
            { encoding: 'utf8', timeout: 5000, windowsHide: true, env: childEnvWithBootEstateDb() },
          )
        : spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, env: childEnvWithBootEstateDb() });
    if (res.error || res.status !== 0) return null;
    const ppid = Number.parseInt(String(res.stdout).trim(), 10);
    return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
  } catch {
    return null;
  }
}

/** What the lineage proof concluded about a lockfile pid relative to the child this daemon spawned. */
export type SpawnLineage = 'ours' | 'foreign' | 'unknown';

/**
 * crew#509: the ownership proof through the bridge itself. A lockfile that echoes the token THIS
 * spawn issued is ours; one that echoes a DIFFERENT token is another daemon's spawn (foreign); one
 * that carries none (an interactive before the echo, or an operator's own `serve`) is undecided
 * here — `null`, and the caller falls back to {@link spawnLineage}'s process-table walk.
 */
export function tokenLineage(live: Pick<LiveBridge, 'spawnToken'>, issued: string): SpawnLineage | null {
  const echoed = live.spawnToken ?? null;
  if (echoed === null) return null;
  return echoed === issued ? 'ours' : 'foreign';
}

/**
 * Is `pid` the child this daemon spawned (`childPid`) or one of its descendants (`npx` → shell →
 * node)? Walks parents until it meets `childPid` (ours), reaches the root of the process tree or a
 * cycle (foreign — somebody else's bridge took the lockfile), or cannot read a hop / runs out of
 * hops (unknown — used but never recorded as crew's). Pure: the lookup is injected.
 */
export function spawnLineage(pid: number, childPid: number, parentOf: (pid: number) => number | null): SpawnLineage {
  if (pid === childPid) return 'ours';
  const seen = new Set<number>([pid]);
  let cursor = pid;
  for (let hop = 0; hop < LINEAGE_MAX_HOPS; hop++) {
    const parent = parentOf(cursor);
    if (parent === null) return 'unknown';
    if (parent === childPid) return 'ours';
    if (parent <= 1 || seen.has(parent)) return 'foreign';
    seen.add(parent);
    cursor = parent;
  }
  return 'unknown';
}

/** `GET /api/health` → the root that bridge is serving, or null (timeout, refusal, non-200). */
async function bridgeIdentity(bridge: LiveBridge, timeoutMs: number): Promise<string | null> {
  try {
    const res = await fetch(`http://${bridge.host}:${bridge.port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { root?: unknown };
    return typeof body.root === 'string' ? body.root : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A pool entry: the live bridge plus per-entry bookkeeping that dies with it. */
interface PooledBridge {
  bridge: LiveBridge;
  /** #298: the studio origin has been POSTed to this pooled bridge (at most once per entry). */
  originRecorded: boolean;
}

export class InteractiveBridgePool {
  private readonly io: BridgePoolIo;
  /** Last bridge known good per root — the fast path that keeps the proxy off `fetch` per request. */
  private readonly live = new Map<string, PooledBridge>();
  /** In-flight resolutions per root, so a burst of first requests starts ONE bridge, not N. */
  private readonly inflight = new Map<string, Promise<LiveBridge>>();
  private closing = false;

  constructor(io: BridgePoolIo = {}) {
    this.io = io;
  }

  /** Reuse-or-start, idempotent per root. Throws `BridgeUnavailableError` when start is impossible. */
  async ensure(root: string): Promise<LiveBridge> {
    // crew#2225: a daemon that has not bound its port has no origin to give a bridge (`WICKED_CREW_API`), and a bridge
    // started or adopted without it answers 502 to every project-bound write for as long as it lives. So nothing is
    // started, adopted or recycled before the bind: an event handled during a slow boot waits for the bound origin (bounded),
    // then goes on as if it had come after `listen`. (A pool built with no `studioOrigin` at all has no daemon behind it.)
    if (this.io.studioOrigin !== undefined && !(await this.originBound())) {
      throw new BridgeUnavailableError(
        `the interactive bridge for ${root} is not started: this daemon is not listening yet, so it has no crew API origin to give it`,
        'retry once the daemon is up; the bridge starts then with the origin it needs',
      );
    }

    // Fast path: we started/adopted it and its pid is still alive. A full health round-trip on
    // every proxied request would put a 1.5 s timeout budget in front of every asset fetch.
    const cached = this.live.get(root);
    if (cached && pidAlive(cached.bridge.pid)) return cached.bridge;
    if (cached && this.io.credentials !== undefined) {
      // the bridge that held its credential is gone (crew#2206): the key is dead, and any copy it left on disk goes
      this.io.credentials.revoke(root);
      scrubRecentBreadcrumbs(root, 0);
    }
    this.live.delete(root);

    const pending = this.inflight.get(root);
    if (pending) return pending;
    const started = this.resolveOrStart(root).finally(() => this.inflight.delete(root));
    this.inflight.set(root, started);
    return started;
  }

  /** The daemon is closing: a request still waiting for the bind gives up at once (and one made later refuses without waiting),
   *  so a close during a slow boot is never held for the rest of the wait by an event handler that is draining. */
  stopWaiting(): void {
    this.closing = true;
  }

  /** True once the daemon has an origin; while it has none, waits for the bind up to {@link ORIGIN_WAIT_MS} (crew#2225). */
  private async originBound(): Promise<boolean> {
    const origin = this.io.studioOrigin;
    if (origin === undefined) return true;
    const deadline = Date.now() + (this.io.originWaitMs ?? ORIGIN_WAIT_MS);
    while ((origin() ?? null) === null) {
      if (this.closing || Date.now() >= deadline) return false;
      await sleep(50);
    }
    return true;
  }

  /** Drop the cached bridge for a root — called when a proxied connection is refused. */
  invalidate(root: string): void {
    this.live.delete(root);
  }

  /** True while the bridge this pool started or adopted for `root` is a live process (crew#2206: a crashed bridge's
   *  credential is refused at once, not at the next `ensure`). */
  holdsLive(root: string): boolean {
    const c = this.live.get(root);
    return c !== undefined && pidAlive(c.bridge.pid);
  }

  /** (crew#2206) Mark a create for `projectId` that came through the authenticated front door as in flight: only
   *  then is the bridge's credential honoured for that project. Call the result when the create is answered. */
  openCreate(projectId: string, user: Actor): (() => void) | null {
    return this.io.credentials === undefined ? () => undefined : this.io.credentials.beginCreate(projectId, user);
  }

  /** Only the cut read or a render may call back for Studio's derived palette. Stage uploads and
   *  playback requests never need it. The caller closes this grant when the response arrives. */
  openVideoPalette(root: string, projectId: string, user: Actor, method: string, target: string): (() => void) | undefined {
    if (this.io.credentials === undefined) return undefined;
    const match = /^\/d\/[a-z0-9][a-z0-9-]{0,63}\/api\/demo\/(cut|style|takes|recut|restore|import)$/u.exec(target.split('?')[0] ?? '');
    if (!match || method !== (match[1] === 'cut' ? 'GET' : match[1] === 'style' ? 'PUT' : 'POST')) return undefined;
    return this.io.credentials.beginVideoPalette(root, projectId, user);
  }

  /** Live bridges, for tests and future operator introspection. */
  keys(): string[] {
    return [...this.live.keys()];
  }

  private async resolveOrStart(root: string): Promise<LiveBridge> {
    // Adopt-or-start; either way the bridge just answered `/api/health` for this root, which is
    // exactly the moment #298 wants the studio origin recorded — fire-and-forget, so recording
    // can never delay (let alone fail) the proxied request that triggered the resolution.
    // crew#2206: a key an earlier bridge or a failed cleanup left in this root's project.json goes before any bridge
    // here serves a request (covers explicit per-project roots, which the boot sweep of the default root cannot know).
    if (this.io.credentials !== undefined) scrubRecentBreadcrumbs(root, 0);
    const adopted = await this.healthy(root);
    const bridge = adopted !== null ? await this.adoptOrRecycle(root, adopted) : await this.start(root);
    const entry: PooledBridge = { bridge, originRecorded: false };
    this.live.set(root, entry);
    this.recordStudioOrigin(entry);
    return bridge;
  }

  /**
   * A live bridge was found through the lockfile. Is it one THIS daemon can use (F-042/F-043)?
   *  - crew's sidecar names this pid and its env matches ours → adopt silently, and stamp THIS
   *    daemon as its owner (F-W1-103) so the reaper's orphan sweeps — which reap a crew bridge whose
   *    owner daemon is gone — see it in use for as long as this daemon lives;
   *  - the sidecar names this pid with a DIFFERENT env: if the daemon that owns it (`ownerPid`, the
   *    SAME incarnation — pid and start time, {@link ownerAlive}) is STILL ALIVE, the bridge is that daemon's — two daemons sharing one docs root — and this
   *    one must not kill it mid-create (codex on crew#506): refuse with a `BridgeUnavailableError`
   *    naming the owner and the fix (give this daemon its own interactive root). Only a bridge
   *    whose owner is gone (a previous daemon that exited, or this very process after a
   *    reconfiguration) is recycled — SIGTERM, grace, SIGKILL — and restarted with the right env;
   *  - no sidecar (or another pid) → nobody recorded how it was started (an operator's terminal
   *    `wicked-interactive serve`, a pre-upgrade bridge): adopt it, but say what it may be missing
   *    and how to fix it. Killing a process crew did not start is not crew's call.
   */
  private async adoptOrRecycle(root: string, live: LiveBridge): Promise<LiveBridge> {
    const expected = bridgeEnvFor(this.io, root);
    const range = resolveInteractiveSpec().range;
    const versionMismatch = live.version != null && semver.valid(live.version) !== null && !semver.satisfies(live.version, range, { includePrerelease: true });
    const sidecar = readCrewSidecar(root);
    const match: SidecarMatch = sidecar === null ? 'other-pid' : sidecarNamesBridge(sidecar, live);
    if (versionMismatch && match !== 'names-it') {
      throw new BridgeUnavailableError(
        `the interactive bridge for ${root} (pid ${live.pid}) has version ${live.version}; this daemon needs ${range}`,
        // Studio shows only this text. A stopped service loses unsaved work, so it asks for the save first.
        `Wicked Interactive ${live.version} is already running for this folder (pid ${live.pid}), and this Crew needs ${range}. ` +
          `Save open work where that service is in use and wait for its document jobs to finish. ` +
          `Then ask the person who started it to stop it, and open the document again in the same project`,
      );
    }
    // crew#510: a sidecar that names this pid but a DIFFERENT bridge instance is about a bridge
    // that died and left its pid to somebody else's. It is discarded — it describes a process that
    // is gone — and the live bridge takes the adopt-with-a-warning path below: never adopted as
    // crew's own, and never recycled, because crew did not start it.
    if (sidecar !== null && match === 'stale') {
      this.io.log?.(
        `interactive bridge pid ${live.pid} for ${root} is NOT the bridge crew recorded on that pid ` +
          `(the lockfile started ${live.startedAt ?? '(unknown)'}, the record says ` +
          `${sidecar.bridgeStartedAt ?? sidecar.startedAt}) — the recorded bridge is gone and its pid was ` +
          `reused, so the stale record is discarded and this bridge is treated as one crew did not start`,
      );
      this.discardSidecar(root);
      return this.adoptUnrecorded(root, live, expected);
    }
    if (sidecar !== null && match === 'names-it') {
      if (!versionMismatch && bridgeEnvMatches(sidecar.env, expected)) {
        this.claimSidecar(root, sidecar, live);
        return live;
      }
      const owner = sidecar.ownerPid;
      const ownerOrigin = sidecar.env.WICKED_CREW_API ?? '(unknown origin)';
      if (owner === undefined || !Number.isInteger(owner) || owner <= 0) {
        // No PROVEN owner (a pre-upgrade sidecar): not this daemon's to kill, and not adoptable
        // either — its events go elsewhere. Refuse and name the fix (codex on crew#506).
        this.io.log?.(
          `interactive bridge pid ${live.pid} for ${root} was recorded without an owning daemon and with ` +
            `${describeEnv(sidecar.env)}; this daemon needs ${describeEnv(expected)} — NOT recycling a bridge of unproven ownership`,
        );
        throw new BridgeUnavailableError(
          `the interactive bridge for ${root} (pid ${live.pid}) was started with an incompatible version, bus or crew API ` +
            `(${ownerOrigin}) by a daemon this one cannot identify`,
          `stop it yourself (kill ${live.pid}) if no other crew daemon is using it, or give this daemon its own ` +
            `interactive root (the project's interactiveRoot setting); the next request starts a bridge for this one`,
        );
      }
      if (owner !== process.pid && ownerAlive(sidecar)) {
        this.io.log?.(
          `interactive bridge pid ${live.pid} for ${root} belongs to another live crew daemon (pid ${owner}, ` +
            `${ownerOrigin}) with ${describeEnv(sidecar.env)}; this daemon needs ${describeEnv(expected)} — NOT ` +
            `recycling a bridge another daemon owns`,
        );
        throw new BridgeUnavailableError(
          `the interactive bridge for ${root} is owned by another running crew daemon (pid ${owner}, ${ownerOrigin}) ` +
            `with an incompatible version, bus or crew API — two daemons cannot share one interactive docs root`,
          `give this daemon its own interactive root (the project's interactiveRoot ` +
            `setting) or stop the other daemon (pid ${owner}); the next request starts a bridge for this one`,
        );
      }
      this.io.log?.(
        `interactive bridge pid ${live.pid} for ${root} was started by crew${owner !== undefined ? ` (daemon pid ${owner}, gone)` : ''} ` +
          `with ${describeEnv(sidecar.env)}${versionMismatch ? ` at version ${live.version}` : ''}, but this daemon needs ` +
          `${describeEnv(expected)}${versionMismatch ? ` and ${INTERACTIVE_PACKAGE}@${range}` : ''} — recycling it so its events reach this daemon`,
      );
      await this.terminate(root, live.pid, owner);
      return this.start(root, live.pid);
    }
    return this.adoptUnrecorded(root, live, expected);
  }

  /** A bridge nobody recorded (an operator's terminal `wicked-interactive serve`, a pre-upgrade
   *  bridge, or one whose record turned out to be about a dead predecessor on the same pid —
   *  crew#510): adopted as-is, with a warning naming what it may be missing and the fix. Never
   *  claimed as crew's and never killed. */
  private adoptUnrecorded(root: string, live: LiveBridge, expected: BridgeEnv): LiveBridge {
    if (Object.keys(expected).length > 0) {
      this.io.log?.(
        `adopting interactive bridge pid ${live.pid} for ${root}, which this daemon did not start: it may not ` +
          `share this daemon's bus or crew API (expected ${describeEnv(expected)}). If documents created ` +
          `through this project stay on their placeholder, stop it (kill ${live.pid}) — the next request ` +
          `restarts it with this daemon's env.`,
      );
    }
    return live;
  }

  /**
   * SIGTERM, wait up to {@link RECYCLE_GRACE_MS} for exit, SIGKILL whatever ignored it — and then
   * PROVE the pid is gone. Fails closed (codex r4 on crew#506): a refused signal (EPERM) or a pid
   * still in the process table after the hard wait throws a `BridgeUnavailableError` naming the pid
   * and its owner, so no replacement is started beside a bridge that may still be running and the
   * sidecar that records it is never touched. ESRCH is not a failure — the bridge left before we
   * signalled — but even then the pid has to be observed gone.
   *
   * Once the exit IS proven, the sidecar is dropped (crew#510): it records a pid that no longer
   * exists, and a record left behind is exactly what a later pid reuse reads as crew's own bridge.
   * The replacement writes a fresh one; a start that then fails leaves no claim on that pid at all.
   */
  private async terminate(root: string, pid: number, owner: number | undefined): Promise<void> {
    const kill = this.io.kill ?? ((p: number, sig: NodeJS.Signals): void => void process.kill(p, sig));
    const alive = this.io.alive ?? pidAlive;
    const graceMs = this.io.recycleGraceMs ?? RECYCLE_GRACE_MS;
    const hardMs = this.io.recycleHardMs ?? RECYCLE_HARD_MS;
    const who =
      `interactive bridge pid ${pid} for ${root} (started by crew daemon pid ${owner ?? '?'}, since gone)`;
    const refuse = (why: string): never => {
      this.io.log?.(`could not stop the ${who}: ${why} — NOT starting a replacement beside it`);
      throw new BridgeUnavailableError(
        `could not stop the ${who}: ${why}; a replacement is not started beside a bridge that may still be running`,
        `stop it yourself (kill ${pid}) if no other crew daemon is using it, or give this daemon its own interactive ` +
          `root (the project's interactiveRoot setting); the next request starts a bridge for this one`,
      );
    };
    const signal = (sig: NodeJS.Signals): void => {
      try {
        kill(pid, sig);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') return; // already gone — verified below, never assumed
        refuse(`${sig} was refused (${code ?? (err as Error).message})`);
      }
    };
    signal('SIGTERM');
    const grace = Date.now() + graceMs;
    while (alive(pid) && Date.now() < grace) await sleep(50);
    if (alive(pid)) {
      signal('SIGKILL');
      const hard = Date.now() + hardMs;
      while (alive(pid) && Date.now() < hard) await sleep(25);
    }
    if (alive(pid)) refuse(`still running ${graceMs + hardMs} ms after SIGTERM and SIGKILL`);
    this.discardSidecar(root); // the pid is PROVEN gone — its record is now a lie (crew#510)
  }

  /**
   * POST the daemon's own origin to the bridge's `/api/studio-origin` (#298), so the bridge's
   * `GET /` redirects a direct visitor into studio instead of the API-only fallback page.
   * At most one attempt per pooled bridge per process; 404/405 means the bridge predates the
   * endpoint (interactive < 0.8.0) and is an expected skip, any other failure is a warn — never
   * an error, because origin recording must never fail a proxy request.
   */
  private recordStudioOrigin(entry: PooledBridge): void {
    if (entry.originRecorded) return;
    entry.originRecorded = true;
    const origin = this.io.studioOrigin?.() ?? null;
    if (origin === null) return; // no origin to record (pool not bootstrapped from a listening daemon)
    const { host, port } = entry.bridge;
    const timeout = this.io.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
    void (async () => {
      try {
        const res = await fetch(`http://${host}:${port}/api/studio-origin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ origin }),
          signal: AbortSignal.timeout(timeout),
        });
        await res.arrayBuffer().catch(() => undefined); // drain, so the connection is released
        if (res.status === 404 || res.status === 405) {
          this.io.debug?.(
            `bridge at ${host}:${port} has no /api/studio-origin (interactive < 0.8.0) — skipping origin record`,
          );
        } else if (!res.ok) {
          this.io.log?.(`recording studio origin ${origin} with the bridge at ${host}:${port} failed: HTTP ${res.status}`);
        }
      } catch (err) {
        this.io.log?.(
          `recording studio origin ${origin} with the bridge at ${host}:${port} failed: ${(err as Error).message}`,
        );
      }
    })();
  }

  /** The lockfile points at a bridge that is alive, answering, and serving THIS root. */
  private async healthy(root: string): Promise<LiveBridge | null> {
    const lock = readLock(root);
    if (lock === null || !pidAlive(lock.pid)) return null;
    const timeout = this.io.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
    for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt++) {
      const identity = await bridgeIdentity(lock, timeout);
      if (identity !== null && resolve(identity) === root) return lock;
      // Only keep retrying while the pid still lives — a bridge that exited mid-probe is dead,
      // not slow, and burning the remaining attempts on it just delays the restart.
      if (!pidAlive(lock.pid)) return null;
      if (attempt < HEALTH_ATTEMPTS - 1) await sleep(300);
    }
    return null;
  }

  /**
   * Spawn a bridge for `root` and wait for it to answer. `replacing` is the pid just recycled
   * (see {@link adoptOrRecycle}). Before the new bridge is used — and before ANY sidecar is
   * written — it has to prove it is ours: not the recycled pid (that bridge was not stopped), and
   * the child this daemon spawned or one of its descendants (`npx` → shell → node, checked through
   * {@link spawnLineage}). A bridge somebody else started under our lockfile while we were
   * starting is refused (and our own spawn abandoned); one whose lineage cannot be read is used
   * but NOT recorded — a sidecar is a claim of ownership, and only a pid this daemon spawned earns it.
   */
  private async start(root: string, replacing?: number): Promise<LiveBridge> {
    try {
      // `npx` runs with cwd=root; a missing directory fails the spawn with an opaque error.
      mkdirSync(root, { recursive: true });
    } catch (err) {
      throw new BridgeUnavailableError(
        `interactive root ${root} is not usable: ${(err as Error).message}`,
        `create the docs root and retry: mkdir -p ${root} && ${serveCommand(root)}`,
      );
    }

    let spawnFailure: string | null = null;
    // F-042/F-043: the bridge gets THIS daemon's crew API and bus location on top of the daemon's
    // own env. The daemon's bound origin wins over an inherited WICKED_CREW_API — the bridge
    // validates project bindings against whatever it is told, and only this daemon has them.
    const key = this.io.credentials?.mint(root);
    const bridgeEnv = bridgeEnvFor(this.io, root);
    // …with the engine-only store variables restored to their boot values: the daemon's governance
    // store is the in-process engine's business, never the bridge's.
    // crew#509: a fresh token per spawn — the bridge's echo of it is the ownership proof.
    // (crew#1843) The daemon's raw Azure DevOps credential is not the bridge's: nothing it runs mints from it.
    const spawnToken = randomBytes(16).toString('hex');
    const exported: BridgeEnv = { ...bridgeEnv };
    delete exported.credId; // recorded in the sidecar, never exported
    const env: NodeJS.ProcessEnv = {
      ...forBridge(withoutAdoCredential(childEnvWithBootEstateDb())),
      ...exported,
      // (crew#2206) the origin plus the per-spawn credential, in the path: the bridge appends `/api/v1/...` to it.
      ...(key !== undefined && exported.WICKED_CREW_API !== undefined ? { WICKED_CREW_API: `${exported.WICKED_CREW_API}${BRIDGE_PATH_PREFIX}${key}` } : {}),
      [SPAWN_TOKEN_ENV]: spawnToken,
      WICKED_BRIDGE_LOCAL_PICKER: bridgeEnv.WICKED_BRIDGE_LOCAL_PICKER ?? '0',
    };
    const child = (this.io.spawn ?? defaultSpawn)(root, env);
    const childPid = child.pid; // undefined when the spawn failed synchronously — its 'error' follows
    // Detached + unref: the bridge is keyed by root and adoptable through its lockfile, so the
    // daemon never holds it as an awaited handle. It does NOT outlive crew (F-W1-103): the daemon's
    // shutdown reaps the wrapper and its server child, and a daemon that dies too hard for that
    // leaves a sidecar whose owner is gone — the next boot sweep reaps it (`core/bridge-reaper.ts`).
    child.on('error', (err) => {
      spawnFailure = err.message;
    });
    child.unref?.();
    const abandon = (): void => {
      this.io.credentials?.revoke(root);
      // Our own spawn, and only ever ours: whatever it was about to become is not wanted now.
      try {
        child.kill('SIGTERM');
      } catch {
        /* never started, or already gone */
      }
    };

    const deadline = Date.now() + (this.io.startTimeoutMs ?? START_TIMEOUT_MS);
    while (Date.now() < deadline) {
      if (spawnFailure !== null) {
        throw new BridgeUnavailableError(
          `could not spawn the interactive bridge in ${root}: ${spawnFailure}`,
          `install Node 22+ so \`npx\` is on PATH, then run: ${serveCommand(root)}`,
        );
      }
      const healthy = await this.healthy(root);
      if (healthy) {
        if (replacing !== undefined && healthy.pid === replacing) {
          abandon();
          this.io.log?.(`recycled interactive bridge pid ${replacing} for ${root} is still answering /api/health — it was not stopped`);
          throw new BridgeUnavailableError(
            `the recycled interactive bridge pid ${replacing} for ${root} is still answering; it was not stopped, so no replacement is started beside it`,
            `stop it yourself (kill ${replacing}) if no other crew daemon is using it, or give this daemon its own interactive ` +
              `root (the project's interactiveRoot setting); the next request starts a bridge for this one`,
          );
        }
        // crew#509: the bridge's own echo of the token decides first; the ps walk is the fallback
        // for a bridge that does not echo it (interactive before the token-aware release).
        const lineage =
          tokenLineage(healthy, spawnToken) ??
          (childPid === undefined ? 'unknown' : spawnLineage(healthy.pid, childPid, this.io.parentOf ?? parentPidOf));
        if (lineage === 'foreign') {
          abandon();
          this.io.log?.(
            `interactive bridge pid ${healthy.pid} took ${root}'s lockfile while this daemon was starting one (spawned pid ${childPid}); ` +
              `it is not ours — NOT recording it as crew's, and not using it`,
          );
          throw new BridgeUnavailableError(
            `a bridge this daemon did not start (pid ${healthy.pid}) took the lockfile in ${root} while this daemon was starting one`,
            `if that bridge is yours, use it as-is: it is on its own bus and crew API; otherwise stop it (kill ${healthy.pid}) — ` +
              `the next request starts a bridge for this daemon`,
          );
        }
        if (lineage === 'ours') {
          this.writeSidecar(root, healthy, bridgeEnv);
        } else {
          this.io.log?.(
            `cannot tell whether interactive bridge pid ${healthy.pid} for ${root} descends from the child this daemon spawned ` +
              `(pid ${childPid ?? '?'}); using it, but NOT recording it as crew's — a later daemon will adopt it with a warning rather than recycle it`,
          );
        }
        return healthy;
      }
      await sleep(150);
    }
    abandon();
    this.io.log?.(`interactive bridge for ${root} did not come up within the start budget`);
    throw new BridgeUnavailableError(
      `the interactive bridge for ${root} did not become healthy in time`,
      `run \`${serveCommand(root)}\` in a terminal to see the failure (or check ${join(root, '.wi-serve.log')})`,
    );
  }

  /** Adopting a crew-started bridge makes THIS daemon its owner (F-W1-103): rewrite the sidecar's
   *  `ownerPid` — pid, env and `startedAt` untouched — so the orphan sweeps, which reap a crew
   *  bridge whose owner daemon is gone, see it in use. A pre-crew#510 record is also stamped with
   *  the live bridge's instance marker here, which is the one moment that marker is provable
   *  without having spawned the bridge: the sidecar was just judged to be about THIS instance.
   *  Best-effort, like {@link writeSidecar}. */
  private claimSidecar(root: string, sidecar: CrewSidecar, live: LiveBridge): void {
    const mine = ownerIdentity();
    const marker =
      sidecar.bridgeStartedAt ?? (typeof live.startedAt === 'string' ? live.startedAt : undefined);
    if (
      sidecar.ownerPid === mine.ownerPid &&
      sidecar.ownerStartedAt === mine.ownerStartedAt &&
      sidecar.bridgeStartedAt === marker
    ) {
      return;
    }
    // What crew recorded at the spawn stays; only the owner identity changes hands.
    const recorded: CrewSidecar = {
      pid: sidecar.pid,
      env: sidecar.env,
      startedBy: sidecar.startedBy,
      startedAt: sidecar.startedAt,
      ...(marker !== undefined ? { bridgeStartedAt: marker } : {}),
      ...(sidecar.spawnToken !== undefined ? { spawnToken: sidecar.spawnToken } : {}),
    };
    try {
      writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify({ ...recorded, ...mine }, null, 2), 'utf8');
    } catch (err) {
      this.io.debug?.(`could not claim ${CREW_SIDECAR_NAME} in ${root}: ${(err as Error).message}`);
    }
  }

  /** Drop a sidecar that provably describes a bridge that is GONE (crew#510): the pid it names has
   *  been observed to belong to another process, or has been proven to have exited. Leaving it
   *  would let a later pid reuse read as crew's own bridge. Best-effort: the adopt-time checks
   *  above already refuse to trust it, so a file that cannot be removed costs a repeated warning,
   *  never a wrong decision. */
  private discardSidecar(root: string): void {
    try {
      rmSync(join(root, CREW_SIDECAR_NAME), { force: true });
    } catch (err) {
      this.io.debug?.(`could not remove the stale ${CREW_SIDECAR_NAME} in ${root}: ${(err as Error).message}`);
    }
  }

  /** Record which pid crew started and with which env, so a later adopt can tell ours from a
   *  sibling daemon's (see {@link adoptOrRecycle}). Only ever called for a pid whose lineage from
   *  this daemon's own spawn is PROVEN (see {@link start}). Best-effort: an unwritable sidecar only
   *  costs the adopt-time check, never the start. */
  private writeSidecar(root: string, bridge: LiveBridge, env: BridgeEnv): void {
    const sidecar: CrewSidecar = {
      pid: bridge.pid,
      env,
      startedBy: 'wicked-crew',
      startedAt: new Date().toISOString(),
      // The instance this record is about (crew#510) — the bridge's own lockfile marker, so a
      // later pid reuse cannot read as this bridge.
      ...(typeof bridge.startedAt === 'string' ? { bridgeStartedAt: bridge.startedAt } : {}),
      ...(typeof bridge.spawnToken === 'string' ? { spawnToken: bridge.spawnToken } : {}),
      ...ownerIdentity(),
    };
    try {
      writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify(sidecar, null, 2), 'utf8');
    } catch (err) {
      this.io.debug?.(`could not write ${CREW_SIDECAR_NAME} in ${root}: ${(err as Error).message}`);
    }
  }
}

/** Names a bridge may inherit from the daemon: the plumbing a node program and a headless browser need, and nothing else. */
const BRIDGE_ENV_ALLOW: readonly RegExp[] = [
  /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|TZ|TERM|TMPDIR|TEMP|TMP|PWD|HOSTNAME|DISPLAY|COLORTERM|NO_COLOR|FORCE_COLOR|CI)$/,
  /^LC_[A-Z_]+$/,
  /^XDG_[A-Z_]+$/,
  /^(NODE|NODE_[A-Z_]+|NPM_CONFIG_[A-Za-z0-9_]+|npm_config_[A-Za-z0-9_]+)$/,
  /^(HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|http_proxy|https_proxy|no_proxy|all_proxy)$/,
  /^(SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)$/,
  /^PLAYWRIGHT_[A-Z_]+$/,
  /^(LD_LIBRARY_PATH|FONTCONFIG_[A-Z_]+)$/, // a Linux or Nix host's libraries and fonts for the recorder's browser
  // Windows plumbing.
  /^(SystemRoot|SYSTEMROOT|SystemDrive|windir|COMSPEC|ComSpec|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|ProgramData|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS)$/,
  // The bridge's own: the per-spawn key and token crew hands it, its bus directory and its interactive settings.
  /^(WICKED_CREW_API|WICKED_BUS_DATA_DIR|WICKED_BRIDGE_SPAWN_TOKEN|WICKED_BRIDGE_LOCAL_PICKER)$/,
  /^WICKED_INTERACTIVE_[A-Z_]+$/,
  // The bridge's own settings (wicked-interactive reads `WI_*`, e.g. the directories an export may read assets from).
  /^WI_[A-Z_]+$/,
];
/** Even an allowed name is dropped when it reads as a credential or a store address (an `npm_config_` auth token, a proxy
 *  login in a `*_URL`), unless it is one of the bridge's own scoped values. */
const BRIDGE_ENV_CREDENTIAL = /(^NODE_TLS_REJECT_UNAUTHORIZED$|(^|_)KEY(_|$)|PASSPHRASE|(^|_)cert$|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|AUTH|_URL$|_URI$|^PG|DATABASE|_DB$|_DSN$)/i;
const BRIDGE_ENV_OWN: ReadonlySet<string> = new Set(['WICKED_CREW_API', 'WICKED_BRIDGE_SPAWN_TOKEN']);

/**
 * The daemon's environment as the bridge may hold it (crew#2213 follow-up: an ALLOWLIST, not a denylist). The bridge is a
 * third-party npm package, so it never holds a broad credential: not the team store's login in any spelling
 * (`WICKED_STORE_URL`, `WICKED_MEMORY_DB`, `WICKED_KNOWLEDGE_DB`, `WICKED_XEDGE_DB`, `PGPASSWORD`, `DATABASE_URL`...), not the
 * token-file path, not a seat's API key. It reaches crew through its per-spawn `WICKED_CREW_API` key and the store never.
 */
export function forBridge(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (!BRIDGE_ENV_ALLOW.some((re) => re.test(k))) continue;
    if (BRIDGE_ENV_CREDENTIAL.test(k) && !BRIDGE_ENV_OWN.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/** `npx wicked-interactive serve` in `<root>`, detached, stdio IGNORED (the bridge's own stdout/
 *  stderr — its `bus identity` and refusal lines — are discarded here; `GET /api/health` is the
 *  observable), with the env the pool computed (the daemon's own plus {@link BridgeEnv}). */
function defaultSpawn(root: string, env: NodeJS.ProcessEnv): ChildProcess {
  // crew#499: the installed binary on PATH, when it is inside the range, is the bridge — the
  // version the installer put on the machine is the one that runs.
  const bin = resolveInteractiveBinary(env);
  if (bin !== null) {
    return nodeSpawn(bin.path, ['serve', '--root', root], { cwd: root, detached: true, stdio: 'ignore', env: forBridge(withoutAdoCredential(childEnvWithBootEstateDb(env))) });
  }
  // The npx fallback resolves into the daemon's own cache under its state home, never the
  // operator's `~/.npm/_npx` (F-W4-110).
  env = { ...env, npm_config_cache: bridgeNpmCachePath() };
  // `--yes` is load-bearing: without it npx PROMPTS when the package is not installed, and a
  // daemon has no tty to answer with — the request would hang instead of failing to a 503.
  return nodeSpawn('npx', ['--yes', interactiveSpec(), 'serve', '--root', root], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    // The pool already restored the engine-only store variables; re-applied here so THIS spawn is
    // safe on its own terms too (idempotent — crew#495), the Azure DevOps credential with them (crew#1843).
    env: forBridge(withoutAdoCredential(childEnvWithBootEstateDb(env))),
  });
}
