/**
 * Where a registered repo's artifacts live — resolved from the engine's record, not re-derived here.
 *
 * # What this replaces
 *
 * The code-graph path used to be spelled `join(repo.root_path, '.codegraph', 'estate.db')` in five
 * places in this package, against a sixth spelling inside wicked-core (`.wicked/code-graph.db`). Both
 * halves were individually correct and nothing failed when they disagreed: onboarding indexed 185 MB
 * into crew's path, and the governed worker's estate MCP was pointed at core's — a database nothing
 * had ever written. Every graph query the worker made answered "nothing found" about a repo full of
 * code, which is indistinguishable from a real empty result (FINDING-069, wicked-core#170).
 *
 * The fix is not "spell it the same in six places". The engine now publishes the resolved path on the
 * repo record that this package already reads, and this module is the only thing that touches that
 * field. One producer, one consumer, nothing to keep in step.
 */

import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { isPostgresStore } from './governance-store.js';

import type { RepoEntry, RepoFinding } from './types.js';

/**
 * The ABSOLUTE path of a repo's code graph, as resolved by the engine.
 *
 * Throws — never falls back to the old hand-join, which is what this module exists to delete (it
 * would restore the exact divergence above and hide it behind a path that looks plausible) — in two
 * DISTINCT situations with different remedies, told apart by the error class:
 *
 * - {@link CodeGraphRootUnresolvableError}: the engine is CURRENT and resolved no repo-graph root
 *   (no `WICKED_ESTATE_REPO_GRAPH_ROOT`, no state home, no `HOME`/`USERPROFILE`), so it published an
 *   EMPTY `code_graph_db` together with a `code_graph_root_unresolvable` finding (wicked-core#406).
 *   The remedy is the daemon's environment; the finding's message says so. Callers that classify
 *   "engine too old" must let this one through (`projects/graph.ts assertEngineFresh`). In team mode
 *   (core#2173) the same class carries `team_graph_no_remote` (register the repo again from a checkout
 *   with its remote) or `team_store_unusable` (the daemon's `WICKED_STORE_URL`), each with its remedy.
 * - a plain `Error` naming wicked-core#170: the field is ABSENT (or empty with no such finding),
 *   which means the running `wicked-core` addon predates it. The remedy is a rebuild/reinstall.
 *
 * Loud is correct in both: every graph-backed surface would otherwise report an empty repo.
 */
export function codeGraphDb(repo: RepoEntry): string {
  const db = repo.code_graph_db;
  if (typeof db !== 'string' || db === '') {
    const noGraph = repo.findings?.find((f) => NO_GRAPH_FINDINGS.has(f.code));
    if (noGraph !== undefined) {
      throw new CodeGraphRootUnresolvableError(repo.id, noGraph);
    }
    throw new Error(
      `repo ${repo.id} carries no code_graph_db — the wicked-core addon in use predates the field ` +
        `(wicked-core#170). Rebuild/reinstall wicked-core-ts; do not derive this path locally.`,
    );
  }
  return db;
}

/** The engine's finding code for "no repo-graph root resolves" (`RepoEntry.findings[]`, wicked-core#406). */
export const CODE_GRAPH_ROOT_UNRESOLVABLE = 'code_graph_root_unresolvable';

/**
 * (core#2173) A CURRENT engine in team mode publishes an empty `code_graph_db` with one of these: the repo was
 * registered without a remote (its graph is named from the remote), or the daemon's `WICKED_STORE_URL` is a Postgres
 * URL core refuses. Like {@link CODE_GRAPH_ROOT_UNRESOLVABLE}, the finding's own message names the remedy.
 */
export const TEAM_GRAPH_NO_REMOTE = 'team_graph_no_remote';
export const TEAM_STORE_UNUSABLE = 'team_store_unusable';

/** Every finding with which a current engine says a repo has no graph handle (the {@link CodeGraphRootUnresolvableError} cases). */
const NO_GRAPH_FINDINGS: ReadonlySet<string> = new Set([CODE_GRAPH_ROOT_UNRESOLVABLE, TEAM_GRAPH_NO_REMOTE, TEAM_STORE_UNUSABLE]);

/** The engine call that answers whether a repo's TEAM graph is built (core-ts `repoGraphIndexed`, wicked-core#2185). */
export interface TeamGraphProbe {
  repoGraphIndexed?(repoId: string): Promise<boolean>;
}

/** The loaded engine has no `repoGraphIndexed`, so it cannot say whether a team graph is built. */
export class TeamGraphUnsupportedError extends Error {
  constructor() {
    super('a team (Postgres) code graph needs an engine with repoGraphIndexed; upgrade wicked-core-ts');
    this.name = 'TeamGraphUnsupportedError';
  }
}

