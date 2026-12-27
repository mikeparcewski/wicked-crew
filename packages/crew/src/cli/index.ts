#!/usr/bin/env node
// Must be first: size libuv's pool before other imports can initialize it (crew#1495).
import '../core/threadpool.js';
import { performance } from 'node:perf_hooks';
import { join, dirname } from 'node:path';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Core } from 'wicked-core-ts';
import { CoreAdapter } from '../core/adapter.js';
import { exportLedgerPackageDir } from '../qe/ledger.js';
import { engineBusHandoff, type BusUnavailable } from '../core/engine-bus.js';
import { DISABLE_BACKGROUND_TASKS_ENV, ensureForegroundOnlyWorkers } from '../core/worker-env.js';
import { bridgeReaper, reapOrphansAtBoot, startOrphanSweep } from '../core/bridge-reaper.js';
import { defaultSeatFloor } from '../api/seat-container-login.js';
import { daemonSignalLog } from '../core/daemon-signal-log.js';
import { restartHook } from '../api/system-actions.js';
import { installDaemonShutdown, type ConformanceStopper } from '../core/shutdown.js';
import { describeThrown, installProcessGuards, type ProcessGuards } from '../core/process-guards.js';
import { startServer, type BootStages } from '../api/server.js';
import { defaultTokensPath, loadTokenFile, resolveAuthMode } from '../api/auth.js';
import { hostOption, isLoopbackBind, resolveBindHost } from './bind-host.js';
import { crewStateHome, setCrewStateHome, stateHomeOfDb } from '../projects/state-home.js';
import { assertWickedRootsOutsideStateHome, StateHomePlacementError } from '../projects/state-home-preflight.js';
import { CrewBusError, resolveCrewBus, type CrewBusLocation } from '../interactive/bus-location.js';
import {
  applyEmitOrigin,
  auditTeamDbSpec,
  emitOrigin,
  EMIT_DEADLETTER_ENGINE_ENV,
  ESTATE_DB_ENGINE_ENV,
  GOVERNANCE_DB_ENV,
  GOVERNANCE_DB_FLAG,
  GovernanceStoreError,
  isUrlSpec,
  legacyHomeOutboxPath,
  resolveGovernanceStore,
  type GovernanceStoreLocation,
} from '../core/governance-store.js';
import { probeLegacyOutbox, replayCommand } from '../api/governance-health.js';
import { crewPackageVersion, runGovernance } from './governance.js';
import { runQe } from './qe-migrate.js';
import { runAudit } from './audit-ship.js';
import { AuditShipper, setActiveShipper, stopActiveShipper } from '../team/shipper.js';
import { bootTeamGuard } from '../core/team-daemon-guard.js';
import { runMcpServer } from './mcp.js';
import { runToken } from './token.js';
import { runAppsCheck } from './apps-check.js';
import { runAppsProduce } from './apps-produce.js';
import { runInsightsFacts } from './insights-facts.js';
import { versionLines } from '../core/versions.js';
import { DAEMON_PORT_ENV, DEFAULT_DAEMON_PORT, daemonPortSource, resolveDaemonPort } from './port.js';
import { INTERACTIVE_DEFAULT_RANGE, INTERACTIVE_SPEC_ENV, resolveInteractiveSpec } from '../interactive/bridge-pool.js';
import { defaultInteractiveRoot, legacyHomeDocsNotice, recorderBrowsersPath } from '../interactive/bridge-root.js';
import { retireEnv, scrubRetiredEngineEnv } from '../core/retired-env.js';
import {
  INSTALL_SERVICE_FLAG,
  UNINSTALL_SERVICE_FLAG,
  argCarriesCredential,
  installService,
  installedService,
  listeningPid,
  runCommand,
  servicePlatform,
  uninstallService,
} from './service.js';
import { homedir } from 'node:os';
import { configureInstallerToolPath } from '../setup/tool-path.js';
import { DOMAIN_EXTRACTION_WORKFLOW, domainScopeOfWords } from '../api/domain-model.js';

const [, , command, ...argv] = process.argv;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

/** The `start` options that take a value — the token after one is that value, never a flag. */
const START_VALUE_FLAGS: ReadonlySet<string> = new Set(['--problem', '--human-confirm', '--workflow', '--repo', '--session', '--db', '--port', '--host', '--bus-db', '--governance-db', '--skip-qe-acceptance']);

/** `name` present AS AN OPTION: never the value of a preceding value-taking option, so
 *  `--problem --reduced-assurance` is a problem text, not an opt-in (codex r2 on crew#923). */
function optionPresent(args: string[], name: string, valueFlags: ReadonlySet<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return true;
    if (valueFlags.has(args[i]!)) i++; // the next token is this option's value (codex r3)
  }
  return false;
}

/** The value of option `name`, read AS AN OPTION (never the value of a preceding value-taking
 *  option): `undefined` when absent, `null` when present without a value (end of argv, or a token
 *  that is itself an option). */
function optionValue(args: string[], name: string, valueFlags: ReadonlySet<string>): string | null | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) {
      const v = args[i + 1];
      return v === undefined || v.startsWith('--') ? null : v;
    }
    if (valueFlags.has(args[i]!)) i++;
  }
  return undefined;
}

/** `true` when an env var is set to a falsy string: "", "0", "false", "no", "off" (case-insensitive, trimmed).
 *  An empty / whitespace-only value is treated as falsy so `VAR=` (common shell unset idiom) disables the feature. */
function isFalsy(val: string | undefined): boolean {
  if (val === undefined) return false;
  const v = val.trim().toLowerCase();
  return v === '' || v === '0' || v === 'false' || v === 'no' || v === 'off';
}

interface BootstrapOpts {
  dbPath: string;
  port: number;
  /** `--host`: the address to bind; `undefined` = the default loopback bind (see `bind-host.ts`). */
  host: string | undefined;
  stub: boolean;
  engineExec: boolean;
  busDbPath: string;
  preRuleExecBusDbPath: string;
  /** The CROSS-PRODUCT bus (F-043): the interactive seams, the project bus, the /ws relay AND the
   *  spawned bridge meet here — see `interactive/bus-location.ts` for the resolution. */
  crewBus: CrewBusLocation;
  /** The governance store + dead-letter outbox handed to the engine (crew#495 / F-022):
   *  `--governance-db` › `WICKED_CREW_GOVERNANCE_DB` › an inherited `WICKED_ESTATE_DB` › the
   *  daemon's OWN `<core db>.governance/governance.db` — see `core/governance-store.ts`. */
  governanceStore: GovernanceStoreLocation;
  /** DEFAULT ON (#261): answer project-bound wicked-interactive doc.created with a governed draft run. */
  interactiveDraftEvents: boolean;
  /** DEFAULT ON (#261): answer wicked-interactive structural feedback handoffs with a governed edit run. */
  interactiveEditEvents: boolean;
  interactiveThemeEvents: boolean;
  interactiveReviewEvents: boolean;
  /** DEFAULT ON (CREW-UX-5): answer wicked-interactive conversational iteration asks (chat.posted) with a governed revision run. */
  interactiveChatEvents: boolean;
  /** Seat roster override for the draft/edit/chat runs (JSON array); `undefined` = production roster. */
  interactiveSeats: string | undefined;
}

/** Durable DEFAULT state home (~/.wicked-crew) — runs/evidence must survive a reboot, which the
 * OS temp dir explicitly does not. Created on demand, and ONLY on the default path: `??` keeps
 * this call out of a `--db` boot entirely (crew#353's E2E gate — an isolated daemon must not even
 * `mkdir` the operator's real `~/.wicked-crew`). Resolves through the shared state-home seam;
 * at parse time no `--db` has been threaded yet, so this IS the homedir default. */
