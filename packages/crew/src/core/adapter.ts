import { RuleChangedError, ruleRevision } from '../governance/rule-revision.js';
import { builtinDefs as deriveBuiltinDefs, engineDefOf } from './builtin-catalog.js';
import { createRequire } from 'node:module';
import type { BusUnavailable } from './engine-bus.js';
import { attachEngineBus, detachEngineBus, type EngineBus } from './bus.js';
import { mkdir, access, readFile, writeFile, chmod, rm, link, rename, realpath, stat, lstat } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute, relative, sep } from 'node:path';
import { isPlainRunId, WALKTHROUGH_AUTHOR_SUBDIR, walkthroughRootDir } from './walkthrough-root.js';
import { mcpStateDir } from '../mcp/registry-store.js';
import { resolveMemoryDbPath } from './estate-mcp-client.js';
import { crewStateHome, isDefaultStateHome, wickedWorkRoot } from '../projects/state-home.js';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { RunReadLane } from './run-read-lane.js';
import type { Core as CoreHandle, LaunchOptions, Subscription } from 'wicked-core-ts';
import type { GateAction, MaintenanceState, PowerPauseRequest, PowerState, Rigor } from 'wicked-crew-api-types';
import { AskError, AskUnsupportedError, type AskRequest, type AskTicket, type AskUnit } from './types.js';
import { factsFromEvents, runFingerprint, RunFactsFile, type KeptFacts, type LogFacts } from './run-log-facts.js';
import { lostFrom } from './run-history.js';
import type {
  EditorGrantsResponse,
  CoreEvent,
  LaunchRunInput,
  LaunchPlan,
  RepoEntry,
  SessionView,
  RecordedEvent,
  GovernancePolicy,
  ConformanceRule,
  GovernanceScoreboard,
  GovernanceClaim,
  SteeringImportEntry,
  SteeringImportResult,
  GovernanceEvalReport,
  GovernanceEvalSample,
  ImportEvalCorpusResponse,
  CoverageReport,
  GraphKind,
  WorkflowDef,
  PhaseDef,
  CrewSystemSettings,
  Preset,
  PresetStep,
  CatalogEntry,
  PlanPreviewResponse,
  PlanProposalResponse,
  RunTeamView,
  TeamOutboxReplayReport,
  Project,
  ProjectMember,
  InteractionRequest,
  Campaign,
  CampaignDef,
} from './types.js';
import { DEFAULT_SETTINGS } from './types.js';
import type { EstateRequirementsRead } from '../api/requirements.js';
import { BASE_SKILL_REF_SHAPE } from '../skills/base-skill.js';
import { cloneRepository, type AdoCloneSeam } from './repo-clone.js';
import { gitCommitIdents, usableGitIdent, type GitIdent } from '../setup/known.js';
import { composeDeliverWorkflow, DELIVER_PHASE_ID, deliverPresetStep, deliverIdentityFor, deliverRepoFor, isGitHubLogin, pushIdentityOf, readDeliverOriginUrl } from './deliver.js';
import { engineCampaignDef, engineRosterJson } from './engine-roster.js';
import { campaignOneSeatPerLogin, oneSeatPerLoginJson, sameCliKeysJson } from './seat-login.js';
import { composeDeliverableFloor } from './deliverable-floor.js';
import { deliverCredentialsProbe, type AdoConnection, type DeliverCredentials } from './deliver-credentials.js';
import { adoDeliverConnection } from './ado-connection.js';
import { forgeHostsFrom, type ForgeHost } from './providers.js';
import {
  isSyntheticWorkflowId,
  resolveRunIdentity,
  verifiedEvidenceCatalog,
  wireIdentity,
  withPresetSystemFlag,
  withSystemFlag,
} from './run-identity.js';

/** A run in one of these statuses never records another launch frame. */
/** One tree's index budget (wicked-crew#1481), as the engine sized it (`CoreAdapter.indexBudget`). */
export interface IndexBudget {
  budgetMs: number;
  /** The files it was sized from; `null` when the engine did not say. */
  trackedFiles: number | null;
  /** `git` = `git ls-files`; `walk` = git could not list the tree, so it was walked. */
  counted: 'git' | 'walk' | null;
}

export const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed']);
const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set(['planning', 'distributing', 'executing']);
import { resolveProjectGraphBinding, type ProjectGraphBinding } from '../projects/graph.js';
import { applyGovernanceStoreEnv, QE_TEAM_DB_ENV, qeTeamDbSpec, estateRepoKey, isStoreSpec, isUrlSpec, type GovernanceStoreLocation } from './governance-store.js';
import { checkoutRemote } from './repo-origin.js';
import { TeamGraphUnsupportedError } from './repoPaths.js';
import { isCouncilSize, isCouncilStaggerMs } from './council-settings.js';
import { ADVANCED_ENV_KEYS, applyEnvSettings, envSettingProblem } from './env-settings.js';
import { QE_OFF_REASON, launchRequiresQe, qeAcceptanceMode, qeSettingSkipReason } from './qe-acceptance-setting.js';
import { applyVaultBinEnv, BOOT_VAULT_BIN, resolveShippedVaultBin, type VaultBinInputs, type VaultBinPosture } from './vault-bin.js';
import { withFolderFindings } from './repoPaths.js';
import { NEW_WORK_SEATS_FIX, NewWorkSeatsRefusal, isSeatKeyList } from './job-seats.js';
import { isSettingConsent } from './stand-in.js';

/** (core#2173) Core's refusals of the remote a registration hands it (`register_repo`, which never repeats the value):
 *  a remote shape it does not keep (`git_url …` / `repo_key …`), or a new remote while runs on the repo are not over.
 *  The repo is registered again without a new remote, and keeps the one it had. */
const REMOTE_REFUSAL = /^(?:(?:git_url|repo_key) |this repo's remote cannot change while runs on it are not over)/;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Parse a JSON string a napi binding returned. The bindings type their return loosely (`unknown`
 * until a `ts_return_type` regen), so guard BOTH a non-string return and invalid JSON with an error
 * that names the method — a bare `JSON.parse` throw is an unactionable "Unexpected token" (crew#227
 * review). At the current engine contract `raw` is always a valid JSON string.
 */
function parseEngineJson<T>(raw: unknown, method: string): T {
  if (typeof raw !== 'string') {
    throw new Error(`${method}: expected a JSON string from the engine, got ${typeof raw}`);
  }
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    throw new Error(
      `${method}: engine returned invalid JSON (${e instanceof Error ? e.message : String(e)})`,
    );
  }
}

/** Where the daemon persists system settings. Exported so tests write fixtures to the ONE
 *  spelling of this path (the tests/ tree is audited against spelling core paths itself).
 *
 *  `WICKED_CREW_SYSTEM_SETTINGS` overrides the file — the same escape hatch
 *  `WICKED_CREW_PROJECT_SETTINGS` gives the project-settings store (projects/settings.ts). The
 *  test harness arms it (tests/setup/hermetic-home.ts) so the suite never reads the operator's
 *  real `~/.config/wicked-core/settings.json` at `createServer` boot — where a real
 *  `worker_config_root` would be exported as `WICKED_WORKER_HOME` into the hermetic env — and a
 *  `PUT /settings` test never rewrites it (crew#396). Read at call time, not import time, so a
 *  test may re-aim it per fixture. */
export function settingsFilePath(): string {
  const override = process.env['WICKED_CREW_SYSTEM_SETTINGS'];
  if (override !== undefined && override !== '') return override;
  // crew#756: a daemon on a NON-default state home (a proof lane, a second install) keeps its
  // settings beside its other stores, so changing its theme never rewrites the operator's real file.
  // `daemon-settings.json` is a `daemon-*` name the state-home registry already classifies
  // (operator-owned, no worker read), so the worker Read fence needs no change. The default state
  // home keeps the historical location.
  if (!isDefaultStateHome()) return join(crewStateHome(), 'daemon-settings.json');
  return sharedSettingsFilePath();
}

/**
 * The daemon's QE acceptance setting as it stands on disk NOW, read SYNCHRONOUSLY — what the
 * engine's mirror is set from (`syncEngineQeSetting`), and its boot value (`WICKED_QE_ACCEPTANCE_OFF`,
 * which must be in place before `Core.spawn` arms the bus bridge). Read synchronously, so the mirror
 * is never set from a read that a later edit or write overtook. The file `getSettings` reads, or —
 * before a non-default state home is seeded from it — the shared file it will be seeded from.
 * Anything unreadable reads as `'required'` (fail closed).
 */