/**
 * How long a caller that checks many repos keeps asking the engine about team graphs, one at a time (xreview r1). Past
 * this budget the remaining team graphs are not asked and count as "cannot tell", so an outage never queues one probe
 * per repo. Each probe also has its own deadline ({@link TEAM_PROBE_TIMING}).
 */
export const TEAM_PROBE_BUDGET_MS = 10_000;

/**
 * The longest any caller waits for ONE engine answer about a team graph (R-B r1). The engine's open of an unreachable
 * or refusing store waits up to the pinned estate pool's 30 s acquire timeout, holding a libuv worker meanwhile; the
 * caller stops waiting after `callMs` and treats it as "cannot tell" ({@link TeamGraphProbeTimeoutError}). The worker
 * stays busy until the engine gives up: this bounds the request, not the engine. Mutable only so tests can shorten it.
 */
export const TEAM_PROBE_TIMING = { callMs: 10_000 };

/** The engine did not answer in time about a team graph: "cannot tell", never "not built" or an empty read. */
export class TeamGraphProbeTimeoutError extends Error {
  constructor(repoId: string, ms: number, what = 'whether it has a built team code graph') {
    super(`cannot tell ${what} for repo '${repoId}': the engine did not answer within ${Math.round(ms / 1000)} s (is the team store reachable?)`);
    this.name = 'TeamGraphProbeTimeoutError';
  }
}

/**
 * A team (Postgres) repo's requirements graph is not read yet (codex R-B r3 on crew#2131, W12 descoped). The engine's
 * requirements reader makes many queries, each bounded per statement but not per call, and a caller's timer cannot
 * cancel native work, so crew does not start it on a team store until core bounds the whole read
 * (wicked-core#2201). "Not available yet", never "no requirements".
 */
export class TeamRequirementsUnavailableError extends Error {
  constructor(readonly repoId: string) {
    super(
      `the requirements graph of team repo '${repoId}' is not available on a team (Postgres) store yet: the engine's requirements reader is bounded per statement, not per call, so crew does not start it (wicked-core#2201)`,
    );
    this.name = 'TeamRequirementsUnavailableError';
  }
}

/**
 * One engine call about a team graph, raced against a timer of at most {@link TEAM_PROBE_TIMING} (R-B r1, r2): past
 * it the caller gets {@link TeamGraphProbeTimeoutError} naming `what`, and a late answer or rejection is dropped. It
 * bounds the caller, not the engine: the native worker runs on until the engine returns (module limits).
 */