function stateHome(): string {
  const dir = crewStateHome();
  mkdirSync(dir, { recursive: true });
  return dir;
}

function parseBootstrap(args: string[]): BootstrapOpts {
  const dbPath = flag(args, '--db') ?? join(stateHome(), 'core.db');
  // F-W1-101: the ONE daemon-port resolver — `status`/`gate` resolve the same way (cli/port.ts).
  const port = resolveDaemonPort(args);
  const hostOpt = hostOption(args, START_VALUE_FLAGS);
  if (hostOpt.equalsForm) {
    console.error('[crew] write the bind address as `--host <addr>` (a space, not `=`): `--host=...` is not read, and the daemon would start where you did not ask.');
    process.exit(1);
  }
  const bind = resolveBindHost(hostOpt.value, {
    authMode: () => resolveAuthMode(),
    tokenCount: () => loadTokenFile(defaultTokensPath(), () => undefined).size,
  }, hostOpt.present);
  if ('refusal' in bind) {
    console.error(`[crew] ${bind.refusal}`);
    process.exit(1);
  }
  if (bind.host !== undefined && !isLoopbackBind(bind.host)) {
    console.error('[crew] listening beyond this machine over plain HTTP: bearer tokens cross the network in the clear. Put a TLS reverse proxy in front, or restrict the port with a firewall (docs/auth.md).');
  }
  const stub = hasFlag(args, '--stub') || process.env['WICKED_CORE_STUB'] === '1';
  // OPT-IN: arm the event-driven execution-mediation seam (default OFF → in-process path).
  // `--engine-exec` flag or WICKED_BUS_EXEC env turns it on. It mediates over the daemon's ONE bus
  // (`crewBus` below — DES-TEAMING-002 T0), the file the engine is handed on every boot.
  const engineExec =
    hasFlag(args, '--engine-exec') ||
    (process.env['WICKED_BUS_EXEC'] !== undefined && process.env['WICKED_BUS_EXEC'] !== '');
  // An explicit bus db (--bus-db / WICKED_BUS_DB) — the first choice of the crew bus below.
  const explicitBusDb = flag(args, '--bus-db') ?? process.env['WICKED_BUS_DB'];
  // The CROSS-PRODUCT bus (acceptance findings F-042/F-043) — the interactive seams, the project
  // bus, the /ws relay (which used to open wicked-bus's default REGARDLESS of --bus-db) and the
  // bridge crew spawns (handed the directory as WICKED_BUS_DATA_DIR, bridge-pool.ts) all meet on
  // ONE db: an explicit --bus-db / WICKED_BUS_DB, else WICKED_BUS_DATA_DIR, else the daemon's OWN
  // `<core db>.bus/bus.db` — a sidecar of the core db, so two daemons on one host never share a
  // bus by default. `interactive/bus-location.ts` says why a sidecar and not `<state home>/bus/`.
  let crewBus: CrewBusLocation;
  try {
    crewBus = resolveCrewBus({
      explicitDb: explicitBusDb,
      envDataDir: process.env['WICKED_BUS_DATA_DIR'],
      coreDbPath: dbPath,
    });
  } catch (err) {
    // An explicit bus db the bridge could never share is a CONFIG error — refuse to boot rather
    // than run a daemon and its bridge on two buses (codex on crew#506).
    if (!(err instanceof CrewBusError)) throw err;
    console.error(`[crew] ${err.message}`);
    process.exit(1);
  }
  // The governance store (crew#495 / F-022). The engine's emit seam writes every `wicked.*`
  // governance event — conformance claims, phase transitions, rule lifecycle — to the estate store
  // named by WICKED_ESTATE_DB, and `serve` never set it: on every default install EVERY such event
  // dead-lettered to an outbox under the operator's HOME, silently. Resolution: an explicit
  // --governance-db / WICKED_CREW_GOVERNANCE_DB, else an inherited WICKED_ESTATE_DB (the engine's
  // own variable, honoured), else the daemon's OWN `<core db>.governance/governance.db` — a sidecar
  // for the same fence reason as the bus above. The dead-letter outbox lives in that sidecar too
  // (an explicit WICKED_APPS_EMIT_DEADLETTER wins), never under HOME.
  const governanceDbFlag = flag(args, GOVERNANCE_DB_FLAG);
  if (hasFlag(args, GOVERNANCE_DB_FLAG) && (governanceDbFlag === undefined || governanceDbFlag.startsWith('-'))) {
    console.error(`${GOVERNANCE_DB_FLAG} requires a value (got: ${governanceDbFlag ?? '(missing)'})`);
    process.exit(1);
  }
  if (governanceDbFlag !== undefined && argCarriesCredential(governanceDbFlag)) {
    console.warn(
      `[crew] ${GOVERNANCE_DB_FLAG} carries a password, which any process listing on this machine can read; use WICKED_CREW_GOVERNANCE_DB in the environment instead (crew#2155)`,
    );
  }
  let governanceStore: GovernanceStoreLocation;
  try {
    governanceStore = resolveGovernanceStore({
      flagDb: governanceDbFlag,
      envCrewDb: process.env[GOVERNANCE_DB_ENV],
      envEstateDb: process.env[ESTATE_DB_ENGINE_ENV],
      envOutbox: process.env[EMIT_DEADLETTER_ENGINE_ENV],
      coreDbPath: dbPath,
      busDbPath: crewBus.dbPath,
      runtime: process.env['WICKED_RUNTIME'],
      teamStoreUrl: process.env['WICKED_STORE_URL'],
      teamGovernanceSupported: CoreAdapter.copyGovernanceEventsSupported(),
    });
  } catch (err) {
    // A store the engine cannot honour (a URL spec on the SQLite-only emit seam) or must not share
    // (the core db, the bus db) is a CONFIG error — refuse to boot rather than run a daemon that
    // dead-letters every governance event or puts a second writer on the actor's store.
    if (!(err instanceof GovernanceStoreError)) throw err;
    console.error(`[crew] ${err.message}`);
    process.exit(1);
  }
  if (process.env['WICKED_RUNTIME']?.trim().toLowerCase() === 'team' && governanceStore.source === 'core-db-sidecar') {
    console.warn(
      CoreAdapter.copyGovernanceEventsSupported()
        ? '[crew] team profile without a usable WICKED_STORE_URL: the governance records stay on this machine (SQLite), not the team store (crew#2155)'
        : '[crew] team profile: the governance records stay on this machine (SQLite) because the linked wicked-core-ts cannot write them to the team store yet; upgrade it to share them (crew#2155)',
    );
  }
  // DEFAULT ON (closes #261): answer wicked-interactive's `doc.created` (kind:source) with a
  // governed `interactive-draft` run. The bus is already required for the project bridge.
  // Project-bound docs launch FILED runs; unbound (Unfiled) docs launch unfiled governed runs
  // (CREW-UX-4 — slice U made Unfiled first-class, so nothing else answers them). Opt-out:
  //   --no-interactive-draft-events   or   WICKED_INTERACTIVE_DRAFT_EVENTS=0|false|no|off|""
  // The bus is the daemon's one crew bus (`crewBus` below), reached through the engine.
  const interactiveDraftEvents =
    !hasFlag(args, '--no-interactive-draft-events') &&
    !isFalsy(process.env['WICKED_INTERACTIVE_DRAFT_EVENTS']);
  // DEFAULT ON (closes #261, same rationale): answer wicked-interactive's structural feedback
  // handoffs (`feedback.processed`, awaiting_structural > 0) with a governed `interactive-edit`
  // run. Opt-out: --no-interactive-edit-events or WICKED_INTERACTIVE_EDIT_EVENTS=0|false|no|off|""
  const interactiveEditEvents =
    !hasFlag(args, '--no-interactive-edit-events') &&
    !isFalsy(process.env['WICKED_INTERACTIVE_EDIT_EVENTS']);
  // DEFAULT ON (EP-C4, same rationale): learn a document's theme from a grabbed page with a
  // governed `interactive-theme` run, validated before interactive applies it. Opt-out:
  // --no-interactive-theme-events or WICKED_INTERACTIVE_THEME_EVENTS=0|false|no|off|""
  const interactiveThemeEvents =
    !hasFlag(args, '--no-interactive-theme-events') &&
    !isFalsy(process.env['WICKED_INTERACTIVE_THEME_EVENTS']);
  // DEFAULT ON (EP-C2, same rationale): answer "Review this page" (`review.requested`) with one
  // governed `interactive-review` run — the four reviewers, never the document's own authors.
  // Opt-out: --no-interactive-review-events or WICKED_INTERACTIVE_REVIEW_EVENTS=0|false|no|off|""
  const interactiveReviewEvents =
    !hasFlag(args, '--no-interactive-review-events') &&
    !isFalsy(process.env['WICKED_INTERACTIVE_REVIEW_EVENTS']);
  // DEFAULT ON (CREW-UX-5, same rationale): answer wicked-interactive's conversational
  // iteration asks (`chat.posted`, role:user on an existing kind:source doc) with a governed
  // `interactive-chat` run — the doc thread's plain send had NO answerer since the ad-hoc
  // assist agent retired. Opt-out:
  //   --no-interactive-chat-events or WICKED_INTERACTIVE_CHAT_EVENTS=0|false|no|off|""
  const interactiveChatEvents =
    !hasFlag(args, '--no-interactive-chat-events') &&
    !isFalsy(process.env['WICKED_INTERACTIVE_CHAT_EVENTS']);
  // Deterministic-worker override for harnesses (a JSON AgenticCli array); unset = the roster.
  const interactiveSeats = process.env['WICKED_INTERACTIVE_SEATS'];
  // DES-TEAMING-002 T0: ONE bus per daemon. The engine (`WICKED_BUS_DB`, every boot), exec
  // mediation (when armed) and crew's cross-product seams all use the resolved crew bus, so
  // `--bus-db X` wins for all of them. (Exec mediation used to default to a crew-private
  // `<state home>/bus.db` — a second bus file the seams never read.)
  const busDbPath = crewBus.dbPath;
  // (program DES-PLUGIN-EVENTS §3.1, DES-POWER-MODE) The daemon serves plugins and studio one durable
  // run stream: the engine mirrors a run's lifecycle and power events onto this bus as `wicked.run.*`
  // (opt-in in the engine; `WICKED_RUN_MIRROR=0` keeps it off).
  if (process.env['WICKED_RUN_MIRROR'] === undefined) process.env['WICKED_RUN_MIRROR'] = '1';
  // Pre-T0 exec bus, ONLY for an engine that predates the one-connection rule (see bootstrap):
  // such an engine must not share crew's bus file, so it keeps its old crew-private default.
  // Remove with the fallback once crew's wicked-core-ts floor carries `Core.busConnectionStats`.
  const preRuleExecBusDbPath = flag(args, '--bus-db') ?? process.env['WICKED_BUS_DB'] ?? join(stateHomeOfDb(dbPath), 'bus.db');
  return {
    dbPath, port, host: bind.host, stub, engineExec, busDbPath, preRuleExecBusDbPath, crewBus, governanceStore,
    interactiveDraftEvents, interactiveEditEvents, interactiveThemeEvents, interactiveReviewEvents, interactiveChatEvents,
    interactiveSeats,
  };
}