function diskSettingsJson(): Record<string, unknown> {
  const path = settingsFilePath();
  const override = process.env['WICKED_CREW_SYSTEM_SETTINGS'];
  const seeded = existsSync(path) || (override !== undefined && override !== '') || isDefaultStateHome();
  try {
    const raw = JSON.parse(readFileSync(seeded ? path : sharedSettingsFilePath(), 'utf8')) as unknown;
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function diskQeAcceptanceMode(): 'required' | 'off' {
  return qeAcceptanceMode(diskSettingsJson() as { qeAcceptance?: unknown });
}

/** The historical machine-wide settings file — the default state home's, and the one-time seed of any other (crew#756). */
function sharedSettingsFilePath(): string {
  return join(homedir(), '.config', 'wicked-core', 'settings.json');
}

/**
 * (F1/F2) The `newWorkSeats` pick, read STRICTLY for new work: `null` when nothing is set (no settings file, the key
 * absent, or `null`), the list when it is a list of seat keys. A file that can't be read or parsed, or a value that
 * isn't a list of seat keys, throws `NewWorkSeatsRefusal`: new work is refused with the reason, never drawn from
 * every seat (`getSettings` serves defaults on a failed read, which here would widen the pool). A module function, like
 * `settingsFilePath`: it reads the file itself, whatever adapter the routes were given.
 */
export async function readNewWorkSeats(): Promise<readonly string[] | null> {
  const path = settingsFilePath();
  let raw: string;
  try {
    await seedStateHomeSettings(path);
    raw = await readFile(path, 'utf8');
  } catch (err) {
    // Absent only when no entry is there at all: a settings link whose target is gone is a file that can't be read.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !(await lstat(path).then(() => true, () => false))) return null;
    if (err instanceof NewWorkSeatsRefusal) throw err;
    const why = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
    throw new NewWorkSeatsRefusal(
      'settings_unavailable',
      `crew can't read its settings file (${why}), so it can't tell which seats new work may use (newWorkSeats); it won't start new work on every seat instead. Fix ${path}, or ${NEW_WORK_SEATS_FIX}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NewWorkSeatsRefusal(
      'settings_unavailable',
      `crew's settings file is not a JSON object, so it can't tell which seats new work may use (newWorkSeats); it won't start new work on every seat instead. Fix ${path}, or ${NEW_WORK_SEATS_FIX}`,
    );
  }
  if (!Object.hasOwn(parsed, 'newWorkSeats')) return null;
  const v = (parsed as { newWorkSeats: unknown }).newWorkSeats;
  if (v === null) return null;
  if (!isSeatKeyList(v)) {
    throw new NewWorkSeatsRefusal(
      'setting_invalid',
      `the newWorkSeats setting (which seats new work may use) is not a list of seat keys, so crew won't guess: ${NEW_WORK_SEATS_FIX} (or fix it in ${path})`,
    );
  }
  return v;
}

/**
 * crew#756 migration, once: a non-default state home with no settings file of its own starts from a
 * COPY of the shared file, so a daemon upgraded onto this rule keeps its configuration while every
 * later write stays in its own state home. Exclusive copy (never overwrites); a missing shared file
 * seeds an empty object. An unreadable or invalid shared file leaves the home unseeded for a retry.
 * A daemon with an explicit `WICKED_CREW_SYSTEM_SETTINGS` or on the default home skips it.
 */
async function seedStateHomeSettings(path: string): Promise<void> {
  const override = process.env['WICKED_CREW_SYSTEM_SETTINGS'];
  if ((override !== undefined && override !== '') || isDefaultStateHome() || existsSync(path)) return;
  // Published with `link`, so a racing first read either publishes or finds a complete file.
  const shared = sharedSettingsFilePath();
  let body = '{}';
  try {
    body = await readFile(shared, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new NewWorkSeatsRefusal('settings_unavailable', `Cannot read ${shared}: ${err instanceof Error ? err.message : String(err)}. Fix this file to start new work.`);
    }
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected a JSON object');
  } catch (err) {
    throw new NewWorkSeatsRefusal('settings_unavailable', `Cannot use ${shared}: ${err instanceof Error ? err.message : String(err)}. Fix this file to start new work.`);
  }
  await publishSettingsFile(path, body, false);
}

/** crew#1591: the tail of each settings file's write queue (`CoreAdapter.updateSettings`); never rejects. */
const settingsWriteQueues = new Map<string, Promise<void>>();

/**
 * Write a settings file WHOLE: the text goes to a sibling temp file, then is published — by
 * `rename` (replacing) or `link` (only when absent). A reader never sees a partial file. The temp
 * name keeps the target's name as its prefix, so inside a state home it stays a registered
 * `daemon-*` entry while it exists.
 */
async function publishSettingsFile(linkPath: string, body: string, replace: boolean): Promise<void> {
  // A replacing write goes THROUGH a settings-file link to its target and keeps the file's mode, as
  // the in-place `writeFile` it replaces did (Copilot r2 on #760): `rename` would swap the link for a
  // plain file and publish the temp file's default (umask) mode over a 0600 file.
  let path = linkPath;
  let mode: number | undefined;
  if (replace) {
    try {
      path = await realpath(linkPath);
      mode = (await stat(path)).mode & 0o777;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  // Created exclusively and owner-only, so the text is never readable by others while it is a
  // temp file; the existing file's mode is applied before it is published (codex on #760).
  await writeFile(tmp, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    if (mode !== undefined) await chmod(tmp, mode);
    if (replace) {
      await rename(tmp, path);
    } else {
      try {
        await link(tmp, path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Per-key ceiling on a `studio.*` settings value, as the UTF-8 byte length of its JSON form.
 *
 * The same 512KiB limit `PUT /settings` enforces (`STUDIO_SETTINGS_MAX_BYTES`, api/routes.ts) —
 * restated rather than imported because routes.ts imports THIS module, so a shared constant here
 * would close an import cycle. The two spellings must stay in step; the read-path test restates
 * the number a third time so a change to either side breaks a test rather than a deployment.
 */
const STUDIO_SETTINGS_MAX_BYTES = 512 * 1024;

/** A drop-in workflow definition the ENGINE refused, with the engine's own reason (crew#718). */
export interface RefusedWorkflow {
  /** The def's id, as the file named it. */
  id: string;
  /** Core's refusal, verbatim — e.g. `gate evaluates nothing: write-a-note — the phase declares
   *  executes_code but pins no validator and has no human gate …`. */
  reason: string;
}

// The native addon is a CommonJS cdylib (`index.node`); load it with a CJS
// require even though this daemon is ESM. This module is the ONLY place that
// touches wicked-core-ts (DES-STUDIO-001 §5.2/§5.3), so the FINALIZING
// `subscribe` seam has a blast radius of exactly one file. Declared ABOVE the
// helpers that use it (review-L10-593 nit 3: a default parameter read it before
// its declaration in source order — fine at call time, a reader trap).
const require = createRequire(import.meta.url);

/** The gate-hook binary's file name on this host. */
export const WICKED_CORE_EXE_NAME = process.platform === 'win32' ? 'wicked-core.exe' : 'wicked-core';

/**
 * The `wicked-core-ts` platform package for this host — the five names `napi-release.yml` publishes
 * (`wicked-core-ts-darwin-arm64`, `-darwin-x64`, `-linux-x64-gnu`, `-linux-arm64-gnu`,
 * `-win32-x64-msvc`); `undefined` for a platform/arch pair no package exists for.
 */
export function wickedCoreTsPlatformPackage(platform: string = process.platform, arch: string = process.arch): string | undefined {
  const abi =
    platform === 'darwin' && arch === 'arm64' ? 'darwin-arm64'
    : platform === 'darwin' && arch === 'x64' ? 'darwin-x64'
    : platform === 'linux' && arch === 'x64' ? 'linux-x64-gnu'
    : platform === 'linux' && arch === 'arm64' ? 'linux-arm64-gnu'
    : platform === 'win32' && arch === 'x64' ? 'win32-x64-msvc'
    : undefined;
  return abi === undefined ? undefined : `wicked-core-ts-${abi}`;
}

/**
 * The `wicked-core` hook binary BUNDLED inside this install's platform package (core#405, F-009 —
 * FIX-IT-ALL L10-9 crew half; core-ts ≥ 0.7.26 ships it beside the `.node`, stamped
 * `wickedCoreVersion` = the engine semver the addon's gate compares against `--version`). ONE lookup
 * (review-L10-593 nit 2, D2): the resolver's candidate `node_modules` dirs for this module — the
 * same sidestep `installedPackageVersion` uses, because a platform package's exports map may not
 * expose `./package.json` — checked for `<dir>/<pkg>/<exe>`. The binary found is the one that shipped
 * WITH this addon, never a stale copy in the operator's home. `undefined` when no platform package
 * resolves or it carries no binary (a pre-0.7.26 package).
 */
export function bundledWickedCoreExe(
  exeName: string = WICKED_CORE_EXE_NAME,
  pkg: string | undefined = wickedCoreTsPlatformPackage(),
  resolvePaths: (id: string) => string[] | null = (id) => require.resolve.paths(id),
): string | undefined {
  if (pkg === undefined) return undefined;
  for (const dir of resolvePaths(pkg) ?? []) {
    const p = join(dir, pkg, exeName);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Find the wicked-core standalone binary for the gate-hook command.
 * Checks common install locations so the Rust actor can build a correct
 * hook command even when loaded as a napi addon (where current_exe() = node).
 * Order (core#405): the binary bundled in THIS install's platform package first — it shipped with
 * the addon that will check its semver — then the home-dir installs (the stale-copy class: a
 * `.local/bin` symlink once held an old build), the monorepo dev build, PATH. `WICKED_CORE_EXE`
 * set by the operator still wins (the caller only fills it when unset).
 */
function locateWickedCoreExe(): string | undefined {
  const exeName = WICKED_CORE_EXE_NAME;
  const bundled = bundledWickedCoreExe(exeName);
  if (bundled !== undefined) return bundled;
  const candidates: string[] = [];
  // User-local install (cargo install / manual).
  const home = process.env.HOME ?? process.env.USERPROFILE;
  if (home) {
    candidates.push(join(home, '.local', 'bin', exeName));
    candidates.push(join(home, '.cargo', 'bin', exeName));
  }
  // Monorepo dev build.
  candidates.push(join(dirname(fileURLToPath(import.meta.url)), '../../..', 'wicked-core', 'target', 'release', exeName));
  // PATH lookup.
  const pathDirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':');
  for (const dir of pathDirs) {
    candidates.push(join(dir, exeName));
  }
  return candidates.find((p) => existsSync(p));
}


// ── Governance methods (crew#40/42) ──────────────────────────────────────────
// These instance methods are present on the napi `Core` class after the Rust
// crate is rebuilt with the crew#40/42 governance seam. The intersection type
// below satisfies the TypeScript compiler until node_modules is updated.
type GovernanceMethods = {
  listPolicies(): Promise<string>;
  // Positional steering facets (0.7.5): (steeringType?, includeRetired?). Older bindings declare
  // zero params and IGNORE extra args — calling with them is safe on every generation.
  listConformanceRules(steeringType?: string | null, includeRetired?: boolean | null): Promise<string>;
  listConformanceClaims(): Promise<string>;
  getCoverageReport(): Promise<string>;
  // FINDING-009: coverage for ONE registered repo, computed over that repo's OWN code graph (not the
  // vacuous daemon store). Returns a JSON string like `getCoverageReport`; an unknown repo REJECTS.
  getCoverageReportForRepo(repoRef: string): Promise<string>;
  // Operator ruling 2026-10-31: ONE repo's requirements graph, read from that repo's OWN estate
  // store, with the coverage label from the store's counts. JSON `{graph, coverage}`; an unknown repo
  // REJECTS. Absent on engines before core#1223.
  getRequirementsGraphForRepo?(repoRef: string): Promise<string>;
  // (J6 K1, wicked-core#1922) A person's Confirm / Reject on ONE repo's domain model: core writes the ruling and
  // rebuilds the model. Resolves with core's one-line JSON answer (refusals included); absent on older engines.
  domainRuling?(repoRef: string, request: string): Promise<string>;
  // #122: node-count-by-kind summary of ONE repo's code graph, over that repo's OWN store. Returns a
  // JSON string (array of {kind,count}); an unknown repo REJECTS.
  getGraphKindsForRepo(repoRef: string): Promise<string>;
  // crew-0183 (wicked-core#1230, core-ts >= 0.15.35): re-index ONE repo's checkout into its existing code graph under
  // the launch indexer's lock. JSON `{ outcome: 'indexed' | 'no-graph' | 'held', heldBy, ms }` (`held`: runs on the
  // repo are active, read under the lock; nothing written); an unknown repo or a failed index REJECTS.
  indexRepoGraph(repoRef: string): Promise<string>;
  // wicked-crew#1481 (core-ts >= 0.15.36): THE index budget for one tree (`max(120 s, files × 0.30 s) × 1.15`, the
  // engine's formula; crew keeps no copy). JSON `{ trackedFiles, counted: 'git' | 'walk', budgetMs }`. Absent on older addons.
  indexBudget?(tree: string): Promise<string>;
  // crew#42 write seam
  upsertPolicy(policyJson: string): Promise<string>;
  upsertConformanceRule(ruleJson: string): Promise<string>;
  recallRulesPreview(queryJson: string): Promise<string>;
  // FINDING-038 retire seam. Resolve to the JSON boolean `true` when a record with that id
  // existed, `false` when none did.
  //
  // Optional on purpose: these two are the newest bindings, so a node_modules still holding a
  // pre-crew#42 `wicked-core-ts` will not have them at runtime. Declaring them required would
  // make the `typeof … !== 'function'` guards below read as unreachable and invite a later
  // cleanup to delete them — the FINDING-042 failure shape, where a type asserted more than the
  // runtime could guarantee. Optional keeps the guard type-meaningful.
  retirePolicy?(id: string): Promise<string>;
  retireConformanceRule?(id: string): Promise<string>;
  // The AW-23 wiki population/connection scoreboard (wiki-mgmt). Resolves to a JSON
  // `Scoreboard` object; `docsRoot` (nullable) is the same docs root `rules ingest --dir` used,
  // without which the typing half reports `available: false` in-band. Optional for the same
  // reason as `retirePolicy` above: the binding ships in wicked-core-ts ≥ 0.7.4, so an installed
  // addon at ≤ 0.7.3 does not have it at runtime — a required declaration would type away the
  // presence gate `wikiScoreboardSupported` exists to keep meaningful.
  governanceScoreboard?(docsRoot?: string | null): Promise<string>;
  // RuleSet rows (the `NodeKind::RuleSet` doctrine parents, AW-13) as a JSON array — the wiki
  // meta's "is anything seeded" half. Optional and not hypothetically: NO released addon carries
  // it yet, so `countRuleSets` answers `null` ("cannot count") rather than a fabricated 0 until
  // one does.
  listRuleSets?(): Promise<string>;
  // STEERING batch import (the unified steering-rule model, wicked-core-ts ≥ 0.7.5). Takes a
  // JSON `{ default_type: string | null, entries: SteeringImportEntry[] }` batch, runs EVERY
  // entry — frontmattered markdown doc or ready rule JSON — through the engine's ingest
  // normalize/validate path on the single-writer actor (fail-closed PER ENTRY), and resolves to
  // a JSON array of per-entry `SteeringImportResult`s.
  //
  // Optional for the same reason as `retirePolicy` above, and it is also THE presence sentinel
  // for the whole steering seam (`steeringSupported()`): the 0.7.5 addon ships the unified model
  // (steering_type / applies_to / excludes / weight / effect on ConformanceRule, policy-row
  // migration) and this binding together, so its presence is what tells crew the engine will
  // round-trip the steering fields instead of silently dropping them (ConformanceRule has no
  // `deny_unknown_fields` — an old engine ACCEPTS a steering-field write and persists a rule
  // that enforces differently than the caller wrote).
  steeringImport?(batchJson: string): Promise<string>;
  // DC-S1 (wicked-core-ts >= 0.7.35): the project-aware rule query. Optional, and THE presence
  // sentinel for project rules (`projectRulesSupported()`): the same addon added `Targets.project`
  // and `supersedes`, so an engine without this binding would accept a rule carrying them and drop
  // them (`Targets` has no `deny_unknown_fields`), landing a project rule as a global one.
  considerRules?(queryJson: string): Promise<string>;
  // TESTING surface (crew-testing): governance EVALS over the steering-rule store. Takes a JSON
  // `{ type?, corpus?, knowledgeDb?, dbPath }` args object and resolves to the serde
  // `GovernanceEvalReport` JSON (snake_case — passed through to the wire verbatim).
  //
  // Optional for the same reason as `retirePolicy` above, and not hypothetically: the binding
  // ships with wicked-core-ts 0.7.5 which is UNRELEASED — the installed 0.7.4 addon does not
  // carry it, and this presence is THE sentinel for the whole evals seam
  // (`governanceEvalsSupported()`), corpus import included.
  governanceEvals?(argsJson: string): Promise<string>;
  // Companion write half: import a named eval corpus (`{ name, samples, knowledgeDb }` args
  // JSON) into the knowledge store under the `evals:<name>` scope. Resolves to a JSON
  // `{ imported, scope, embedded }` object. Ships with `governanceEvals` (0.7.5).
  governanceCorpusImport?(argsJson: string): Promise<string>;
  // DES-MCP-TOOLS-001 S6: the MCP policy preview over synthetic unit cells, recorded nowhere.
  // Optional: no released addon carries it yet (it lands after core-ts 0.7.30).
  previewMcpCalls?(requestJson: string): Promise<string>;
};

/** Chat sessions (core#134): what is left of the warm ACP seat pool after ASK-C1/C4 — crew only
 *  lists and closes engine chats (an ask is a team path, a standing-order parse a one-step path);
 *  the pool itself goes with core ASK-K4. */
type ChatMethods = {
  chatClose(chatId: string): Promise<string>;
  /** Optional for the same reason as `retirePolicy` above — the enumerate surface landed after
   *  wicked-core-ts 0.3.0, so an installed binding at that version does not carry it. Declaring it
   *  required would type away the very case the guard in `chatList` exists to handle. */
  chatList?(): Promise<string>;
};

/** (rejudge) The engine's answer to "can this gate's judge be re-run now?" (`rejudgeReadiness`). */
export interface RejudgeReadiness {
  /** The open gate is a unit's `judge_unavailable` denial — the gate `rejudge` answers. */
  applies: boolean;
  /** The engine's judge selection names at least one seat now. */
  available: boolean;
  ord: number | null;
  eligible: string[];
  missing: Array<{ seat: string; reason: string }>;
  reason: string | null;
}

/** (crew#1512) The engine's list of every answer a run's open gate takes now (`gateActions`). */
export interface EngineGateActions {
  ord: number;
  gateKind: string;
  planRev?: number;
  actions: GateAction[];
}

/** The durable event log's read half (core#139 / FINDING-014). */
type EventLogMethods = {
  /**
   * A run's recorded events, oldest first, as a JSON array. Each entry is the same tagged object
   * `/ws` carries plus a capture-time `ts` and an ordering `seq`.
   *
   * Optional for the same reason as `retirePolicy` above, and not hypothetically: the addon
   * currently installed in `node_modules` predates this binding, so a required declaration would
   * type away the guard that keeps this daemon running against it.
   */
  runEvents?(runId: string): Promise<string>;
  /**
   * (rejudge) Whether a run's open gate can re-run its judge now, as a JSON `RejudgeReadiness`
   * (`{applies, available, ord, eligible, missing, reason}`). Optional: an addon before the
   * binding has none, and then `rejudge` is not offered.
   */
  rejudgeReadiness?(runId: string): Promise<string>;
  /**
   * (crew#1512, studio#1170) Every answer a run's open gate takes now, as a JSON `GateActions`
   * (`{ord, gateKind, planRev?, actions}`) or `null` off a gate. Optional: an addon before the
   * binding has none, and then the gate read carries no `actions`.
   */
  gateActions?(runId: string): Promise<string>;
};

/**
 * Projects + durable interaction requests (DES-PROJECT-001).
 *
 * ALL optional, deliberately: these bindings land with wicked-core-ts 0.6.0, so an installed
 * addon at ≤0.5.x has none of them at runtime. Required declarations would type away the
 * `typeof … !== 'function'` guards below — the FINDING-042 shape. Every method resolves a JSON
 * string (the addon's uniform marshalling).
 */
type ProjectMethods = {
  projectCreate?(name: string, description?: string | null): Promise<string>;
  projectUpdate?(
    id: string,
    name?: string | null,
    description?: string | null,
    status?: string | null,
  ): Promise<string>;
  projectList?(): Promise<string>;
  projectGet?(id: string): Promise<string>;
  projectMembers?(projectId: string): Promise<string>;
  projectMemberAttach?(
    projectId: string,
    memberKind: string,
    memberRef: string,
    metaJson?: string | null,
    attachedBy?: string | null,
  ): Promise<string>;
  projectMemberDetach?(projectId: string, memberId: string): Promise<string>;
  memberProjects?(memberKind: string, memberRef: string): Promise<string>;
  interactionRequests?(sessionId?: string | null, status?: string | null): Promise<string>;
  // The foundation-record seam (ADR §3.2): charter writes + record probes ride the actor's
  // existing memory/knowledge stores (single-writer sidecars the daemon must never open itself).
  captureMemory?(content: string, scope: string): Promise<string>;
  listMemories?(scope: string, limit: number): Promise<string>;
  ingestKnowledge?(title: string, chunksJson: string): Promise<string>;
  recallKnowledge?(query: string, k: number): Promise<string>;
};

/**
 * The campaign scheduler bindings (DES-CAMPAIGN-001 / TH-9). ALL optional, same doctrine as
 * `ProjectMethods`: they land after wicked-core-ts 0.7.2, so the installed addon may not carry
 * them at runtime, and required declarations would type away the `typeof … !== 'function'`
 * guards below (the FINDING-042 shape). Every method resolves a JSON string or a status token.
 */
type CampaignMethods = {
  /** `defJson` = engine-wire `CampaignDef` JSON (snake_case). Resolves to the campaign id. */
  launchCampaign?(defJson: string): Promise<string>;
  /** Resolves to the campaign status token (`running` | … | `cancelled`); rejects when unknown. */
  resumeCampaign?(id: string): Promise<string>;
  /** Resolves to the campaign status token; rejects when unknown. */
  cancelCampaign?(id: string): Promise<string>;
  /** Resolves to a `Campaign` JSON object, or the JSON literal `null` when unknown. */
  campaignDetail?(id: string): Promise<string>;
  /** Resolves to a JSON array of `Campaign` objects (read-only store connection). */
  campaignList?(): Promise<string>;
};

/**
 * The preset bindings (DES-TEAMING-002 §8.4, seam C2). ALL optional, same doctrine as
 * `ProjectMethods`: they land after wicked-core-ts 0.7.30, so the installed addon may not carry
 * them at runtime. Every method resolves a JSON string.
 */
type PresetMethods = {
  /** `stepsJson` = JSON array of plan steps. Resolves to the stored `Preset` JSON. */
  putPreset?(name: string, stepsJson: string, projectId?: string | null, createdBy?: string | null): Promise<string>;
  /** Resolves to the JSON literal `true`, or `false` when no such live preset exists. */
  deletePreset?(name: string, projectId?: string | null): Promise<string>;
  /** Resolves to a JSON array of `Preset` objects (the set a launch in `projectId` sees). */
  listPresets?(projectId?: string | null): Promise<string>;
};

/**
 * The team bindings (DES-TEAMING-002 T8). ALL optional: `runTeam` / `replayTeamOutbox` land with
 * seam P1; `catalog` / `previewPlan` / `proposePlan` with core#630 (the engine's catalog, the
 * launch's own decision as a dry run, the mid-run plan edit). Each resolves a JSON string; an
 * addon without one answers 501.
 */
type TeamMethods = {
  /** `RunTeamView` JSON, or the literal `null` for a run that is not a team run; rejects for an unknown run. */
  runTeam?(runId: string): Promise<string>;
  /** The outbox replay report JSON; rejects when the engine has no bus or no state home. */
  replayTeamOutbox?(): Promise<string>;
  /** The phase catalog: a JSON array of `CatalogEntry` rows, in catalog order. */
  catalog?(): Promise<string>;
  /** The launch's decision over a draft plan as `PlanPreview` JSON; rejects with the launch's refusal. */
  previewPlan?(
    planJson: string,
    projectId?: string | null,
    humanConfirm?: string | null,
    repoRef?: string | null,
    deliverStepJson?: string | null,
  ): Promise<string>;
  /** A mid-run plan edit, held for the next step boundary: `PlanProposal` JSON; idempotent by `requestId`. */
  proposePlan?(runId: string, planJson: string, requestId: string): Promise<string>;
};

/** DES-TEAMING-002 T0 (wicked-core-ts ≥ the release carrying it): what arming the engine's bus
 *  bridge came to at spawn — JSON `{state:"none"|"armed"|"not-armed", floor?, reason?}`. Optional:
 *  an older addon has no such method. */
interface BusBridgeMethods {
  busBridgeState?(): string;
  /** wicked-core#631 (wicked-core-ts ≥ the release carrying it): emit one wicked-bus row on the
   *  engine's bus; resolves to its event id (a key already on the bus → the existing row's id). */
  busEmit?(eventJson: string): Promise<number>;
  /** wicked-core#631: rows after a cursor, filtered by type prefix (live ones unless
   *  `includeExpired`) — JSON `{ next, rows }`. */
  busRead?(afterId: number, limit: number, typePrefix?: string | null, includeExpired?: boolean | null): Promise<string>;
}

interface AskMethods {
  askUnit?(token: string): Promise<string>;
  openAsk?(requestJson: string): Promise<string>;
  closeAsk?(elicitationId: string, reason: string): Promise<boolean>;
}

/** (wicked-core-ts ≥ the release carrying it) The engine's standing "QE acceptance off" for the
 *  launches it makes on its own — campaign nodes as they dispatch and `wicked.crew.run.requested`
 *  bus requests: a reason (skip a node or request that gives no QE word of its own, only when its
 *  contract requires QE acceptance) or `null` (skip nothing). Throws on a blank reason. Optional: an
 *  older addon has no such method, and its engine-originated launches still require QE acceptance. */
interface QeHostMethods {
  setQeAcceptanceOff?(reason: string | null): void;
  qeAcceptanceOff?(): string | null;
}

type CoreHandleFull = CoreHandle &
  AskMethods &
  BusBridgeMethods &
  QeHostMethods &
  GovernanceMethods &
  ChatMethods &
  EventLogMethods &
  ProjectMethods &
  PresetMethods &
  TeamMethods &
  CampaignMethods & {
    unregisterRepo?: (repoId: string) => Promise<string>;
    /** (core#2173) The repo's remote and its canonical key, which names its graph on a team store. The published
     *  0.18.9 takes two arguments; core main takes the third (an older addon ignores it). */
    registerRepo(name: string, rootPath: string, remote?: { gitUrl: string; repoKey: string } | null): Promise<string>;
    /** (core#2173, wicked-core#2185) Whether a repo's code graph is indexed, by the engine's own rule: the JSON
     *  `true` / `false`; rejects when it cannot tell. Absent on an older addon. */
    repoGraphIndexed?: (repoRef: string) => Promise<string>;
    /** wicked-core#2023 (core#1043 part 3): a repo's own seat base image; `null` clears it. */
    setRepoSeatBaseImage?: (repoId: string, image?: string | null) => Promise<string>;
    /** wicked-core#2101: stop the engine and wait (at most 4 s) until its held output is on disk; absent on an older
     *  addon. */
    shutdown?: () => Promise<boolean>;
  };

/**
 * crew#994: the engine bindings that read the store file directly, on a read-only connection of
 * their own, instead of asking the actor (wicked-core-ts: the methods that open `self.db_path`).
 * `Core.spawn` returns before the actor has opened, migrated and seeded that file
 * (wicked-core `actor::run`), so a read in the first ~100 ms failed with "no such table: meta", or
 * answered without the rules the engine seeds at boot. Every other call goes through the actor,
 * which handles it only after its boot, so it is already ordered after it.
 */
const STORE_READS_OFF_ACTOR: ReadonlySet<string> = new Set([
  'campaignList',
  'projectList',
  'projectGet',
  'projectMembers',
  'memberProjects',
  'interactionRequests',
  'listPolicies',
  'listConformanceRules',
  'listRuleSets',
  'listConformanceClaims',
  'governanceScoreboard',
  'recallRulesPreview',
  'considerRules',
  'previewMcpCalls',
  'evaluateEditorGrants',
  'getCoverageReport',
  'getCoverageReportForRepo',
  'getRequirementsGraphForRepo',
  'domainRuling',
  'getGraphKindsForRepo',
  'indexRepoGraph',
]);

/**
 * The engine handle with its off-actor store reads held until the actor's boot is done (crew#994).
 * The actor answers a ping only from its command loop, which it enters after the store is open and
 * seeded, so the first ping's answer is the moment those reads can run. A ping that fails (the actor
 * could not open the store and stopped) releases them too: they then fail with the engine's own error.
 */
function holdStoreReadsUntilBooted(core: CoreHandleFull): CoreHandleFull {
  const booted: Promise<void> =
    typeof core.ping === 'function'
      ? core.ping().then(
          () => undefined,
          () => undefined,
        )
      : Promise.resolve();
  return new Proxy(core, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      // A napi method must be called on the native object itself, never on this proxy.
      const method = value as (...args: unknown[]) => unknown;
      if (typeof prop !== 'string' || !STORE_READS_OFF_ACTOR.has(prop)) return method.bind(target);
      return (...args: unknown[]) => booted.then(() => method.apply(target, args));
    },
  });
}

/**
 * F35: the engine calls that change nothing a run view reads, so they leave the shared views snapshot
 * valid (`CoreAdapter.viewsRead`). Reads only. Every call NOT named here counts as a possible
 * write and invalidates the snapshot, so a binding added later is safe by default: it costs one
 * refold, never a stale view.
 */
const VIEW_NEUTRAL_CALLS: ReadonlySet<string> = new Set([
  ...STORE_READS_OFF_ACTOR,
  'ping',
  'busBridgeState',
  'qeAcceptanceOff',
  'busRead',
  'campaignDetail',
  'sessions',
  'sessionsDetail',
  'sessionDetail',
  'workOutput',
  'unitTranscript',
  'runEvents',
  'rejudgeReadiness',
  'gateActions',
  'listRepos',
  'indexBudget',
  'listPresets',
  'runTeam',
  'catalog',
  'listMemories',
  'recallKnowledge',
]);

/**
 * F35: the live streams that write nothing a run view reads. Every other engine frame may follow a
 * change to a run, so it invalidates the views snapshot.
 */
const VIEW_NEUTRAL_EVENTS: ReadonlySet<string> = new Set([
  'heartbeat', // the actor's liveness answer (a `/health` ping)
  'cliOutputDelta',
  'unitOutputDelta',
  'toolActivity', // a seat's live tool calls; the unit record is written when the turn ends, with its own frames
  'chatDelta',
  'terminalOutput',
]);

/**
 * The engine handle with every call that may write reported to `changed`, once when it is made and
 * once when it settles (F35). The second report matters: a fold that started after the call but before
 * the write committed would otherwise stay valid with the write missing from it.
 */
function reportEngineWrites(core: CoreHandleFull, changed: () => void): CoreHandleFull {
  return new Proxy(core, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || (typeof prop === 'string' && VIEW_NEUTRAL_CALLS.has(prop))) return value;
      const method = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        changed();
        let out: unknown;
        try {
          out = method.apply(target, args);
        } catch (err) {
          changed();
          throw err;
        }
        if (out !== null && typeof out === 'object' && typeof (out as Promise<unknown>).then === 'function') {
          (out as Promise<unknown>).then(changed, changed);
        } else {
          changed();
        }
        return out;
      };
    },
  });
}

/** How long a views snapshot serves when nothing has changed (F35): the bound for a store change no frame reports. */
export const VIEWS_SNAPSHOT_MAX_AGE_MS = 2_000;

/**
 * One fold of the engine's run views, parsed once and shared (F35). Deep-frozen, so it is the same
 * object for every caller until the store may have changed: hand a caller a clone (`runView`,
 * `sessionsDetail`), never these objects, since callers decorate views in place.
 */
export interface RunViewsSnapshot {
  readonly views: readonly SessionView[];
}

/** A views snapshot with what the adapter keeps beside it: the version and the monotonic time its fold started. */
interface ViewsRead {
  readonly epoch: number;
  readonly at: number;
  readonly snapshot: RunViewsSnapshot;
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const v of Object.values(value)) deepFreeze(v);
}

/** The napi constructor surface — the static factories live on the class object. */
interface CoreConstructor {
  spawn(path: string): CoreHandleFull;
  spawnStub(path: string): CoreHandleFull;
  registryRoster(): string;
  // crew#495 companion statics (wicked-core-ts ≥ the release carrying them). Optional for the same
  // reason as `GovernanceMethods.retirePolicy`, and not hypothetically: NO released addon carries
  // them yet, so `/diagnostics.governance.records` answers `null` ("cannot count") rather than a
  // fabricated 0 and `wicked-crew governance replay` says "upgrade the engine" until one does.
  /** EVENT nodes on the estate store at `dbPath` (a read-only connection), as a JSON number string. */
  eventStoreCount?(dbPath: string): Promise<string>;
  /** Replay a dead-letter outbox (the engine's NDJSON spool records) into the estate store at
   *  `dbPath`; resolves to a JSON `{ read, replayed, failed: [{ line, reason }] }` report. */
  replayEmitOutbox?(outboxPath: string, dbPath: string): Promise<string>;
  /** Copy every governance EVENT node of the local store `fromDb` onto the team store `toDb`, keeping
   *  ids (crew#2155; wicked-core-ts >= the release carrying it). Idempotent; `dryRun` writes nothing.
   *  Resolves to a JSON `{ read, already_present, copied, dry_run, by_type, failed }` report. */
  copyGovernanceEvents?(fromDb: string, toDb: string, dryRun: boolean): Promise<string>;
  /** Ingest a directory of local records (a run's QE ledger) onto the team store as append-only `team_record` nodes,
   *  read-only on the source (crew#2155; wicked-core-ts >= the release carrying it). Resolves to a JSON report. */
  appendTeamRecords?(toDb: string, kind: string, recordsJson: string, dryRun: boolean): Promise<string>;
  listTeamRecords?(toDb: string, kind: string, filterJson: string): Promise<string>;
  teamRecordIds?(toDb: string, kind: string): Promise<string>;
  countTeamRecords?(toDb: string, kind: string): Promise<string>;
  liveQeIngestSupported?(): boolean;
  claimTeamDaemon?(): Promise<string>;
  teamDaemonLive?(): Promise<string>;
  ingestTeamRecords?(root: string, label: string, scope: string, toDb: string, dryRun: boolean): Promise<string>;
  /** The state-home PREFLIGHT (wicked-core#411 / crew#497; wicked-core-ts ≥ the release carrying
   *  it): survey the state home the worker Read fence classifies and report every entry its
   *  registry cannot classify — resolves to the JSON `{ stateHome, derivedFrom, unregistered,
   *  refusesLaunches, error, remedy }`. Optional for the same reason as the statics above: the
   *  pinned addon predates it, and crew classifies with its own registry copy until it lands
   *  (`projects/state-home-preflight.ts`). */
  preflightStateHome?(snapshotPath: string | null, dbPath: string): Promise<string>;
  /** DES-TEAMING-002 T0 (wicked-core-ts ≥ the release carrying it): the engine's ONE connection to
   *  the bus file at `path` — JSON `{ opens, opener }`, or `null` when it never opened that file.
   *  Its PRESENCE is the capability: an engine carrying it opens the bus off its actor thread, holds
   *  one connection per bus file for the life of the process and routes the gate judge to the bus
   *  only under exec. One without it opens-and-closes its bus connections, which on a file crew's
   *  seams also hold drops their locks (F-E2E-021), so crew does not hand such an engine the bus. */
  busConnectionStats?(path: string): string | null;
  /** The repo-checks floor cache's disk usage (wicked-core#1122; wicked-core-ts ≥ the release carrying
   *  it): JSON `{ path, bytes, totalCapBytes, repoCapBytes, idleTtlSecs, repos, logs }`, or `{ error }`
   *  with no worker home. It WALKS the cache — callers cache the answer (crew#1147). */
  floorCacheUsage?(): Promise<string>;
  /** DES-TEAMING-002 T3 (wicked-core-ts ≥ the release carrying it): the addon carries the plan
   *  approval gate — `LaunchOptions.planJson` / `deliverStepJson` and `confirmGate(…, planJson)`.
   *  Its PRESENCE is the capability: napi ignores an undeclared object field, so an older addon
   *  would drop a plan and run the launch unplanned and UNGATED. */
  supportsPlanLaunch?(): boolean;
  /** (crew#1139, wicked-core-ts ≥ the release carrying it) A `plan_approval` approval carries the
   *  operator's note: `confirmGate(run, true, amend)` and `confirmGate(…, amend, 'edit_plan', undefined,
   *  planJson)` land `amend` on the first creator step the plan releases. Its PRESENCE is the
   *  capability: an older addon refuses both. */
  supportsPlanGateNote?(): boolean;
  /** (program DES-POWER-MODE) The addon runs power mode: `LaunchOptions.power`, `setPowerMode`,
   *  `raiseRigor`, `answerPowerPause` and the power frames. Its PRESENCE is the capability (napi drops an
   *  undeclared `power` field, so an older addon would launch the run phased without saying so). */
  supportsPowerMode?(): boolean;
  /** core#920 (wicked-core-ts ≥ the release carrying it): the engine's worktree bench as a pure
   *  predicate — the `BenchedSeat` JSON array a run BOUND to one repository benches before routing
   *  (every codex seat; wicked-core#2050 retired the `WICKED_CODEX_WORKTREE_OK` hatch). Optional: the pinned addon
   *  may predate it, and then the roster says nothing about that bench rather than restate it.
   *  wicked-core#976: on the interim host floor the array also carries the HOST-FLOOR bench (bound
   *  or not) — every seat that keeps no per-call check there, entries marked `governed_only: true`
   *  (the field is absent on every other entry). */
  worktreeBenched?(clisJson: string, bound: boolean): string;
  judgeCoverage?(clisJson: string, bound: boolean): string;
  /** (wicked-core-ts ≥ the release carrying it) Whether this host's skill routing admits the seat
   *  (with its roster invocation template) to the engine's isolated QE reviewer turn. Optional for
   *  the same reason as `worktreeBenched`. */
  qeReviewerAdmitted?(key: string, invocation?: string | null): boolean;
  /** DES-MCP-TOOLS-001 S1 (wicked-core-ts ≥ the release carrying it): judge and record ONE brokered
   *  MCP call for the unit a worker's `WICKED_MCP_TOKEN` is bound to. Rejects with `invalid_token:`,
   *  `bad_request:` or `guard_error:`. */
  evaluateMcpCall?(requestJson: string): Promise<string>;
  /** DES-MCP-TOOLS-001 S3: the output decision over a brokered call's scrubbed result. */
  evaluateMcpOutput?(requestJson: string): Promise<string>;
  /** DES-MCP-TOOLS-001 S4: the token's unit's visible tool list, judged and recorded nowhere. */
  listMcpTools?(requestJson: string): Promise<string>;
  /** crew#1337 (wicked-core-ts ≥ the release carrying it): ONE call judged for the token's unit WITH its arguments,
   *  recorded nowhere (the verdict `evaluateMcpCall` answers). Rejects with `invalid_token:`, `bad_request:` or
   *  `guard_error:`. */
  judgeMcpCall?(requestJson: string): Promise<string>;
  /** wicked-core#1018 (wicked-core-ts ≥ the release carrying it): the estate relay's scope for a
   *  token, `{ unit, projectId, repoId, codeGraphDb }`. Rejects with `invalid_token:` or `bad_request:`. */
  resolveEstateScope?(requestJson: string): Promise<string>;
  /** DES-RULE-CHECK-001 S1 (wicked-core-ts ≥ the release carrying it): which in-force rules a job is checked
   *  against, one match per rule with the facts that decided it. Pure. Rejects with `bad_request:`. */
  matchRules?(argsJson: string): Promise<string>;
}

/** The engine's two MCP broker calls (`Core.evaluateMcpCall` / `Core.evaluateMcpOutput`). */
export interface McpEngineGate {
  evaluateCall(requestJson: string): Promise<string>;
  evaluateOutput(requestJson: string): Promise<string>;
}

/** The engine's governance copy report (`Core.copyGovernanceEvents`), parsed (crew#2155). */
export interface GovernanceCopyReport {
  read: number;
  already_present: number;
  copied: number;
  /** Events whose id the team store held for a different event (two pre-tag stores collided on it): copied under a derived id. Absent on an older engine. */
  renamed?: number;
  /** A dry run found no complete store at the target (nothing created yet, or a store missing a table): the counts treat it as empty. */
  target_missing?: boolean;
  dry_run: boolean;
  /** `event_type` -> [read, copied (or would copy on a dry run)]. */
  by_type: Record<string, [number, number]>;
  /** `[id, reason]` of each node whose write failed; the rest still landed. */
  failed: Array<[string, string]>;
}

/** The engine's append report (`Core.appendTeamRecords`), parsed (crew#2155). */
export interface TeamAppendReport {
  received: number;
  appended: number;
  already_present: number;
  dry_run: boolean;
  /** `[index in the batch, reason]`; a call with any rejection wrote nothing. */
  rejected: Array<[number, string]>;
  target_missing?: boolean;
}

/** The engine's team-record ingest report (`Core.ingestTeamRecords`), parsed (crew#2155). */
export interface TeamIngestReport {
  files: number;
  already_present: number;
  ingested: number;
  dry_run: boolean;
  skipped_links: number;
  by_source: Record<string, [number, number]>;
  /** `[relative path, reason]` of each file that did not land; the rest still did. */
  failed: Array<[string, string]>;
  truncated: boolean;
  target_missing?: boolean;
}

/** The engine's replay report (`Core.replayEmitOutbox`), parsed. */
export interface EmitOutboxReplayReport {
  /** Non-empty lines read from the outbox. */
  read: number;
  /** Entries written to the store as EVENT nodes. */
  replayed: number;
  /** Entries that did not land — the ORIGINAL line verbatim (so the caller can keep it dead-lettered) and why. */
  failed: Array<{ line: string; reason: string }>;
  /** Entries already on the store from an earlier replay (deterministic replay ids make a re-replay a
   *  no-op); absent on an engine that predates the field. */
  already_present?: number;
}

const { Core } = require('wicked-core-ts') as { Core: CoreConstructor };

/**
 * Does the linked engine carry DES-TEAMING-002 T3's plan launch (`Core.supportsPlanLaunch`)? A
 * plan handed to an addon without it would be silently ignored — the run launches as free text,
 * with no `plan.proposed` and no `plan_approval` gate — so every plan path fails CLOSED on this.
 * Read at call time (not cached): the addon is resolved once, but tests swap the static.
 */
export function engineSupportsPlanLaunch(): boolean {
  return typeof Core.supportsPlanLaunch === 'function' && Core.supportsPlanLaunch() === true;
}

/**
 * (crew#1139) Does the linked engine let a plan approval carry the operator's note
 * (`Core.supportsPlanGateNote`)? Read at call time, as {@link engineSupportsPlanLaunch}.
 */
export function engineSupportsPlanGateNote(): boolean {
  return typeof Core.supportsPlanGateNote === 'function' && Core.supportsPlanGateNote() === true;
}

/** (crew#1139) A note on an edited plan's approval, on an engine without plan-gate notes (501). */
export class PlanGateNoteUnsupportedError extends Error {
  constructor() {
    super(
      'A note on a plan approval needs a wicked-core-ts that carries plan-gate notes ' +
        '(Core.supportsPlanGateNote); approve the plan without the note',
    );
    this.name = 'PlanGateNoteUnsupportedError';
  }
}

/** A plan path on an engine without the plan approval gate (maps to 501 at the HTTP boundary). */
export class PlanLaunchUnsupportedError extends Error {
  constructor(what: string) {
    super(
      `${what} needs a wicked-core-ts that carries the plan approval gate (Core.supportsPlanLaunch, ` +
        `DES-TEAMING-002 T3); the installed addon would drop the plan and run the launch ungated`,
    );
    this.name = 'PlanLaunchUnsupportedError';
  }
}

/**
 * Does the installed wicked-core-ts addon understand `LaunchOptions.extraWriteRoots` (≥ 0.6.1)?
 *
 * A napi object silently IGNORES fields the addon doesn't declare, so passing the option to an
 * older addon would launch a run whose boundary never widened — the worker then gets a boundary
 * deny on the very deliverable path the caller declared (the crew#263 failure, resurrected
 * silently). Fail CLOSED on version instead: same doctrine as the `projectId` guard below.
 */
function addonSupportsExtraWriteRoots(): boolean {
  return addonAtLeast(0, 6, 1);
}

/** Does the installed addon understand `LaunchOptions.excludeSeats` (EP-K3, >= 0.7.35)? Same doctrine. */
function addonSupportsExcludeSeats(): boolean {
  return addonAtLeast(0, 7, 35);
}

/** Does the installed addon judge a plan or preset launch's declared deliverables
 *  (`LaunchOptions.deliverables`, wicked-core#858, >= 0.7.48)? Same doctrine: an older addon
 *  ignores the field, and the run would never be held to its deliverable. */
export function addonSupportsLaunchDeliverables(): boolean {
  return addonAtLeast(0, 7, 48);
}

/** Does the installed addon carry the assurance contract (`LaunchOptions.reducedAssurance`,
 *  wicked-core#850, >= 0.7.46)? Same doctrine. */
export function addonSupportsReducedAssurance(): boolean {
  return addonAtLeast(0, 7, 46);
}

/** Does the installed addon carry the QE acceptance decision (`LaunchOptions.skipQeAcceptanceReason`
 *  / `forceQeAcceptance`, `assurance.qe`; QE-IN-APP-WORKFLOWS, >= 0.7.49)? Same doctrine. */
export function addonSupportsPowerModeStatic(): boolean {
  return typeof Core.supportsPowerMode === 'function' && Core.supportsPowerMode() === true;
}

/** (J6 K1) Does the installed addon carry a `domain-extraction` run's scope (`LaunchOptions.scopeJson`,
 *  wicked-core#1922)? Asked of the addon, never inferred from its version. */
export function addonSupportsHelperGates(): boolean {
  const probe = (Core as unknown as { supportsHelperGates?: () => boolean }).supportsHelperGates;
  return typeof probe === 'function' && probe.call(Core) === true;
}

export function addonSupportsRigorProfiles(): boolean {
  const probe = (Core as unknown as { supportsRigorProfiles?: () => boolean }).supportsRigorProfiles;
  return typeof probe === 'function' && probe.call(Core) === true;
}

export function addonSupportsDomainScope(): boolean {
  const probe = (Core as unknown as { supportsDomainScope?: () => boolean }).supportsDomainScope;
  return typeof probe === 'function' && probe() === true;
}

/** Does the installed addon start a run at one named commit (`baseRef: 'commit:<sha>'`, wicked-core#2292)? Asked of the
 *  addon, never inferred from its version: an addon without it takes the base for a branch name and refuses the run. */
export function addonSupportsCommitBase(): boolean {
  const probe = (Core as unknown as { supportsCommitBase?: () => boolean }).supportsCommitBase;
  return typeof probe === 'function' && probe() === true;
}

/** Does the installed addon carry the QE acceptance decision (`LaunchOptions.skipQeAcceptanceReason`
 *  / `forceQeAcceptance`, `assurance.qe`; QE-IN-APP-WORKFLOWS, >= 0.7.49)? Same doctrine. */
export function addonSupportsQeOverride(): boolean {
  return addonAtLeast(0, 7, 49);
}

/**
 * Does the installed addon understand `LaunchOptions.projectGraph` (≥ 0.7.1)?
 *
 * Same doctrine, different cost of being wrong. A silently-dropped binding does not deny anything —
 * it launches a run whose workers quietly see one repo while the launcher recorded that they see
 * the project. The daemon would then log "bound to the project graph as 'wicked-core'" for a run
 * that never was, which is worse than not binding at all: the operator's evidence about what the
 * run could see becomes false. Fail closed and keep the log honest.
 */
function addonSupportsProjectGraph(): boolean {
  return addonAtLeast(0, 7, 1);
}

/**
 * Is the installed `wicked-core-ts` at least `maj.min.pat`?
 *
 * ONE version reader for every capability gate, because the parsing rule here is load-bearing and
 * was already got wrong once: `split('.').map(Number)` returns NaN on a pre-release or build suffix
 * (`0.6.1-beta.1`), which fails a perfectly capable addon closed (Copilot on #263). Matching only
 * the numeric MAJOR.MINOR.PATCH prefix fixes that, and a second copy of the fix is a second chance
 * to lose it. No match ⇒ unparseable ⇒ fail closed.
 */
/**
 * The wave-3 arms (wicked-core PR-1B `action` / `amendScope`, PR-1D `denial_gate`) need an addon of
 * at least 0.7.27. ONE fail-closed rule for all of them (review-L1-598 M1): a napi call silently
 * DROPS a field the addon does not declare — a `request_changes` would run as a plain reject, an
 * `auto_reject` campaign would `hold` forever exactly when told not to — so a caller that asked for
 * an arm the installed engine lacks is REFUSED with a named reason (the routes answer 409), never
 * served a silent no-op. `null` ⇒ the addon carries the arms. `supported` is injectable so the
 * old-addon path is unit-testable without booting an engine.
 */
export function armsUnsupportedReason(
  feature: string,
  remedy: string,
  supported: boolean = addonAtLeast(0, 7, 27),
): string | null {
  return supported
    ? null
    : `${feature} needs wicked-core-ts >= 0.7.27 (installed engine is older) — ${remedy}`;
}

/** The recogniser the routes map to 409: the engine-too-old refusal above, by its fixed phrase. */
export const ENGINE_TOO_OLD_RE = /needs wicked-core-ts >= /;

/**
 * Does the installed engine bench a seat whose ballots fail PERSISTENTLY without a recognised
 * reason (wicked-core #523's unclassified arm, 3D')? From 0.7.27 only. crew deleted its own
 * cross-run bench in the same release (BC-15) on the strength of that arm, and the runtime pin
 * still allows 0.7.26 — so the one place that matters (the daemon's boot log) says which engine it
 * has. `supported` is injectable so the old-engine path is unit-testable without an addon.
 */
export function engineBenchesUnclassifiedSeats(supported: boolean = addonAtLeast(0, 7, 27)): boolean {
  return supported;
}

function addonAtLeast(maj: number, min: number, pat: number): boolean {
  try {
    const pkg = require('wicked-core-ts/package.json') as { version?: string };
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(pkg.version ?? '');
    if (!m) return false;
    const got = [Number(m[1]), Number(m[2]), Number(m[3])];
    const want = [maj, min, pat];
    for (let i = 0; i < 3; i += 1) {
      if (got[i]! > want[i]!) return true;
      if (got[i]! < want[i]!) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ── Built-in workflows (X-MIG M11) ───────────────────────────────────────────
// No mirrors: the built-ins are the engine's built-in presets, read once at boot and laid over the
// phase catalog (`core/builtin-catalog.ts`, `loadBuiltinCatalog`). One source; nothing to drift.

/** Refusing new work while this daemon drains; restarting clears the in-memory state. */
export class MaintenanceDrainError extends Error {
  readonly code = 'maintenance_drain';
  readonly hint = 'Wait for maintenance to finish, or POST /api/v1/maintenance with {"drain":false} to admit work again.';

  constructor() {
    super('This daemon is draining for maintenance and is refusing new work.');
    this.name = 'MaintenanceDrainError';
  }
}

/** The linked engine predates a repo's own seat base image (wicked-core `setRepoSeatBaseImage`, #2023). */
export class RepoSeatBaseUnsupportedError extends Error {
  constructor() {
    super("Setting a repository's seat base image requires an engine with setRepoSeatBaseImage; upgrade wicked-core-ts.");
    this.name = 'RepoSeatBaseUnsupportedError';
  }
}

/** The linked engine predates repository removal (wicked-core `unregisterRepo`). */
export class RepoUnregisterUnsupportedError extends Error {
  constructor() {
    super('Removing a repository requires an engine with unregisterRepo; upgrade wicked-core-ts.');
    this.name = 'RepoUnregisterUnsupportedError';
  }
}

/**
 * Chat is not available in this deployment at all — a capability gap, never a bad request.
 *
 * It arrives two ways and both mean the same thing to an operator: the addon predates the binding
 * (no method to call), or the engine was spawned without the ACP runner and says so when called.
 * Only the first is knowable before the call, which is why this is a thrown type rather than a
 * capability flag.
 *
 * Typed rather than left to the caller to sniff out of the message text: the route used to regex
 * the message for one of the two phrasings, so the other fell through to `400` and told an operator
 * to fix a request that was already correct.
 */
export class ChatUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatUnsupportedError';
  }
}

/**
 * The project surface (DES-PROJECT-001) is not available in this deployment — the installed
 * wicked-core-ts predates 0.6.0. Typed for the same reason as `ChatUnsupportedError`: the routes
 * answer 501 ("upgrade the engine") on this, never 400 ("fix your request").
 */
export class ProjectsUnsupportedError extends Error {
  constructor(what: string) {
    super(`${what} is not supported by this wicked-core build (needs wicked-core-ts >= 0.6.0)`);
    this.name = 'ProjectsUnsupportedError';
  }
}

/**
 * The preset bindings (DES-TEAMING-002 seam C2) are not in the installed `wicked-core-ts`. The
 * routes answer 501 ("upgrade the engine"), never 400.
 */
export class PresetsUnsupportedError extends Error {
  constructor(what: string) {
    super(`${what} is not supported by this wicked-core build (needs the wicked-core-ts release carrying presets)`);
    this.name = 'PresetsUnsupportedError';
  }
}

/**
 * A team binding (DES-TEAMING-002 T8) is not in the installed `wicked-core-ts`. The routes answer
 * 501 ("upgrade the engine"), never 400.
 */
export class TeamUnsupportedError extends Error {
  constructor(what: string, binding: string) {
    super(`${what} is not supported by this wicked-core build (needs the wicked-core-ts binding Core.${binding})`);
    this.name = 'TeamUnsupportedError';
  }
}

/**
 * `resolveElicitation` is not available in this deployment — the installed `wicked-core-ts`
 * predates the binding (< 0.7.2). Feature-detected by method presence, the
 * `interactionRequests`/`runEvents` convention (crew#357/#358 wired the live path; this
 * error is now only the older-addon detect, no longer an always-throw stub).
 *
 * Routes map this to HTTP 501 so an operator knows to upgrade rather than to fix a
 * call that was already correct.
 */
export class ElicitationUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ElicitationUnsupportedError';
  }
}

/**
 * The campaign surface (DES-CAMPAIGN-001 / TH-9) is not available in this deployment — the
 * installed wicked-core-ts predates the campaign bindings. Typed for the same reason as
 * `ChatUnsupportedError`: the routes answer 501 ("upgrade the engine") on this, never 400
 * ("fix your request"). Gated on METHOD PRESENCE rather than a version floor because the
 * bindings ship in the next core-ts release whose number is the release train's to pick —
 * a presence check is true on whatever version actually carries them.
 */
export class CampaignsUnsupportedError extends Error {
  constructor(what: string) {
    super(
      `${what} is not supported by this wicked-core build (the installed wicked-core-ts has ` +
        'no campaign bindings — upgrade it to a release carrying launchCampaign)',
    );
    this.name = 'CampaignsUnsupportedError';
  }
}

/**
 * The wiki scoreboard (AW-23 / wiki-mgmt) is not available in this deployment — the installed
 * wicked-core-ts predates the `governanceScoreboard` binding (ships in ≥ 0.7.4). Typed for the
 * same reason as `ChatUnsupportedError`: the route answers 501 ("upgrade the engine") on this,
 * never 400 ("fix your request"). Gated on METHOD PRESENCE, the campaigns doctrine — true on
 * whatever release actually carries the binding.
 */
/**
 * The unified steering-rule model (STEERING program) is not available in this deployment —
 * wicked-core-ts predates the `steeringImport` binding (ships in ≥ 0.7.5, alongside the model
 * merge). Typed for the same reason as `ChatUnsupportedError`: the routes answer 501 ("upgrade
 * the engine") on this, never 400 ("fix your request") — and never the WORSE failure of passing
 * a steering-field write through to an engine that would silently drop the fields.
 */
/** (J6 K1) The linked engine has no `domainRuling` binding: a ruling on the domain model cannot be recorded. */
export class DomainRulingUnsupportedError extends Error {
  constructor() {
    super('this wicked-core engine cannot record a ruling on the domain model (it needs the core-ts binding domainRuling); upgrade wicked-core-ts');
    this.name = 'DomainRulingUnsupportedError';
  }
}

export class SteeringUnsupportedError extends Error {
  constructor(what: string) {
    super(
      `${what} is not supported by this wicked-core build (the installed wicked-core-ts addon ` +
        'has no steeringImport binding — upgrade it to a release carrying the unified steering ' +
        'model, >= 0.7.5)',
    );
    this.name = 'SteeringUnsupportedError';
  }
}

/**
 * The installed engine addon predates the governance-evals surface (crew-testing; the
 * `governanceEvals` + `governanceCorpusImport` bindings ship with wicked-core-ts 0.7.5, which is
 * unreleased at the time this seam lands). Typed for the same reason as `SteeringUnsupportedError`:
 * the testing routes answer 501 ("upgrade the engine") on this, never 400 ("fix your request") —
 * and they must not crash a daemon running against the released 0.7.4 addon.
 */
export class GovernanceEvalsUnsupportedError extends Error {
  constructor(what: string) {
    super(
      `${what} is not supported by this wicked-core build (the installed wicked-core-ts addon ` +
        'has no governanceEvals binding — upgrade it to a release carrying the governance ' +
        'evals surface, >= 0.7.5)',
    );
    this.name = 'GovernanceEvalsUnsupportedError';
  }
}

export class GovernanceScoreboardUnsupportedError extends Error {
  constructor(what: string) {
    super(
      `${what} is not supported by this wicked-core build (the installed wicked-core-ts has ` +
        'no governanceScoreboard binding — upgrade it to a release carrying it, >= 0.7.4)',
    );
    this.name = 'GovernanceScoreboardUnsupportedError';
  }
}

/**
 * Replaying a dead-letter outbox is not available in this deployment — the installed
 * wicked-core-ts predates the `Core.replayEmitOutbox` static (crew#495's engine companion). Typed
 * for the same reason as `SteeringUnsupportedError`: the CLI says "upgrade the engine" (exit 2) and
 * never pretends the entries landed. Gated on METHOD PRESENCE, the campaigns doctrine.
 */
export class GovernanceReplayUnsupportedError extends Error {
  constructor(what: string) {
    super(
      `${what} is not supported by this wicked-core build (the installed wicked-core-ts has no ` +
        'replayEmitOutbox binding — upgrade it to a release carrying the crew#495 governance ' +
        'store companion)',
    );
    this.name = 'GovernanceReplayUnsupportedError';
  }
}

/** The engine's own way of reporting a build that cannot do chat, raised at call time. */
const ENGINE_CHAT_UNSUPPORTED = /chat unsupported/i;

/** One live chat on the enumerate surface — see {@link CoreAdapter.chatList}. */
export interface ChatSummary {
  chatId: string;
  /** The seats currently warm, sorted. */
  seats: string[];
  /** Seconds since the chat's last open/ensure/turn; `null` when it has no activity stamp. */
  idleSecs: number | null;
  /** The scope the engine recorded at open (wicked-core#410 / crew#502): where the seats run, the
   *  graph their read-only estate MCP is bound to, the roots in scope. ABSENT (not null) on an
   *  engine predating chat scope. */
  cwd?: string | null;
  codeGraphDb?: string | null;
  readRoots?: string[];
}

/** A parsed-CoreEvent listener. */
export type CoreEventListener = (event: CoreEvent) => void;

export interface CoreAdapterOptions {
  /** Estate db path the core actor writes to (single writer). */
  dbPath: string;
  /** `true` → deterministic offline stub engine (tests); `false` → production engine. */
  stub?: boolean;
  /**
   * Arm the Law 1 EVENT-DRIVEN execution-mediation seam (DES-EXEC-001 §2.3). When `true` (and NOT
   * stub), the actor PUBLISHES `wicked.task.dispatched` and an off-actor `cli-runner` subscriber
   * executes the CLI over events, publishing `wicked.task.completed` back — instead of the default
   * in-process stdin/stdout subprocess path. OFF by default: existing callers keep the in-process path.
   *
   * Mechanism: the Rust actor honours `WICKED_BUS_EXEC` + `WICKED_BUS_DB` from the process
   * environment even on the plain `Core.spawn()` path (wicked-core `actor::run`), so we set those two
   * env vars BEFORE constructing the Core (the actor thread reads them at spawn time). If the
   * `cli-runner` cannot initialize (bus db unopenable / cursor unreadable) the engine logs and falls
   * back to the in-process path — it never silently wedges (wicked-core seam finding #4).
   */
  engineExec?: boolean;
  /**
   * The wicked-bus SQLite db handed to the engine as `WICKED_BUS_DB` (DES-TEAMING-002 T0): the
   * daemon's OWN cross-product bus, the file crew's seams use, on EVERY boot — not only under
   * `engineExec`. The engine opens it off its actor thread; exec mediation, when armed, runs over
   * the same file. Required when `engineExec` is on. Absent (a library boot, a unit test, or a
   * daemon whose bus could not open — see `busUnavailable`) exports nothing.
   */
  busDbPath?: string;
  /**
   * Why the daemon hands the engine NO bus (its boot probe could not open the resolved file). The
   * engine then runs without a bus, and `/health.warnings` carries a `bus.unavailable` notice
   * naming this reason (T0: a daemon-level notice; a per-run `transport:"none"` lands with P1).
   */
  busUnavailable?: BusUnavailable;
  /**
   * The governance store + dead-letter outbox this daemon hands the engine (crew#495 / F-022) —
   * resolved by the CLI (`core/governance-store.ts`), exported to `process.env` HERE, before the
   * Core exists, as `WICKED_ESTATE_DB` + `WICKED_APPS_EMIT_DEADLETTER` (the emit seam reads both at
   * emit time). Absent — a library boot, a unit test — exports nothing: the engine keeps whatever
   * the process carried (the hermetic test arming included) and `/diagnostics` reports `store: null`.
   */
  governanceStore?: GovernanceStoreLocation;
  /**
   * (crew#1068) What the engine's `WICKED_VAULT_BIN` is decided from (`core/vault-bin.ts`): the
   * operator's boot value, kept when set, else crew's own `wicked-vault` bin. Default — the daemon —
   * is `BOOT_VAULT_BIN` + the shipped dependency's bin; tests pass both explicitly (a resolver that
   * fails proves boot survives it) so no case depends on the test process's environment.
   */
  vaultBin?: VaultBinInputs;
}


/** The ids of a workflow's phases that carry a HUMAN gate (`human_confirm` unconditional, the
 * conditional `human_confirm_if`, or `consent_before` — crew#888, which pauses BEFORE the phase
 * runs) — i.e. the phases that will PAUSE for a person.
 *
 * FINDING-023 (residual): core#208 made a workflow's phase gate deliberately WIN over a run-level
 * `humanConfirm: none` (it pauses, with a self-disclosing note), but there was no way to learn a
 * workflow's gates BEFORE launching it — an operator picking `none` for an unattended run only found
 * out when it paused. Surfacing this on `GET /workflows/:id` is that missing launch-time signal.
 * `'auto'` (the string form) is NOT a human gate. */
export function humanGatePhaseIds(wf: WorkflowDef): string[] {
  return wf.phases
    .filter(
      (p) =>
        p.gate === 'consent_before' ||
        (typeof p.gate === 'object' &&
          p.gate !== null &&
          ('human_confirm' in p.gate || 'human_confirm_if' in p.gate)),
    )
    .map((p) => p.id);
}

/**
 * The single isolation boundary over wicked-core-ts. It holds the ONE `Core`
 * handle, makes the ONE `subscribe()` call for the whole process, parses each
 * CoreEvent, and re-emits it to registered in-daemon listeners. Every REST
 * endpoint and the WS fan-out funnel through this stable API — so when the
 * in-flight core-ts subscribe/teardown signature lands, only this file changes.
 */
/**
 * A launch the daemon hands the engine — or one the engine refused. `handed` is notified BEFORE the
 * engine call (the skills seam opens a generation pin for the launch, so no worker spawn can read
 * `WICKED_SKILLS_SNAPSHOT` ahead of the pin — live-generations.ts); `rejected` follows a call that
 * threw (nothing will ever spawn for it); `accepted` follows a call that RESOLVED (the engine took
 * it — the only notice a durable per-run record may key on, crew#661). Every path a spawn can originate from goes through here:
 * `launchRun` (POST /runs, onboarding, testing, steering), `resumeRun`, `confirmGate`,
 * `launchCampaign`, `resumeCampaign`.
 */
export interface LaunchNotice {
  kind: 'run' | 'campaign';
  /** The run's session id (`LaunchRunInput.sessionId` / the run id) or the campaign's `CampaignDef.id`. */
  id: string;
  status: 'handed' | 'accepted' | 'rejected';
  /** The workflow id a NEW run launches (`LaunchRunInput.workflow` — the base id, before any per-run
   *  composition). Absent on a resume, a gate answer, a campaign, and a launch naming no workflow. */
  workflow?: string;
  /** Present only after Core accepted a new run and filed it into this project. */
  projectId?: string;
}
export type LaunchListener = (notice: LaunchNotice) => void;

/**
 * The engine serializes a rule's serde DEFAULTS as absent keys (`steering_type` architecture,
 * `weight` 1.0, empty `applies_to` / `excludes` — `skip_serializing_if` in wicked-governance's
 * `conformance.rs`). The import kept those values, but the browse wire then carried no key, and a
 * client that reads absence as null showed the first entry of an `architecture` import as untyped
 * and every 1.0 weight / empty scope as missing (#776). The read side materializes the four
 * defaults so every row says what the engine stored. Values the engine did serialize pass through.
 */
export function withRuleDefaults(rule: ConformanceRule): ConformanceRule {
  return {
    ...rule,
    steering_type: rule.steering_type ?? 'architecture',
    weight: rule.weight ?? 1,
    applies_to: rule.applies_to ?? [],
    excludes: rule.excludes ?? [],
  };
}

/**
 * One read of the engine's launch bench (`Core.worktreeBenched`, passed as `predicate`), keeping the
 * entries whose `governed_only` is `governedOnly` (wicked-core#976: `true` marks the host-floor
 * bench), keyed by seat with the engine's reason; `null` when the addon has no predicate.
 */
export function readLaunchBench(
  predicate: ((clisJson: string, bound: boolean) => string) | undefined,
  seats: readonly unknown[],
  bound: boolean,
  governedOnly: boolean,
): Map<string, string> | null {
  if (predicate === undefined) return null;
  const benched: unknown = JSON.parse(predicate(JSON.stringify(seats), bound));
  // A malformed answer is a failed read (the caller decides what that means), never "no bench".
  if (!Array.isArray(benched)) throw new Error('Core.worktreeBenched answered something other than an array');
  const out = new Map<string, string>();
  for (const b of benched as Array<{ cli?: unknown; reason?: unknown; governed_only?: unknown } | null>) {
    if (b === null || typeof b !== 'object' || typeof b.cli !== 'string' || b.cli === '' || typeof b.reason !== 'string' || b.reason === '') {
      throw new Error('Core.worktreeBenched answered an entry without a seat and a reason');
    }
    if (b.governed_only !== undefined && typeof b.governed_only !== 'boolean') {
      throw new Error('Core.worktreeBenched answered a governed_only that is not a boolean');
    }
    if ((b.governed_only === true) === governedOnly) out.set(b.cli, b.reason);
  }
  return out;
}

/** The engine's one-seat Apps turn preset (no review step). */
export const ONE_SEAT_PRESET = 'apps-turn-solo';

/** The fields of the engine's transcript record (`unitTranscript`) that the output endpoint reads. */
export interface UnitTranscriptRecord {
  unit_id: string;
  resolution: string;
  partial: boolean;
  phase_status?: string;
  output?: string;
  attempt?: number;
  attempts?: number[];
}

export class CoreAdapter {
  private readonly core: CoreHandleFull;
  private readonly subscription: Subscription;
  private readonly listeners = new Set<CoreEventListener>();
  /** F35: the views version, moved by every engine frame (bar the live streams) and every engine call that may write. */
  private viewsEpoch = 0;
  /** crew#1779: one-run reads a frame's listeners start wait in this lane, behind every request's read. */
  private readonly runReads = new RunReadLane<SessionView | undefined>(
    (runId) => this.runViewRead(runId),
    (view) => (view === undefined ? undefined : structuredClone(view)),
  );
  private readonly launchListeners = new Set<LaunchListener>();
  /** crew#1145: what each engine launch awaits first (`setLaunchGate`); `null` = nothing. */
  private launchGate: (() => Promise<void>) | null = null;
  /** (crew#2366, #2367) Why a waiting run must not go on (`setHeldRunCheck`); `null` = nothing is checked. */
  private heldRunCheck: ((runId: string) => Promise<string | null>) | null = null;
  private closed = false;
  private drainSince: number | null = null;

  /**
   * The estate db the Core actor was spawned over (`CoreAdapterOptions.dbPath` — the `--db`
   * flag / `~/.wicked-crew/core.db` default). Kept because some engine bindings take the db
   * path as an ARG rather than reading the actor's own handle (`governanceEvals` runs its evals
   * over a read-only connection to this same store); crew resolves it here, the one place the
   * path is already known, so no route grows a second spelling of where the store lives.
   */
  readonly dbPath: string;
  /** `true` when this adapter armed the event-driven exec seam (for readiness/reporting). */
  readonly engineExec: boolean;
  /** The bus db handed to the engine (`WICKED_BUS_DB`; exec mediation runs over it when armed), or
   *  `undefined` when this adapter handed none. */
  readonly busDbPath: string | undefined;
  /** Why the engine has no usable bus — the boot probe's failure, or the engine could not arm its
   *  bus bridge on the handed bus within its bound — else `null`. */
  readonly busUnavailable: BusUnavailable | null;
  /** The bus file whose seams are off because the linked engine has no `Core.busEmit`/`busRead`
   *  (wicked-core#631) — `/health.warnings` says so — else `null`. */
  readonly busSeamsOff: string | null = null;
  /** (crew#1068) The wicked-vault CLI handed to the engine as `WICKED_VAULT_BIN` at construction —
   *  `/health.warnings` and `/diagnostics.vault` report it when the engine cannot vault. */
  readonly vaultBin: VaultBinPosture;
  /** The engine's bus calls, attached for `busDbPath` (core/bus.ts); `null` without a bus. */
  private engineBus: EngineBus | null = null;
  /** What crew last handed the engine's `setQeAcceptanceOff` (the engine starts with the boot value). */
  private engineQeOff: string | null = null;
  /**
   * `true` when this adapter drives the DETERMINISTIC OFFLINE engine (`Core.spawnStub`) rather
   * than the production one — i.e. the `StubDispatcher` (every seat votes for the first roster
   * option, no subprocess) plus the `StubStepRunner` (fixed text, no CLI).
   *
   * Exposed, not private, because a stub engine is not a quieter production engine — it is a
   * FABRICATOR. Every phase resolves Ok in under a millisecond, so a run narrates its whole
   * governed lifecycle, gate approvals included, with no work behind any of it. Anything that
   * lets this daemon answer OTHER products' traffic has to be able to ask (see
   * `api/server.ts`, crew#309).
   */
  readonly stub: boolean;
  /** The governance store this adapter exported to the engine (crew#495), or `null` when none was resolved. */
  readonly governanceStore: GovernanceStoreLocation | null;
  /**
   * This daemon's own bound origin, resolved LAZILY (crew#524): the adapter exists before the
   * server listens, so `registerRoutes` hands a getter rather than a value. The deliver phase
   * composed for a run bakes the origin in, so its script can ask `POST /deliver/text` (the read key
   * in its 0600 key file as the credential, crew#1885) for the run-derived PR text at delivery time and the PR body can link the run. `null` (a
   * CLI-driven adapter with no daemon) ⇒ the script carries only its launch-time text.
   */
  private deliverApiOrigin: (() => string | null) | null = null;

  /** Hand the adapter the way to learn this daemon's own origin (see `deliverApiOrigin`). */
  setDeliverApiOrigin(get: () => string | null): void {
    this.deliverApiOrigin = get;
  }

  /**
   * Called once per run THIS adapter launches OFF the `POST /runs` path — today the onboarding run
   * (`_doOnboardingLaunch`, the one site `POST /repos`, `POST /repos/:id/onboard` and the
   * clone-then-register path all reach; the last is adapter-internal, which is why this cannot live
   * in the routes) — after the engine accepted the launch. `createServer` wires it to
   * `recordRunLaunched`, so those runs gain a `run.launched` trail entry and a `created_at`
   * (crew#496 / studio#230; DES-L8 §5 PR-8B). `null` = a CLI-driven adapter with no daemon:
   * nothing recorded, the pre-field answer. Best-effort: a recorder that throws never fails the
   * launch the engine already accepted.
   */
  private onRunLaunched: ((runId: string, detail: Record<string, unknown>) => void) | null = null;

  /** Hand the adapter the daemon's launch recorder (see `onRunLaunched`). */
  setOnRunLaunched(record: (runId: string, detail: Record<string, unknown>) => void): void {
    this.onRunLaunched = record;
  }

  /**
   * The roster a launch THIS adapter originates should carry — the daemon's roster WITH crew's
   * standing (`api/roster-standing.ts`) once `createServer` wires it, else the raw registry.
   * F-RECON-002/003: the onboarding launch (`seatsForWorkflow`) and `wicked-crew start` handed the
   * engine `CoreAdapter.roster()` undecorated, so `launchRun`'s `engineRosterJson` had no
   * `council_eligible` to bench on and signed-out seats were convened. Resolved LAZILY, like the
   * origin above: the adapter exists before the tracker that knows the seats' standing does.
   */
  private rosterProvider: (((opts?: { launch: true }) => unknown[]) & { ready?: () => Promise<void> }) | null = null;

  /** Hand the adapter the daemon's standing roster accessor (see `launchRoster`). */
  setRosterProvider(get: ((opts?: { launch: true }) => unknown[]) & { ready?: () => Promise<void> }): void {
    this.rosterProvider = get;
  }

  /** The seat pool a launch from this adapter carries: standing-decorated when wired, else raw. */
  launchRoster(opts?: { launch: true }): unknown[] {
    return this.rosterProvider !== null ? this.rosterProvider(opts) : CoreAdapter.roster();
  }

  /** {@link launchRoster} after the seats' login checks answered (bounded, crew#645): an expired
   *  login reads signed out before the launch routes work to it. */
  async readyLaunchRoster(): Promise<unknown[]> {
    await this.rosterProvider?.ready?.();
    return this.launchRoster({ launch: true });
  }

  constructor(opts: CoreAdapterOptions) {
    // Arm the EVENT-DRIVEN execution-mediation seam BEFORE spawning the Core: the Rust actor reads
    // `WICKED_BUS_EXEC` + `WICKED_BUS_DB` from the process env at spawn time (wicked-core actor::run),
    // so they must be set before `Core.spawn()`/`Core.spawnStub()`. The seam is ENGINE-INDEPENDENT —
    // it publishes `task.dispatched` / consumes `task.completed` around WHATEVER step runner the engine
    // wires (the production wrapped-CLI runner OR the deterministic stub), so a stub engine can arm it
    // for a fast, offline, deterministic proof of the event path.
    // DES-TEAMING-002 T0: the engine gets the daemon's bus on EVERY boot (`WICKED_BUS_DB`); exec
    // mediation stays a separate switch (`WICKED_BUS_EXEC`), set only under `engineExec`, and the
    // engine's bus gate-judge path follows that switch — never the mere presence of a bus.
    const armExec = opts.engineExec === true;
    const busDbPath = opts.busDbPath !== undefined && opts.busDbPath.length > 0 ? opts.busDbPath : undefined;
    if (armExec && busDbPath === undefined) {
      throw new Error('engineExec requires busDbPath (the wicked-bus db to mediate execution over)');
    }
    // process.env matches the decision EXACTLY before the engine spawns: the engine reads both
    // variables itself, so an inherited value the decision did not hand it (an unopenable bus crew
    // declined, an exec switch crew did not arm) would otherwise reach it anyway — fail-open.
    if (busDbPath !== undefined) process.env['WICKED_BUS_DB'] = busDbPath;
    else delete process.env['WICKED_BUS_DB'];
    if (armExec) process.env['WICKED_BUS_EXEC'] = '1';
    else delete process.env['WICKED_BUS_EXEC'];
    this.engineExec = armExec;
    this.busDbPath = busDbPath;
    this.busUnavailable = busDbPath === undefined ? (opts.busUnavailable ?? null) : null;

    // Give the Rust actor the path to the wicked-core standalone binary so the gate-hook
    // command works when wicked-core is loaded as a napi-rs addon (where current_exe()
    // returns the Node.js interpreter, not wicked-core). The actor checks WICKED_CORE_EXE
    // first, so this env wins over the current_exe() fallback.
    if (!process.env['WICKED_CORE_EXE']) {
      const wcExe = locateWickedCoreExe();
      if (wcExe) process.env['WICKED_CORE_EXE'] = wcExe;
    }

    // crew#1068: the engine vaults a held team finding with the CLI `WICKED_VAULT_BIN` names (read
    // per record): crew's own wicked-vault bin, unless the operator chose one (or switched it off).
    // A bin that cannot be resolved never fails boot; it is reported instead.
    const vaultInputs = opts.vaultBin ?? { operator: BOOT_VAULT_BIN, resolve: resolveShippedVaultBin };
    this.vaultBin = applyVaultBinEnv(process.env, vaultInputs.resolve, vaultInputs.operator);
    if (this.vaultBin.source === 'unresolvable') {
      console.error(`[crew] wicked-vault is not resolvable (${this.vaultBin.reason}); held boundary findings will not be vaulted`);
    } else if (this.vaultBin.source === 'off') {
      console.error('[crew] wicked-vault is switched off (WICKED_VAULT_BIN is set empty); held boundary findings will not be vaulted');
    }

    // The governance store (crew#495): export the engine's store + outbox variables and create the
    // sidecar BEFORE the engine exists, in the same breath as the other engine env above. Without
    // this, every `wicked.*` governance event the engine emits dead-letters under the operator's
    // HOME — silently, on every default install.
    this.governanceStore = opts.governanceStore ?? null;
    if (this.governanceStore !== null) applyGovernanceStoreEnv(this.governanceStore);
    // (crew#2155) A settled QE ledger lands on the team store by itself, when this engine can and the profile is team.
    const qeSpec = qeTeamDbSpec(process.env, CoreAdapter.liveQeIngestSupported());
    if (qeSpec !== null) process.env[QE_TEAM_DB_ENV] = qeSpec;

    this.stub = opts.stub === true;
    this.dbPath = opts.dbPath;
    this.runFactsFile =
      typeof opts.dbPath === 'string' && opts.dbPath !== '' && opts.dbPath !== ':memory:'
        ? new RunFactsFile(`${opts.dbPath}.run-facts.jsonl`, opts.dbPath)
        : null;
    // The QE acceptance setting's engine mirror (`syncEngineQeSetting`) must hold BEFORE the engine
    // arms its bus bridge inside `spawn`, or a bus request in between would launch under the
    // default: hand the boot value over in the engine's own variable, read at spawn.
    if (diskQeAcceptanceMode() === 'off') process.env['WICKED_QE_ACCEPTANCE_OFF'] = QE_OFF_REASON;
    else delete process.env['WICKED_QE_ACCEPTANCE_OFF'];
    // crew#2013: the saved Advanced settings reach the engine's environment before it arms its bus
    // bridge too, so a bus launch in between never runs under a default the saved settings narrow
    // (the seat network above all). Invalid values are skipped, as every read skips them;
    // createServer applies the settings again from the full read.
    applyEnvSettings(diskSettingsJson());
    try {
      // F35: every engine call that may write moves the views version (`viewsRead`).
      this.core = reportEngineWrites(
        holdStoreReadsUntilBooted(this.stub ? Core.spawnStub(opts.dbPath) : Core.spawn(opts.dbPath)),
        () => {
          this.viewsEpoch++;
        },
      );
    } finally {
      // Read once, at spawn: never inherited by the workers this daemon starts.
      delete process.env['WICKED_QE_ACCEPTANCE_OFF'];
    }
    // An addon without the mirror ignores the variable; one with it started with the boot value.
    this.engineQeOff = typeof (this.core as { qeAcceptanceOff?: unknown }).qeAcceptanceOff === 'function'
      ? (this.core as { qeAcceptanceOff: () => string | null }).qeAcceptanceOff()
      : null;
    // DES-TEAMING-002 T0: `spawn` returns only once the engine's bus bridge is armed, or has given up
    // within its bound. Not armed = the engine launches nothing from the bus: say so on the same
    // `bus.unavailable` path as a bus crew could not open.
    if (this.busDbPath !== undefined && typeof this.core.busBridgeState === 'function') {
      const state = JSON.parse(this.core.busBridgeState()) as { state: string; reason?: string };
      if (state.state === 'not-armed') {
        const reason = `the engine could not arm its bus bridge: ${state.reason ?? 'no reason given'}`;
        this.busUnavailable = { dbPath: this.busDbPath, reason: state.reason ?? 'no reason given', kind: 'bridge_not_armed' };
        console.error(`[crew] bus unavailable: ${this.busDbPath} (${reason}) — the engine launches nothing from the bus`);
      }
    }
    // wicked-core#631: crew's seams write and read this bus through the engine that holds it —
    // crew opens no SQLite of its own (core/bus.ts). An engine without the bus calls leaves every
    // seam unarmed (each logs why); crew does not fall back to a second library.
    if (this.busDbPath !== undefined) {
      const core = this.core;
      if (typeof core.busEmit === 'function' && typeof core.busRead === 'function') {
        this.engineBus = {
          busEmit: (eventJson) => core.busEmit!(eventJson),
          busRead: (afterId, limit, typePrefix, includeExpired) => core.busRead!(afterId, limit, typePrefix, includeExpired),
        };
        attachEngineBus(this.busDbPath, this.engineBus);
      } else {
        (this as { busSeamsOff: string | null }).busSeamsOff = this.busDbPath;
        console.error(
          `[crew] the linked wicked-core-ts has no Core.busEmit/busRead (wicked-core#631) — crew's bus seams on ${this.busDbPath} stay off; upgrade the engine`,
        );
      }
    }
    // The ONE subscribe() for the process. Error-first callback (index.d.ts:56):
    // one JSON string per CoreEvent, in emission order. A throw in a listener is
    // isolated so one bad consumer can never stall the pump or the others.
    this.subscription = this.core.subscribe((err, json) => this.onEngineFrame(err, json));
  }

  /** One frame off the process's engine subscription: parsed once, handed to every listener. */
  private onEngineFrame(err: Error | null, json: string): void {
    if (err) return;
    let event: CoreEvent;
    try {
      event = JSON.parse(json) as CoreEvent;
    } catch {
      return; // malformed frame — drop it rather than crash the pump
    }
    // F35: a frame may follow a change to a run, so the views snapshot is stale from here (before
    // any listener runs, so a read a listener starts sees the change).
    if (!VIEW_NEUTRAL_EVENTS.has(event.type)) this.viewsEpoch++;
    // crew#1779: a one-run read any listener starts from here takes the frame lane (`runView`).
    this.runReads.inFrame(() => {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          /* isolate a faulty listener */
        }
      }
    });
  }

  /**
   * The engine's EVENT-node counter over an estate store (`Core.eventStoreCount`, crew#495's
   * companion binding), or `null` when the installed addon predates it — `/diagnostics.governance`
   * then reports `records: { total: null, sinceBoot: null }`, honestly, never a fabricated 0. A
   * store FILE that does not exist yet counts as 0: nothing has landed, which is a number, not an
   * unknown (the engine's read-only open refuses a missing file, and that refusal is not "unknown").
   */
  /**
   * The engine's MCP broker gate (DES-MCP-TOOLS-001 §6 steps 3 and 8), or `null` on an addon without
   * BOTH `Core.evaluateMcpCall` and `Core.evaluateMcpOutput`: the broker then refuses every call
   * (`guard_error`), never runs one unjudged. Read at call time: tests swap the statics.
   */
  static mcpEngineGate(): McpEngineGate | null {
    const call = Core.evaluateMcpCall;
    const output = Core.evaluateMcpOutput;
    if (typeof call !== 'function' || typeof output !== 'function') return null;
    return {
      evaluateCall: (requestJson: string) => call.call(Core, requestJson),
      evaluateOutput: (requestJson: string) => output.call(Core, requestJson),
    };
  }

  /**
   * The engine's tool list for a token's unit (`Core.listMcpTools`, DES-MCP-TOOLS-001 §8, slice S4),
   * or `null` on an addon without it: `POST /mcp/tools` then answers 503, never an unjudged list.
   * Read at call time: tests swap the static.
   */
  static mcpToolLister(): ((requestJson: string) => Promise<string>) | null {
    const list = Core.listMcpTools;
    if (typeof list !== 'function') return null;
    return (requestJson: string) => list.call(Core, requestJson);
  }

  /**
   * The engine's judgment of ONE call WITH its arguments, recorded nowhere (`Core.judgeMcpCall`, crew#1337), or
   * `null` on an addon without it: the data gate then judges a live source's call by the tool list, with no
   * arguments. Read at call time: tests swap the static.
   */
  static mcpCallJudge(): ((requestJson: string) => Promise<string>) | null {
    const judge = Core.judgeMcpCall;
    if (typeof judge !== 'function') return null;
    return (requestJson: string) => judge.call(Core, requestJson);
  }

  /**
   * The engine's rule match (`Core.matchRules`, DES-RULE-CHECK-001 S1), or `null` on an addon without it: a launch
   * then lists every in-force rule as "may apply", none cut. Read at call time: tests swap the static.
   */
  static ruleMatcher(): ((argsJson: string) => Promise<string>) | null {
    const match = Core.matchRules;
    if (typeof match !== 'function') return null;
    return (argsJson: string) => match.call(Core, argsJson);
  }

  /**
   * The engine's estate scope for a token's unit (`Core.resolveEstateScope`, wicked-core#1018), or
   * `null` on an addon without it: every `mcp:estate/<tool>` call is then refused, never relayed
   * unscoped. Read at call time: tests swap the static.
   */
  static estateScopeResolver(): ((requestJson: string) => Promise<string>) | null {
    const resolve = Core.resolveEstateScope;
    if (typeof resolve !== 'function') return null;
    return (requestJson: string) => resolve.call(Core, requestJson);
  }

  /** Whether the linked engine follows the one-connection bus rule (`Core.busConnectionStats`,
   *  DES-TEAMING-002 T0) and may therefore be handed the daemon's bus on every boot. */
  static engineHoldsBusConnection(): boolean {
    return typeof Core.busConnectionStats === 'function';
  }

  /** The engine's floor-cache usage read (`Core.floorCacheUsage`, crew#1147), or `null` on an addon without it. */
  static floorCacheReader(): (() => Promise<string>) | null {
    const fn = Core.floorCacheUsage;
    if (typeof fn !== 'function') return null;
    return (): Promise<string> => fn.call(Core);
  }

  static eventStoreCounter(): ((dbPath: string) => Promise<number>) | null {
    const fn = Core.eventStoreCount;
    if (typeof fn !== 'function') return null;
    return async (dbPath: string): Promise<number> => {
      // A URL spec is a team store: no file to look for (crew#2155).
      if (!isStoreSpec(dbPath) && !isUrlSpec(dbPath) && !existsSync(dbPath)) return 0;
      let raw: string;
      try {
        raw = await fn.call(Core, dbPath);
      } catch (err) {
        // A team schema the first emit has not created yet holds no store: nothing has landed, which is
        // a count of 0. Any other failure (unreachable, denied) stays an error: "cannot count", not 0.
        if (isUrlSpec(dbPath) && err instanceof Error && /holds no complete estate store/.test(err.message)) return 0;
        throw err;
      }
      const n = Number(JSON.parse(raw));
      if (!Number.isInteger(n) || n < 0) throw new Error(`eventStoreCount answered a non-count: ${raw}`);
      return n;
    };
  }

  /**
   * The engine's state-home preflight (wicked-core#411 / crew#497), or `null` on an addon without
   * `Core.preflightStateHome` — crew's `StateHomeWatch` then classifies with its own registry copy
   * and says so (`source: 'crew'`), never a fabricated clean answer.
   */
  static stateHomePreflighter(): ((snapshotPath: string | null, dbPath: string) => Promise<string>) | null {
    const fn = Core.preflightStateHome;
    if (typeof fn !== 'function') return null;
    return (snapshotPath: string | null, dbPath: string): Promise<string> => fn.call(Core, snapshotPath, dbPath);
  }

  /** Whether the installed addon can replay a dead-letter outbox (`Core.replayEmitOutbox`, crew#495). */
  static replayEmitOutboxSupported(): boolean {
    return typeof Core.replayEmitOutbox === 'function';
  }

  /**
   * Replay the engine's NDJSON spool records at `outboxPath` into the estate store at `dbPath` —
   * the engine writes each as the EVENT node it should have been (its original `ts` restored where
   * the record carries one). Throws {@link GovernanceReplayUnsupportedError} on an older addon.
   */
  static async replayEmitOutbox(outboxPath: string, dbPath: string): Promise<EmitOutboxReplayReport> {
    const fn = Core.replayEmitOutbox;
    if (typeof fn !== 'function') {
      throw new GovernanceReplayUnsupportedError('Replaying a dead-letter outbox');
    }
    const raw = await fn.call(Core, outboxPath, dbPath);
    const parsed = JSON.parse(raw) as Partial<EmitOutboxReplayReport>;
    if (
      typeof parsed.read !== 'number' ||
      typeof parsed.replayed !== 'number' ||
      !Array.isArray(parsed.failed)
    ) {
      throw new Error(`replayEmitOutbox answered an unexpected report: ${raw.slice(0, 200)}`);
    }
    return {
      read: parsed.read,
      replayed: parsed.replayed,
      failed: parsed.failed,
      ...(typeof parsed.already_present === 'number' ? { already_present: parsed.already_present } : {}),
    };
  }

  /** Whether the engine can append audit/decision/broker records to the team store (`Core.appendTeamRecords`, crew#2155). */
  static appendTeamRecordsSupported(): boolean {
    return typeof Core.appendTeamRecords === 'function';
  }

  /** Whether the engine can read team records back (`Core.listTeamRecords`, crew#2155 slice C). */
  static listTeamRecordsSupported(): boolean {
    return typeof Core.listTeamRecords === 'function';
  }

  /** One page of audit/decision/broker records from the team store, as the engine answers it (`{records, next?}`). */
  static async listTeamRecords(toDb: string, kind: string, filter: Record<string, unknown>): Promise<{ records: unknown[]; next?: [number, string] }> {
    const fn = Core.listTeamRecords;
    if (typeof fn !== 'function') throw new GovernanceReplayUnsupportedError('Reading audit records from the team store');
    const parsed = JSON.parse(await fn.call(Core, toDb, kind, JSON.stringify(filter))) as { records?: unknown; next?: unknown };
    if (!Array.isArray(parsed.records)) throw new Error('listTeamRecords answered an unexpected page');
    return { records: parsed.records, ...(Array.isArray(parsed.next) ? { next: parsed.next as [number, string] } : {}) };
  }

  /** Whether the engine can list the ids stored in the team audit store (`Core.teamRecordIds`, the proof step). */
  static teamRecordIdsSupported(): boolean {
    return typeof Core.teamRecordIds === 'function';
  }

  /** Every stored record id of `kind` in the team audit store, sorted. */
  static async teamRecordIds(toDb: string, kind: string): Promise<string[]> {
    const fn = Core.teamRecordIds;
    if (typeof fn !== 'function') throw new GovernanceReplayUnsupportedError('Listing the team audit store');
    const parsed = JSON.parse(await fn.call(Core, toDb, kind)) as unknown;
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== 'string')) throw new Error('teamRecordIds answered an unexpected list');
    return parsed as string[];
  }

  /** Append records to the team audit store (one transaction, idempotent by id; see wicked-core's `team_records`). */
  static async appendTeamRecords(toDb: string, kind: string, recordsJson: string, dryRun: boolean): Promise<TeamAppendReport> {
    const fn = Core.appendTeamRecords;
    if (typeof fn !== 'function') throw new GovernanceReplayUnsupportedError('Appending audit records to the team store');
    const parsed = JSON.parse(await fn.call(Core, toDb, kind, recordsJson, dryRun)) as Partial<TeamAppendReport>;
    if (typeof parsed.received !== 'number' || typeof parsed.appended !== 'number' || !Array.isArray(parsed.rejected)) {
      throw new Error('appendTeamRecords answered an unexpected report');
    }
    return {
      received: parsed.received,
      appended: parsed.appended,
      already_present: typeof parsed.already_present === 'number' ? parsed.already_present : 0,
      dry_run: parsed.dry_run === true,
      rejected: parsed.rejected,
      ...(parsed.target_missing === true ? { target_missing: true } : {}),
    };
  }

  /** Claim the team store for this process (one daemon per team store; crew#2155). `null` on an engine without it. */
  static async claimTeamDaemon(): Promise<string | null> {
    const fn = Core.claimTeamDaemon;
    return typeof fn === 'function' ? fn.call(Core) : null;
  }

  /** Whether this process still holds its claim: `'true'`, `'false'` or `'null'`; `null` on an engine without it. */
  static async teamDaemonLive(): Promise<string | null> {
    const fn = Core.teamDaemonLive;
    return typeof fn === 'function' ? fn.call(Core) : null;
  }

  /** Whether the engine lands a settled QE ledger on the team store by itself (`Core.liveQeIngestSupported`, crew#2155). */
  static liveQeIngestSupported(): boolean {
    return typeof Core.liveQeIngestSupported === 'function' && Core.liveQeIngestSupported() === true;
  }

  /** Whether the installed addon can ingest local record trees onto a team store (`Core.ingestTeamRecords`, crew#2155). */
  static ingestTeamRecordsSupported(): boolean {
    return typeof Core.ingestTeamRecords === 'function';
  }

  /** Ingest a directory of local records onto the team store (idempotent, read-only on the source). */
  static async ingestTeamRecords(root: string, label: string, scope: string, toDb: string, dryRun: boolean): Promise<TeamIngestReport> {
    const fn = Core.ingestTeamRecords;
    if (typeof fn !== 'function') throw new GovernanceReplayUnsupportedError('Ingesting local records into the team store');
    const raw = await fn.call(Core, root, label, scope, toDb, dryRun);
    const parsed = JSON.parse(raw) as Partial<TeamIngestReport>;
    if (typeof parsed.files !== 'number' || typeof parsed.ingested !== 'number' || typeof parsed.already_present !== 'number' || !Array.isArray(parsed.failed)) {
      throw new Error(`ingestTeamRecords answered an unexpected report: ${raw.slice(0, 200)}`);
    }
    return {
      files: parsed.files,
      already_present: parsed.already_present,
      ingested: parsed.ingested,
      dry_run: parsed.dry_run === true,
      skipped_links: typeof parsed.skipped_links === 'number' ? parsed.skipped_links : 0,
      by_source: parsed.by_source ?? {},
      failed: parsed.failed,
      truncated: parsed.truncated === true,
      ...(parsed.target_missing === true ? { target_missing: true } : {}),
    };
  }

  /** Whether the installed addon can copy governance events to a team store (`Core.copyGovernanceEvents`, crew#2155). */
  static copyGovernanceEventsSupported(): boolean {
    return typeof Core.copyGovernanceEvents === 'function';
  }

  /** Copy the local governance store's EVENT nodes onto the team store, keeping ids (idempotent). */
  static async copyGovernanceEvents(fromDb: string, toDb: string, dryRun: boolean): Promise<GovernanceCopyReport> {
    const fn = Core.copyGovernanceEvents;
    if (typeof fn !== 'function') throw new GovernanceReplayUnsupportedError('Copying governance events to the team store');
    const raw = await fn.call(Core, fromDb, toDb, dryRun);
    const parsed = JSON.parse(raw) as Partial<GovernanceCopyReport>;
    if (typeof parsed.read !== 'number' || typeof parsed.copied !== 'number' || typeof parsed.already_present !== 'number' || !Array.isArray(parsed.failed)) {
      throw new Error(`copyGovernanceEvents answered an unexpected report: ${raw.slice(0, 200)}`);
    }
    return {
      read: parsed.read,
      already_present: parsed.already_present,
      copied: parsed.copied,
      ...(typeof parsed.renamed === 'number' ? { renamed: parsed.renamed } : {}),
      ...(parsed.target_missing === true ? { target_missing: true } : {}),
      dry_run: parsed.dry_run === true,
      by_type: parsed.by_type ?? {},
      failed: parsed.failed,
    };
  }

  /** Register a CoreEvent listener. Returns an unsubscribe function. */
  onEvent(listener: CoreEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * crew#1145: what every engine launch waits for before it is handed — the daemon's background
   * skills ladder, so no spawn reads `WICKED_SKILLS_SNAPSHOT` before the ladder decided it. `null`
   * (the default, and every CLI verb that boots inline) waits for nothing. The gate never rejects.
   */
  setLaunchGate(gate: (() => Promise<void>) | null): void {
    this.launchGate = gate;
  }

  /**
   * (crew#2366, #2367) Asked before a run that already exists goes on: a reason refuses the answer before the engine
   * sees it, so the run keeps waiting. Rejecting, cancelling and a new launch are never asked.
   */
  setHeldRunCheck(check: ((runId: string) => Promise<string | null>) | null): void {
    this.heldRunCheck = check;
  }

  private async refuseHeldRun(runId: string): Promise<void> {
    const why = this.heldRunCheck === null ? null : await this.heldRunCheck(runId);
    if (why !== null) throw new Error(why);
  }

  /** Register a launch listener (`LaunchNotice`). Returns an unsubscribe function. */
  onLaunch(listener: LaunchListener): () => void {
    this.launchListeners.add(listener);
    return () => {
      this.launchListeners.delete(listener);
    };
  }

  /**
   * Deliver a launch notice to EVERY listener; a listener's failure PROPAGATES (codex round 6 on
   * crew#480 — the notices used to be delivered under a swallowing try/catch). The `handed` notice is
   * what pins the skills generation the launch is about to read (skills/runtime.ts →
   * live-generations.ts): a pin that could not be recorded means the generation could be reaped
   * under the spawn, so the launch must not proceed and the failure is the launch's failure. Every
   * listener is still notified (a later one is not skipped because an earlier one threw); the FIRST
   * error is what propagates.
   */
  private notifyLaunch(notice: LaunchNotice): void {
    let failure: { err: unknown } | null = null;
    for (const listener of this.launchListeners) {
      try {
        listener(notice);
      } catch (err) {
        if (failure === null) failure = { err };
      }
    }
    if (failure !== null) throw failure.err instanceof Error ? failure.err : new Error(String(failure.err));
  }

  /** Toggle admission without persisting a setting; repeated enable keeps the original time. */
  setDraining(drain: boolean): void {
    this.drainSince = drain ? (this.drainSince ?? Date.now()) : null;
  }

  /** Whether new work is refused for maintenance (the launch's stand-in question is not asked of a draining daemon). */
  isDraining(): boolean {
    return this.drainSince !== null;
  }

  /** Parked and human-held runs are idle for maintenance, but still hold their repository. */
  async maintenanceState(): Promise<MaintenanceState> {
    const active = (await this.sessionsDetail())
      .filter((v) => ACTIVE_RUN_STATUSES.has(v.session.status))
      .map((v) => ({ runId: v.session.id, status: v.session.status }));
    return { draining: this.drainSince !== null, since: this.drainSince, idle: active.length === 0, active };
  }

  /**
   * Hand a launch to the engine with its notices: `handed` BEFORE the call (the pin is open before
   * any spawn can read the env), `rejected` when the call throws (nothing will spawn — the pin is
   * released). The result and the error pass through untouched.
   *
   * A listener that FAILS on `handed` fails the launch: the engine is never called (nothing spawns
   * against a generation nobody pinned), the other listeners get `rejected` so whatever they did
   * record is released, and the listener's error surfaces to the caller as the launch error —
   * never swallowed (codex round 6). A listener failing on `rejected` cannot un-launch anything;
   * the primary error keeps precedence and the secondary one is logged, not lost.
   */
  private async handedToEngine<T>(
    kind: LaunchNotice['kind'],
    id: string,
    call: () => Promise<T>,
    launch?: Pick<LaunchRunInput, 'workflow' | 'projectId'>,
    resumesWork = true,
  ): Promise<T> {
    const { workflow, projectId } = launch ?? {};
    // No gate, no extra turn: a launch without one is handed exactly as before.
    if (this.launchGate !== null) await this.launchGate();
    if (kind === 'run' && resumesWork && launch === undefined && this.heldRunCheck !== null) await this.refuseHeldRun(id);
    if (resumesWork && this.drainSince !== null) throw new MaintenanceDrainError();
    try {
      this.notifyLaunch({ kind, id, status: 'handed', ...(workflow !== undefined ? { workflow } : {}) });
    } catch (err) {
      this.releaseAfterFailure(kind, id, err);
      throw err;
    }
    let out: T;
    try {
      out = await call();
    } catch (err) {
      this.releaseAfterFailure(kind, id, err);
      throw err;
    }
    this.announceAccepted({
      kind, id, status: 'accepted',
      ...(workflow !== undefined ? { workflow } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
    });
    return out;
  }

  /**
   * Whether this host's skill routing admits `key` to the engine's isolated QE reviewer turn (the
   * reviewer runs the QE skill; a Claude-only skills root admits claude seats only) — or `null`
   * when the linked addon predates the predicate. Read at call time.
   */
  static qeReviewerAdmitted(key: string, invocation: string | undefined): boolean | null {
    if (typeof Core.qeReviewerAdmitted !== 'function') return null;
    return Core.qeReviewerAdmitted(key, invocation ?? null);
  }

  /** Deliver `accepted` once the engine TOOK the launch. Never propagates: the launch already happened,
   *  so a listener failure is logged and must not turn an accepted run into a rejected call. */
  private announceAccepted(notice: LaunchNotice): void {
    for (const listener of this.launchListeners) {
      try {
        listener(notice);
      } catch (err) {
        console.warn(`[crew] launch ${notice.kind}:${notice.id} accepted, but a launch listener failed on it: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** Deliver `rejected` while a launch is already failing with `primary`: a secondary listener failure is logged, never masks the primary. */
  private releaseAfterFailure(kind: LaunchNotice['kind'], id: string, primary: unknown): void {
    try {
      this.notifyLaunch({ kind, id, status: 'rejected' });
    } catch (secondary) {
      console.warn(
        `[crew] launch ${kind}:${id} failed (${primary instanceof Error ? primary.message : String(primary)}) and a launch listener ALSO failed while releasing its pin: ${secondary instanceof Error ? secondary.message : String(secondary)} — the pin may be held until the run's terminal frame`,
      );
    }
  }

  /** The production council roster (static), parsed to seats. */
  static roster(): unknown[] {
    return JSON.parse(Core.registryRoster()) as unknown[];
  }

  /** The engine's judge coverage, absent on an addon that predates the static. */
  static judgeCoverage(clisJson: string, bound: boolean): string | null {
    return typeof Core.judgeCoverage === 'function' ? Core.judgeCoverage(clisJson, bound) : null;
  }

  /**
   * core#920: the seats the engine benches on a run bound to one repository, keyed by seat with the
   * engine's reason — or `null` when the linked addon predates the predicate. `seats` must be
   * engine-shaped (the registry roster, or `toEngineRoster` of a served one). Read at call time.
   */
  static worktreeBenched(seats: readonly unknown[]): Map<string, string> | null {
    // The host-floor entries (`governed_only`) are not the worktree bench: `hostFloorBenched` reads them.
    return CoreAdapter.launchBench(seats, true, false);
  }

  /**
   * wicked-core#976: the seats the engine benches from GOVERNED work on the interim host floor (any
   * run, bound or not — `Core.worktreeBenched(seats, false)`'s `governed_only` entries), keyed by
   * seat with the engine's reason. Empty off the host floor, and with an addon that predates the
   * host-floor bench (it marks no entry); `null` when the addon predates the predicate itself. Such a
   * seat still judges, triages and votes: those engine calls are ungoverned.
   */
  static hostFloorBenched(seats: readonly unknown[]): Map<string, string> | null {
    return CoreAdapter.launchBench(seats, false, true);
  }

  private static launchBench(seats: readonly unknown[], bound: boolean, governedOnly: boolean): Map<string, string> | null {
    return readLaunchBench(typeof Core.worktreeBenched === 'function' ? Core.worktreeBenched.bind(Core) : undefined, seats, bound, governedOnly);
  }

  /** Liveness probe → `"ok"` (also proves the event pump). */
  ping(): Promise<string> {
    return this.core.ping();
  }

  /**
   * What THIS daemon's engine addon can do — served on `GET /health.capabilities` so a client
   * (the studio composer) promises only what the deployment keeps. `deliverGate`: the engine
   * pauses before the composed `deliver` phase unless the launch opted out (F-E2E-030,
   * wicked-core-ts ≥ 0.7.24). Version-derived like the other addon probes above — a napi object
   * silently ignores fields an older addon does not declare, so the version is the only honest
   * signal until the field lands.
   */
  engineCapabilities(): {
    deliverGate: boolean;
    revisesPr: boolean;
    chatIdOnLaunch: boolean;
    seatChipOnCreate: boolean;
    askPath: boolean;
  } {
    return {
      deliverGate: addonAtLeast(0, 7, 24),
      // DES-ASK-TEAM-CHAT-001 §5.1: the WHOLE ask-path contract (primary pick, per-step budget,
      // Approve applying held revisions, first-creator row, output review, the renderer) is the
      // core-ts release that carries ASK-K1a–K3c; launch fields alone cannot prove the second
      // message or the review will work, so the floor is the release, not a field.
      askPath: addonAtLeast(0, 7, 38),
      // DES-L9 / crew#550: `LaunchRunBody.revisesPr` needs the engine's `LaunchSpec.base_ref`
      // (wicked-core-ts ≥ 0.7.27) — an older addon would base on the default branch and push a
      // duplicate PR, so the route fails closed and the composer hides the affordance.
      revisesPr: addonAtLeast(0, 7, 27),
      // crew#619: `LaunchRequest.chatId` is crew-side; always available once this daemon is deployed.
      chatIdOnLaunch: true,
      // crew#631: per-doc `clisJson` on interactive create bodies; always available once deployed.
      seatChipOnCreate: true,
    };
  }

  /** Whether this engine carries the plan approval gate (DES-TEAMING-002 T3) — see
   *  [`engineSupportsPlanLaunch`]. An instance method so a partial-stub adapter can say either. */
  /**
   * (wicked-core#858, X-MIG M9) Hand a plan or preset launch's declared deliverables to the engine
   * (`LaunchOptions.deliverables`). Fails CLOSED on an addon before the field (napi ignores it, so
   * the run would never be held to them).
   */
  private passLaunchDeliverables(opts: LaunchOptions, deliverables: string[], what: string): void {
    if (deliverables.length === 0) return;
    if (!addonSupportsLaunchDeliverables()) {
      throw new Error(
        `requireDeliverables on ${what} needs wicked-core-ts >= 0.7.48 (LaunchOptions.deliverables, ` +
          'wicked-core#858); the installed addon would drop them and the run would not be held to them',
      );
    }
    (opts as LaunchOptions & { deliverables?: string[] }).deliverables = deliverables;
  }

  supportsPlanLaunch(): boolean {
    return engineSupportsPlanLaunch();
  }

  /**
   * (crew#549, crew#737) The CONFIGURED deliver identity for a launch: the repository's own pin
   * (`deliverIdentityByRepo[repoRef]`) else the daemon-wide `deliverIdentityLogin`. Whether that
   * login has a gh token here is the credential preflight's question ({@link deliverCredentialsProbe},
   * crew#940). RETURNED, never stashed on the adapter: two concurrent delivering launches
   * on different repositories must not read each other's identity (the F2 origin rule). A LOGIN
   * only: no token is ever read here. `login: ''` ⇒ nothing configured (`GH_ACCOUNT` decides).
   */
  private async resolveDeliverIdentity(
    repoRef: string | null | undefined,
  ): Promise<{ login: string; source: 'repo' | 'setting'; authorNoreply: boolean; forgeHosts: ForgeHost[] | null }> {
    let login = '';
    let authorNoreply = false;
    let source: 'repo' | 'setting' = 'setting';
    try {
      const settings = await this.getSettings();
      ({ login, source } = deliverIdentityFor(settings, repoRef));
      authorNoreply = settings.deliverAuthorNoreply === true;
    } catch {
      // A settings file that cannot be read leaves the identity unconfigured rather than
      // failing the launch — the deliver script still cross-checks gh against git's credential.
      login = '';
    }
    // (crew#2011) The declared forge hosts decide the origin's adapter. (crew#2032) A read that cannot establish them
    // answers `null` (unknown), never "none declared": a delivery to a host that is not built in then refuses.
    const forgeHosts = await this.declaredForgeHosts();
    return { login, source, authorNoreply, forgeHosts };
  }

  /**
   * The origin the deliver push will actually go to (F2) so the deliver GATE CARD says what will
   * actually happen. The card used to promise "pushes its branch and opens a pull request"
   * whatever the origin was — on a local path, an SSH, GitLab, ADO or Gitea remote, the phase
   * pushed the branch and then died on `gh pr create`, so the operator had consented to a pull
   * request that could not exist.
   *
   * RETURNED, never stashed on the adapter (codex review of the F2 PR, HIGH): two concurrent
   * delivering launches on different repos would otherwise interleave their `await` with the
   * synchronous composition that reads it, and one launch's card would name the other repo's
   * origin. The value is launch-local from here on.
   *
   * ONE `git remote get-url --push` per delivering launch, in the registered repo's root (a run
   * worktree shares its repo's remotes, and the worktree does not exist yet at compose time).
   * `null` for everything that can go wrong — "could not read it" is not a licence to claim
   * anything about it either way, and the card keeps its generic sentence. Only git's own "no such
   * remote" becomes `''`, the one answer that licenses "there is no origin".
   */
  private async resolveDeliverOrigin(repoRef: string | null | undefined): Promise<string | null> {
    if (repoRef === null || repoRef === undefined || repoRef === '') return null;
    try {
      const repos = await this.listRepos();
      const hit = deliverRepoFor(repos, repoRef);
      if (hit === undefined || hit.root_path === '') return null;
      return await readDeliverOriginUrl(hit.root_path);
    } catch {
      // An engine that cannot list repos leaves the origin UNKNOWN — the card keeps its generic
      // sentence rather than claim anything. `readDeliverOriginUrl` owns the git-side verdicts.
      return null;
    }
  }

  /** (crew#1667) Read once at compose from the registered root, as for the F2 origin read.
   *  The future run worktree shares this config. No repo means no author sentence. */
  private async resolveDeliverCommitIdents(repoRef: string | null | undefined): Promise<{ author: GitIdent; committer: GitIdent } | null | undefined> {
    if (repoRef === null || repoRef === undefined || repoRef === '') return undefined;
    try {
      const hit = deliverRepoFor(await this.listRepos(), repoRef);
      if (hit === undefined || hit.root_path === '') return undefined;
      const idents = await gitCommitIdents({ cwd: hit.root_path });
      return idents !== null && usableGitIdent(idents.author) && usableGitIdent(idents.committer)
        ? { author: idents.author, committer: idents.committer }
        : null;
    } catch {
      return null;
    }
  }

  /** The launcher's `deliver` step for a plan (`name` null) or a preset launch (DES-TEAMING-002
   *  §8.5): the engine appends it to the plan and puts it in the floor. */
  private deliverStep(
    name: string | null,
    phases: PhaseDef[],
    input: LaunchRunInput,
    /** (F2) The origin this launch resolved — launch-local, never adapter state. */
    originUrl: string | null,
    /** (crew#737) The identity this launch resolved — launch-local, never adapter state. */
    identity: { login: string; source: 'repo' | 'setting'; authorNoreply: boolean; forgeHosts: ForgeHost[] | null },
    /** (crew#720) The provider credential preflight this launch read. */
    credentials: DeliverCredentials | null,
    commitIdents: { author: GitIdent; committer: GitIdent } | null | undefined,
    /** (crew#2105) The Azure DevOps connection this launch found for the origin. */
    adoConnection: AdoConnection | null = null,
  ): ReturnType<typeof deliverPresetStep> {
    return deliverPresetStep(name, phases, input.sessionId, input.problem, {
      repoRef: input.repoRef ?? null,
      ...(input.trackerRefs !== undefined ? { trackerRefs: input.trackerRefs } : {}),
      apiOrigin: this.deliverApiOrigin?.() ?? null,
      revisesPr: input.revisesPr ?? null,
      ghAccount: process.env['GH_ACCOUNT'] ?? null,
      ghTokenPinned: typeof process.env['GH_TOKEN'] === 'string' && process.env['GH_TOKEN'] !== '',
      originUrl,
      deliverIdentity: identity.login,
      deliverAuthorNoreply: identity.authorNoreply,
      deliverIdentitySource: identity.source,
      credentials,
      adoConnection,
      ...(commitIdents !== undefined ? { commitIdents } : {}),
      forgeHosts: identity.forgeHosts,
    });
  }

  /** Launch an interactive, resumable run → the run id. */
  async launchRun(input: LaunchRunInput): Promise<string> {
    // The one-seat Apps turn drops the review step, so only the Apps turn launcher (after the person's choice and the requirement
    // check) may start it. Every crew launcher reaches this method, so this is the one place that closes the generic paths.
    if (input.workflow === ONE_SEAT_PRESET && input.appsOneSeat !== true) {
      throw new Error(`the \`${ONE_SEAT_PRESET}\` preset is started only by an app's one-seat turn, which the person chooses in the Apps builder; this launch was refused and nothing ran`);
    }
    // (crew#549, crew#737) Read the configured deliver identity BEFORE anything composes the deliver
    // phase: the compose paths below are synchronous and bake it into the script. Launch-local.
    const deliverIdentity = await this.resolveDeliverIdentity(input.repoRef);
    // (F2) And the origin the push would go to — read once, for the gate card's target sentence.
    // Only a delivering launch composes a deliver phase, so only a delivering launch pays for it.
    const deliverOriginUrl = input.deliver === 'pr' ? await this.resolveDeliverOrigin(input.repoRef) : null;
    const deliverCommitIdents = input.deliver === 'pr' ? await this.resolveDeliverCommitIdents(input.repoRef) : undefined;
    // (crew#720) And whether the provider credential is there — presence only, read once.
    // (crew#2105) And the Azure DevOps connection for the origin's organization, whose credential the push uses first.
    const deliverAdoConnection = input.deliver === 'pr' ? await adoDeliverConnection(deliverOriginUrl, deliverIdentity.forgeHosts) : null;
    const deliverCredentials = input.deliver === 'pr' ? await deliverCredentialsProbe(deliverOriginUrl, process.env, undefined, pushIdentityOf(deliverIdentity.login), deliverIdentity.forgeHosts, undefined, deliverAdoConnection) : null;
    const opts: LaunchOptions = {
      problem: input.problem,
      sessionId: input.sessionId,
      // The roster crew hands the ENGINE (wave 6, `core/engine-roster.ts`): the studio round-trips
      // `GET /roster` seats — decorated with crew's own `health {status}`, `auth`, `council_eligible`
      // readings — into `clisJson`; the wave-6 engine grew `AgenticCli.health {usable, reason}` under
      // the SAME key, so the readings are stripped and `council_eligible` becomes the engine's
      // bench verdict. An older engine ignores the stamp; a newer one benches the seat for the run.
      // One seat per CLI first (`core/seat-login.ts`): `POST /runs` has done it and answers with the seats left out;
      // this covers every other launcher (schedules, documents, capture, apps).
      clisJson: engineRosterJson(input.reducedAssurance === true ? input.clisJson : oneSeatPerLoginJson(input.clisJson, [input.primary, ...(input.helperGateSeats ?? [])]).clisJson),
    };
    if (input.entityMode !== undefined) opts.entityMode = input.entityMode;
    if (input.humanConfirm !== undefined) opts.humanConfirm = input.humanConfirm;
    // ASK-K1a: `LaunchSpec.primary`. napi ignores an undeclared object field on an older addon.
    if (input.primary !== undefined) (opts as LaunchOptions & { primary?: string }).primary = input.primary;
    if (input.autoDeliver === true) {
      // F-E2E-030: the explicit deliver-gate opt-out (`LaunchOptions.autoDeliver`, wicked-core-ts
      // ≥ 0.7.24). Sent ONLY when true — the engine's default is the gate, and an addon that
      // predates the field ignores it (such an engine has no deliver gate to opt out of, so the
      // launch behaves exactly as it did before this field existed). Typed through a widening so
      // this compiles against the pinned addon's typings until the pin moves.
      (opts as LaunchOptions & { autoDeliver?: boolean }).autoDeliver = true;
    }
    if (input.repoRef !== undefined) opts.repoRef = input.repoRef;
    if (input.baseRef !== undefined) {
      // DES-L9 / crew#550: the revised PR's head branch as the run's base (`LaunchSpec.base_ref`,
      // wicked-core-ts ≥ 0.7.27). Fail CLOSED on an older addon — napi ignores undeclared fields,
      // and a run silently based on the default branch would push a DUPLICATE pull request.
      if (!addonAtLeast(0, 7, 27)) {
        throw new Error(
          'revisesPr needs wicked-core-ts >= 0.7.27; the installed addon would silently ignore the ' +
            'base and the run would open a second pull request instead of revising the first',
        );
      }
      if (input.baseRef.startsWith('commit:') && !addonSupportsCommitBase()) {
        throw new Error(
          'a review of a named commit needs a wicked-core-ts that can start a run at that commit ' +
            '(Core.supportsCommitBase); the installed addon would refuse the base as a branch name',
        );
      }
      (opts as LaunchOptions & { baseRef?: string }).baseRef = input.baseRef;
    }
    if (input.projectId !== undefined) {
      // Fail CLOSED on an old addon: silently dropping projectId would launch an unfiled run the
      // caller believed was filed — the exact failure §2.2 exists to prevent.
      if (typeof this.core.projectCreate !== 'function') {
        throw new ProjectsUnsupportedError('Filing a run into a project');
      }
      opts.projectId = input.projectId;
    }
    if (input.extraWriteRoots !== undefined && input.extraWriteRoots.length > 0) {
      // Fail CLOSED on an old addon (napi ignores undeclared fields): a silently-dropped
      // widening resurrects the crew#263 boundary deny on the declared deliverable path.
      if (!addonSupportsExtraWriteRoots()) {
        throw new Error(
          'extraWriteRoots needs wicked-core-ts >= 0.6.1; the installed addon would silently ' +
            'ignore it and the run would be denied writing its own deliverable',
        );
      }
      opts.extraWriteRoots = input.extraWriteRoots;
    }
    // crew#1034: core-ts has carried `extraReadRoots` since wicked-core#294 (well below crew's pin).
    if (input.extraReadRoots !== undefined && input.extraReadRoots.length > 0) {
      opts.extraReadRoots = input.extraReadRoots;
    }
    // wicked-core#1463: an older addon ignores the field, which only keeps every read root
    // required (today's fail-closed behaviour), so it needs no version gate. Widened locally, as
    // `primary` and `voice` are, so crew still compiles against an addon's older declarations.
    if (input.optionalReadRoots !== undefined && input.optionalReadRoots.length > 0) {
      (opts as LaunchOptions & { optionalReadRoots?: string[] }).optionalReadRoots = input.optionalReadRoots;
    }
    if (input.excludeSeats !== undefined && input.excludeSeats.length > 0) {
      // Fail CLOSED on an old addon (napi ignores undeclared fields): a silently-dropped exclusion
      // would let the seat that wrote the work judge it — the one thing the caller asked to rule out.
      if (!addonSupportsExcludeSeats()) {
        throw new Error(
          'excludeSeats needs wicked-core-ts >= 0.7.35; the installed addon would silently ignore it ' +
            'and a seat the launch excluded could judge the run',
        );
      }
      // Named by every seat of their CLI: the cut to one seat per CLI above can drop the excluded seat's own record.
      opts.excludeSeats = input.reducedAssurance === true ? input.excludeSeats : sameCliKeysJson(input.excludeSeats, input.clisJson);
    }
    if (input.rigorProfile !== undefined) {
      if (!addonSupportsRigorProfiles()) throw new Error('The installed engine does not support rigor profiles.');
      (opts as typeof opts & { rigorProfile?: typeof input.rigorProfile }).rigorProfile = input.rigorProfile;
    }
    if (input.helperGateSeats !== undefined) {
      if (!addonSupportsHelperGates()) throw new Error('The installed engine does not support helper gates.');
      (opts as typeof opts & { helperGateSeats?: string[] }).helperGateSeats = input.helperGateSeats;
    }
    if (input.reducedAssurance === true) {
      // Fail CLOSED on an old addon (napi ignores undeclared fields): an addon before the assurance
      // contract has no refusal to opt out of, so the caller's explicit waiver would be recorded
      // against a run the engine never knew was reduced — the receipt and the run would disagree.
      if (!addonSupportsReducedAssurance()) {
        throw new Error(
          'reducedAssurance needs wicked-core-ts >= 0.7.46; the installed addon has no assurance ' +
            'contract to reduce, and would record nothing of the waiver the launch asked for',
        );
      }
      opts.reducedAssurance = true;
    }
    // (DES-STANDIN-001 §3.8, K2a) Fail CLOSED on an addon without stand-ins (napi ignores undeclared fields): the
    // person's consent would be dropped and the run would hold or fail where they were told it would be checked.
    if (input.standInAware === true) {
      if (!this.supportsStandIns()) {
        throw new Error('stand-in checks need a wicked-core-ts that carries them (Core.independencePreflight and grantStandIns); upgrade the engine');
      }
      const o = opts as LaunchOptions & { standInAware?: boolean; standInJson?: string; standInModelsJson?: string };
      o.standInAware = true;
      if (input.standIn !== undefined) o.standInJson = JSON.stringify(input.standIn);
      if (input.standInReviewModels !== undefined) o.standInModelsJson = JSON.stringify(input.standInReviewModels);
    }
    // (program DES-POWER-MODE) Fail CLOSED on an addon without power mode (napi ignores an undeclared
    // field): the run would launch phased while its launcher reported power mode on.
    if (input.power === true) {
      if (!this.supportsPowerMode()) {
        throw new Error('power mode needs a wicked-core-ts that carries it (Core.supportsPowerMode); this addon would run the launch phased');
      }
      opts.power = true;
      // wicked-core#1216: the person's voice rides a power launch only (the orchestrator's brief).
      // Tone only, so an addon that drops the field loses nothing a gate depends on.
      if (input.voice !== undefined && input.voice.trim() !== '') {
        (opts as LaunchOptions & { voice?: string }).voice = input.voice;
      }
    }
    // The daemon's QE acceptance setting (`qeAcceptance: 'off'`, core/qe-acceptance-setting.ts): a
    // launch of a workflow that requires QE acceptance, and that neither skips nor forces it, is
    // skipped through the engine's own skip with a reason naming the setting — so every path that
    // launches through here (POST /runs, chats, standing orders) is labelled the same way. The launches
    // the engine makes on its own (campaign nodes, bus requests) read the engine's mirror of the
    // setting instead (`syncEngineQeSetting`). An addon
    // with no QE decision enforces none, so there is nothing to skip on one.
    // POST /runs resolves it itself (one settings read for its deliverGate check and the skip) and
    // hands the skip in explicitly, so it is not read twice there.
    if (addonSupportsQeOverride() && input.skipQeAcceptanceReason === undefined && input.forceQeAcceptance !== true) {
      const mode = qeAcceptanceMode(await this.getSettings().catch(() => null));
      const settingSkip = mode === 'off'
        ? qeSettingSkipReason(mode, input, await launchRequiresQe(this, input.workflow, input.projectId))
        : undefined;
      if (settingSkip !== undefined) input = { ...input, skipQeAcceptanceReason: settingSkip };
    }
    if (input.domainScopeJson !== undefined) {
      // Fail CLOSED on an older addon (napi ignores an undeclared field): the run would start with no scope, and
      // the engine refuses a domain-extraction launch without one only on an addon that knows the field.
      if (!addonSupportsDomainScope()) {
        throw new Error(
          'a domain model run needs a wicked-core-ts that carries its scope (Core.supportsDomainScope); the ' +
            'installed addon would launch it without one',
        );
      }
      (opts as LaunchOptions & { scopeJson?: string }).scopeJson = input.domainScopeJson;
    }
    if (input.skipQeAcceptanceReason !== undefined || input.forceQeAcceptance === true) {
      // Fail CLOSED on an old addon (napi ignores undeclared fields): a dropped skip would leave a
      // run the operator meant to skip refusing its delivery, and a dropped force would let a score
      // waive what the operator required — either way the record and the run would disagree.
      if (!addonSupportsQeOverride()) {
        throw new Error(
          'skipQeAcceptance / forceQeAcceptance need wicked-core-ts >= 0.7.49; the installed addon ' +
            'has no QE acceptance decision to apply them to',
        );
      }
      if (input.skipQeAcceptanceReason !== undefined) opts.skipQeAcceptanceReason = input.skipQeAcceptanceReason;
      if (input.forceQeAcceptance === true) opts.forceQeAcceptance = true;
    }
    // SAFETY NET (grounding follow-on #1): ANY project-filed launch that did not already resolve a
    // project-graph binding gets one here, so no future project-filed caller can silently ship a run
    // that sees only its own repo — the exact gap the chat/edit seams had (projectId filed WITHOUT
    // projectGraph → `run_code_graph_db → None` → no estate MCP). The `=== undefined` guard means the
    // seams that ALREADY resolved (draft/demo/chat/edit — and POST /runs via routes.ts) pass their
    // own `projectGraph` and are NOT re-resolved here. `repoRef` is threaded through so a repo-bound
    // launch gets the `repoLabel` the cross-field validation below requires; a repo-less one binds
    // with no label. Resolving reads the on-disk manifest and NEVER indexes; any failure degrades to
    // no binding (the launch is unaffected). Whatever it sets flows into the SAME version-guard +
    // cross-field validation below — capability-only, never a prompt/repo/snapshot change. The
    // graph.ts→adapter import is type-only on graph.ts's side, so this value import is no runtime cycle.
    if (input.projectId !== undefined && input.projectGraph === undefined) {
      const decision = await resolveProjectGraphBinding(this, input.projectId, input.repoRef).catch(
        (): { binding: ProjectGraphBinding | null } => ({ binding: null }),
      );
      if (decision.binding !== null) input.projectGraph = decision.binding;
    }
    if (input.projectGraph !== undefined) {
      // Fail CLOSED on an old addon (napi ignores undeclared fields): the run would silently get
      // its repo's graph while everything on this side recorded that it got the project's.
      if (!addonSupportsProjectGraph()) {
        throw new Error(
          'projectGraph needs wicked-core-ts >= 0.7.1; the installed addon would silently ignore ' +
            'it and the run would see one repo while the daemon logged that it saw the project',
        );
      }
      // The two invariants the TYPE cannot express, enforced where the launch is actually
      // assembled (Copilot on #327). Both are cross-field, so `projectGraph`'s own shape can never
      // carry them, and `core/types.ts` says as much rather than pretending the compiler helps.
      //
      // Loud, not lenient. Every one of these is a CALLER bug, and the failure it would otherwise
      // produce is the silent kind this whole slice exists to end: a run that reports one thing
      // about what it could see and observes another. `resolveProjectGraphBinding` — the only
      // producer today — satisfies both on every arm, so a throw here means a new caller got it
      // wrong, which is exactly when you want to hear about it.
      if (input.projectId === undefined) {
        throw new Error(
          'projectGraph is the PROJECT\'s graph, so the run must be filed into that project: ' +
            'pass projectId alongside it, or omit projectGraph and let the run use its repo graph',
        );
      }
      if (input.repoRef !== undefined && input.projectGraph.repoLabel === undefined) {
        throw new Error(
          `a repo-bound run needs projectGraph.repoLabel: without it the engine cannot confirm the ` +
            `project graph holds '${input.repoRef}', and a graph that does not would answer ` +
            `"not found" about the run's own worktree`,
        );
      }
      opts.projectGraph = input.projectGraph;
    }
    if (input.plan !== undefined) {
      // DES-TEAMING-002 T3: a user-composed plan is a COMMAND the engine owns end to end — it
      // publishes `plan.proposed`, scores, floor-fills and gates it. Crew only forwards it, and
      // refuses what it cannot forward faithfully rather than dropping it.
      if (input.workflow !== undefined) {
        throw new Error('a launch carries a plan or names a workflow (a preset), not both');
      }
      if (!this.supportsPlanLaunch()) throw new PlanLaunchUnsupportedError('A plan launch');
      (opts as LaunchOptions & { planJson?: string }).planJson = JSON.stringify(input.plan);
      // (wicked-core#858, X-MIG M9) The engine judges a plan's declared deliverables itself.
      this.passLaunchDeliverables(opts, input.requireDeliverables ?? [], 'a plan');
      // T8: a delivering plan hands the engine its deliver step, exactly as a preset launch does.
      if (input.deliver === 'pr') {
        (opts as LaunchOptions & { deliverStepJson?: string }).deliverStepJson = JSON.stringify(
          this.deliverStep(null, [], input, deliverOriginUrl, deliverIdentity, deliverCredentials, deliverCommitIdents, deliverAdoConnection),
        );
      }
    }
    // DES-TEAMING-002 T3: a workflow that names a PRESET is a plan the engine floor-fills and gates.
    // Crew never composes a per-run def over one (that def is no preset, so the launch would skip
    // `plan_approval`): delivery rides the launch as the deliver STEP (`deliverStepJson`), and a
    // deliverable floor — which has no engine-side step yet — is refused rather than composed.
    const requireDeliverablesAll = input.requireDeliverables ?? [];
    const namesPreset =
      input.workflow !== undefined &&
      (input.deliver === 'pr' || requireDeliverablesAll.length > 0) &&
      (await this.presetNamed(input.workflow, input.projectId)) !== null;
    if (namesPreset && input.workflow !== undefined) {
      if (!this.supportsPlanLaunch()) throw new PlanLaunchUnsupportedError('Delivering a preset launch');
      // (wicked-core#858, X-MIG M9) A preset launch's deliverables ride the launch: the engine joins
      // them to the plan's last creator step and its deliverable floor judges them — never a per-run
      // def composed past the plan_approval gate.
      this.passLaunchDeliverables(opts, requireDeliverablesAll, `a preset launch ('${input.workflow}')`);
      // Only a DELIVERING preset gets the deliver step: a preset launched for its deliverables alone
      // pushes nothing (codex r1 on #930).
      if (input.deliver === 'pr') {
        const step = this.deliverStep(input.workflow, this.getWorkflow(input.workflow)?.phases ?? [], input, deliverOriginUrl, deliverIdentity, deliverCredentials, deliverCommitIdents, deliverAdoConnection);
        (opts as LaunchOptions & { deliverStepJson?: string }).deliverStepJson = JSON.stringify(step);
      }
      opts.workflow = input.workflow;
    } else if (input.workflow !== undefined) {
      let workflowId = input.workflow;
      // Both per-run compositions (deliver + deliverable floor) fold into ONE def and ONE
      // registration: composing twice would arm two ids and launch the second, leaving the
      // first as engine litter. `composed` stays null until something actually composes, which
      // is what keeps the undelivered/unfloored launch byte-for-byte the old path.
      const requireDeliverables = input.requireDeliverables ?? [];
      let composed: WorkflowDef | null = null;
      if (input.deliver === 'pr' || requireDeliverables.length > 0) {
        const base = this.getWorkflow(input.workflow);
        if (base === null) {
          throw new Error(
            input.deliver === 'pr'
              ? `deliver: "pr" needs a registered workflow to append the deliver phase to — ` +
                `'${input.workflow}' is not registered`
              : `requireDeliverables needs a registered workflow to append the deliverable ` +
                `floor to — '${input.workflow}' is not registered`,
          );
        }
        composed = base;
      }
      if (composed !== null && requireDeliverables.length > 0) {
        // THE DELIVERABLE FLOOR (crew#311): "done" is re-derived from the artifact. The
        // launcher declared what this run must produce, so a deterministic Tool phase appended
        // here re-verifies that those files EXIST, carry bytes, and were written by THIS RUN,
        // and fails the run naming what was expected and what was found when they do not.
        // Composed BEFORE the deliver phase below so the floor sits ahead of it: a run that
        // produced nothing must fail rather than open a pull request over an empty branch.
        //
        // The timestamp is taken HERE, at composition — the last moment before `core.launchRun`
        // below — and passed explicitly rather than left to the default, because the whole
        // freshness claim rests on it: nothing this run produces can predate this line, so an
        // artifact whose mtime does is a PRIOR run's leftover (crew#320). The interactive seams
        // copy their deliverable to `outPath` and never remove it, and their run dirs are keyed
        // by document id, so a re-run over the same key finds the previous file already there;
        // without this the floor would pass on it and "done" would be asserted by a leftover.
        composed = composeDeliverableFloor(
          composed,
          input.sessionId,
          requireDeliverables,
          Date.now(),
        );
      }
      if (composed !== null && input.deliver === 'pr') {
        // First-class delivery (crew#293): compose a PER-RUN def — the selected workflow's
        // phases plus the hardened deliver Tool phase appended last — and arm it with the
        // engine under a run-scoped id. The shared def is NEVER mutated, and the composed def
        // is hot-registered only (no overlay file, no userWorkflows entry): it exists for this
        // launch, not for the catalog.
        if (composed.phases.some((p) => p.id === DELIVER_PHASE_ID)) {
          // The def already delivers (an operator's own feature-pr-style overlay). Appending a
          // second `deliver` phase would collide on id — launch the def as-is; the intent
          // ("this run opens its PR") is already satisfied.
        } else {
          // The run's intent rides along so the PR title and the commit subject NAME what was
          // delivered (#318 — composed from the intent, never `--fill`, crew#524) instead of an
          // anonymous blob; the repo and this daemon's origin ride too, so the phase's fallback
          // text names the run and its script knows which daemon to ask for the run record.
          // Composition stays DEFERRED (#319): deliver and the deliverable floor fold into one
          // def and one registration below, never two armed ids.
          composed = composeDeliverWorkflow(composed, input.sessionId, input.problem, {
            repoRef: input.repoRef ?? null,
            // crew#1352: the tracker issues the launch resolved, so the embedded fallback links them back.
            ...(input.trackerRefs !== undefined ? { trackerRefs: input.trackerRefs } : {}),
            apiOrigin: this.deliverApiOrigin?.() ?? null,
            // DES-L9: the revised PR (push target) and the push identity for the gate card —
            // GH_ACCOUNT's value and whether GH_TOKEN is exported (presence only, never the value).
            revisesPr: input.revisesPr ?? null,
            ghAccount: process.env['GH_ACCOUNT'] ?? null,
            ghTokenPinned: typeof process.env['GH_TOKEN'] === 'string' && process.env['GH_TOKEN'] !== '',
            // F2 — the origin the push will actually go to, so the gate card cannot promise a
            // pull request on a remote that can never carry one.
            originUrl: deliverOriginUrl,
            ...(deliverCommitIdents !== undefined ? { commitIdents: deliverCommitIdents } : {}),
            // crew#549 — the configured deliver identity, baked into the script so the refusal
            // holds on a daemon started without GH_ACCOUNT exported; crew#737 — the repository's
            // own pin wins, and the card says when it is not signed in here.
            deliverIdentity: deliverIdentity.login,
            deliverAuthorNoreply: deliverIdentity.authorNoreply,
            deliverIdentitySource: deliverIdentity.source,
            // crew#720 — the provider credential preflight, said on the card before approval.
            credentials: deliverCredentials,
            // crew#2105 — the Azure DevOps connection whose credential the push uses first.
            adoConnection: deliverAdoConnection,
            // crew#2011 — the declared forge hosts: the origin's adapter is resolved from them.
            forgeHosts: deliverIdentity.forgeHosts,
          });
        }
      }
      if (composed !== null && composed.id !== input.workflow) {
        await this._armPerRunWorkflow(composed);
        workflowId = composed.id;
      }
      opts.workflow = workflowId;
    } else if (input.deliver === 'pr' && input.plan === undefined) {
      // (A plan carries its deliver step above.) Fail loud, not silent: dropping the option would run to completion with the caller
      // believing a PR opens at the end — the exact operator gap crew#293 closes.
      throw new Error(
        'deliver: "pr" requires a workflow — a free-text run has no def to append the deliver phase to',
      );
    } else if ((input.requireDeliverables ?? []).length > 0 && input.plan === undefined) {
      // (A plan hands its deliverables to the engine above, wicked-core#858.)
      // Same rule for the floor (Copilot, #319): a caller that declares what a run MUST produce
      // and gets no enforcement is worse off than one that never declared it — it would watch a
      // free-text run complete and believe the artifacts were re-derived. There is no def to
      // append the floor phase to, so refuse the launch instead of silently ignoring the option.
      throw new Error(
        'requireDeliverables requires a workflow — a free-text run has no def to append the ' +
          'deliverable floor to',
      );
    }
    // WT-W1 (DES-walkthrough-proof §4.2, O7): every REPO-BOUND run gets an evidence root, minted
    // here so every launch path (POST /runs, onboarding, the interactive seams) gets one. Write roots
    // are launch-declared only, so a walkthrough the ratchet inserts mid-run needs its author dir to
    // exist from the start. Only `<root>/author` widens the boundary: the proof roots under the
    // evidence root are the jailed recorder's alone. On an addon that cannot take the field nothing
    // is minted (napi would drop it silently, and a walkthrough step on such a run fails closed at
    // its pinned validator); a launch the engine refuses removes the root only when THIS launch
    // created it — a duplicate run id must never delete the first run's evidence (codex on #758). A
    // caller-chosen run id that is not one plain path segment gets no root at all.
    // (DES-DEMO-RECORD-001) A Demo video's demo root is its evidence root: minted by the demo route, never
    // removed here. An addon that cannot take the field cannot record a demo: refuse rather than launch a run
    // whose recorder could never find its root.
    if (input.demoRoot !== undefined) {
      if (!this.evidenceRootsSupported()) {
        throw new Error('this wicked-core addon cannot take a demo root (evidenceRoot, wicked-core-ts >= 0.7.35): upgrade it to record a demo');
      }
      (opts as LaunchOptions & { evidenceRoot?: string }).evidenceRoot = input.demoRoot;
      return await this.handedToEngine('run', input.sessionId, () => this.core.launchRun(opts), input);
    }
    const evidenceRoot =
      input.repoRef !== undefined && isPlainRunId(input.sessionId) && this.evidenceRootsSupported()
        ? walkthroughRootDir(input.sessionId)
        : null;
    let mintedHere = false;
    if (evidenceRoot !== null) {
      // Created EXCLUSIVELY, so ownership is decided by the filesystem, not by a check before it:
      // two launches racing on one id cannot both believe they made the root (Copilot on #758).
      await mkdir(dirname(evidenceRoot), { recursive: true });
      try {
        await mkdir(evidenceRoot);
        mintedHere = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const author = join(evidenceRoot, WALKTHROUGH_AUTHOR_SUBDIR);
      (opts as LaunchOptions & { evidenceRoot?: string }).evidenceRoot = evidenceRoot;
      opts.extraWriteRoots = [...(opts.extraWriteRoots ?? []), author];
    }
    try {
      if (evidenceRoot !== null) await mkdir(join(evidenceRoot, WALKTHROUGH_AUTHOR_SUBDIR), { recursive: true });
      return await this.handedToEngine('run', input.sessionId, () => this.core.launchRun(opts), input);
    } catch (err) {
      if (evidenceRoot !== null && mintedHere) await rm(evidenceRoot, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Does the installed addon take `LaunchOptions.evidenceRoot` (WT-C2, wicked-core-ts ≥ 0.7.35)?
   * Fail closed on version: napi ignores an undeclared field, so an older addon would launch a run
   * whose walkthrough could never pass while crew believed it had a root. Also `/health.capabilities.walkthroughRoots`.
   */
  evidenceRootsSupported(): boolean {
    return addonAtLeast(0, 7, 35);
  }

  /** Resume a run from its persisted cursor → the status token. */
  resumeRun(runId: string): Promise<string> {
    return this.handedToEngine('run', runId, () => this.core.resumeRun(runId));
  }

  /** (operator ruling 2026-10-11) The actor answering each run's gate, set by the gate route for its
   *  next {@link confirmGate} call only. */
  private readonly gateActors = new Map<string, string>();

  /** Record who answers `runId`'s gate on the next {@link confirmGate} (the gate API's actor). */
  recordGateActor(runId: string, actorLabel: string): void {
    this.gateActors.set(runId, actorLabel);
  }

  /** Resolve a human gate: approve (optional amend) / request changes / reject → the status token.
   *  (DES-L1 PR-2) `action` and `amendScope` are the 0.7.27 arms: on an older addon a napi call
   *  would silently DROP them — a `request_changes` would run as a plain reject — so they fail
   *  CLOSED on version (the `extraWriteRoots` / `projectGraph` doctrine); absent, the call is the
   *  three-arg one every engine understands. */
  confirmGate(
    runId: string,
    approve: boolean,
    amend?: string,
    action?: string,
    amendScope?: string,
    plan?: LaunchPlan,
    /** (DES-CATALOG-002 §4.6) What the answer expects the open gate to be: its unit ord and, at a plan gate, the plan
     *  revision it showed. The engine compares both inside its serialized decision (`gate_changed:` on a mismatch).
     *  Fails CLOSED on an addon without `Core.supportsPlanSendBack`: napi would drop them and answer a stale plan. */
    expect?: { ord?: number; planRev?: number; gateSeq?: number },
  ): Promise<string> {
    // (operator ruling 2026-10-11) WHO answered — recorded by the gate route just before this call
    // (`recordGateActor`), consumed once. The engine records it when the answer is an operator
    // judgment ("judged by operator", core-ts ≥ 0.9.7); an older addon ignores the trailing argument.
    const resumesWork = plan !== undefined || approve || (action !== undefined && action !== 'reject');
    const actorLabel = this.gateActors.get(runId);
    this.gateActors.delete(runId);
    if (expect !== undefined) {
      return this.handedToEngine('run', runId, () => {
        if (!this.supportsPlanSendBack()) {
          return Promise.reject(new Error('Answering a gate by its plan version needs a wicked-core-ts with Core.supportsPlanSendBack; upgrade the engine'));
        }
        if (plan !== undefined && !this.supportsPlanLaunch()) {
          return Promise.reject(new PlanLaunchUnsupportedError('An edited plan at the gate'));
        }
        const note = amend !== undefined && amend.trim() !== '' ? amend : undefined;
        if (plan !== undefined && note !== undefined && !this.supportsPlanGateNote()) {
          return Promise.reject(new PlanGateNoteUnsupportedError());
        }
        const core = this.core as unknown as {
          confirmGate(
            runId: string,
            approve: boolean,
            amend?: string | null,
            action?: string | null,
            amendScope?: string | null,
            planJson?: string | null,
            actor?: string | null,
            expectOrd?: number | null,
            expectPlanRev?: number | null,
            expectGateSeq?: number | null,
          ): Promise<string>;
        };
        // (crew#1698, core#1808) `expectGateSeq`: the opening of the gate the record showed; the engine refuses a
        // gate that closed and re-opened since (`gate_changed:`), at the same ord too.
        return plan !== undefined
          ? core.confirmGate(runId, true, note ?? null, 'edit_plan', null, JSON.stringify(plan), actorLabel ?? null, expect.ord ?? null, expect.planRev ?? null, expect.gateSeq ?? null)
          : core.confirmGate(runId, approve, amend ?? null, action ?? null, amendScope ?? null, null, actorLabel ?? null, expect.ord ?? null, expect.planRev ?? null, expect.gateSeq ?? null);
      }, undefined, resumesWork);
    }
    return this.handedToEngine('run', runId, () => {
      if (actorLabel !== undefined && plan === undefined) {
        const why =
          action !== undefined || amendScope !== undefined
            ? armsUnsupportedReason('the gate arms `action` / `amendScope`', 'approve or reject without them')
            : null;
        if (why !== null) throw new Error(why);
        const core = this.core as unknown as {
          confirmGate(
            runId: string,
            approve: boolean,
            amend?: string,
            action?: string,
            amendScope?: string,
            planJson?: string,
            actor?: string,
          ): Promise<string>;
        };
        return core.confirmGate(runId, approve, amend, action, amendScope, undefined, actorLabel);
      }
      if (plan !== undefined) {
        // DES-TEAMING-002 T3: approve a `plan_approval` gate WITH AN EDIT — the engine proposes,
        // floor-fills and accepts it (or refuses it and re-opens the gate). Fail CLOSED on an
        // addon without the gate: it would drop the edit and approve the held plan unedited.
        if (!this.supportsPlanLaunch()) {
          return Promise.reject(new PlanLaunchUnsupportedError('An edited plan at the gate'));
        }
        // (crew#1139) `amend` beside the plan is the operator's note to the steps it releases. Fail
        // CLOSED on an addon without plan-gate notes: it refuses the pair, and its words ("send the
        // edit in the plan") would not say what to do.
        const note = amend !== undefined && amend.trim() !== '' ? amend : undefined;
        if (note !== undefined && !this.supportsPlanGateNote()) {
          return Promise.reject(new PlanGateNoteUnsupportedError());
        }
        const core = this.core as unknown as {
          confirmGate(
            runId: string,
            approve: boolean,
            amend?: string,
            action?: string,
            amendScope?: string,
            planJson?: string,
          ): Promise<string>;
        };
        return core.confirmGate(runId, true, note, 'edit_plan', undefined, JSON.stringify(plan));
      }
      if (action === undefined && amendScope === undefined) {
        return this.core.confirmGate(runId, approve, amend);
      }
      const why = armsUnsupportedReason('the gate arms `action` / `amendScope`', 'approve or reject without them');
      if (why !== null) throw new Error(why);
      // The 0.7.27 binding takes the two trailing optionals; typed here until the pin moves.
      const core = this.core as unknown as {
        confirmGate(runId: string, approve: boolean, amend?: string, action?: string, amendScope?: string): Promise<string>;
      };
      return core.confirmGate(runId, approve, amend, action, amendScope);
    }, undefined, resumesWork);
  }

  /** Cancel a run → the status token. */
  cancelRun(runId: string): Promise<string> {
    return this.core.cancelRun(runId);
  }

  // ── Campaigns (DES-CAMPAIGN-001 / crew#342 + TH-9) ─────────────────────────
  // The engine is the campaign store — durable, single-writer, crash-resumable (its Campaign
  // rows persist beside AgentSessions on the same estate substrate). Crew keeps NO shadow copy:
  // every read below asks the engine, so a daemon restart or a second daemon over the same db
  // sees the same campaigns. `launchCampaign` is gated on METHOD PRESENCE (not a version floor)
  // because the bindings ship in whatever core-ts release the train cuts next.

  /** Whether the installed engine addon carries the campaign bindings. */
  campaignsSupported(): boolean {
    return typeof this.core.launchCampaign === 'function';
  }

  /** Guard: the campaign binding surface, or a typed 501-shaped refusal naming the action. */
  private _campaigns(what: string): Required<CampaignMethods> {
    if (
      typeof this.core.launchCampaign !== 'function' ||
      typeof this.core.resumeCampaign !== 'function' ||
      typeof this.core.cancelCampaign !== 'function' ||
      typeof this.core.campaignDetail !== 'function' ||
      typeof this.core.campaignList !== 'function'
    ) {
      throw new CampaignsUnsupportedError(what);
    }
    return this.core as Required<CampaignMethods>;
  }

  /** Validate + launch a campaign DAG → the campaign id. `def` is the ENGINE wire shape
   *  (snake_case) — `campaigns/plan.ts` is the one producer of it in this daemon.
   *
   *  `workflows` are the composed per-node Tool workflows the def's run_specs reference; they
   *  are armed FIRST, as system presets (X-MIG M11), so the engine resolves them both now and
   *  after a restart — a campaign is durable, so its node workflows must be too. They never enter
   *  `userWorkflows` or the work-mode catalog. */
  async launchCampaign(def: CampaignDef, workflows: WorkflowDef[] = []): Promise<string> {
    const surface = this._campaigns('Launching a campaign');
    // (review-L1-598 M1) `denial_gate` is a 0.7.27 def field; an older addon's serde IGNORES it and
    // the operator who asked for `auto_reject` would get `hold` — refuse by name instead (same rule
    // as the gate arms), before any workflow is armed.
    if ((def as { denial_gate?: unknown }).denial_gate !== undefined) {
      const why = armsUnsupportedReason(
        'the campaign knob `denialGate`',
        'launch without it (the engine then holds every escalation gate for a human)',
      );
      if (why !== null) throw new Error(why);
    }
    for (const wf of workflows) {
      await this._armCampaignWorkflow(wf);
    }
    // The engine reads its mirror of the QE acceptance setting as each node dispatches: refresh it
    // from the settings file now (synchronously, no added wait), so a hand edit since the last read
    // is what the campaign starts under (`syncEngineQeSetting`; an unreadable file reads as
    // 'required': fail closed).
    this.syncEngineQeSetting(true);
    // The roster crew hands the ENGINE (F-086, the campaign half of wave 6's `core/engine-roster.ts`):
    // a def built from `rosterWithStanding()` carries crew's `health {status}` / `auth` /
    // `council_eligible` readings on every node's `run_spec.clis`; core-ts ≥ 0.7.22 parses `health`
    // as `{usable, reason?}` and refuses the def ("missing field `usable`"). Translate per node
    // exactly as `launchRun` does — on a copy, never the caller's def (the route reads it after this).
    const engineDef = engineCampaignDef(campaignOneSeatPerLogin(def));
    // The campaign's DAG-node runs are launched INSIDE the engine (their ids are minted there), so
    // the campaign is what the daemon can account for: pinned under `def.id` until its terminal frame.
    return this.handedToEngine('campaign', def.id, () => surface.launchCampaign(JSON.stringify(engineDef)));
  }

  /** Arm one composed campaign-node workflow as a PRESET (X-MIG M11): the preset store is the
   *  engine's durable record, so a resumed campaign finds its node by name after a restart without
   *  any file overlay. The node's one Tool phase becomes one `run` step carrying its command; the
   *  engine composes it (its step rules apply), and the name keeps it a system preset, off every
   *  picker (`isSystemWorkflow`). */
  private async _armCampaignWorkflow(def: WorkflowDef): Promise<void> {
    if (!this.presetsSupported()) throw new CampaignsUnsupportedError('Arming a campaign node workflow');
    const steps = def.phases.map((p) => ({
      catalog: 'run',
      id: p.id,
      kind: p.kind,
      gate_type: p.gate_type,
      ...(p.executor !== undefined ? { executor: p.executor } : {}),
    }));
    await this.putPreset(def.id, steps as PresetStep[], undefined, 'crew-campaign');
  }


  /** Resume a campaign from its persisted state → the campaign status token. */
  resumeCampaign(id: string): Promise<string> {
    const surface = this._campaigns('Resuming a campaign');
    return this.handedToEngine('campaign', id, () => surface.resumeCampaign(id));
  }

  /** Cancel a campaign (in-flight node Runs cancelled, the rest marked) → the status token. */
  cancelCampaign(id: string): Promise<string> {
    return this._campaigns('Cancelling a campaign').cancelCampaign(id);
  }

  /** A campaign's full persisted state (DAG + node statuses + run ids), or `null` when unknown. */
  async campaignDetail(id: string): Promise<Campaign | null> {
    const raw = await this._campaigns('Reading a campaign').campaignDetail(id);
    return parseEngineJson<Campaign | null>(raw, 'campaignDetail');
  }

  /** Every campaign on the store. */
  async campaignList(): Promise<Campaign[]> {
    const raw = await this._campaigns('Listing campaigns').campaignList();
    return parseEngineJson<Campaign[]>(raw, 'campaignList');
  }

  /**
   * Archive (or unarchive) a TERMINAL run (crew#265) — write-off, not delete. Resolves `true`
   * when the session existed, `false` for an unknown id (→ 404); REJECTS when the run is
   * non-terminal (the route answers 409). Fail-closed on an old addon: method-presence guard,
   * same doctrine as `injectWorkerMessage`.
   */
  async archiveRun(runId: string, archived: boolean, note?: string): Promise<boolean> {
    const archive = (this.core as { archiveRun?: (id: string, a: boolean, n?: string | null) => Promise<string> }).archiveRun;
    if (typeof archive !== 'function') {
      throw new Error('Run archival needs wicked-core-ts >= 0.6.2; this build does not support it');
    }
    // JSON-encoded bool by contract (parse, never truthiness-test — 'false' is truthy).
    return JSON.parse(await archive.call(this.core, runId, archived, note ?? null)) as boolean;
  }

  /** (crew#1139) The linked engine lets a plan approval carry the operator's note
   *  (`Core.supportsPlanGateNote`). */
  supportsPlanGateNote(): boolean {
    return engineSupportsPlanGateNote();
  }

  /** (DES-CATALOG-002 §4.6) The linked engine checks a gate answer's expected ord and plan revision and takes the
   *  plan-gate send-back (`Core.supportsPlanSendBack`). Read at call time. */
  supportsPlanSendBack(): boolean {
    const C = Core as unknown as { supportsPlanSendBack?: () => boolean };
    return typeof C.supportsPlanSendBack === 'function' && C.supportsPlanSendBack() === true;
  }

  /** (DES-STANDIN-001 §3.9, §3.10; K2a) The linked engine takes stand-in launches: it carries both the preflight and
   *  the gate grant (method presence, as core-ts documents). Read at call time. */
  supportsStandIns(): boolean {
    const c = this.core as unknown as { independencePreflight?: unknown; grantStandIns?: unknown };
    return typeof c.independencePreflight === 'function' && typeof c.grantStandIns === 'function';
  }

  /**
   * (DES-STANDIN-001 §3.9) Which independent roles this launch would be short of, on the shape it would take: the
   * engine resolves the contract through the launch's own code. Rejects as the launch would refuse the shape.
   */
  async independencePreflight(input: LaunchRunInput): Promise<string> {
    const core = this.core as unknown as { independencePreflight(clisJson: string, shapeJson: string): Promise<string> };
    const shape = {
      ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.plan !== undefined ? { planJson: JSON.stringify(input.plan) } : {}),
      ...(input.power === true ? { power: true } : {}),
      ...(input.primary !== undefined ? { primary: input.primary } : {}),
      ...(input.excludeSeats !== undefined && input.excludeSeats.length > 0 ? { excludeSeats: input.excludeSeats } : {}),
      ...(input.skipQeAcceptanceReason !== undefined ? { skipQeAcceptanceReason: input.skipQeAcceptanceReason } : {}),
      ...(input.forceQeAcceptance === true ? { forceQeAcceptance: true } : {}),
      repoBound: input.repoRef !== undefined,
    };
    return core.independencePreflight(engineRosterJson(input.clisJson), JSON.stringify(shape));
  }

  /**
   * (DES-STANDIN-001 §3.10, crew#1856) USE STAND-INS at the run's open `stand_in_needed` gate: the person's consent
   * (`scope`) goes on the run and the held check continues. `gateSeq` is the open gate's opening (its durable row's
   * `gate_seq`), `actor` the server's name for the person. The engine refuses a stale opening (`gate_changed:`).
   */
  grantStandIns(runId: string, scope: string, gateSeq: number, actor: string, ord?: number): Promise<string> {
    const core = this.core as unknown as {
      grantStandIns(runId: string, scope: string, expectGateSeq: number, actor?: string | null, expectOrd?: number | null): Promise<string>;
    };
    return this.handedToEngine('run', runId, () => {
      if (!this.supportsStandIns()) {
        return Promise.reject(new Error('Using stand-ins at a gate needs a wicked-core-ts with Core.grantStandIns; upgrade the engine'));
      }
      return core.grantStandIns(runId, scope, gateSeq, actor, ord ?? null);
    }, undefined, true);
  }

  /** (workdoc-all-runs; core lane context-block-core) The linked engine keeps a per-run CONTEXT BLOCK it hands every
   *  seat it spawns (`Core.supportsRunContext`). Until it does, crew's working document re-sends the person's context
   *  before each later worker step (the standing note). Read at call time. */
  supportsRunContext(): boolean {
    const C = Core as unknown as { supportsRunContext?: () => boolean };
    return typeof C.supportsRunContext === 'function' && C.supportsRunContext() === true;
  }

  /** (context-doc-switch; core#1325) Replace a run's context block whole (`Core.setRunContext`). Resolves to the version
   *  in force and whether this set replaced it; rejects with the engine's `bad_request:` / `not_found:` / `conflict:`. */
  async setRunContext(runId: string, ctx: unknown): Promise<{ version: number; accepted: boolean }> {
    const c = this.core as unknown as { setRunContext?: (runId: string, json: string) => Promise<string> };
    if (typeof c.setRunContext !== 'function') throw new Error('refused: this wicked-core build keeps no run context block');
    const ack = JSON.parse(await c.setRunContext(runId, JSON.stringify(ctx))) as { version?: unknown; accepted?: unknown };
    if (typeof ack.version !== 'number' || typeof ack.accepted !== 'boolean') throw new Error(`the engine answered a context set with ${JSON.stringify(ack).slice(0, 200)}`);
    return { version: ack.version, accepted: ack.accepted };
  }

  /** (program DES-POWER-MODE) The linked engine runs power mode (`Core.supportsPowerMode`). */
  supportsPowerMode(): boolean {
    return addonSupportsPowerModeStatic() && typeof this.core.setPowerMode === 'function';
  }

  /** (program DES-POWER-MODE) Flip a run's power switch; resolves to its `PowerState`. */
  async setPowerMode(runId: string, on: boolean, actor: string, reason: string | null): Promise<PowerState> {
    if (typeof this.core.setPowerMode !== 'function') throw new Error('refused: this wicked-core build has no power mode');
    return JSON.parse(await this.core.setPowerMode(runId, on, actor, reason)) as PowerState;
  }

  /** (program DES-POWER-MODE) Raise a power run's rigor (never lower); resolves to its `PowerState`. */
  async raiseRigor(runId: string, atLeast: Rigor, actor: string, reason: string): Promise<PowerState> {
    if (typeof this.core.raiseRigor !== 'function') throw new Error('refused: this wicked-core build has no power mode');
    return JSON.parse(await this.core.raiseRigor(runId, atLeast, actor, reason)) as PowerState;
  }

  /** (program DES-POWER-MODE) Answer a power run's checkpoint pause; resolves to its `PowerState`. */
  async answerPowerPause(runId: string, decision: PowerPauseRequest['decision'], note: string | null, actor: string): Promise<PowerState> {
    if (decision !== 'stop' && this.drainSince !== null) throw new MaintenanceDrainError();
    if (typeof this.core.answerPowerPause !== 'function') throw new Error('refused: this wicked-core build has no power mode');
    return JSON.parse(await this.core.answerPowerPause(runId, decision, note, actor)) as PowerState;
  }

  /** (program DES-POWER-MODE) The engine's bus read (the `wicked.run.*` mirror), or null without a bus. */
  readBus(afterId: number, limit: number, typePrefix: string): Promise<string> | null {
    return this.engineBus === null ? null : this.engineBus.busRead(afterId, limit, typePrefix, false);
  }

  /** Inject an operator message into a run's active PTY worker(s). target="all" or a CLI key. */
  injectWorkerMessage(runId: string, message: string, target: string): Promise<string> {
    if (typeof this.core.injectWorkerMessage !== 'function') {
      return Promise.reject(new Error('Operator message injection is not yet supported by this wicked-core build'));
    }
    return this.core.injectWorkerMessage(runId, message, target);
  }

  /**
   * Recycle the CURSOR unit of an Executing run (crew#341; wicked-core-ts ≥ 0.7.6): the engine
   * supersedes the stale turn (cancels its epoch — never folded as a step failure), closes the
   * worker session, bumps the attempt, and re-dispatches. Queued operator injects survive into
   * the fresh turn. `newCli` set = re-dispatch to that seat (pass the unit's CURRENT seat to
   * recycle in place); absent/null = the engine re-runs the council and lets it pick.
   *
   * REJECTS (engine-validated) when the run is unknown, not Executing, or `ord` is not the
   * cursor unit — the caller must treat that as "the run moved on", not retry blindly.
   * Fail-closed on an old addon: method-presence guard, same doctrine as `injectWorkerMessage`.
   */
  async reassignUnit(runId: string, ord: number, newCli?: string | null): Promise<void> {
    if (this.launchGate !== null) await this.launchGate(); // crew#1145: a reassigned unit spawns a worker — same gate
    await this.refuseHeldRun(runId); // before the seat changes: the approval that follows would be refused
    if (typeof this.core.reassignUnit !== 'function') {
      throw new Error('Unit reassignment needs wicked-core-ts >= 0.7.6; this build does not support it');
    }
    await this.core.reassignUnit(runId, ord, newCli ?? null);
  }

  /**
   * A run's recorded event history, oldest first — or `null` when this wicked-core build has no
   * event-log read binding.
   *
   * `null` rather than `[]` on purpose. An empty history is a real, ordinary answer (a run that
   * emitted nothing, or one predating the log), and collapsing "nothing happened" into "I cannot
   * tell you what happened" is how a missing capability gets reported to an operator as an absent
   * gate — the FINDING-050 shape, distinct causes wearing one message. Callers branch on it.
   */
  async runEvents(runId: string): Promise<RecordedEvent[] | null> {
    if (typeof this.core.runEvents !== 'function') return null;
    // `RecordedEvent`, not `CoreEvent`: the binding's contract is the `/ws` frame PLUS a capture-time
    // `ts` and an ordering `seq`, and consumers (the evidence bundle) need both. Typing this as the
    // bare frame made every caller widen or cast to get at fields the engine always sends.
    return JSON.parse(await this.core.runEvents(runId)) as RecordedEvent[];
  }

  /** Run ids on the store. */
  async sessions(): Promise<string[]> {
    return JSON.parse(await this.core.sessions()) as string[];
  }

  /**
   * Each run's launch name as the engine RECORDED it — `sessionStarted.workflowId` from its event
   * log (the preset, the registered def, `<run>:plan-<rev>`, or `null` for free text). Seam X2 — the one input
   * `resolveRunIdentity` needs that the session record lacks.
   *
   * crew#1880: read through the run's log FACTS (run-log-facts.ts), one read per run answering both this and the
   * `ended_at` backfill ({@link runEndedFact}). A read made while the run is terminal is FINAL (its facts settle);
   * one made while it is live keeps only a found launch name (a live run's frame may not be flushed yet). A final
   * read's positive facts are kept beside the store, so the next start reads no log for them.
   */
  private readonly runFactsMemo = new Map<string, LogFacts & { final: boolean }>();
  /** One in-flight read per run and kind (a terminal-time read is never answered by a live-time one). */
  private readonly runFactsReads = new Map<string, Promise<(LogFacts & { final: boolean }) | null>>();
  /** crew#1880: `<db>.run-facts.jsonl`; null for an in-memory or unnamed store. */
  private readonly runFactsFile: RunFactsFile | null;

  /** One read of a run's log, shared by concurrent callers. `null` = no event-log binding; a failed read throws. */
  private readRunFacts(view: SessionView): Promise<(LogFacts & { final: boolean }) | null> {
    const id = view.session.id;
    const terminal = TERMINAL_RUN_STATUSES.has(view.session.status);
    const key = `${terminal ? 'T' : 'L'}:${id}`;
    const inFlight = this.runFactsReads.get(key);
    if (inFlight !== undefined) return inFlight;
    const read = (async () => {
      const events = await this.runEvents(id);
      if (events === null) return null;
      // crew#2044: `factsFromEvents` leaves a fact unknown when lost records could hide an earlier frame of its kind. A
      // terminal log that lost records settles only when both facts are still known (positive facts, each with no gap
      // ahead of it); otherwise its facts are not kept final nor written beside the store, and are read as a live run's.
      const found = factsFromEvents(events);
      const final = terminal && (lostFrom(events).length === 0 || (found.launched !== undefined && found.endedAt !== null));
      const facts = { ...found, final };
      if (final) {
        this.runFactsMemo.set(id, facts);
        this.runFactsFile?.put(id, runFingerprint(view.session.problem, view.session.finished_at), facts);
      } else if (facts.launched !== undefined && this.runFactsMemo.get(id)?.final !== true) {
        this.runFactsMemo.set(id, facts);
      }
      return facts;
    })();
    this.runFactsReads.set(key, read);
    const clear = (): void => {
      if (this.runFactsReads.get(key) === read) this.runFactsReads.delete(key);
    };
    read.then(clear, clear);
    return read;
  }

  /** The facts kept for this run on disk (bound to its problem). A kept launch name is folded into the in-process
   *  memo (so later folds skip the hash); the memo is FINAL only when both facts were kept (a negative never is). */
  private keptRunFacts(view: SessionView): KeptFacts | undefined {
    if (this.runFactsFile === null) return undefined;
    // crew#2051: an unstamped line of a run that could have lost records (crew 0.22.0 skipped them) is not served: the
    // caller's one shared log read decides, as for a run with no line.
    const kept = this.runFactsFile.get(view.session.id, runFingerprint(view.session.problem, view.session.finished_at), view.session.finished_at);
    if (kept?.launched !== undefined) {
      this.runFactsMemo.set(view.session.id, {
        launched: kept.launched,
        endedAt: kept.endedAt ?? null,
        final: kept.endedAt !== undefined,
      });
    }
    return kept;
  }

  private async launchedWorkflowOf(view: SessionView): Promise<string | null | undefined> {
    const known = this.runFactsMemo.get(view.session.id);
    if (known !== undefined && (known.final || known.launched !== undefined)) return known.launched;
    const kept = this.keptRunFacts(view);
    if (kept?.launched !== undefined) return kept.launched;
    try {
      return (await this.readRunFacts(view))?.launched;
    } catch {
      return undefined;
    }
  }

  /**
   * crew#1880: a terminal run's FIRST terminal frame `ts` (millis), for the `ended_at` backfill — from the in-process
   * memo, the kept facts, or one read of its log (shared with the identity read). `null` = the log holds no terminal
   * frame; `undefined` = no event-log binding. A failed read throws (the backfill retries it on a later request).
   */
  async runEndedFact(view: SessionView): Promise<number | null | undefined> {
    const known = this.runFactsMemo.get(view.session.id);
    if (known?.final === true) return known.endedAt;
    const kept = this.keptRunFacts(view);
    if (kept?.endedAt !== undefined) return kept.endedAt;
    const facts = await this.readRunFacts(view);
    if (facts === null) return undefined;
    return facts.final ? facts.endedAt : null;
  }

  /** crew#1880: write the kept facts still buffered (tests; `close` flushes too). */
  flushRunFacts(): Promise<void> {
    return this.runFactsFile?.flush() ?? Promise.resolve();
  }

  /**
   * (DES-CATALOG-002 §2.3) The name one run was launched under, as the engine recorded it (`sessionStarted.workflowId`):
   * the run fence's fallback for a run crew no longer holds in memory. Memoized once found; `undefined` = not known.
   */
  async launchedWorkflowOfRun(runId: string): Promise<string | null | undefined> {
    // As before crew#1880: a found launch name, or a terminal run's settled "none", answers without a read.
    const known = this.runFactsMemo.get(runId);
    if (known !== undefined && (known.final || known.launched !== undefined)) return known.launched;
    let events: RecordedEvent[] | null;
    try {
      events = await this.runEvents(runId);
    } catch {
      return undefined;
    }
    if (events === null) return undefined;
    const facts = factsFromEvents(events);
    if (facts.launched === undefined) return undefined;
    if (known === undefined) this.runFactsMemo.set(runId, { ...facts, final: false });
    return facts.launched;
  }

  /**
   * Every run + its ordered units, each with its `run_identity` (seam X2) resolved from the engine's
   * record — its plan state, else its recorded launch — never from its phase sequence.
   *
   * `workflow_id` is still rewritten from the engine's synthetic `wf-<run>` to the resolved NAME
   * for skins that read it (studio's run-kind list, until it reads `run_identity.system`); a run
   * with no name (a user plan, free text, unknown) keeps the engine's id.
   *
   * The caller's own copy of the shared snapshot (`viewsRead`): it may decorate it in place.
   * A caller that needs one run reads `runView` instead, which copies only that run (F35).
   */
  async sessionsDetail(): Promise<SessionView[]> {
    return structuredClone((await this.viewsRead()).snapshot.views) as SessionView[];
  }

  /**
   * One run's view (as `sessionsDetail` serves it), or `undefined` for an unknown id: the caller's own
   * copy. crew#1775: read through the engine's per-run read (`sessionDetail`, core#1346), off the actor,
   * so a request about one run never folds the store. The whole-store snapshot was invalidated by every
   * engine frame, so while runs were active each gate read paid for a fresh fold of every run (and its
   * parse on the event loop), and studio's per-page gate reads queued behind those folds. The read
   * starts now, so it is never older than a change this adapter made or a frame it delivered.
   * crew#1779: a read a frame listener starts takes the frame lane ({@link RunReadLane}): it waits
   * behind no request's read, and the listeners of one frame share one read of the run.
   */
  async runView(runId: string): Promise<SessionView | undefined> {
    return this.runReads.get(runId);
  }

  /** One run's read and its identity, as one operation: the frame lane shares and bounds all of it (crew#1779). */
  private async runViewRead(runId: string): Promise<SessionView | undefined> {
    const view = JSON.parse(await this.core.sessionDetail(runId)) as SessionView | null;
    if (view === null) return undefined;
    await this.resolveIdentities([view]);
    return view;
  }

  /**
   * The shared, deep-frozen views snapshot itself — the same object for every caller until the store
   * changes. For a cache derived from the views (keyed by this object); never mutate it (F35).
   */
  async runViewsSnapshot(): Promise<RunViewsSnapshot> {
    return (await this.viewsRead()).snapshot;
  }

  /** The newest views snapshot read (F35). */
  private viewsLatest: ViewsRead | null = null;
  /** The fold running now, with the version and time it started at; the one fold queued behind it. */
  private viewsRunning: { epoch: number; at: number; read: Promise<ViewsRead> } | null = null;
  private viewsNext: Promise<ViewsRead> | null = null;

  /**
   * The engine's run views, read through ONE shared snapshot (F35). The engine's whole-store fold is
   * parsed once per fold, not once per caller: a JS heap OOM on the rig came from every gate poll
   * parsing every run, many polls at once.
   *
   * A fold serves while it started at the current views version (`viewsEpoch`: no engine frame
   * other than the live streams and no engine call that may write since) less than
   * {@link VIEWS_SNAPSHOT_MAX_AGE_MS} ago, on the monotonic clock; that holds for the last fold read
   * and for the one running. Otherwise the caller takes the one fold queued behind the running one
   * (crew#944: at most one running, one queued, since each fold holds a libuv worker on the engine's
   * actor). So a caller never reads a fold that started before a change this adapter made or a frame
   * it delivered, and a change it learned of no other way is at most that bound old.
   */
  private viewsRead(): Promise<ViewsRead> {
    const epoch = this.viewsEpoch;
    const fresh = (r: { epoch: number; at: number }): boolean => r.epoch === epoch && performance.now() - r.at < VIEWS_SNAPSHOT_MAX_AGE_MS;
    const latest = this.viewsLatest;
    if (latest !== null && fresh(latest)) return Promise.resolve(latest);
    if (this.viewsRunning !== null && fresh(this.viewsRunning)) return this.viewsRunning.read;
    if (this.viewsNext !== null) return this.viewsNext;
    if (this.viewsRunning === null) return this.foldViews();
    const next = this.viewsRunning.read
      .catch(() => undefined)
      .then(() => {
        this.viewsNext = null;
        return this.foldViews();
      });
    this.viewsNext = next;
    return next;
  }

  private foldViews(): Promise<ViewsRead> {
    const epoch = this.viewsEpoch;
    const at = performance.now();
    const read = (async (): Promise<ViewsRead> => {
      const views = JSON.parse(await this.core.sessionsDetail()) as SessionView[];
      await this.resolveIdentities(views);
      deepFreeze(views);
      const done: ViewsRead = { epoch, at, snapshot: Object.freeze({ views }) };
      this.viewsLatest = done;
      return done;
    })();
    const running = { epoch, at, read };
    this.viewsRunning = running;
    read.then(
      () => {
        if (this.viewsRunning === running) this.viewsRunning = null;
      },
      () => {
        if (this.viewsRunning === running) this.viewsRunning = null;
      },
    );
    return read;
  }

  /** Attach each view's `run_identity` (seam X2), rewriting a synthetic `workflow_id` to its name. */
  private async resolveIdentities(views: SessionView[]): Promise<void> {
    const needsLaunch = (v: SessionView): boolean =>
      (v.session as { team_plan?: unknown }).team_plan == null &&
      typeof v.session.workflow_id === 'string' &&
      isSyntheticWorkflowId(v.session.workflow_id);
    const pending = views.filter(needsLaunch);
    const launched = new Map<string, string | null | undefined>();
    // Bounded fan-out: the first read after boot visits each such run's log once (memoized after).
    for (let i = 0; i < pending.length; i += 8) {
      const batch = pending.slice(i, i + 8);
      const got = await Promise.all(batch.map((v) => this.launchedWorkflowOf(v)));
      batch.forEach((v, k) => launched.set(v.session.id, got[k]));
    }
    for (const view of views) {
      const identity = wireIdentity(resolveRunIdentity(view, launched.get(view.session.id)));
      view.session.run_identity = identity;
      if (identity.name !== null && isSyntheticWorkflowId(view.session.workflow_id ?? '')) {
        view.session.workflow_id = identity.name;
      }
    }
  }

  /** A unit's captured transcript (string, or `null`). */
  async workOutput(unitId: string): Promise<string | null> {
    return JSON.parse(await this.core.workOutput(unitId)) as string | null;
  }

  /**
   * (core#791) A unit's transcript RECORD, optionally of ONE attempt: `{ unit_id, resolution, partial, phase_status?,
   * output?, attempt?, attempts? }`. A failed or superseded attempt keeps its own bytes here, flagged `partial`, which
   * `workOutput` never returns. `undefined` when the engine binding predates the call (the caller then falls back to
   * attributing the stored bytes by length), `null` when the unit or attempt left no record.
   */
  async unitTranscript(unitId: string, attempt?: number): Promise<UnitTranscriptRecord | null | undefined> {
    if (typeof this.core.unitTranscript !== 'function') return undefined;
    return JSON.parse(await this.core.unitTranscript(unitId, attempt ?? null)) as UnitTranscriptRecord | null;
  }

  // ── Presets (DES-TEAMING-002 §8.4, seam C2) ─────────────────────────────────
  // 1:1 maps of the engine's preset commands. The engine owns the store AND resolution: a launch
  // naming a preset (`workflow`) is resolved inside the engine, so crew never expands one itself.
  // Every method throws PresetsUnsupportedError on an addon without the bindings (routes: 501).

  /** True when the installed addon carries the preset bindings. */
  presetsSupported(): boolean {
    return typeof this.core.putPreset === 'function';
  }

  private requirePresets<T>(fn: T | undefined, what: string): T {
    if (typeof fn !== 'function') throw new PresetsUnsupportedError(what);
    return fn;
  }

  async putPreset(name: string, steps: PresetStep[], projectId?: string, createdBy?: string): Promise<Preset> {
    const fn = this.requirePresets(this.core.putPreset, 'Saving a preset');
    return withPresetSystemFlag(
      JSON.parse(await fn.call(this.core, name, JSON.stringify(steps), projectId ?? null, createdBy ?? null)) as Preset,
    );
  }

  async deletePreset(name: string, projectId?: string): Promise<boolean> {
    const fn = this.requirePresets(this.core.deletePreset, 'Deleting a preset');
    return JSON.parse(await fn.call(this.core, name, projectId ?? null)) as boolean;
  }

  /** The preset `name` resolves to for a launch in `projectId` (the project's row shadows the
   *  global one), or `null` — including on an addon without presets, whose engine resolves every
   *  workflow id as a registered def. */
  async presetNamed(name: string, projectId?: string): Promise<Preset | null> {
    try {
      return (await this.listPresets(projectId)).find((p) => p.name === name) ?? null;
    } catch (err) {
      if (err instanceof PresetsUnsupportedError) return null;
      throw err;
    }
  }

  async listPresets(projectId?: string): Promise<Preset[]> {
    const fn = this.requirePresets(this.core.listPresets, 'Listing presets');
    return (JSON.parse(await fn.call(this.core, projectId ?? null)) as Preset[]).map(withPresetSystemFlag);
  }

  // ── Team (DES-TEAMING-002 T8) ───────────────────────────────────────────────
  // Reads and commands over the engine; crew publishes no team fact (§4.0). Every method throws
  // TeamUnsupportedError on an addon without its binding (routes: 501).

  private requireTeam<T>(fn: T | undefined, what: string, binding: string): T {
    if (typeof fn !== 'function') throw new TeamUnsupportedError(what, binding);
    return fn;
  }

  /** The run's team transport and per-unit snapshots, or `null` for a run that is not a team run. */
  async runTeam(runId: string): Promise<RunTeamView | null> {
    const fn = this.requireTeam(this.core.runTeam, 'Reading a run\'s team', 'runTeam');
    return JSON.parse(await fn.call(this.core, runId)) as RunTeamView | null;
  }

  /** Replay `<state home>/team-outbox.ndjson` onto the bus. */
  async replayTeamOutbox(): Promise<TeamOutboxReplayReport> {
    const fn = this.requireTeam(this.core.replayTeamOutbox, 'Replaying the team outbox', 'replayTeamOutbox');
    return JSON.parse(await fn.call(this.core)) as TeamOutboxReplayReport;
  }

  /**
   * The catalog ids whose entry declares `verified_evidence` (seam X2: a plan run's acceptance is
   * the steps it contains that re-verify evidence). `null` when the engine has no catalog binding
   * or its catalog does not carry the flag — callers fail closed on it. The catalog is compiled
   * into the engine, so a known answer is read once.
   */
  async verifiedEvidenceCatalog(): Promise<ReadonlySet<string> | null> {
    if (this._verifiedEvidenceCatalog !== undefined) return this._verifiedEvidenceCatalog;
    let entries: CatalogEntry[];
    try {
      entries = await this.catalog();
    } catch {
      return null;
    }
    const set = verifiedEvidenceCatalog(entries);
    if (set !== null) this._verifiedEvidenceCatalog = set;
    return set;
  }

  private _verifiedEvidenceCatalog: ReadonlySet<string> | undefined;

  /**
   * Every catalog id the engine defines (WT-W2): a plan step naming one outside it fails its
   * acceptance requirement closed. `null` when the catalog cannot be read. Cached once read.
   */
  async catalogIds(): Promise<ReadonlySet<string> | null> {
    if (this._catalogIds !== undefined) return this._catalogIds;
    try {
      const entries = await this.catalog();
      this._catalogIds = new Set(entries.map((e) => e.id));
      return this._catalogIds;
    } catch {
      return null;
    }
  }

  private _catalogIds: ReadonlySet<string> | undefined;

  /** The engine's phase catalog. */
  async catalog(): Promise<CatalogEntry[]> {
    const fn = this.requireTeam(this.core.catalog, 'Reading the phase catalog', 'catalog');
    return JSON.parse(await fn.call(this.core)) as CatalogEntry[];
  }

  /** What a `POST /runs {plan}` launch with the same fields would decide, persisting nothing
   *  (`Core.previewPlan`): `repoRef` is the repo the launch runs on (its graph scores the touch
   *  set), and `deliver` hands the engine the launch's deliver step, as `launchRun` does. */
  async previewPlan(
    plan: LaunchPlan,
    opts: { projectId?: string; humanConfirm?: string; repoRef?: string; deliver?: boolean } = {},
  ): Promise<PlanPreviewResponse> {
    const fn = this.requireTeam(this.core.previewPlan, 'Previewing a plan', 'previewPlan');
    // (F2) The preview shows the deliver step's gate-card text, so it reads the same origin the
    // launch would. Local to this call, like the launch's.
    const previewOriginUrl = opts.deliver === true ? await this.resolveDeliverOrigin(opts.repoRef) : null;
    const previewCommitIdents = opts.deliver === true ? await this.resolveDeliverCommitIdents(opts.repoRef) : undefined;
    const previewIdentity = await this.resolveDeliverIdentity(opts.repoRef);
    const previewAdoConnection = opts.deliver === true ? await adoDeliverConnection(previewOriginUrl, previewIdentity.forgeHosts) : null;
    const previewCredentials = opts.deliver === true ? await deliverCredentialsProbe(previewOriginUrl, process.env, undefined, pushIdentityOf(previewIdentity.login), previewIdentity.forgeHosts, undefined, previewAdoConnection) : null;
    const deliverStep =
      opts.deliver === true
        ? JSON.stringify(
            // The launch's own step for a plan (`deliverStep(null, [], input)`); the run id is a
            // placeholder: it only shapes the push command, which a preview never runs.
            this.deliverStep(
              null,
              [],
              {
                sessionId: 'plan-preview',
                problem: '',
                clisJson: '[]',
                ...(opts.repoRef !== undefined ? { repoRef: opts.repoRef } : {}),
              },
              previewOriginUrl,
              previewIdentity,
              previewCredentials,
              previewCommitIdents,
              previewAdoConnection,
            ),
          )
        : null;
    return JSON.parse(
      await fn.call(
        this.core,
        JSON.stringify(plan),
        opts.projectId ?? null,
        opts.humanConfirm ?? null,
        opts.repoRef ?? null,
        deliverStep,
      ),
    ) as PlanPreviewResponse;
  }

  /** A mid-run plan edit (`Core.proposePlan`): the steps to add, held for the run's next step
   *  boundary and approved by its author. Idempotent by `requestId`; rejects with the engine's
   *  refusal (a plan awaiting approval, a started deliver step, a finished or unplanned run, …). */
  async proposePlan(runId: string, plan: LaunchPlan, requestId: string): Promise<PlanProposalResponse> {
    const fn = this.requireTeam(this.core.proposePlan, 'Editing a running plan', 'proposePlan');
    return JSON.parse(await fn.call(this.core, runId, JSON.stringify(plan), requestId)) as PlanProposalResponse;
  }

  // ── Projects (DES-PROJECT-001) ──────────────────────────────────────────────
  // 1:1 maps of the 0.6.0 engine surface. Writes ride the single-writer actor;
  // reads are read-only store opens inside the addon. Every method throws
  // ProjectsUnsupportedError on a pre-0.6.0 addon (routes answer 501).

  /** True when the installed addon carries the project surface (0.6.0+). */
  projectsSupported(): boolean {
    return typeof this.core.projectCreate === 'function';
  }

  private requireProjects<T>(fn: T | undefined, what: string): T {
    if (typeof fn !== 'function') throw new ProjectsUnsupportedError(what);
    return fn;
  }

  async projectCreate(name: string, description?: string): Promise<Project> {
    const fn = this.requireProjects(this.core.projectCreate, 'Creating a project');
    return JSON.parse(await fn.call(this.core, name, description ?? null)) as Project;
  }

  async projectUpdate(
    id: string,
    patch: { name?: string | undefined; description?: string | undefined; status?: string | undefined },
  ): Promise<Project> {
    const fn = this.requireProjects(this.core.projectUpdate, 'Updating a project');
    return JSON.parse(
      await fn.call(this.core, id, patch.name ?? null, patch.description ?? null, patch.status ?? null),
    ) as Project;
  }

  /** Every stored project (all statuses, newest first). The `default` project is NOT here — the
   *  route layer synthesizes it (ADR §7: computed, never stored). */
  async projectList(): Promise<Project[]> {
    const fn = this.requireProjects(this.core.projectList, 'Listing projects');
    return JSON.parse(await fn.call(this.core)) as Project[];
  }

  async projectGet(id: string): Promise<Project | null> {
    const fn = this.requireProjects(this.core.projectGet, 'Reading a project');
    return JSON.parse(await fn.call(this.core, id)) as Project | null;
  }

  async projectMembers(projectId: string): Promise<ProjectMember[]> {
    const fn = this.requireProjects(this.core.projectMembers, 'Listing project members');
    return JSON.parse(await fn.call(this.core, projectId)) as ProjectMember[];
  }

  /** Attach a member. `created:false` = the idempotent duplicate hit (emit no event for it). */
  async projectMemberAttach(
    projectId: string,
    kind: string,
    ref: string,
    meta?: Record<string, unknown>,
    attachedBy?: string,
  ): Promise<{ member: ProjectMember; created: boolean }> {
    const fn = this.requireProjects(this.core.projectMemberAttach, 'Attaching a project member');
    return JSON.parse(
      await fn.call(
        this.core,
        projectId,
        kind,
        ref,
        meta !== undefined ? JSON.stringify(meta) : null,
        attachedBy ?? null,
      ),
    ) as { member: ProjectMember; created: boolean };
  }

  /** Detach (tombstone). `false` = no such live member on that project (the route's 404). */
  async projectMemberDetach(projectId: string, memberId: string): Promise<boolean> {
    const fn = this.requireProjects(this.core.projectMemberDetach, 'Detaching a project member');
    return JSON.parse(await fn.call(this.core, projectId, memberId)) as boolean;
  }

  /** The projects holding a live `(kind, ref)` membership — the run→project reverse read. */
  async memberProjects(kind: string, ref: string): Promise<string[]> {
    const fn = this.requireProjects(this.core.memberProjects, 'Resolving a member’s projects');
    return JSON.parse(await fn.call(this.core, kind, ref)) as string[];
  }

  /**
   * (rejudge) Whether `runId`'s open gate can RE-RUN ITS JUDGE now: the engine's own judge
   * selection over the run's roster, bench and the registry as they stand (wicked-core
   * `rejudge_readiness`). `null` when this addon predates the binding — then the gate offers no
   * `rejudge`, and the engine would refuse the action anyway.
   */
  async rejudgeReadiness(runId: string): Promise<RejudgeReadiness | null> {
    if (typeof this.core.rejudgeReadiness !== 'function') return null;
    return JSON.parse(await this.core.rejudgeReadiness(runId)) as RejudgeReadiness;
  }

  /**
   * (crew#1512, studio#1170) Every answer `runId`'s open gate takes now — wicked-core `gate_actions`,
   * each candidate run through the decision path's own pre-checks. `null` off a gate, and when this
   * addon predates the binding (then the gate read carries no list).
   */
  /** (crew#1512) Whether this addon carries the `gateActions` read at all — `gateActions` answering `null` is "no
   *  gate open" only where it does. */
  supportsGateActions(): boolean {
    return typeof this.core.gateActions === 'function';
  }

  async gateActions(runId: string): Promise<EngineGateActions | null> {
    if (typeof this.core.gateActions !== 'function') return null;
    return JSON.parse(await this.core.gateActions(runId)) as EngineGateActions | null;
  }

  /**
   * Durable interaction requests (ADR §5.3), newest first — or `null` when this addon predates
   * the binding (the `runEvents` convention: a missing capability must stay distinguishable from
   * "no open prompts", or the caches' fallback chain misreports upgrades as empty inboxes).
   */
  async interactionRequests(
    sessionId?: string,
    status?: string,
  ): Promise<InteractionRequest[] | null> {
    if (typeof this.core.interactionRequests !== 'function') return null;
    return JSON.parse(
      await this.core.interactionRequests(sessionId ?? null, status ?? null),
    ) as InteractionRequest[];
  }

  // ── The foundation record (ADR §3.2): charter writes + record probes ────────

  /** Capture a memory at a STRICT `kind:id[/…]` scope (the engine refuses malformed segments). */
  async captureMemory(content: string, scope: string): Promise<void> {
    const fn = this.requireProjects(this.core.captureMemory, 'Capturing a memory');
    await fn.call(this.core, content, scope);
  }

  /** Memories within `scope`'s subtree, newest first — the ADR's memory.coverage probe. */
  async listMemories(scope: string, limit: number): Promise<{ content: string; score: number; tier: string }[]> {
    const fn = this.requireProjects(this.core.listMemories, 'Listing memories');
    return JSON.parse(await fn.call(this.core, scope, limit)) as {
      content: string;
      score: number;
      tier: string;
    }[];
  }

  /** Ingest a document (title + chunks) into the knowledge store. Returns the chunk count. */
  async ingestKnowledge(title: string, chunks: string[]): Promise<number> {
    const fn = this.requireProjects(this.core.ingestKnowledge, 'Ingesting knowledge');
    return JSON.parse(await fn.call(this.core, title, JSON.stringify(chunks))) as number;
  }

  /** Recall up to `k` knowledge chunks relevant to `query`. */
  async recallKnowledge(query: string, k: number): Promise<{ content: string; score: number; source: string }[]> {
    const fn = this.requireProjects(this.core.recallKnowledge, 'Recalling knowledge');
    return JSON.parse(await fn.call(this.core, query, k)) as {
      content: string;
      score: number;
      source: string;
    }[];
  }

  // ── Chat sessions (core#134 / crew#165) ────────────────────────────────────

  /**
   * Every live chat, so an operator can find the ones nothing is going to close (FINDING-027).
   *
   * Chat sessions are a warm pool that deliberately outlives the page, and the only client that
   * knew a chat's id is the tab that minted it. Without this an orphaned seat is unreclaimable
   * short of restarting the daemon — the leak is real but invisible, which is the worse half.
   *
   * `idleSecs` is `number | null`, not `number`. The Rust side uses `u64::MAX` for "no activity
   * timestamp"; as an f64 that arrives as 18446744073709552000, which no caller can test for by
   * equality and every caller can accidentally do arithmetic on. The binding maps it to `null`.
   */
  async chatList(): Promise<ChatSummary[]> {
    const list = this.core.chatList;
    if (typeof list !== 'function') {
      throw new ChatUnsupportedError('Listing chats is not yet supported by this wicked-core build');
    }
    try {
      return JSON.parse(await list.call(this.core)) as ChatSummary[];
    } catch (err) {
      // A build without the ACP runner has the binding and refuses at call time, so the presence
      // check above cannot catch it. Classified here rather than at the route because this file is
      // the only one that touches the addon (DES-STUDIO-001 §5.2) — matching engine wording anywhere
      // else would spread that coupling.
      const text = err instanceof Error ? err.message : String(err);
      if (ENGINE_CHAT_UNSUPPORTED.test(text)) throw new ChatUnsupportedError(text);
      throw err;
    }
  }

  async chatClose(chatId: string): Promise<void> {
    await this.core.chatClose(chatId);
  }

  askSupported(): boolean {
    return typeof this.core.askUnit === 'function' && typeof this.core.openAsk === 'function' && typeof this.core.closeAsk === 'function';
  }

  async askUnit(token: string): Promise<AskUnit> {
    const askUnit = this.core.askUnit;
    if (typeof askUnit !== 'function') throw new AskUnsupportedError();
    return this.askCall(async () => JSON.parse(await askUnit.call(this.core, token)) as AskUnit);
  }

  async openAsk(request: AskRequest): Promise<AskTicket> {
    const open = this.core.openAsk;
    if (typeof open !== 'function') throw new AskUnsupportedError();
    return this.askCall(async () => JSON.parse(await open.call(this.core, JSON.stringify(request))) as AskTicket);
  }

  async closeAsk(id: string, reason: 'timeout' | 'teardown'): Promise<boolean> {
    const close = this.core.closeAsk;
    if (typeof close !== 'function') throw new AskUnsupportedError();
    return close.call(this.core, id, reason);
  }

  private async askCall<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      for (const code of ['invalid_token', 'bad_request', 'run_ended'] as const) {
        if (message.startsWith(`${code}:`)) throw new AskError(code, message);
      }
      throw error;
    }
  }

  /**
   * Forward the operator's elicitation response to the actor (DES-002 §4 P-1; crew#357/#358).
   *
   * NAPI flat signature: `resolve_elicitation(run_id, elicitation_id, action, response)`.
   * `response` is `null` for `decline` and `cancel` actions; a non-empty string for `accept`
   * (the engine takes any JSON value — crew's route validates a string, so a string is what
   * crosses the boundary).
   *
   * Guarded on METHOD PRESENCE the way `interactionRequests`/`runEvents` are: the binding
   * ships in wicked-core-ts ≥ 0.7.2, so an older installed addon has no method at runtime.
   * That case throws `ElicitationUnsupportedError`, which the route maps to HTTP 501 —
   * "upgrade the engine", never "fix your request". On a binding-bearing build the call is
   * forwarded and the engine's own rejection ("no matching elicitation", "elicitation not
   * supported for this runner") propagates as a plain error (route: 500, prompt restored).
   */
  async resolveElicitation(
    runId: string,
    elicitationId: string,
    action: string,
    response: string | null,
  ): Promise<void> {
    const resolve = this.core.resolveElicitation;
    if (typeof resolve !== 'function') {
      throw new ElicitationUnsupportedError(
        'resolveElicitation is not bound in the installed wicked-core-ts; upgrade it (>= 0.7.2) to enable elicitation',
      );
    }
    await resolve.call(this.core, runId, elicitationId, action, response);
  }

  /** repo id → onboarding run id (in-memory; graph persists on disk across restarts). */
  private readonly repoOnboardRunIds = new Map<string, string>();
  /**
   * repo id → the in-flight launch, so a concurrent caller joins it instead of starting a second.
   *
   * A `Set` of ids was not enough. The id was added here but the run id was only recorded in
   * `repoOnboardRunIds` AFTER the launch resolved, so a second caller arriving mid-flight saw
   * "in flight" with no run id to return, fell through, and launched a DUPLICATE run against the
   * same repo. Holding the promise makes the second caller await the first and receive its run id —
   * the dedup the `Set` was named for.
   */
  private readonly onboardingInFlight = new Map<string, Promise<string>>();

  /**
   * Register a local git repo → the persisted `RepoEntry`. The path is resolved to its REAL path
   * first (crew#778): the engine mints run worktrees under the registered root, and codex's Seatbelt
   * sandbox refuses a writable root with a symlink component — a repo registered as `/tmp/link-repo`
   * (or anything under macOS's `/tmp`, itself a symlink) was accepted and then failed every codex
   * unit. A path that does not resolve is handed on as typed, so the engine's own refusal names it.
   */
  async registerRepo(name: string, rootPath: string, opts: { gitUrl?: string } = {}): Promise<RepoEntry> {
    const real = await realpath(rootPath).catch(() => rootPath);
    // (core#2173) The repo's remote and its key: the clone URL when crew cloned it, else the checkout's `origin`, read
    // once here (the operator's registration). Only a remote crew can key is passed; in team mode a repo without one
    // has no graph, and the engine says so with its `team_graph_no_remote` finding.
    const gitUrl = opts.gitUrl ?? (await checkoutRemote(real));
    const repoKey = estateRepoKey(gitUrl);
    if (gitUrl === null || repoKey === null) return JSON.parse(await this.core.registerRepo(name, real)) as RepoEntry;
    try {
      return JSON.parse(await this.core.registerRepo(name, real, { gitUrl, repoKey })) as RepoEntry;
    } catch (err) {
      // Core keeps fewer remote shapes than crew keys (an ssh login it cannot keep as given is refused whole, never
      // altered), and holds a repo's remote while its runs are not over: the repo registers without a new remote and
      // keeps the one it had (none for a first registration). Any other refusal is the registration's own and stands.
      if (!REMOTE_REFUSAL.test(errorText(err))) throw err;
      console.warn(`[crew] repo '${name}': the engine refused its remote, so it is registered without a new one (${errorText(err).split(';')[0]})`);
      return JSON.parse(await this.core.registerRepo(name, real)) as RepoEntry;
    }
  }

  /**
   * (core#2173) Whether a repo's code graph is indexed, by the engine's own rule (core-ts `repoGraphIndexed`). Asked
   * for a TEAM graph (a Postgres spec), which is never a file; a file graph is checked on disk
   * (`repoPaths.codeGraphBuilt`). Rejects when the engine cannot tell, and with {@link TeamGraphUnsupportedError} on
   * an engine without the call.
   */
  async repoGraphIndexed(repoId: string): Promise<boolean> {
    if (typeof this.core.repoGraphIndexed !== 'function') throw new TeamGraphUnsupportedError();
    const indexed = parseEngineJson<unknown>(await this.core.repoGraphIndexed(repoId), 'repoGraphIndexed');
    if (typeof indexed !== 'boolean') throw new Error(`repoGraphIndexed: expected true or false from the engine, got ${JSON.stringify(indexed)}`);
    return indexed;
  }

  /** Remove only the engine registration; the checkout and graph stay on disk. */
  async unregisterRepo(id: string): Promise<boolean> {
    if (typeof this.core.unregisterRepo !== 'function') throw new RepoUnregisterUnsupportedError();
    return parseEngineJson<boolean>(await this.core.unregisterRepo(id), 'unregisterRepo');
  }

  /**
   * Set (or clear, with `null`) a repo's own seat base image (crew#1984; wicked-core#2023) → the
   * engine's updated `RepoEntry`, written by its single writer, with the layer rows it derives. The
   * engine checks the reference (a local image name) and refuses an unknown repo, writing nothing.
   */
  async setRepoSeatBaseImage(id: string, image: string | null): Promise<RepoEntry> {
    if (typeof this.core.setRepoSeatBaseImage !== 'function') throw new RepoSeatBaseUnsupportedError();
    return parseEngineJson<RepoEntry>(await this.core.setRepoSeatBaseImage(id, image), 'setRepoSeatBaseImage');
  }

  /**
   * Clone a remote git URL and return the persisted `RepoEntry` from registration.
   * `checkoutPath` overrides the state-home-derived repos destination.
   */
  async cloneAndRegister(name: string, gitUrl: string, checkoutPath?: string, opts: { allowProtocols?: string; ado?: AdoCloneSeam } = {}): Promise<RepoEntry> {
    const reposRoot = wickedWorkRoot('repos');
    let cloneDir: string;
    if (checkoutPath) {
      // Expand leading ~/ so callers can use home-relative paths.
      const expanded = checkoutPath.startsWith('~/')
        ? join(homedir(), checkoutPath.slice(2))
        : checkoutPath;
      if (!isAbsolute(expanded)) {
        throw new Error('checkoutPath must be an absolute path (or start with ~/)');
      }
      cloneDir = resolve(expanded);
    } else {
      cloneDir = join(reposRoot, name);
      // Defense-in-depth: name validated by schema, but guard direct calls too.
      // Use relative() instead of startsWith(root+'/') so this works cross-platform
      // (Windows uses backslash separators, making a literal '/' suffix check unreliable).
      const rel = relative(reposRoot, cloneDir);
      if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
        throw new Error('Unsafe repo name: would escape the repos directory');
      }
    }
    // Ensure the parent exists (first-run, nested checkoutPath, etc.) before the
    // atomic create below — recursive mkdir is safe for parents since we are not
    // the intended owner of those directories.
    await mkdir(resolve(cloneDir, '..'), { recursive: true });

    // Atomic exclusive mkdir: succeeds only if we created the directory, throws
    // EEXIST if it already existed. This is race-safe — recursive mkdir would
    // silently succeed for existing dirs, making weMadeDir unreliable.
    let weMadeDir = false;
    try {
      await mkdir(cloneDir);
      weMadeDir = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      // Directory already existed — verify it is actually a directory (not a file).
      await access(join(cloneDir, '.'));
    }

    let needsClone = true;
    try {
      await access(join(cloneDir, '.git'));
      needsClone = false;
    } catch { /* not yet cloned */ }

    if (needsClone) {
      try {
        // crew#1839: an Azure DevOps URL clones with the daemon's Azure DevOps credential when it holds one.
        await cloneRepository(gitUrl, cloneDir, opts);
      } catch (err) {
        // Cleanup is best-effort: swallow any cleanup error so the original
        // clone failure is what the caller sees.
        if (weMadeDir) {
          await rm(cloneDir, { recursive: true, force: true }).catch(() => {});
        } else {
          // Pre-existing dir: remove a partially-written .git so the next call
          // doesn't incorrectly skip cloning against a broken working tree.
          await rm(join(cloneDir, '.git'), { recursive: true, force: true }).catch(() => {});
        }
        throw err;
      }
    }

    // A checkout that was already there is registered with its OWN origin: the requested URL is only known to be
    // what is on disk when this call cloned it (xreview r1), so a reused directory never takes another repo's graph.
    return this.registerRepo(name, cloneDir, needsClone ? { gitUrl } : {});
  }

  /**
   * Launch the built-in `onboarding` workflow for a registered repo.
   * The run's `workdir` = the repo root; Tool phases run estate commands there.
   * Returns the run id so the UI can navigate directly to it.
   */
  async launchOnboardingRun(repoId: string, repoName: string, sessionId?: string): Promise<string> {
    // Join an in-flight launch for THIS repo rather than starting a second one. Concurrency across
    // DIFFERENT repos is the point and is untouched; two launches for the SAME repo are a duplicate.
    const inFlight = this.onboardingInFlight.get(repoId);
    if (inFlight) return inFlight;
    // crew-0182: a chat proposal names its run (its identity), so a Go again adopts it instead of launching twice.
    const runId = sessionId ?? randomUUID();
    // Launches are NOT serialized. They used to be, through an `_onboardingChain` promise, because
    // each rewrote the shared `onboarding` overlay before launching. That chain never worked: its
    // own comment claimed "after launch the def is baked into the run's units", and the def is
    // actually resolved at DISPATCH — after the launch call returns. So it serialized the writer and
    // left the reader racing, which is how three concurrent registrations indexed one repo under
    // three names (FINDING-075, #196).
    //
    // Nothing is shared now: core binds each run's repo into its own units from `repoRef`
    // (wicked-core#179). Concurrent registration is the point — it is a requirement of the corpus
    // this platform is tested against, not an optimisation.
    const launch = this._doOnboardingLaunch(repoId, repoName, runId).then(() => runId);
    this.onboardingInFlight.set(repoId, launch);
    try {
      return await launch;
    } finally {
      this.onboardingInFlight.delete(repoId);
    }
  }

  private async _doOnboardingLaunch(repoId: string, repoName: string, runId: string): Promise<void> {
    // No overlay write. This used to rewrite core's `onboarding` def with THIS repo's absolute paths
    // and persist it to one shared file (`~/.config/wicked-core/workflows/onboarding.json`), then
    // hot-register it — the one place a core-seeded id was deliberately shadowed.
    //
    // That shadow was the defect. The engine resolves a workflow at DISPATCH time, after this call
    // returns, so concurrent launches raced on the single file and the last writer won: two repos in
    // two different orgs had a third org's tree indexed into a third org's database, each reported
    // under its own name (FINDING-075, #196). Serializing the writes does not fix it — the chain
    // serializes the producer and leaves the consumer racing.
    //
    // Core now declares `{repo_root}` / `{code_graph_db}` on the phases and binds them per run from
    // `repoRef`, which this call already passes (wicked-core#179). Nothing is shared, so nothing can
    // be raced, and onboarding launches may run concurrently.
    await this.launchRun({
      problem: `Onboard repository: ${repoName}`,
      sessionId: runId,
      // The run's seat pool is the seats the WORKFLOW can use (F-2R2-010): onboarding is two tool
      // steps routed to the `wicked-estate` executor, so its pool is empty — not the whole roster
      // dressed up as a 5-seat run with four signed-out seats. `onboarding` is the engine's
      // built-in PRESET (DES-TEAMING-002 M4), read from the engine's store.
      clisJson: JSON.stringify(await this.seatsForWorkflow('onboarding')),
      workflow: 'onboarding',
      repoRef: repoId,
    });
    this.repoOnboardRunIds.set(repoId, runId);
    // The launch record the daemon keeps for every POST /runs launch, for THIS path too (crew#496):
    // it dates the run (`created_at`) and files it with the others. After the engine accepted the
    // launch, never before; a failing recorder is logged, not a launch failure.
    if (this.onRunLaunched !== null) {
      try {
        this.onRunLaunched(runId, { workflow: 'onboarding', repoRef: repoId, repoName, deliver: 'none' });
      } catch (err) {
        console.warn(
          `[crew] onboarding run ${runId} launched but its launch record failed (reads undated): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  /**
   * The roster a run of `workflowId` should carry as its seat pool. A workflow or preset whose
   * every phase (step) runs a TOOL executor convenes no council and dispatches no seat, so its pool
   * is `[]` — the engine routes each unit `tool` without consulting the pool (verified against the
   * engine: an onboarding launch with `clis: []` distributes both units to `wicked-estate`). Any
   * one with an agent phase — or one this daemon cannot read — gets the full roster, as before.
   * A registered def is read first; otherwise the preset the name launches (the engine resolves a
   * launch the same way: DES-TEAMING-002 §8.4).
   */
  async seatsForWorkflow(workflowId: string): Promise<unknown[]> {
    const def = this.getWorkflow(workflowId);
    const executors: Array<{ type?: unknown } | undefined> =
      def !== null
        ? def.phases.map((p) => p.executor)
        : ((await this.presetNamed(workflowId))?.steps ?? []).map(
            (s) => s['executor'] as { type?: unknown } | undefined,
          );
    // The roster WITH standing when the daemon wired one (F-RECON-002/003) — `launchRun` then
    // benches `council_eligible: false` seats through `engineRosterJson`.
    if (executors.length === 0) return this.readyLaunchRoster();
    return executors.every((e) => e?.type === 'tool') ? [] : this.readyLaunchRoster();
  }

  /** Return the onboarding run id for a repo (undefined if not launched this session). */
  getOnboardRunId(repoId: string): string | undefined {
    return this.repoOnboardRunIds.get(repoId);
  }

  /** The repo an onboarding run launched by THIS daemon process was for (undefined for any other run). */
  onboardedRepoOf(runId: string): string | undefined {
    for (const [repoId, id] of this.repoOnboardRunIds) {
      if (id === runId) return repoId;
    }
    return undefined;
  }

  /** List every registered repo. */
  /** Every registered repo, each with crew's `repo_folder_missing` finding when its folder is gone,
   *  so every consumer can refuse by name before it spawns there (see `repoPaths.ts`). */
  async listRepos(): Promise<RepoEntry[]> {
    return withFolderFindings(JSON.parse(await this.core.listRepos()) as RepoEntry[]);
  }

  // ── Governance reads (crew#40) ──────────────────────────────────────────────

  /** All registered governance policies. */
  async listPolicies(): Promise<GovernancePolicy[]> {
    return JSON.parse(await this.core.listPolicies()) as GovernancePolicy[];
  }

  /** All conformance rules on the store. */
  async listConformanceRules(): Promise<ConformanceRule[]> {
    // includeRetired=true: the BROWSE surface defaults to status=all and filters in the route, so
    // the fetch must not silently withdraw retired rows (a steering engine's default excludes
    // them — with the bare call, `?status=retired` / `include_retired=true` answered [] for every
    // engine-retired rule, a vacuous facet). Pre-0.7.5 bindings ignore the extra args.
    return (JSON.parse(await this.core.listConformanceRules(null, true)) as ConformanceRule[]).map(withRuleDefaults);
  }

  /** All recorded conformance claims (governance decisions). */
  async listConformanceClaims(): Promise<GovernanceClaim[]> {
    return JSON.parse(await this.core.listConformanceClaims()) as GovernanceClaim[];
  }

  /** Front-half coverage gate report; null when the store has no graph nodes. */
  async getCoverageReport(): Promise<CoverageReport | null> {
    return JSON.parse(await this.core.getCoverageReport()) as CoverageReport | null;
  }

  /**
   * Coverage for ONE registered repo, computed over that repo's OWN code graph (FINDING-009). Unlike
   * {@link getCoverageReport} — which reads the daemon store and reports a vacuous `coverage: 1.0` that
   * names no repo — this resolves `repoRef` in the registry and recomputes over its `code_graph_db`.
   * The core rejects an unknown repo (never a silent vacuous report), so this throws for a bad ref.
   */
  async getCoverageReportForRepo(repoRef: string): Promise<CoverageReport | null> {
    // The napi binding returns a JSON string (`serde_json::to_string`); parse it with a guard that
    // names the method on either a non-string return or invalid JSON (Copilot #227).
    return parseEngineJson<CoverageReport | null>(
      await this.core.getCoverageReportForRepo(repoRef),
      'getCoverageReportForRepo',
    );
  }

  /**
   * ONE registered repo's requirements graph, read from that repo's OWN estate store (the source of
   * truth `wicked-core domain-graph` saves into; never a file in the checkout), with the coverage
   * label from the store's counts. `graph` is null until one is built (an engine before J6 v3 built it only at its minimum). The core
   * rejects an unknown repo; an engine without the read throws, naming what is needed.
   */
  async getRequirementsGraphForRepo(repoRef: string): Promise<EstateRequirementsRead> {
    if (typeof this.core.getRequirementsGraphForRepo !== 'function') {
      throw new Error(
        'this wicked-core engine cannot read the requirements graph from estate (it needs the core-ts ' +
          'binding getRequirementsGraphForRepo); upgrade wicked-core-ts',
      );
    }
    return parseEngineJson<EstateRequirementsRead>(
      await this.core.getRequirementsGraphForRepo(repoRef),
      'getRequirementsGraphForRepo',
    );
  }

  /**
   * (J6 K1) A person's ruling on ONE registered repo's domain model, handed to the engine as core's
   * `RulingRequest` JSON. Resolves with core's one-line answer: `{ok: true, ruling, build}` (saved; `build.ok`
   * false when the rebuild failed) or `{ok: false, code, message}` (refused, nothing written). An engine without the
   * binding throws, naming what is needed.
   */
  async domainRuling(repoRef: string, request: string): Promise<string> {
    if (typeof this.core.domainRuling !== 'function') throw new DomainRulingUnsupportedError();
    return this.core.domainRuling(repoRef, request);
  }

  /**
   * Node-count-by-kind summary of ONE registered repo's code graph, over that repo's OWN store
   * (#122) — what the estate graph actually holds for the repo, so an operator can see it was
   * populated. The core rejects an unknown repo, so this throws for a bad ref.
   */
  async getGraphKindsForRepo(repoRef: string): Promise<GraphKind[]> {
    return parseEngineJson<GraphKind[]>(
      await this.core.getGraphKindsForRepo(repoRef),
      'getGraphKindsForRepo',
    );
  }

  /**
   * The repo watcher's write (crew-0183, wicked-core#1230): the registered checkout, as it is on disk now, indexed
   * into the repo's existing code graph by the onboarding index command, under the lock a launch's D8 base index
   * takes, so the two are never two writers. `no-graph`: onboarding never built one; `held`: runs on the repo are
   * planning, distributing or executing (`heldBy`, read by the engine under that lock); nothing written either way.
   */
  async indexRepoGraph(repoRef: string): Promise<{ outcome: 'indexed' | 'no-graph' | 'held'; heldBy: string[]; ms: number }> {
    const out = parseEngineJson<{ outcome: 'indexed' | 'no-graph' | 'held'; heldBy?: string[]; ms: number }>(await this.core.indexRepoGraph(repoRef), 'indexRepoGraph');
    return { ...out, heldBy: Array.isArray(out.heldBy) ? out.heldBy.filter((x): x is string => typeof x === 'string') : [] };
  }

  /**
   * How long one `wicked-estate index` of `tree` may run (wicked-crew#1481): the engine's index budget, sized from the
   * files `git ls-files` lists for it. The formula lives in wicked-core only; an addon without the binding REJECTS
   * (never a guessed bound: a budget that is too small kills a large repo's index every time).
   */
  async indexBudget(tree: string): Promise<IndexBudget> {
    if (typeof this.core.indexBudget !== 'function') {
      throw new Error(
        'the wicked-core addon in use predates the index budget (wicked-crew#1481, wicked-core-ts >= 0.15.36). Reinstall wicked-crew so its pinned addon is used.',
      );
    }
    const out = parseEngineJson<{ trackedFiles?: unknown; counted?: unknown; budgetMs?: unknown }>(await this.core.indexBudget(tree), 'indexBudget');
    const budgetMs = out.budgetMs;
    if (typeof budgetMs !== 'number' || !Number.isSafeInteger(budgetMs) || budgetMs <= 0) {
      throw new Error(`indexBudget answered no usable budget for ${tree}: ${JSON.stringify(out)}`);
    }
    const trackedFiles = typeof out.trackedFiles === 'number' && Number.isSafeInteger(out.trackedFiles) && out.trackedFiles >= 0 ? out.trackedFiles : null;
    return { budgetMs, trackedFiles, counted: out.counted === 'git' || out.counted === 'walk' ? out.counted : null };
  }

  // ── Governance writes (crew#42) ────────────────────────────────────────────

  /** Upsert a governance policy via the single-writer actor. */
  async upsertPolicy(policy: GovernancePolicy): Promise<void> {
    await this.core.upsertPolicy(JSON.stringify(policy));
  }

  private readonly ruleWriteTails = new Map<string, Promise<unknown>>();

  private ruleExclusively<T>(id: string, write: () => Promise<T>): Promise<T> {
    const result = (this.ruleWriteTails.get(id) ?? Promise.resolve()).then(write);
    const tail = result.catch(() => undefined);
    this.ruleWriteTails.set(id, tail);
    void tail.then(() => {
      if (this.ruleWriteTails.get(id) === tail) this.ruleWriteTails.delete(id);
    });
    return result;
  }

  /** Compare and write under the same lock as every crew writer of this rule. */
  async upsertConformanceRule(rule: ConformanceRule, expectedRevision?: string): Promise<void> {
    return this.ruleExclusively(rule.id, async () => {
      if (expectedRevision !== undefined) {
        const current = (await this.listConformanceRules()).find((r) => r.id === rule.id);
        const revision = current === undefined ? null : ruleRevision(current);
        if (revision !== expectedRevision) throw new RuleChangedError(revision);
      }
      const stored = { ...rule } as ConformanceRule & { revision?: string };
      delete stored.revision;
      await this.core.upsertConformanceRule(JSON.stringify(stored));
    });
  }

  /**
   * Withdraw a policy from enforcement. Resolves `true` if a policy with that id existed.
   *
   * Retire, not delete (FINDING-038): the node stays readable so a past decision citing this id is
   * still explicable, but governance stops selecting it. The boolean is what lets the route answer
   * 404 instead of reporting a success that removed nothing.
   */
  async retirePolicy(id: string): Promise<boolean> {
    const retire = this.core.retirePolicy;
    if (typeof retire !== 'function') {
      throw new Error('Retiring a policy is not yet supported by this wicked-core build');
    }
    return JSON.parse(await retire.call(this.core, id)) as boolean;
  }

  /** Withdraw a conformance rule from recall. Same contract as {@link retirePolicy}. */
  async retireConformanceRule(id: string): Promise<boolean> {
    return this.ruleExclusively(id, async () => {
      const retire = this.core.retireConformanceRule;
      if (typeof retire !== 'function') {
        throw new Error('Retiring a conformance rule is not yet supported by this wicked-core build');
      }
      return JSON.parse(await retire.call(this.core, id)) as boolean;
    });
  }

  /** Recall conformance rules matching a facet query (read-only, does not block actor). */
  async recallRulesPreview(query: Record<string, string | string[] | undefined>): Promise<ConformanceRule[]> {
    const cleanQuery: Record<string, string> = {};
    for (const [k, v] of Object.entries(query)) {
      // Fastify may parse duplicate params as arrays — take the first string value only.
      const scalar = Array.isArray(v) ? v[0] : v;
      if (typeof scalar === 'string' && scalar.length > 0) cleanQuery[k] = scalar;
    }
    const json = await this.core.recallRulesPreview(JSON.stringify(cleanQuery));
    return (JSON.parse(json) as ConformanceRule[]).map(withRuleDefaults);
  }

  // ── Governance wiki management (wiki-mgmt) ─────────────────────────────────

  /** Whether the installed engine addon carries the AW-23 scoreboard binding (core-ts ≥ 0.7.4). */
  wikiScoreboardSupported(): boolean {
    return typeof this.core.governanceScoreboard === 'function';
  }

  /**
   * The wiki population/connection scoreboard (AW-23 / arch-R23) — typed %, resolving %,
   * enforcement evidence, and an in-band honesty marker for what cannot be measured. Read-only
   * on the engine side (`open_store_ro`), so it never blocks the single-writer actor.
   *
   * `docsRoot` is the same docs root `rules ingest --dir` used; omitted, the typing half reports
   * `available: false` with the reason — an honest in-band answer, not an error.
   *
   * Presence-gated (the campaigns doctrine): throws {@link GovernanceScoreboardUnsupportedError}
   * on an addon that predates the binding, which the route maps to 501 ("upgrade the engine").
   */
  async governanceScoreboard(docsRoot?: string): Promise<GovernanceScoreboard> {
    const fn = this.core.governanceScoreboard;
    if (typeof fn !== 'function') {
      throw new GovernanceScoreboardUnsupportedError('Reading the governance wiki scoreboard');
    }
    return parseEngineJson<GovernanceScoreboard>(
      await fn.call(this.core, docsRoot ?? null),
      'governanceScoreboard',
    );
  }

  /**
   * How many `RuleSet` rows (doctrine domain parents, AW-13) the store holds — or `null` when
   * this engine build cannot count them (no `listRuleSets` binding yet).
   *
   * `null` rather than `0` on purpose (the `runEvents` doctrine): "no rulesets" is a real answer
   * about an unseeded store, and "I cannot count" must never impersonate it — the wiki meta's
   * empty state would otherwise report a seeded store as empty and point the operator at a
   * runbook they already ran.
   */
  async countRuleSets(): Promise<number | null> {
    const fn = this.core.listRuleSets;
    if (typeof fn !== 'function') return null;
    const rows = parseEngineJson<unknown>(await fn.call(this.core), 'listRuleSets');
    return Array.isArray(rows) ? rows.length : null;
  }

  // ── Steering (STEERING program — the unified steering-rule model) ───────────

  /**
   * Whether the installed engine addon carries the unified steering-rule model (core-ts ≥ 0.7.5).
   *
   * The sentinel is the `steeringImport` binding, which ships WITH the model merge — see the
   * `GovernanceMethods` comment. Consulted by the routes before: filtering rules by
   * `?type=` (rows on an old engine carry no `steering_type`, so an empty answer would
   * impersonate "no rules of that type"); accepting a rule write that carries steering fields
   * (an old engine would silently drop them — the extraWriteRoots doctrine); and folding the
   * legacy policy write surface (410 only once the unified store exists to point at).
   */
  steeringSupported(): boolean {
    return typeof this.core.steeringImport === 'function';
  }

  /**
   * DC-S3 (DES-decision-capture §5.3): does the engine keep a rule's `targets.project`? The same
   * presence pattern as {@link steeringSupported}: `considerRules` shipped with the field. Without
   * it a project-scoped landing fails loud instead of landing everywhere.
   */
  projectRulesSupported(): boolean {
    return typeof this.core.considerRules === 'function';
  }

  /**
   * DC-S1 "considered · set aside" (DES-decision-capture §4.2.2): the in-force rules for a query
   * carrying `projects`, and the ones set aside with the reason. Throws on an engine without the
   * binding — callers probe {@link projectRulesSupported} first (an old `RuleQuery` rejects `projects`).
   */
  async considerRules(query: { projects?: string[]; steering_type?: string }): Promise<{
    in_force: ConformanceRule[];
    set_aside: Array<{ id: string; statement: string; reason: 'out_of_scope' | 'replaced' | 'retired' }>;
  }> {
    const consider = this.core.considerRules;
    if (typeof consider !== 'function') {
      throw new Error('considerRules is not supported by this wicked-core build (needs wicked-core-ts >= 0.7.35)');
    }
    return parseEngineJson(await consider.call(this.core, JSON.stringify(query)), 'considerRules');
  }

  /** One conformance rule as the store holds it now (retired rows included); `null` when absent. */
  async readConformanceRule(id: string): Promise<ConformanceRule | null> {
    return (await this.listConformanceRules()).find((r) => r.id === id) ?? null;
  }

  /**
   * The MCP policy preview (DES-MCP-TOOLS-001 S6): `{calls, cells}` → `[{subject, cells}]` JSON,
   * judged by the same evaluation the broker's `evaluateMcpCall` runs, and recorded nowhere.
   * Throws `mcp_preview_unsupported` on an addon that predates the binding (the route answers 501).
   */
  async previewMcpCalls(requestJson: string): Promise<string> {
    const preview = this.core.previewMcpCalls;
    if (typeof preview !== 'function') {
      throw new Error('mcp_preview_unsupported: the installed wicked-core-ts predates the MCP policy preview; upgrade the engine');
    }
    return preview.call(this.core, requestJson);
  }

  /** EP-C1: does the engine carry `evaluate_editor_grants` (EP-K1; wicked-core-ts >= 0.7.35)? */
  editorGrantsSupported(): boolean {
    return typeof this.core.evaluateEditorGrants === 'function';
  }

  /**
   * EP-C1 (DES-artifact-editor-plugins §6.2): the engine's decided permission set for one editor —
   * the EDITOR-GRANTS ledger + the EDITOR-BUILTIN posture over the subject tokens, deny dominates,
   * recording nothing. Throws on an engine without the binding (the route answers 501).
   */
  async evaluateEditorGrants(request: {
    editorId: string;
    version: string;
    sha256: string;
    permissions: string[];
    project?: string;
    firstParty: boolean;
    /** CS7: `plugin` evaluates a run plugin's observe topics; absent / `editor` the artifact-editor permissions. */
    subject?: 'editor' | 'plugin';
    /** CS7: a run plugin's declared topic patterns (for `subject:'plugin'`). JSON in, JSON out — the napi signature
     *  is unchanged, so the new fields flow straight through to the engine. */
    observe?: string[];
  }): Promise<EditorGrantsResponse> {
    const evaluate = this.core.evaluateEditorGrants;
    if (typeof evaluate !== 'function') {
      throw new Error('editor_grants_unsupported: the installed wicked-core-ts predates editor grants (EP-K1); upgrade the engine');
    }
    return parseEngineJson(await evaluate.call(this.core, JSON.stringify(request)), 'evaluateEditorGrants');
  }

  /**
   * Batch-import steering rules (frontmattered markdown docs and/or ready rule JSON) through the
   * engine's ingest normalize/validate path — the SAME path `rules ingest --dir` runs, on the
   * single-writer actor (the daemon must never open the store for writes itself). Fail-closed
   * PER ENTRY: one bad entry rejects alone with its reason in that entry's result row, the rest
   * still land. `defaultType` is the page's inferred steering type, applied to entries that
   * omit one.
   *
   * Presence-gated (the campaigns doctrine): throws {@link SteeringUnsupportedError} on an addon
   * that predates the binding, which the route maps to 501 ("upgrade the engine").
   */
  async importSteeringRules(
    entries: SteeringImportEntry[],
    defaultType?: string,
  ): Promise<SteeringImportResult[]> {
    const fn = this.core.steeringImport;
    if (typeof fn !== 'function') {
      throw new SteeringUnsupportedError('Importing steering rules');
    }
    const rows = parseEngineJson<SteeringImportResult[]>(
      await fn.call(this.core, JSON.stringify({ default_type: defaultType ?? null, entries })),
      'steeringImport',
    );
    // Rust spells an absent `Option` as `null` unless the engine adds `skip_serializing_if`;
    // crew's published wire type (`SteeringImportResult.name/ids/error?`) spells absence as an
    // ABSENT KEY. Pin the shape on OUR side of the seam — strip null-valued keys — so the HTTP
    // response honors the contract whichever spelling the installed addon ships.
    return rows.map(
      (r) =>
        Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)) as SteeringImportResult,
    );
  }

  // ── Testing (crew-testing) — governance evals over the steering-rule store ──

  /**
   * Whether the installed engine addon carries the governance-evals surface (core-ts ≥ 0.7.5,
   * unreleased at the time this seam lands). The sentinel is the `governanceEvals` binding —
   * for the WHOLE evals seam, corpus import included: the two bindings ship together, and a
   * daemon running against the released 0.7.4 addon must answer 501 on both routes, never crash.
   */
  governanceEvalsSupported(): boolean {
    return typeof this.core.governanceEvals === 'function';
  }

  /**
   * Explicit WICKED_CREW_KNOWLEDGE_DB wins; isolated homes use <state home>/mcp/evals-knowledge.db,
   * a file of its own because the engine's vendored store must not share the estate binary's knowledge.db.
   * The default home omits it so the engine keeps its HOME-derived ~/.wicked-estate/knowledge.db
   * (evals.rs default_knowledge_db); this is why tests/setup/hermetic-home.ts arms the env seam (crew#396).
   */
  private static governanceKnowledgeDb(): string | undefined {
    const override = process.env['WICKED_CREW_KNOWLEDGE_DB'];
    if (override !== undefined && override !== '') return override;
    return isDefaultStateHome() ? undefined : join(mcpStateDir(), 'evals-knowledge.db');
  }

  /**
   * (crew#1128) The memory store the evals' memory axis recalls from (core#397): the store this daemon's workers recall
   * from ({@link resolveMemoryDbPath}: `WICKED_MEMORY_DB`, else `<state home>/mcp/memory.db`, else the operator's
   * global store), opened read-only by the engine. `undefined` while that file does not exist: the engine refuses a
   * run whose `memoryDb` is missing, so a daemon with no memories yet keeps the rules-only report (`memory: null`), and
   * a sample that declares memories gets the engine's own "no memory store" refusal.
   */
  private static governanceMemoryDb(): string | undefined {
    const path = resolveMemoryDbPath();
    try {
      return statSync(path).isFile() ? path : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Run the governance evals: every sample of the corpus (`corpus` = an `evals:<name>` estate
   * scope minted by {@link importGovernanceCorpus}; omitted = the engine's built-in default
   * corpus) is pushed through the decide path and compared to what its `kind` says SHOULD have
   * happened. Resolves the engine's serde report — snake_case field names, passed to the wire
   * verbatim (the pinned crew/studio contract).
   *
   * `dbPath` rides the args because the eval run opens its own read-only connection to the
   * steering store — the SAME store this adapter's actor writes (`this.dbPath`, the one spelling
   * of where it lives). {@link governanceKnowledgeDb} pins isolated homes; the default home keeps
   * the engine default (`~/.wicked-estate/knowledge.db`) unless explicitly overridden.
   *
   * Presence-gated (the campaigns doctrine): throws {@link GovernanceEvalsUnsupportedError} on
   * an addon that predates the binding, which the route maps to 501 ("upgrade the engine").
   */
  async runGovernanceEvals(args: { type?: string; corpus?: string }): Promise<GovernanceEvalReport> {
    const fn = this.core.governanceEvals;
    if (typeof fn !== 'function') {
      throw new GovernanceEvalsUnsupportedError('Running governance evals');
    }
    const knowledgeDb = CoreAdapter.governanceKnowledgeDb();
    const memoryDb = CoreAdapter.governanceMemoryDb();
    const payload = {
      ...(args.type !== undefined ? { type: args.type } : {}),
      ...(args.corpus !== undefined ? { corpus: args.corpus } : {}),
      ...(knowledgeDb !== undefined ? { knowledgeDb } : {}),
      ...(memoryDb !== undefined ? { memoryDb } : {}),
      dbPath: this.dbPath,
    };
    return parseEngineJson<GovernanceEvalReport>(
      await fn.call(this.core, JSON.stringify(payload)),
      'governanceEvals',
    );
  }

  /**
   * Import a named eval corpus into the knowledge store under the `evals:<name>` scope (the
   * string a later {@link runGovernanceEvals} names as `corpus`). `knowledgeDb` resolves the
   * same way as in {@link runGovernanceEvals}, through {@link governanceKnowledgeDb}.
   *
   * Gated on the `governanceEvals` sentinel as well as the binding itself: the two ship
   * together, and importing a corpus no engine on this host can ever run would be a trap, not
   * a feature (the steering author-route doctrine).
   */
  async importGovernanceCorpus(
    name: string,
    samples: GovernanceEvalSample[],
  ): Promise<ImportEvalCorpusResponse> {
    const importFn = this.core.governanceCorpusImport;
    if (typeof this.core.governanceEvals !== 'function' || typeof importFn !== 'function') {
      throw new GovernanceEvalsUnsupportedError('Importing an eval corpus');
    }
    const knowledgeDb = CoreAdapter.governanceKnowledgeDb();
    return parseEngineJson<ImportEvalCorpusResponse>(
      await importFn.call(
        this.core,
        JSON.stringify({ name, samples, ...(knowledgeDb !== undefined ? { knowledgeDb } : {}) }),
      ),
      'governanceCorpusImport',
    );
  }

  // ── Workflow viewer + builder (crew#44) ────────────────────────────────────
  // Built-ins are the engine's built-in presets laid over its phase catalog (X-MIG M11:
  // `loadBuiltinCatalog`, read once at boot). User-registered workflows are added to
  // `userWorkflows` and hot-registered with the engine.

  /** The built-in presets' defs as crew serves them (`core/builtin-catalog.ts`). Empty until
   *  {@link loadBuiltinCatalog} ran — a directly-driven adapter (a test double, the CLI) serves none. */
  private builtinDefs: WorkflowDef[] = [];

  /**
   * Read the engine's built-in presets and its phase catalog ONCE and derive the built-in workflows
   * crew serves (`GET /workflows`, the deliver text, delivery candidacy, acceptance). The built-ins
   * are compiled into the engine, so one read holds until restart. An engine without presets or the
   * catalog binding serves none (logged), never a guess.
   */
  async loadBuiltinCatalog(warn: (m: string) => void = (m) => console.warn(m)): Promise<void> {
    try {
      if (!this.presetsSupported()) return;
      const [presets, entries] = await Promise.all([this.listPresets(), this.catalog()]);
      this.builtinDefs = deriveBuiltinDefs(presets, entries, warn).map(withSystemFlag);
    } catch (err) {
      warn(`wicked-crew: could not read the engine's built-in presets — no built-in workflow is served: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private readonly userWorkflows = new Map<string, WorkflowDef>();

  /** The workflow catalog `GET /workflows` serves. `unavailable` stays on the wire, always empty:
   *  it named the operator drop-ins the engine refused (crew#718), and drop-ins are retired
   *  (X-MIG M11 — a file in the old overlay dir never runs; the engine names it once at boot). */
  async workflowCatalog(): Promise<{ workflows: WorkflowDef[]; unavailable: RefusedWorkflow[] }> {
    return { workflows: this.listWorkflows(), unavailable: [] };
  }

  listWorkflows(): WorkflowDef[] {
    // Built-ins first, and a built-in WINS a name conflict (X-MIG M11, codex r2 on crew A): a launch
    // naming it resolves the engine's preset before any registered def, so the reader must serve
    // what runs. Consistent with getWorkflow().
    const seen = new Set<string>();
    const result: WorkflowDef[] = [];
    for (const w of this.builtinDefs) {
      if (!seen.has(w.id)) { seen.add(w.id); result.push(withSystemFlag(w)); }
    }
    for (const w of this.userWorkflows.values()) {
      if (!seen.has(w.id)) { seen.add(w.id); result.push(withSystemFlag(w)); }
    }
    return result;
  }

  /** The runtime-registered defs only (the user's and crew's seams'), without the built-in presets. */
  listRuntimeWorkflows(): WorkflowDef[] {
    return [...this.userWorkflows.values()].map(withSystemFlag);
  }

  getWorkflow(id: string): WorkflowDef | null {
    // Preset first, as the engine resolves a launch (see listWorkflows).
    const def = this.builtinDefs.find((w) => w.id === id) ?? this.userWorkflows.get(id) ?? null;
    return def === null ? null : withSystemFlag(def);
  }

  /**
   * Arm a PER-RUN composed workflow def (crew#293 deliver, crew#311 deliverable floor) with the
   * engine — hot registration
   * ONLY. Deliberately not the other path:
   *   - not `registerWorkflow()`: the composed def must not enter `userWorkflows` or the overlay
   *     dir — it is launch input for one run, and persisting it would grow the catalog and the
   *     overlay dir by one entry per delivered run.
   * The engine's `registerWorkflow` binding validates the def server-side and makes it visible
   * to the next `launchRun` with no restart — exactly the lifetime a per-run def needs. (The
   * def is consumed at PLANNING time; a later daemon restart resumes the run from its persisted
   * units, so the in-memory registration expiring with the process is fine.)
   */
  private async _armPerRunWorkflow(def: WorkflowDef): Promise<void> {
    const core = this.core as unknown as Record<string, unknown>;
    const register = core['registerWorkflow'];
    if (typeof register !== 'function') {
      // Same doctrine as registerWorkflow(): no validator ⇒ refuse loudly. Silently launching
      // the BASE workflow instead would drop the delivery the caller explicitly asked for —
      // and, for crew#311, would drop the deliverable floor, launching a run that can once
      // again report done over an artifact that was never written.
      throw new Error(
        'deliver: "pr" / requireDeliverables need a wicked-core build with the registerWorkflow ' +
          'binding — the per-run workflow cannot be armed',
      );
    }
    // Engine input only: never a display-only key (C2 descriptor, `is_system`), which its parser refuses.
    await (register as (j: string) => Promise<string>).call(this.core, JSON.stringify(engineDefOf(def)));
  }

  /**
   * Register a RUNTIME workflow def with the engine (X-MIG M11): crew's interactive seams that still
   * hold a def (review, theme) register it at boot. The engine validates it and holds it in memory
   * for this process; nothing is written to disk (operator drop-ins are retired, and a user saves a
   * preset instead). Refused for a built-in preset's name, which a launch would never resolve to it.
   */
  async registerWorkflow(def: WorkflowDef): Promise<string> {
    const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
    if (!SAFE_ID.test(def.id) || def.id.length > 128) {
      throw new Error('workflow id must start with a letter/digit and contain only letters, digits, dots, hyphens, and underscores');
    }
    if (this.builtinDefs.some((w) => w.id === def.id)) {
      // A def of a built-in preset's name would never run: a launch resolves the preset first.
      throw new Error(
        `workflow id '${def.id}' is a built-in preset: a registered def of that name never runs (a launch resolves the preset first) — save your own preset under another name (PUT /presets/:name)`,
      );
    }
    // `is_system` and the C2 descriptor are crew's display data; core's strict def parser rejects them.
    const engineDef = engineDefOf(def);
    const core = this.core as unknown as Record<string, unknown>;
    const register = core['registerWorkflow'];
    if (typeof register !== 'function') {
      // No validator: refusing is the honest outcome (declared non-optional since core-ts 0.4.0).
      throw new Error('this wicked-core build exposes no registerWorkflow binding, so a workflow cannot be validated and registered');
    }
    // Throws on a def core rejects — before crew's registry holds it.
    await (register as (j: string) => Promise<string>).call(this.core, JSON.stringify(engineDef));
    this.userWorkflows.set(def.id, def);
    return def.id;
  }

  /**
   * Save an inline script under the state-home-derived scripts root, make it executable,
   * and return the absolute path. Tool-executor phases use this path as their command.
   */
  async saveScript(name: string, content: string, lang: 'bash' | 'python' | 'sh'): Promise<string> {
    const ext = lang === 'python' ? 'py' : 'sh';
    const dir = wickedWorkRoot('scripts');
    await mkdir(dir, { recursive: true });
    const filename = `${name.replace(/[^a-z0-9_-]/gi, '_')}.${ext}`;
    const path = join(dir, filename);
    const shebang = lang === 'python' ? '#!/usr/bin/env python3\n' : '#!/usr/bin/env bash\n';
    await writeFile(path, shebang + content, 'utf8');
    await chmod(path, 0o755);
    return path;
  }

  // ── PTY terminal sessions (DES-TERMINAL-001 §6) ────────────────────────────
  // Thin wrappers over the four core-ts terminal methods. Output does NOT return
  // here — it arrives as `terminalOutput` CoreEvents on the single subscription
  // (routed to the owning browser socket by the WS layer, keyed on the id these
  // resolve). Callers must already be attached via onEvent to catch the bytes.

  /**
   * Open a PTY terminal session in `cwd` running `cmd` (or the login shell when
   * omitted), sized `cols`x`rows`. `governed:true` keeps tool-calls routed through
   * the gate-hook (the default); `governed:false` is the loud, opt-in **ungoverned
   * operator shell** (DES-TERMINAL-001 §7). Resolves the new terminal id.
   */
  openTerminal(
    cwd: string,
    cmd: string[] | undefined,
    cols: number,
    rows: number,
    governed: boolean,
  ): Promise<string> {
    return this.core.openTerminal(cwd, cmd ?? null, cols, rows, governed);
  }

  /** Write raw input bytes (keystrokes) to a terminal → `"ok"`. Rejects on an unknown id. */
  writeTerminal(id: string, bytes: Buffer): Promise<string> {
    return this.core.writeTerminal(id, bytes);
  }

  /** Resize a terminal's PTY to `cols`x`rows` → `"ok"`. Rejects on an unknown id. */
  resizeTerminal(id: string, cols: number, rows: number): Promise<string> {
    return this.core.resizeTerminal(id, cols, rows);
  }

  /** Close a terminal (kill child, join reader) → `"ok"` after a `terminalExited` event. */
  closeTerminal(id: string): Promise<string> {
    return this.core.closeTerminal(id);
  }

  // ── System settings ───────────────────────────────────────────────────────

  /**
   * Hand the daemon's QE acceptance setting to the ENGINE, for the launches it makes on its own:
   * campaign nodes (as each dispatches) and `wicked.crew.run.requested` bus requests never pass
   * through `launchRun`, so crew cannot add the skip to them. With `qeAcceptance: 'off'` the engine
   * skips such a launch that gives no QE word of its own, with {@link QE_OFF_REASON}, and only when
   * the run's contract requires QE acceptance (the engine resolves that itself, so a run with nothing
   * to skip is left alone, never refused).
   *
   * Runs after every settings read and write, and reads the file itself, synchronously
   * (`diskQeAcceptanceMode`): the mirror is the file as it stands at that moment, never the result of
   * an async read that a later edit or write overtook. `readOk: false` (the settings read failed —
   * rejected, or could not read, parse or validate the file and served the defaults, which `/health`
   * and `launchRun` read as `'required'`) clears it: fail closed. An addon without
   * the method has no such mirror (`engineQeSettingSupported`): there, engine-originated launches
   * still require QE acceptance.
   */
  private syncEngineQeSetting(readOk: boolean): void {
    // `core` is absent on a bare prototype-backed adapter (the settings read-validation suites).
    const core = this.core as { setQeAcceptanceOff?: (reason: string | null) => void } | undefined;
    if (typeof core?.setQeAcceptanceOff !== 'function') return;
    const want = readOk && diskQeAcceptanceMode() === 'off' ? QE_OFF_REASON : null;
    if (this.engineQeOff === want) return;
    core.setQeAcceptanceOff.call(this.core, want);
    this.engineQeOff = want;
  }

  /** Whether the installed engine follows the QE acceptance setting on the launches it makes on its
   *  own (campaign nodes, bus requests) — `setQeAcceptanceOff` is present. */
  engineQeSettingSupported(): boolean {
    return typeof (this.core as { setQeAcceptanceOff?: unknown }).setQeAcceptanceOff === 'function';
  }

  async getSettings(): Promise<CrewSystemSettings> {
    let readOk = false;
    try {
      const { settings, ok } = await this.readSettings();
      readOk = ok;
      return settings;
    } finally {
      this.syncEngineQeSetting(readOk);
    }
  }

  /**
   * (crew#2032) The operator-declared forge hosts (`forgeHosts`), or `null` when they cannot be established: settings.json
   * could not be read or parsed, or holds a `forgeHosts` value the validator refuses. No settings file at all is a known
   * "none declared" (`[]`). A delivery to a host the built-in table does not name refuses on `null` (providers.ts
   * `unknownForgeHostOf`).
   */
  async declaredForgeHosts(): Promise<ForgeHost[] | null> {
    const read = await this.readSettings();
    if (!read.ok) return read.absent === true ? [] : null;
    return read.forgeHostsRefused === true ? null : (read.settings.forgeHosts ?? []);
  }

  /** The settings as read, and whether the read succeeded: a file that could not be read, parsed or
   *  validated serves the defaults (`ok: false`), which the engine's QE mirror reads as a failure.
   *  (crew#2032) `absent`: the read failed only because there is no settings file. `forgeHostsRefused`: a `forgeHosts`
   *  value was dropped by its validator. */
  private async readSettings(): Promise<{ settings: CrewSystemSettings; ok: boolean; kept?: Partial<CrewSystemSettings>; absent?: true; forgeHostsRefused?: true }> {
    let forgeHostsRefused = false;
    try {
      await seedStateHomeSettings(settingsFilePath());
      const raw = await readFile(settingsFilePath(), 'utf8');
      const parsed = JSON.parse(raw) as Partial<CrewSystemSettings>;
      // Validate numeric fields; drop anything out-of-range rather than propagate bad values.
      if ('graphNodeLimit' in parsed) {
        const v = parsed.graphNodeLimit;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10000) delete parsed.graphNodeLimit;
      }
      if ('deliverAuthorNoreply' in parsed && typeof parsed.deliverAuthorNoreply !== 'boolean') delete parsed.deliverAuthorNoreply;
      // deliverIdentityLogin (crew#549): a LOGIN, and the same charset PUT /settings enforces —
      // a hand-edited settings.json must not enable a value the API rejects (and must never be
      // able to put anything but a login into the deliver script's shell literal). Anything else
      // is dropped, which leaves the identity unconfigured rather than unpinned-and-unsaid.
      if ('deliverIdentityLogin' in parsed) {
        const v = parsed.deliverIdentityLogin;
        if (typeof v !== 'string' || (v.trim() !== '' && !isGitHubLogin(v.trim()))) {
          delete parsed.deliverIdentityLogin;
        } else {
          parsed.deliverIdentityLogin = v.trim();
        }
      }
      // deliverIdentityByRepo (crew#737): repo id → a LOGIN, the same rule as deliverIdentityLogin
      // per entry; a malformed entry is dropped, never spliced into the deliver script.
      if ('deliverIdentityByRepo' in parsed) {
        const m = parsed.deliverIdentityByRepo as unknown;
        if (m === null || typeof m !== 'object' || Array.isArray(m)) {
          delete parsed.deliverIdentityByRepo;
        } else {
          const kept: Record<string, string> = {};
          for (const [repo, login] of Object.entries(m as Record<string, unknown>)) {
            if (typeof login === 'string' && login.trim() !== '' && isGitHubLogin(login.trim())) kept[repo] = login.trim();
          }
          parsed.deliverIdentityByRepo = kept;
        }
      }
      // forgeHosts (crew#2011): the same validator PUT /settings answers with; a hand-edited value it refuses is left out
      // of the settings served, never half-kept. (crew#2032) The declared hosts are then UNKNOWN, and the raw value is
      // KEPT for the next write, as newWorkSeats is: an unrelated save that erased it would turn "unknown" into "none".
      let refusedForgeHosts: unknown;
      if ('forgeHosts' in parsed) {
        const hosts = forgeHostsFrom(parsed.forgeHosts);
        if (hosts.ok) parsed.forgeHosts = hosts.value;
        else {
          refusedForgeHosts = parsed.forgeHosts;
          delete parsed.forgeHosts;
          forgeHostsRefused = true;
        }
      }
      // workerStallMinutes (crew#287): positive minutes; a hand-edited zero/negative/NaN would
      // make the stall watchdog fire on every sweep, so drop it and fall back to the default.
      if ('workerStallMinutes' in parsed) {
        // Same bounds the PUT /settings route enforces (integer, 1..1440) — a hand-edited
        // settings.json must not enable values the API rejects (Copilot on #301).
        const v = parsed.workerStallMinutes;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1440) {
          delete parsed.workerStallMinutes;
        }
      }
      // workerStallEscalateMinutes (crew#341): 0 = escalation OFF (the default), else the same
      // integer-minutes bounds the PUT /settings route enforces. A hand-edited invalid value
      // must fall back to OFF — this knob lets the platform TOUCH runs, so garbage reads as
      // "disarmed", never as "escalate on every sweep".
      if ('workerStallEscalateMinutes' in parsed) {
        const v = parsed.workerStallEscalateMinutes;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 1440) {
          delete parsed.workerStallEscalateMinutes;
        }
      }
      // workerStallEscalateAction (crew#341): 'reassign' | 'notify' only — same values the PUT
      // route admits. Anything else falls back to the default ('reassign', applied where the
      // watchdog resolves its config) rather than becoming an unparseable third action.
      if ('workerStallEscalateAction' in parsed) {
        const a = parsed.workerStallEscalateAction;
        if (a !== 'reassign' && a !== 'notify') delete parsed.workerStallEscalateAction;
      }
      // workerStallMaxEscalations (crew#341): integer 1..10 — same bounds as the PUT route. A
      // hand-edited zero would silently disarm recovery while claiming it armed; a huge value
      // would let the watchdog churn a deterministically-wedging worker for hours.
      if ('workerStallMaxEscalations' in parsed) {
        const v = parsed.workerStallMaxEscalations;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10) {
          delete parsed.workerStallMaxEscalations;
        }
      }
      // workerSilentTurnMinutes (crew#972): integer 0..1440 like the PUT route; garbage falls back
      // to the default rather than to "act on every sweep".
      if ('workerSilentTurnMinutes' in parsed) {
        const v = parsed.workerSilentTurnMinutes;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 1440) {
          delete parsed.workerSilentTurnMinutes;
        }
      }
      // worker_config_root (seat sign-in): absolute path or "" (= engine default). A hand-edited
      // relative path is dropped rather than exported as WICKED_WORKER_HOME, where the engine
      // would resolve it against an arbitrary spawn cwd.
      // councilSize / councilSpawnStaggerMs (wicked-core#888): the same bounds PUT /settings
      // enforces; a hand-edited invalid value falls back to the engine default.
      if ('councilSize' in parsed && !isCouncilSize(parsed.councilSize)) delete parsed.councilSize;
      if ('councilSpawnStaggerMs' in parsed && !isCouncilStaggerMs(parsed.councilSpawnStaggerMs)) {
        delete parsed.councilSpawnStaggerMs;
      }
      // J6 M1: `requirementsGraph` (the minimum and the page knobs) is no longer a setting. One left in
      // settings.json is dropped on read, never honored.
      delete (parsed as Record<string, unknown>)['requirementsGraph'];
      if ('worker_config_root' in parsed) {
        const r = parsed.worker_config_root;
        if (typeof r !== 'string' || (r !== '' && !isAbsolute(r))) delete parsed.worker_config_root;
      }
      // The skills root is NOT a setting (skills keystone, codex round 5): `<state home>/skills`,
      // full stop. A `skills_root` left in a pre-release settings.json is dropped on read, never
      // honored — like the v3 `skills_mirror` knob withdrawn before it (design v3.2 §1 — wicked
      // never writes into the user's CLI directories).
      if ('skills_root' in parsed) delete (parsed as Record<string, unknown>)['skills_root'];
      if ('skills_mirror' in parsed) delete (parsed as Record<string, unknown>)['skills_mirror'];
      // deliverDefault (crew#393): 'pr' | 'none' only — same values PUT /settings admits. A
      // hand-edited anything-else falls back to the shipped default ('pr') rather than turning
      // the repo-scoped delivery default into an unparseable third state.
      if ('deliverDefault' in parsed) {
        const d = parsed.deliverDefault;
        if (d !== 'pr' && d !== 'none') delete parsed.deliverDefault;
      }
      // qeAcceptance (api-types 0.120.0): 'required' | 'off' only — a hand-edited anything-else reads
      // as the shipped default ('required'), never as off.
      if ('qeAcceptance' in parsed && parsed.qeAcceptance !== 'required' && parsed.qeAcceptance !== 'off') delete parsed.qeAcceptance;
      // powerModeDefault (program DES-POWER-MODE): a boolean only; anything else reads as the shipped default (on).
      if ('powerModeDefault' in parsed && typeof parsed.powerModeDefault !== 'boolean') delete parsed.powerModeDefault;
      // standInReview (DES-STANDIN-001 §4): 'ask' | 'always' only; anything else reads as unset ('ask', asked each time).
      if ('standInReview' in parsed && parsed.standInReview !== 'ask' && parsed.standInReview !== 'always') delete parsed.standInReview;
      // standInConsent (wicked-core#1930 F6): the shape the daemon writes, or nothing (a launch then says the setting's
      // author was not recorded rather than trusting a hand edit).
      if ('standInConsent' in parsed && !isSettingConsent(parsed.standInConsent)) delete parsed.standInConsent;
      // newWorkSeats (F1/F2): a list of seat keys, or null. An invalid value is left out of the settings served (they
      // keep the API's type) but KEPT for the next write (`kept`): new work reads it strictly (`readNewWorkSeats`) and
      // refuses it, and an unrelated write that erased it would quietly widen the pool to every seat.
      let kept: Partial<CrewSystemSettings> | undefined = forgeHostsRefused ? ({ forgeHosts: refusedForgeHosts } as Partial<CrewSystemSettings>) : undefined;
      if ('newWorkSeats' in parsed && parsed.newWorkSeats !== null && !isSeatKeyList(parsed.newWorkSeats)) {
        kept = { ...kept, newWorkSeats: parsed.newWorkSeats };
        delete parsed.newWorkSeats;
      }
      // onboardingAutoCapture (crew#552): a boolean only; anything else reads as the shipped default.
      if ('onboardingAutoCapture' in parsed && typeof parsed.onboardingAutoCapture !== 'boolean') delete parsed.onboardingAutoCapture;
      // The Advanced settings (crew#2013): the same checks PUT /settings applies. A hand-edited value
      // the API would refuse is dropped, so the default holds and nothing bad is exported as env.
      for (const key of ADVANCED_ENV_KEYS) {
        if (key in parsed && envSettingProblem(key, (parsed as Record<string, unknown>)[key]) !== null) {
          delete (parsed as Record<string, unknown>)[key];
        }
      }
      // baseSkillRef / baseSkillPolicy (crew#554): the same shapes PUT /settings admits — a string
      // skill name (`""` = off) and `'require'`, the ONLY policy. A hand-edited baseSkillRef of any
      // other shape falls back to the shipped default rather than exporting garbage as the engine's
      // `WICKED_BASE_SKILL_REF` (which would refuse every launch at intake by a name nobody typed).
      // baseSkillPolicy is different: the `'warn'` rung is DELETED, not disabled (DES-L4 PR-⑧, D-8b),
      // and a settings.json written by crew ≤ 0.7.34 carries `warn` once its first PUT /settings
      // merged the old default into the file. That value is REFUSED by name, loudly — the daemon must
      // never boot reporting `warn` while behaving `require` — and the shipped default applies.
      if ('baseSkillRef' in parsed) {
        const r = parsed.baseSkillRef;
        if (typeof r !== 'string' || !BASE_SKILL_REF_SHAPE.test(r.trim())) delete parsed.baseSkillRef;
      }
      if ('baseSkillPolicy' in parsed) {
        const p: unknown = parsed.baseSkillPolicy;
        if (p !== 'require') {
          delete parsed.baseSkillPolicy;
          console.error(
            `[settings] refused baseSkillPolicy ${JSON.stringify(p)} in ${settingsFilePath()}: 'require' is the ` +
              `only accepted value. The 'warn' rung was deleted in crew 0.7.35 — it ran seats UNGROUNDED — and a ` +
              `settings.json written by an earlier crew carries it once PUT /settings merged the old default in. ` +
              `The daemon reads 'require' (the base skill is required at intake); remove the key from the file, ` +
              `or set baseSkillRef "" to turn the base skill off explicitly. Nothing else in settings.json is affected.`,
          );
        }
      }
      // Skin-owned `studio.*` blobs (crew#325): the same per-key cap the PUT /settings route
      // enforces. The write cap alone cannot hold it — `updateSettings` reads through here, so a
      // value hand-edited past the cap is served in full AND carried forward by a later patch that
      // never names it, which makes the ceiling un-lowerable. Dropped LOUDLY: the daemon cannot
      // interpret these values, so an operator whose theme "reset itself" has nothing to go on
      // unless the drop names the key and the limit (silence is what made #323 invisible).
      // Namespace prefix, not the route's stricter key regex — the cap is about bytes in
      // settings.json, and a hand-edited `studio.Foo` the route would never have admitted costs
      // exactly as much to store and to propagate.
      const bag = parsed as Record<string, unknown>;
      for (const key of Object.keys(bag)) {
        if (!key.startsWith('studio.')) continue;
        const bytes = Buffer.byteLength(JSON.stringify(bag[key]), 'utf8');
        if (bytes > STUDIO_SETTINGS_MAX_BYTES) {
          delete bag[key];
          console.warn(
            `[settings] dropped ${key} from ${settingsFilePath()}: ${bytes} bytes of JSON, over ` +
              `the ${STUDIO_SETTINGS_MAX_BYTES}-byte per-key cap on studio.* settings. PUT ` +
              `/settings refuses a write this size, so this value was hand-edited in or predates ` +
              `the cap; it is dropped on read rather than served and rewritten forward. Shrink it ` +
              `in the file to get it back — nothing else in settings.json is affected (crew#325).`,
          );
        }
      }
      return { settings: { ...DEFAULT_SETTINGS, ...parsed }, ok: true, ...(kept !== undefined ? { kept } : {}), ...(forgeHostsRefused ? { forgeHostsRefused: true as const } : {}) };
    } catch (err) {
      // (crew#2032) Absent only when no entry is there at all: a settings link whose target is gone can't be read.
      const absent = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' && !(await lstat(settingsFilePath()).then(() => true, () => false));
      return { settings: { ...DEFAULT_SETTINGS }, ok: false, ...(absent ? { absent: true as const } : {}) };
    }
  }

  /**
   * Write settings: read, merge, publish — as ONE step per write (crew#1591). Writes queue behind
   * each other, so two concurrent `PUT /settings` (a person's `powerModeDefault`, a worker's
   * `graphNodeLimit`) can never both read the old file and have the later publish silently revert
   * the earlier one while both answered 200. `derive` is for a merge that depends on the STORED
   * value (the route's nested `watch` merge): it runs inside the queue against exactly the value
   * this write replaces, and its keys win over `patch`. The queue orders writes in THIS process only:
   * a second process writing the same file (another daemon on a shared settings file, a hand edit) is
   * not covered, since the state-home fence does not guarantee one daemon per home. The queue admits
   * every write (it is not capped); each waits for the writes before it.
   */
  updateSettings(
    patch: Partial<CrewSystemSettings>,
    derive?: (current: CrewSystemSettings) => Partial<CrewSystemSettings>,
  ): Promise<CrewSystemSettings> {
    // One queue per settings FILE (the path as this write resolves it), so writes through any adapter in this
    // process to the same file are ordered, and a write to another file never waits on this one.
    const path = settingsFilePath();
    const write = (settingsWriteQueues.get(path) ?? Promise.resolve()).then(() => this.writeSettings(path, patch, derive));
    // The queue only orders writes; a failed write still rejects to ITS caller, never the next one.
    const tail = write.then(
      () => undefined,
      () => undefined,
    );
    settingsWriteQueues.set(path, tail);
    void tail.then(() => {
      if (settingsWriteQueues.get(path) === tail) settingsWriteQueues.delete(path);
    });
    return write;
  }

  private async writeSettings(
    path: string,
    patch: Partial<CrewSystemSettings>,
    derive?: (current: CrewSystemSettings) => Partial<CrewSystemSettings>,
  ): Promise<CrewSystemSettings> {
    const { settings: current, kept } = await this.readSettings();
    const derived = derive ? derive(current) : {};
    const next = { ...current, ...patch, ...derived };
    try {
      // An invalid value the read left out is written back unless this write replaces it (`kept`: newWorkSeats, forgeHosts).
      await publishSettingsFile(path, JSON.stringify({ ...current, ...kept, ...patch, ...derived }, null, 2), true);
    } finally {
      // The file as it now stands (this write; writes are queued, so no later one has landed).
      this.syncEngineQeSetting(true);
    }
    return next;
  }

  /**
   * (wicked-core#2101) Stop the engine and wait until the output each run held is in its durable log. For the daemon's
   * exit: `process.exit` drops no engine handle, so nothing else drains it. `true` when it is on disk, `false` when it
   * may not be, `undefined` on an addon without the call.
   */
  async stopEngine(): Promise<boolean | undefined> {
    return this.core.shutdown?.();
  }

  /** (wicked-core#2101) Whether the engine binding has {@link stopEngine}'s call (core-ts with `Core.shutdown`). */
  canStopEngine(): boolean {
    return typeof this.core.shutdown === 'function';
  }

  /**
   * Tear down the single subscription (stop delivery, release the pump thread +
   * callback) so the process can exit cleanly. Idempotent.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.runFactsFile?.flush();
    if (this.engineBus !== null && this.busDbPath !== undefined) detachEngineBus(this.busDbPath, this.engineBus);
    this.listeners.clear();
    this.subscription.close();
  }
}