export async function withTeamDeadline<T>(repoId: string, call: Promise<T>, what?: string, deadlineMs: number = TEAM_PROBE_TIMING.callMs): Promise<T> {
  const ms = Math.max(0, Math.min(deadlineMs, TEAM_PROBE_TIMING.callMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TeamGraphProbeTimeoutError(repoId, ms, what)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([call, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether a repo's code graph is built. A FILE graph by `existsSync`, as always (`exists`, for the sites that test it
 * their own way). A TEAM graph (a Postgres spec, core#2173) is never a file, so the engine answers
 * (`repoGraphIndexed`, by its own `existing_graph` rule). Rejects, never answers `false`, when the engine cannot tell
 * (it cannot read the team graph), does not answer within `deadlineMs` ({@link TeamGraphProbeTimeoutError}; at most
 * {@link TEAM_PROBE_TIMING}), or has no such call ({@link TeamGraphUnsupportedError}).
 */
export async function codeGraphBuilt(
  repo: Pick<RepoEntry, 'id'>,
  db: string,
  probe: TeamGraphProbe,
  exists: (p: string) => boolean = existsSync,
  deadlineMs: number = TEAM_PROBE_TIMING.callMs,
): Promise<boolean> {
  if (!isPostgresStore(db)) return exists(db);
  if (typeof probe.repoGraphIndexed !== 'function') throw new TeamGraphUnsupportedError();
  return withTeamDeadline(repo.id, probe.repoGraphIndexed(repo.id), undefined, deadlineMs);
}

/** After an engine read fails, a missing file is evidence of an unindexed
 * repository only when the engine also reported an open failure. A missing
 * team graph must be confirmed by its engine, never by a filesystem check. */
export async function confirmedMissingGraph(repo: RepoEntry, reason: string, probe: TeamGraphProbe): Promise<boolean> {
  const db = repo.code_graph_db;
  if (typeof db !== 'string' || !db) return false;
  if (isPostgresStore(db)) {
    try { return !(await codeGraphBuilt(repo, db, probe)); } catch { return false; }
  }
  if (!/unable to open database file/i.test(reason)) return false;
  try {
    await stat(db);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  }
}


/**
 * The ONE HTTP mapping every code-graph consumer shares for a `codeGraphDb()` failure this daemon
 * can classify: **503** for {@link CodeGraphRootUnresolvableError} — a CURRENT engine resolved no
 * repo-graph root, a daemon-environment fault (neither a bad request nor Fastify's generic 500) —
 * and `null` for anything else, which the caller maps itself (501 for the stale-addon case on the
 * project routes; the default elsewhere). Applied on the project-graph routes, the repo surfaces
 * (`/repos/:id/{graph,graph/blast-radius,domain-graph,requirements…}`) and nowhere else.
 */
export function codeGraphErrorStatus(err: unknown): number | null {
  if (err instanceof CodeGraphRootUnresolvableError) return 503;
  // Not available on this store kind yet (crew#2131 R-B r3): an engine capability crew does not use, as the other 501s.
  if (err instanceof TeamRequirementsUnavailableError) return 501;
  return null;
}

/**
 * A CURRENT engine resolved no repo-graph root for this repo (wicked-core#406) — see
 * {@link codeGraphDb}. Distinct from the stale-addon `Error` on purpose: `projects/graph.ts` turns
 * every other `codeGraphDb` throw into `ProjectGraphEngineTooOldError` (501, "reinstall the
 * addon"), which is the wrong remedy here; this class is what lets it tell the two apart.
 */
export class CodeGraphRootUnresolvableError extends Error {
  constructor(
    readonly repoId: string,
    readonly finding: RepoFinding,
  ) {
    super(`repo ${repoId} has no code graph: ${finding.message}`);
    this.name = 'CodeGraphRootUnresolvableError';
  }
}

/**
 * The operator-overrides sidecar for a repo's requirements (`requirements_overrides.json`): edits
 * crew keeps beside the checkout and merges at read time. Derived here because the engine does not
 * publish it. The graph itself is read from the repo's estate store through the engine (operator
 * ruling 2026-10-31), not from a file.
 */
export function requirementsOverrides(repo: RepoEntry): string {
  return join(repo.root_path, '.wicked-estate', 'requirements', 'requirements_overrides.json');
}

// ── A registered folder that is gone ─────────────────────────────────────────

/**
 * The finding crew adds to a repo whose registered folder is gone (moved, deleted, an unmounted
 * volume). On the rig, tiny-math was registered under a lane folder named `target`; a cleanup that
 * removed every `target/` as build output deleted it, and every spawn with that cwd failed. Node
 * reports a missing spawn `cwd` as `spawn <binary> ENOENT`, so the repo page said "spawn
 * wicked-estate ENOENT" (and git history "git executable not found") about a binary that was
 * installed. Crew's own finding, beside the engine's: derived on every read, never stored.
 */
export const REPO_FOLDER_MISSING = 'repo_folder_missing';

/** Re-link a moved folder under the same name (the engine upserts by slug), or remove its registration. */
export function repoFolderMissingMessage(rootPath: string, repoId: string): string {
  return (
    `This repository's folder is missing: ${rootPath}. Re-link it: register it again under the same ` +
    `name at its folder's new place, or put the folder back. Or remove the registration (DELETE /api/v1/repos/${repoId}).`
  );
}

/** The `repo_folder_missing` finding a repo record carries, or `null` when its folder is there. */
export function repoFolderMissing(repo: Pick<RepoEntry, 'findings'>): RepoFinding | null {
  return repo.findings?.find((f) => f.code === REPO_FOLDER_MISSING) ?? null;
}

/** The body every refusal over a missing folder answers (409: the registration, not the request,
 *  is wrong), so a route, a launch and a chat say it in the same words. */
export function repoFolderMissingBody(finding: RepoFinding): { code: typeof REPO_FOLDER_MISSING; error: string; path: string | null } {
  return { code: REPO_FOLDER_MISSING, error: finding.message, path: finding.path };
}

/** Whether `path` is a directory. A path that is ABSENT (or not a directory) answers `false`; any
 *  other failure (EACCES, an unreadable mount) answers `true`, because the folder may well be
 *  there and the spawn's own error then says what is wrong. */
export async function isDirectoryPresent(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return !(code === 'ENOENT' || code === 'ENOTDIR');
  }
}

/** Every repo, each with a `repo_folder_missing` finding when its folder is gone (and never two). */
export async function withFolderFindings(
  repos: RepoEntry[],
  present: (path: string) => Promise<boolean> = isDirectoryPresent,
): Promise<RepoEntry[]> {
  return Promise.all(
    repos.map(async (repo) => {
      const others = (repo.findings ?? []).filter((f) => f.code !== REPO_FOLDER_MISSING);
      if (repo.root_path === '' || (await present(repo.root_path))) {
        return others.length === (repo.findings ?? []).length ? repo : { ...repo, findings: others };
      }
      return {
        ...repo,
        findings: [...others, { code: REPO_FOLDER_MISSING, message: repoFolderMissingMessage(repo.root_path, repo.id), path: repo.root_path }],
      };
    }),
  );
}