/** Probe a bus file before the engine spawns — its directory made, the file created or opened: a
 *  plain file open, NOT a SQLite connection (crew opens none, core/bus.ts). No connection in this
 *  process holds the file yet (the engine has not spawned), so the close here drops nobody's
 *  locks. The reason when it cannot, else `undefined`. */
function probeBusFile(dbPath: string): BusUnavailable | undefined {
  try {
    mkdirSync(dirname(dbPath), { recursive: true });
    closeSync(openSync(dbPath, 'a'));
    return undefined;
  } catch (err) {
    return { dbPath, reason: err instanceof Error ? err.message : String(err), kind: 'probe_open' };
  }
}

let adapterRef: CoreAdapter | undefined;

/**
 * Boot the daemon. `bootStartedAt` is `main()`'s clock (the same instant `startupMs` counts from), so
 * the stages handed back are an EXCLUSIVE breakdown of `startupMs`: `preflight` (everything here
 * before the engine — bridges on PATH, state home, root preflight, bus/governance probes, the
 * legacy-outbox probe), `engine`, then the server's own stages (`api/server.ts` BootStageClock).
 */
async function bootstrap(opts: BootstrapOpts, bootStartedAt: number = performance.now()): Promise<{ adapter: CoreAdapter; port: number; stages: BootStages }> {
  configureInstallerToolPath();
  // C5: governed seats run in containers (the engine's headless carrier in a hardened seat
  // container; ACP is gone from the seats). Set BEFORE the engine exists, so it and crew's
  // sign-in routes read one value. An operator's WICKED_SEAT_FLOOR=host keeps the interim host floor.
  const floor = defaultSeatFloor();
  if (floor.toLowerCase() !== 'container') {
    console.warn(`[crew] WICKED_SEAT_FLOOR=${floor} — governed seats run on the interim HOST floor, not in containers`);
  }
  // crew#844: a worker turn may not end with its commands still running in the background — the
  // evidence would never reach the attempt record. Inherited by every seat; an operator value wins.
  const foreground = ensureForegroundOnlyWorkers();
  if (!foreground.defaulted && foreground.value !== '1') {
    console.warn(`[crew] ${DISABLE_BACKGROUND_TASKS_ENV}=${foreground.value} — claude workers may end a turn with background tasks still running; their results will not reach the attempt record (crew#844)`);
  }
  // Every crew-side durable store follows the SAME state home as the core db (crew#330 for the
  // project graphs, crew#353 for the project settings): a daemon isolated with
  // `--db $SCRATCH/core.db` must not write 40+ MB graphs — or the operator's project settings —
  // into the developer's real ~/.wicked-crew. Without --db the resolved parent IS ~/.wicked-crew,
  // so the default daemon is byte-identical; the explicit settings-store override
  // (WICKED_CREW_PROJECT_SETTINGS) still outranks this (crew#2013 retired the graph-root one).
  setCrewStateHome(stateHomeOfDb(opts.dbPath));
  // wicked-core#411 / crew#497 (F-RC1-011): refuse to boot with a `WICKED_*` root variable pointed
  // inside that state home — BEFORE the engine spawns and before any seam seeds anything there
  // (`createServer` re-asserts it for library boots). The rig's `WICKED_WORKFLOWS_DIR=<state
  // home>/workflows` made crew seed drop-in defs into an entry the fence could not classify, and
  // every worker launch was refused — at each run's first worker, while the daemon booted green.
  // The message names the variable, the entry it would create and the remedy; exit 1 like every
  // other configuration error above.
  try {
    assertWickedRootsOutsideStateHome(process.env, crewStateHome());
  } catch (err) {
    if (!(err instanceof StateHomePlacementError)) throw err;
    console.error(`[crew] ${err.message}`);
    process.exit(1);
  }
  const { crewBus } = opts;
  console.error(`[crew] cross-product bus: ${crewBus.dbPath} (${crewBus.source})`);
  // DES-TEAMING-002 T0: learn BEFORE the engine spawns whether the bus file opens at all (the
  // engine's SQLite does not create a missing parent). It does not → ONE line, the engine is
  // handed no bus (it runs un-teamed), crew's seams do not arm (they reach the bus only through
  // the engine, core/bus.ts), and /health.warnings carries the notice.
  const busUnavailable = probeBusFile(crewBus.dbPath);
  if (busUnavailable !== undefined) {
    console.error(
      `[crew] bus unavailable: cannot open ${crewBus.dbPath} (${busUnavailable.reason}) — the engine runs without a bus (un-teamed)` +
        (opts.engineExec ? '; --engine-exec is off' : ''),
    );
  }
  // The governance store (crew#495): say which rule won, stamp the origin the engine copies onto
  // any dead letter it spools, and point at a pre-fix outbox under HOME if one is still sitting
  // there — the adapter exports the store/outbox variables to the engine before it spawns.
  const { governanceStore } = opts;
  console.error(
    `[crew] governance store: ${governanceStore.displayPath} (${governanceStore.source}); ` +
      `dead letters: ${governanceStore.outboxPath} (${governanceStore.outboxSource})`,
  );
  // (crew#2155) The audit shipper: in the team profile, on an engine that can append team records, the audit trail, the decision
  // ledger and the broker ledger reach the team store from their files (the files stay: they are the write-ahead buffer).
  {
    const spec = auditTeamDbSpec(process.env, CoreAdapter.appendTeamRecordsSupported());
    if (spec !== null) {
      const shipper = new AuditShipper({
        stateHome: stateHomeOfDb(opts.dbPath),
        append: (kind, json, dryRun) => CoreAdapter.appendTeamRecords(spec, kind, json, dryRun),
      });
      setActiveShipper(shipper);
      shipper.start();
      console.error('[crew] audit shipper: audit trail, decisions and broker ledger are shipped to the team store');
    } else if (process.env['WICKED_RUNTIME']?.trim().toLowerCase() === 'team' && !CoreAdapter.appendTeamRecordsSupported()) {
      console.warn('[crew] team profile: the audit trail, decisions and broker ledger stay on this machine because the linked wicked-core-ts cannot append team records yet (crew#2155)');
    }
  }
  // The interactive bridge crew will spawn (F-081): the default range, or the operator's
  // WICKED_INTERACTIVE_SPEC when it is a semver range — an invalid value is named and ignored.
  // (crew#2155, O1) One daemon per team store: claim it, or refuse to start.
  if (process.env['WICKED_RUNTIME']?.trim().toLowerCase() === 'team') {
    const go = await bootTeamGuard({
      claim: () => CoreAdapter.claimTeamDaemon(),
      live: () => CoreAdapter.teamDaemonLive(),
      env: process.env,
      log: (l) => console.error(l),
      exit: (c) => process.exit(c),
    });
    if (!go) process.exit(1); // a refusal already exited; this only keeps the control flow honest
  }
  const interactive = resolveInteractiveSpec();
  console.error(
    `[crew] interactive bridge: npx ${interactive.spec} (${interactive.source === 'env' ? `${INTERACTIVE_SPEC_ENV} override` : 'default range'})` +
      (interactive.rejected === undefined
        ? ''
        : ` — ${INTERACTIVE_SPEC_ENV}=${JSON.stringify(interactive.rejected)} is not a semver range (^0.18.0, 0.18.0, >=0.18.0 <1.0.0) and was ignored`),
  );
  if (interactive.belowFloor === true) {
    console.warn(
      `[crew] ${INTERACTIVE_SPEC_ENV}=${interactive.range} is BELOW crew's need floor ${INTERACTIVE_DEFAULT_RANGE}: the override is ` +
        'honoured, but routes and frames crew relies on may be missing on that release (the demo import arrived in 0.13.0, ' +
        'the theme-source upload in 0.14.1, the expect_head landing check a chat-made draft relies on in 0.15.0, a demo ' +
        'cut\'s history and restore in 0.16.0, the loopback-only bind in 0.16.1, recordings under a dot directory in 0.16.2, ' +
        'the chapter ops a chat\'s cut card sends in 0.17.0, and a saved editor kind and a PDF export that contacts no outside ' +
        'host by default in 0.18.0)',
    );
  }
  // D-L7-1 / BC-49 (0.7.35): the shared default docs root and the recorder browsers both live under
  // this daemon's state home now — say where, and say ONCE if documents were left under the old
  // HOME default (they are not moved; the notice carries the remedy).
  console.error(`[crew] interactive default docs root: ${defaultInteractiveRoot()} · recorder browsers: ${recorderBrowsersPath()}`);
  const legacyDocs = legacyHomeDocsNotice();
  if (legacyDocs !== null) console.warn(`[crew] interactive: ${legacyDocs}`);
  // crew#2013: a retired variable the host still sets is named once, with what replaced it (it is not read).
  // Before createServer: a moved store file is copied to the state home before any store loads.
  for (const note of retireEnv()) console.warn(`[crew] ${note}`);
  scrubRetiredEngineEnv();
  const crewVersion = crewPackageVersion();
  applyEmitOrigin(emitOrigin({ version: crewVersion, pid: process.pid, coreDbPath: opts.dbPath }));
  const legacyOutbox = await probeLegacyOutbox(legacyHomeOutboxPath(), governanceStore.coreDbPath);
  if (legacyOutbox !== null && legacyOutbox.path !== governanceStore.outboxPath) {
    if (legacyOutbox.scope === 'host') {
      // Cannot be attributed to this daemon (F-2R2-006; #533 review F-3 wording): an isolated state
      // home shares HOME with every daemon on the host. Inspect read-only; the replay is withheld —
      // it would import another daemon's dead letters.
      console.error(
        `[crew] a pre-fix dead-letter outbox exists at ${legacyOutbox.path} (${legacyOutbox.bytes} bytes) — ` +
          'found under HOME — shared across daemons on this host; cannot be attributed to this daemon (its state home is ' +
          `${stateHomeOfDb(governanceStore.coreDbPath)}); inspect read-only with ${replayCommand(legacyOutbox.path, null)} --dry-run; ` +
          'replay into this store is withheld',
      );
    } else {
      console.warn(
        `[crew] a pre-fix dead-letter outbox exists under HOME at ${legacyOutbox.path} (${legacyOutbox.bytes} bytes) — ` +
          `governance events this daemon's earlier versions could not store; inspect with ${replayCommand(legacyOutbox.path, governanceStore)} --dry-run, ` +
          'then replay it into this daemon\'s store with the same command',
      );
    }
  }
  // An engine that predates the one-connection rule opens-and-closes its bus connections; on the
  // file crew's seams hold, that drops their locks (F-E2E-021). Such an engine gets exactly the
  // pre-T0 handoff: no bus on a default boot; under --engine-exec its old crew-private bus.
  const engineRule = CoreAdapter.engineHoldsBusConnection();
  if (!engineRule) {
    console.error(
      '[crew] the linked wicked-core-ts predates the one-connection bus rule (DES-TEAMING-002 T0) — the engine is not handed the daemon bus' +
        (opts.engineExec ? `; --engine-exec mediates over ${opts.preRuleExecBusDbPath}` : ''),
    );
  }
  // The pre-T0 exec bus is probed too when it is the one the engine would get: an unavailable bus
  // dominates every branch (core/engine-bus.ts).
  const preRuleExecUnavailable =
    !engineRule && opts.engineExec
      ? opts.preRuleExecBusDbPath === crewBus.dbPath
        ? busUnavailable
        : probeBusFile(opts.preRuleExecBusDbPath)
      : undefined;
  if (preRuleExecUnavailable !== undefined && opts.preRuleExecBusDbPath !== crewBus.dbPath) {
    console.error(
      `[crew] bus unavailable: cannot open ${opts.preRuleExecBusDbPath} (${preRuleExecUnavailable.reason}) — the engine runs without a bus (un-teamed); --engine-exec is off`,
    );
  }
  const { engineExec, ...engineBus } = engineBusHandoff({
    engineRule,
    engineExec: opts.engineExec,
    busDbPath: opts.busDbPath,
    busUnavailable,
    preRuleExecBusDbPath: opts.preRuleExecBusDbPath,
    preRuleExecUnavailable,
  });
  // crew#741: the engine stage — the Core construction (engine spawn, core/governance store open) —
  // timed apart from the server's own stages so a slow boot names its stage. The native addon itself
  // is loaded when `core/adapter.ts` is imported, before `main()` starts its clock: not in any stage
  // and not in `startupMs`.
  // crew#951: the QE unit records with crew's own wicked-ledger (WICKED_LEDGER_PKG_DIR), set
  // before the engine spawns any worker.
  exportLedgerPackageDir();
  const tEngine = performance.now();
  const preflightMs = Math.round(tEngine - bootStartedAt);
  const adapter = new CoreAdapter({
    dbPath: opts.dbPath,
    stub: opts.stub,
    engineExec,
    ...engineBus,
    governanceStore,
  });
  const engineMs = Math.round(performance.now() - tEngine);
  adapterRef = adapter;
  const serverOptions = {
    ...(opts.interactiveDraftEvents
      ? {
          interactiveDraftEvents: {
            enabled: true,
            // The cross-product bus (F-043): explicit --bus-db / WICKED_BUS_DB › WICKED_BUS_DATA_DIR › <core db>.bus.
            dbPath: crewBus.dbPath,
            ...(opts.interactiveSeats !== undefined ? { clisJson: opts.interactiveSeats } : {}),
          },
        }
      : {}),
    ...(opts.interactiveEditEvents
      ? {
          interactiveEditEvents: {
            enabled: true,
            dbPath: crewBus.dbPath,
            ...(opts.interactiveSeats !== undefined ? { clisJson: opts.interactiveSeats } : {}),
          },
        }
      : {}),
    ...(opts.interactiveThemeEvents
      ? {
          interactiveThemeEvents: {
            enabled: true,
            dbPath: crewBus.dbPath,
            ...(opts.interactiveSeats !== undefined ? { clisJson: opts.interactiveSeats } : {}),
          },
        }
      : {}),
    ...(opts.interactiveReviewEvents
      ? {
          interactiveReviewEvents: {
            enabled: true,
            dbPath: crewBus.dbPath,
            ...(opts.interactiveSeats !== undefined ? { clisJson: opts.interactiveSeats } : {}),
          },
        }
      : {}),
    ...(opts.interactiveChatEvents
      ? {
          interactiveChatEvents: {
            enabled: true,
            dbPath: crewBus.dbPath,
            ...(opts.interactiveSeats !== undefined ? { clisJson: opts.interactiveSeats } : {}),
          },
        }
      : {}),
    // Projects (DES-PROJECT-001): default-ON, loud-non-fatal. Bus-db resolution follows the
    // cross-product seams above — `wicked.crew.project.*`, the interactive activity bridge and the
    // /ws relay are cross-product traffic, and the bridge crew spawns must meet them on ONE db
    // (F-043) — NOT the exec seam's crew-private fallback.
    projectEvents: { dbPath: crewBus.dbPath },
    interactiveWsRelay: { dbPath: crewBus.dbPath },
    // F-042/F-043: what the spawned bridge is told — the bus dir this daemon's seams read, and the
    // daemon's own origin (resolved by the pool from the bound address).
    interactiveBridge: { busDataDir: crewBus.dataDir },
    // crew#1145: listen first, then verify / publish the skills snapshot in the background (the
    // seam reads `publishing`; every launch waits for it). It held the port for 50 s on the rig.
    skills: { background: true },
  };
  const { port, stages: serverStages } = await startServer(
    adapter,
    opts.port,
    opts.host,
    Object.keys(serverOptions).length > 0 ? serverOptions : undefined,
  );
  // Now that the port is known, complete the origin stamp (the engine reads it at emit time).
  applyEmitOrigin(emitOrigin({ version: crewVersion, pid: process.pid, coreDbPath: opts.dbPath, port }));
  installShutdownHandlers();
  const stages: BootStages = { preflight: preflightMs, engine: engineMs, ...serverStages };
  // One stderr line beside the other `[crew]` boot lines: where the seconds went (crew#741) — the
  // stages are exclusive and sum to `startupMs` within rounding (each stage is rounded on its own)
  // and the two prints that follow (a few ms; a diagnosis tool, not an invariant — codex on #846).
  // On a boot whose baseline env already verified, `venv` reads 0ms — no `uv sync` re-ran.
  console.error(`[crew] boot stages: ${Object.entries(stages).map(([name, ms]) => `${name} ${ms}ms`).join(' · ')}`);
  return { adapter, port, stages };
}

/** crew#1145: the daemon's exit-reason guards (`serve` only) — `null` for every other verb. */
let processGuards: ProcessGuards | null = null;

function installShutdownHandlers(): void {
  const { restart } = installDaemonShutdown({
    on: (event, fn) => { process.on(event, fn); },
    // crew#1835: the engine's install-time conformance harness runs in its own process group; stop it on the way out.
    core: Core as unknown as ConformanceStopper,
    // The ACP bridges (crew#285: the engine's in-memory kill handles die with the daemon) and the interactive bridge
    // trees the pool spawned (F-W1-103: the npm wrapper AND its server child): SIGTERM, a ~2 s grace, then SIGKILL.
    reap: async () => { await bridgeReaper.shutdown(); },
    // wicked-core#2101: the engine drains each run's held output into its durable log before the exit.
    stopEngine: async () => adapterRef?.stopEngine(),
    canStopEngine: () => adapterRef?.canStopEngine() ?? false,
    sweepSync: () => bridgeReaper.sweepSync(),
    close: () => {
      stopActiveShipper();
      return adapterRef?.close();
    },
    exit: (code) => process.exit(code),
    onSignal: (signal) => {
      const at = Date.now();
      daemonSignalLog.record(signal, at);
      processGuards?.noteExitReason(`received ${signal} at ${new Date(at).toISOString()}`);
      console.warn(`[daemon] received ${signal} at ${new Date(at).toISOString()} pid=${process.pid} (sender pid unavailable in Node signal callbacks) (crew#411)`);
    },
  });
  restartHook.request = restart;
}

function printReady(fields: Record<string, unknown>): void {
  // Machine-readable readiness marker for evidence harnesses.
  process.stdout.write(`WICKED_CREW_READY ${JSON.stringify(fields)}\n`);
}

async function main(): Promise<void> {
  const t0 = performance.now();

  // crew#493 (F-003): `wicked-crew --version` answered "Unknown command". The three lines are the
  // versions of THIS install (never the daemon on a port — that is `GET /api/v1/diagnostics`).
  if (command === 'version' || command === '--version' || command === '-V') {
    console.log(versionLines().join('\n'));
    return;
  }

  // Crew derives state, sidecars and service arguments from --db before opening Core.
  // Reject URLs here so credentials never become directories, logs or service configuration.
  if (command === 'serve' || command === 'start' || command === 'resume') {
    for (const [i, arg] of argv.entries()) {
      const value = arg === '--db' ? argv[i + 1] : arg.startsWith('--db=') ? arg.slice(5) : undefined;
      if (value !== undefined && isUrlSpec(value.trim())) {
        console.error('[crew] --db requires a local Core file or :memory:. For team governance use WICKED_RUNTIME=team and WICKED_STORE_URL.');
        process.exitCode = 2;
        return;
      }
    }
  }

  if (command === 'serve') {
    if (hasFlag(argv, '--help') || hasFlag(argv, '-h')) {
      console.log(
        'Usage: wicked-crew serve [options]\n' +
        '\n' +
        'Start the wicked-crew daemon.\n' +
        '\n' +
        'Options:\n' +
        `  --port <n>                      Port to listen on (default: ${DEFAULT_DAEMON_PORT}, env: ${DAEMON_PORT_ENV})\n` +
        '  --host <addr>                   Address to bind (default 127.0.0.1: this machine only). Opt-in: a non-loopback\n' +
        '                                  address is refused unless WICKED_CREW_AUTH=required (or WICKED_RUNTIME=team) is on\n' +
        '                                  and at least one token is registered (docs/auth.md, "Reaching the daemon")\n' +
        '  --db <path>                     Local Core database path (default: ~/.wicked-crew/core.db)\n' +
        '  --bus-db <path>                 The daemon\'s ONE bus (env: WICKED_BUS_DB): the engine, --engine-exec, the\n' +
        '                                  interactive/project seams, the /ws relay and the bridge crew spawns\n' +
        '                                  (default: $WICKED_BUS_DATA_DIR/bus.db, else <core db>.bus/bus.db)\n' +
        '  --governance-db <path>          Governance store the engine writes conformance claims, phase transitions and\n' +
        '                                  rule-lifecycle events to (env: WICKED_CREW_GOVERNANCE_DB; an inherited\n' +
        '                                  WICKED_ESTATE_DB is honoured next; default <core db>.governance/governance.db).\n' +
        '                                  In the team profile (WICKED_RUNTIME=team) the default is the team database\n' +
        '                                  (WICKED_STORE_URL with schema <prefix>_governance) and a postgres:// spec with its own\n' +
        '                                  schema is honoured; elsewhere the store is SQLite and a URL spec refuses boot.\n' +
        '                                  `wicked-crew governance migrate --to-team` moves an existing local store.\n' +
        '                                  Dead letters spool to <core db>.governance/emit-outbox.ndjson by default — under the\n' +
        '                                  state home, not HOME (an explicit WICKED_APPS_EMIT_DEADLETTER is honoured);\n' +
        '                                  see `wicked-crew governance replay`\n' +
        '  --stub                          Use stub engine (env: WICKED_CORE_STUB=1)\n' +
        '  --engine-exec                   Arm event-driven execution seam (env: WICKED_BUS_EXEC)\n' +
        '  --no-interactive-draft-events   Disable interactive draft answering (env: WICKED_INTERACTIVE_DRAFT_EVENTS=0)\n' +
        '  --no-interactive-edit-events    Disable interactive edit answering (env: WICKED_INTERACTIVE_EDIT_EVENTS=0)\n' +
        '  --no-interactive-chat-events    Disable interactive chat answering (env: WICKED_INTERACTIVE_CHAT_EVENTS=0)\n' +
        `  ${INSTALL_SERVICE_FLAG}               Start the daemon at login instead of now (crew#551): write and load a\n` +
        '                                  per-user LaunchAgent (macOS) or systemd user unit (Linux) that runs\n' +
        '                                  `wicked-crew serve` with the other options given here. The service keeps\n' +
        '                                  PATH, HOME, CLAUDE_CONFIG_DIR, CODEX_HOME, CREW_PORT, GH_ACCOUNT and WICKED_*\n' +
        '                                  from this shell (never a token); log: <state home>/daemon-stdout.log.\n' +
        '                                  Refuses while a hand-started daemon holds the port.\n' +
        `  ${UNINSTALL_SERVICE_FLAG}             Stop and remove that login service\n` +
        '  -h, --help                      Print this help'
      );
      process.exit(0);
    }
    if (hasFlag(argv, INSTALL_SERVICE_FLAG) || hasFlag(argv, UNINSTALL_SERVICE_FLAG)) {
      process.exit(await runServiceVerb(argv));
    }
    const opts = parseBootstrap(argv);
    // crew#1145: from here on the daemon never ends without saying why — a stdio write that fails
    // (ENOSPC on daemon-stdout.log, EPIPE on a closed pipe) is reported and survived, a fatal throw
    // or a rejection nobody caught is reported with its stack, and every exit names its reason.
    processGuards = installProcessGuards({ stateHome: () => stateHomeOfDb(opts.dbPath) });
    // Boot sweep (crew#285): bridges orphaned by a PRIOR daemon generation are
    // reparented to init and would otherwise live forever — shutdown-path reaping
    // can never see them. Conservative: only ppid==1 matches, so another live
    // daemon's bridges are untouched. Interactive bridge trees join under the sidecar
    // gate (F-W1-103): crew's own sidecar names the pid and its owner daemon is gone.
    // Not awaited (crew#806): the sweep is async and bounded (one batched cwd probe under a hard
    // timeout), and the boot must never wait on a process probe — a loaded host once kept a fresh
    // daemon from reaching `listen` for 12 minutes while a synchronous `lsof` hung in this sweep.
    void reapOrphansAtBoot().then(
      (orphans) => {
        if (orphans.length > 0) console.warn(`[bridge-reaper] reaped ${orphans.length} orphaned bridge/worker/interactive process(es) from a previous daemon (crew#285 / F-W1-103): ${orphans.join(', ')}`);
      },
      () => {
        /* the sweep fails open by contract */
      },
    );
    // Live sweep (crew#340): kill -9 on a bridge mid-run orphans its worker CLI NOW, and
    // that orphan holds the shared worker config home hostage until reaped — the boot
    // sweep only helps the NEXT daemon. Unref'd timer; SIGTERM, then SIGKILL a tick later.
    startOrphanSweep();
    const { adapter, port, stages } = await bootstrap(opts, t0);
    printReady({
      mode: 'serve',
      port,
      db: opts.dbPath,
      // Where the engine's governance events land (crew#495) — an evidence harness can open it
      // (a URL spec's credentials redacted; the raw value went to the engine only).
      governanceDb: opts.governanceStore.displayPath,
      stub: opts.stub,
      // The identity seam's resolved mode (task #88): `required` under
      // WICKED_RUNTIME=team / WICKED_CREW_AUTH=required, else `off` (local).
      auth: resolveAuthMode(),
      engineExec: adapter.engineExec,
      // The bus the engine was handed (DES-TEAMING-002 T0: every boot, not only --engine-exec).
      busDb: adapter.busDbPath,
      // What ARMED, not what was asked for (crew#309): a stub-engine daemon refuses the three
      // interactive answering seams (see `api/server.ts`), and an evidence harness that reads
      // this line must not be told a seam is live when nothing is holding its cursor.
      interactiveDraftEvents: (opts.interactiveDraftEvents && !adapter.stub) || undefined,
      interactiveEditEvents: (opts.interactiveEditEvents && !adapter.stub) || undefined,
      interactiveThemeEvents: (opts.interactiveThemeEvents && !adapter.stub) || undefined,
      interactiveReviewEvents: (opts.interactiveReviewEvents && !adapter.stub) || undefined,
      interactiveChatEvents: (opts.interactiveChatEvents && !adapter.stub) || undefined,
      startupMs: Math.round(performance.now() - t0),
      // crew#741: the EXCLUSIVE per-stage breakdown of `startupMs` (preflight · engine · setup ·
      // skills · venv · routes · studio · listen, ms; they sum to it within rounding and the prints)
      // — a harness reads the stages it knows; `venv` 0 on an unchanged baseline.
      stages,
    });
  } else if (command === 'start') {
    const opts = parseBootstrap(argv);
    const problem = flag(argv, '--problem') ?? 'No problem specified';
    const humanConfirm = flag(argv, '--human-confirm'); // none | all | before:<ord>
    const workflow = flag(argv, '--workflow'); // e.g. domain-extraction
    if (hasFlag(argv, '--workflow') && (workflow === undefined || workflow.startsWith('-'))) {
      console.error(`--workflow requires a value (got: ${workflow ?? '(missing)'})`);
      process.exit(1);
    }
    const repoRef = flag(argv, '--repo'); // id of a registered repo
    if (hasFlag(argv, '--repo') && (repoRef === undefined || repoRef.startsWith('-'))) {
      console.error(`--repo requires a value (got: ${repoRef ?? '(missing)'})`);
      process.exit(1);
    }
    // (J6 K1, coord R2 F2) A domain model run maps what `--problem` says it should cover; refused before anything starts.
    const domainScope = workflow === DOMAIN_EXTRACTION_WORKFLOW
      ? domainScopeOfWords(flag(argv, '--problem') ?? '', 'wicked-crew start --workflow domain-extraction --problem "<what the model should cover>"')
      : null;
    if (domainScope !== null && 'refusal' in domainScope) {
      console.error(domainScope.refusal);
      process.exit(1);
    }
    const { adapter, port } = await bootstrap(opts);
    // crew#632: send through the HTTP route so `run.launched` is stamped with channel: 'cli'.
    const launchBody: Record<string, unknown> = {
      problem,
      sessionId: flag(argv, '--session') ?? randomUUID(),
      // The roster WITH the daemon's standing (F-RECON-002/003): `bootstrap` started the server,
      // which wired the adapter's roster provider — a signed-out seat is benched here too.
      clisJson: JSON.stringify(await adapter.readyLaunchRoster()),
      channel: 'cli',
    };
    if (humanConfirm !== undefined) launchBody['humanConfirm'] = humanConfirm;
    if (workflow !== undefined) launchBody['workflow'] = workflow;
    if (domainScope !== null) launchBody['domainScope'] = domainScope.scope;
    if (repoRef !== undefined) launchBody['repoRef'] = repoRef;
    // wicked-core#850: the EXPLICIT reduced-assurance opt-in (the creator's seat may evaluate its own
    // work, disclosed on every receipt). Only the flag sends it; nothing defaults it on.
    if (optionPresent(argv, '--reduced-assurance', START_VALUE_FLAGS)) launchBody['reducedAssurance'] = true;
    // (DES-STANDIN-001 §4) The person's consent to stand-ins for this job, when the roster can't check it.
    if (startStandInsFlag(argv, START_VALUE_FLAGS)) launchBody['standIns'] = true;
    // QE-IN-APP-WORKFLOWS: the operator's EXPLICIT skip of a required QE acceptance (with a reason,
    // labelled on the run, every gate and the delivery), or its explicit force. Only the flags send
    // them; a skip without a reason is refused here, before anything launches.
    const skipQe = optionValue(argv, '--skip-qe-acceptance', START_VALUE_FLAGS);
    const forceQe = optionPresent(argv, '--force-qe-acceptance', START_VALUE_FLAGS);
    if (skipQe === null || (typeof skipQe === 'string' && skipQe.trim() === '')) {
      console.error('--skip-qe-acceptance requires a reason: wicked-crew start --skip-qe-acceptance "<reason>"');
      process.exit(1);
    }
    if (skipQe !== undefined && forceQe) {
      console.error('--skip-qe-acceptance and --force-qe-acceptance are mutually exclusive');
      process.exit(1);
    }
    if (skipQe !== undefined) launchBody['skipQeAcceptance'] = { reason: skipQe };
    if (forceQe) launchBody['forceQeAcceptance'] = true;
    const launchRes = await daemonFetch(port, `http://127.0.0.1:${port}/api/v1/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(launchBody),
    });
    if (!launchRes.ok) {
      const errBody: unknown = await launchRes.json().catch(() => null);
      console.error(startLaunchFailure(launchRes.status, errBody, launchRes.statusText));
      process.exit(1);
    }
    const { runId, freeText, assuranceNotice, leftOut } = (await launchRes.json()) as {
      runId: string;
      freeText?: { notice: string };
      assuranceNotice?: { message: string };
      leftOut?: Array<{ why: string }>;
    };
    // crew#755: say on stderr what a launch with no --workflow ran (stdout stays the ready line).
    if (freeText !== undefined) console.warn(`[crew] ${freeText.notice}`);
    // wicked-core#850: a one-CLI roster under full assurance waits at a gate for a distinct seat.
    if (assuranceNotice !== undefined) {
      console.warn(`[crew] ${assuranceNotice.message} (wicked-crew start --reduced-assurance …)`);
    }
    for (const seat of leftOut ?? []) console.warn(`[crew] ${seat.why}`);
    printReady({ mode: 'start', port, db: opts.dbPath, run: runId, startupMs: Math.round(performance.now() - t0) });
  } else if (command === 'resume') {
    const sessionId = flag(argv, '--session');
    if (!sessionId) {
      console.error('Usage: wicked-crew resume --session <id> [--db <path>] [--port <n>] [--stub]');
      process.exit(1);
    }
    const opts = parseBootstrap(argv);
    const { adapter, port } = await bootstrap(opts);
    const status = await adapter.resumeRun(sessionId);
    printReady({ mode: 'resume', port, db: opts.dbPath, run: sessionId, status, startupMs: Math.round(performance.now() - t0) });
  } else if (command === 'gate') {
    if (hasFlag(argv, '--help') || hasFlag(argv, '-h')) { console.log(GATE_USAGE); return; }
    await runGate(argv);
  } else if (command === 'status') {
    if (hasFlag(argv, '--help') || hasFlag(argv, '-h')) { console.log(STATUS_USAGE); return; }
    await runStatus(argv);
  } else if (command === 'mcp') {
    // The MCP server CONNECTS to the daemon at this port — a daemon-client verb, so the port is
    // resolved like every other (F-W1-101): `--port`, else CREW_PORT, else the default.
    const port = resolveDaemonPort(argv);
    if (!Number.isFinite(port) || !Number.isInteger(port) || port < 1 || port > 65535) {
      const given = daemonPortSource(argv);
      console.error(`--port / ${DAEMON_PORT_ENV} must be an integer between 1 and 65535 (got: ${given.raw ?? '(missing)'} from ${given.from})`);
      process.exit(1);
    }
    await runMcpServer(port);
  } else if (command === 'token') {
    process.exitCode = await runToken(argv, { env: process.env, out: (l) => console.log(l), err: (l) => console.error(l) });
  } else if (command === 'governance') {
    process.exitCode = await runGovernance(argv);
  } else if (command === 'qe') {
    process.exitCode = await runQe(argv);
  } else if (command === 'audit') {
    process.exitCode = await runAudit(argv);
  } else if (command === 'apps-check') {
    // (DES-APPS-001 §9.2, K5) The `apps-turn` check step: the engine's Tool command, never a person's.
    process.exitCode = await runAppsCheck(argv, { env: process.env, cwd: process.cwd(), out: (l) => console.log(l), err: (l) => console.error(l) });
  } else if (command === 'apps-produce') {
    process.exitCode = await runAppsProduce({ env: process.env, out: (l) => console.log(l), err: (l) => console.error(l) });
  } else if (command === 'insights-facts') {
    // (DES-CATALOG-002 CS6) The `run-cost` facts step: the engine's Tool command, never a person's.
    process.exitCode = await runInsightsFacts({ env: process.env, out: (l) => process.stdout.write(l), err: (l) => console.error(l) });
  } else {
    console.error(`Unknown command: ${command ?? '(none)'}`);
    console.error('Usage: wicked-crew serve|start|resume|gate|status|mcp|token|governance|apps-check|apps-produce|insights-facts|version');
    console.error(
      '  version | --version | -V   the versions of THIS install (wicked-crew, wicked-core-ts, bundled studio);\n' +
        '                             for the daemon running on a port, GET http://127.0.0.1:<port>/api/v1/diagnostics',
    );
    process.exit(1);
  }
}

// ── The two daemon-client verbs (`gate`, `status`) — crew#551 (F-RC1-044) ─────────────────────
//
// After a reboot the daemon is gone; `wicked-crew status` used to print the whole
// `TypeError: fetch failed … ECONNREFUSED` stack through `main().catch` and exit 1, and a non-2xx
// answer printed the error body as JSON and exited 0 (so a script could not tell "the daemon is
// down" from "there are no runs"). ONE wrapper around the two bare `fetch` calls: a connection
// failure is one remedy line on stderr, exit 1, no stack; a non-2xx answer is
// `wicked-crew: <verb> failed: <status> <body>`, exit 1. The 2xx output is unchanged.

/** undici's `TypeError: fetch failed` carries the socket error as `cause`; these codes mean "nothing answered". */
const CONNECTION_FAILURE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND']);

function isConnectionFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { cause?: { code?: unknown } }).cause?.code;
  if (typeof code === 'string' && CONNECTION_FAILURE_CODES.has(code)) return true;
  return err instanceof TypeError && err.message === 'fetch failed';
}

// Subcommand usage (F-W1-101: `wicked-crew status --help` answered "Unknown command"). Printed on
// stdout with exit 0, like `serve --help`; both name the port resolution every verb shares.
const PORT_LINE = `  --port <n>       daemon port (default: ${DEFAULT_DAEMON_PORT}, env: ${DAEMON_PORT_ENV}) — resolved exactly as \`serve\` resolves its listening port`;
const STATUS_USAGE = [
  'Usage: wicked-crew status [--run <id>] [--port <n>]',
  '',
  'Print the runs (or one run) of the daemon on this host as JSON. Exit 1 with a one-line remedy',
  'when no daemon answers (with the login service installed, the remedy names its log), exit 1 on a',
  'non-2xx answer.',
  '',
  'Options:',
  '  --run <id>       one run (alias: --session <id>); default: the run list',
  PORT_LINE,
  '  -h, --help       this text',
].join('\n');
const GATE_USAGE = [
  'Usage: wicked-crew gate --run <id> [--reject] [--amend <text>] [--port <n>]',
  '',
  'Answer the human gate a run is parked at: approve (default) or --reject; --amend steers the retry.',
  '',
  'Options:',
  '  --run <id>       the run (alias: --session <id>) — required',
  '  --reject         reject instead of approve',
  '  --amend <text>   steering text carried with the approval',
  PORT_LINE,
  '  -h, --help       this text',
].join('\n');

/** The one remedy line for "no daemon answering" — operator terms, no stack. With the login service
 *  installed the remedy is its log, not a second hand-started daemon. */
function noDaemonRemedy(port: number): string {
  const head = `wicked-crew: no daemon answering on 127.0.0.1:${port}`;
  const service = installedService(undefined, undefined, port);
  if (service !== null) {
    return `${head} — the login service is installed but the daemon is not up; read ${service.logPath ?? service.unitPath}`;
  }
  const portNote = port === DEFAULT_DAEMON_PORT ? '' : `; pass \`--port ${port}\` to both`;
  return `${head} — start it with \`wicked-crew serve\` (or at every login: \`wicked-crew serve ${INSTALL_SERVICE_FLAG}\`)${portNote}`;
}

/** `serve --install-service` / `--uninstall-service` (crew#551): exit code of the verb. */
async function runServiceVerb(args: string[]): Promise<number> {
  const deps = {
    platform: servicePlatform(),
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    run: runCommand,
    log: (line: string) => console.log(line),
  };
  const port = resolveDaemonPort(args);
  if (hasFlag(args, UNINSTALL_SERVICE_FLAG)) return uninstallService(deps, port);
  const db = flag(args, '--db');
  return installService(
    {
      cliPath: process.argv[1] ?? '',
      nodePath: process.execPath,
      serveArgs: args,
      env: process.env,
      stateHome: db !== undefined ? stateHomeOfDb(db) : crewStateHome(),
      port,
    },
    {
      ...deps,
      portHolder: async () => {
        try {
          await fetch(`http://127.0.0.1:${port}/api/v1/health`, { signal: AbortSignal.timeout(3000) });
        } catch (err) {
          if (isConnectionFailure(err)) return null;
        }
        return { pid: listeningPid(port) };
      },
    },
  );
}

export { withBearerHeader } from './bearer.js';
import { warnIfUnauthorizedWithoutBearer, withBearerHeader } from './bearer.js';
import { startLaunchFailure, startStandInsFlag } from './start-stand-ins.js';

/** `fetch` against the local daemon: injects `WICKED_CREW_TOKEN` as a bearer if set; a connection failure exits 1 with the remedy; anything else propagates. */
async function daemonFetch(port: number, url: string, init?: RequestInit): Promise<Response> {
  try {
    const res = await fetch(url, withBearerHeader(init));
    warnIfUnauthorizedWithoutBearer(res.status);
    return res;
  } catch (err) {
    if (isConnectionFailure(err)) {
      console.error(noDaemonRemedy(port));
      process.exit(1);
    }
    throw err;
  }
}

/** A non-2xx answer from the daemon: one line naming the verb, the status and the body; exit 1. */
async function failNon2xx(verb: string, res: Response): Promise<never> {
  console.error(`wicked-crew: ${verb} failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}

async function runGate(args: string[]): Promise<void> {
  const runId = flag(args, '--run') ?? flag(args, '--session');
  const approve = !hasFlag(args, '--reject');
  const amend = flag(args, '--amend');
  const port = resolveDaemonPort(args);
  if (!runId) {
    console.error(GATE_USAGE);
    process.exit(1);
  }
  const body: Record<string, unknown> = { approve };
  if (amend !== undefined) body['amend'] = amend;
  const res = await daemonFetch(port, `http://127.0.0.1:${port}/api/v1/runs/${runId}/gate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) await failNon2xx('gate', res);
  console.log(`Gate ${approve ? 'approve' : 'reject'} applied to run ${runId}`);
}

async function runStatus(args: string[]): Promise<void> {
  const runId = flag(args, '--run') ?? flag(args, '--session');
  const port = resolveDaemonPort(args);
  const base = `http://127.0.0.1:${port}/api/v1`;
  const url = runId ? `${base}/runs/${runId}` : `${base}/runs`;
  const res = await daemonFetch(port, url);
  if (!res.ok) await failNon2xx('status', res);
  console.log(JSON.stringify(await res.json(), null, 2));
  // `status` says what the daemon's `/health.warnings[]` says, one line each, on stderr so stdout
  // stays the JSON a script parses; exit 0 (the daemon is up; this is its configuration state).
  // F-W1-102: a daemon whose base skill is REQUIRED and not handed (the crew-only install — no
  // wicked-garden) refuses EVERY launch at intake while `/runs` is an honest `[]` — its
  // `skills.base-skill` finding is one of those warnings, the same one the 422 launch body names.
  // crew#1068: so is an engine with no wicked-vault CLI (`vault.unresolvable` / `vault.off`).
  // A daemon without warnings says nothing.
  const health = await daemonFetch(port, `${base}/health`);
  if (health.ok) {
    let warnings: unknown;
    try {
      warnings = ((await health.json()) as { warnings?: unknown }).warnings;
    } catch {
      warnings = undefined;
    }
    for (const w of Array.isArray(warnings) ? warnings : []) {
      const message = (w as { message?: unknown } | null)?.message;
      if (typeof message === 'string' && message.length > 0) console.error(`wicked-crew: ${message}`);
    }
  }
}

main().catch((err) => {
  processGuards?.noteExitReason(`the command failed: ${describeThrown(err)}`);
  console.error(err);
  process.exit(1);
});
