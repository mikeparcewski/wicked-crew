/**
 * The app store (DES-APPS-001 §4, §6.4, §9.1): apps as git repos under the apps root, and crew's own
 * record of each app — its versions, the RECEIPT per (app, tree), the undo pointer and the turn lock.
 *
 * Where things live, and why:
 *  - Each app is a repo at `<apps root>/<slug>` (`~/.wicked/apps` by default), registered in crew's repo
 *    registry so a turn's run can work in a worktree of it. That repo is mounted into agent seats, so
 *    nothing that decides what may run lives in it.
 *  - The record is ONE file in the daemon's state home, `daemon-apps.json`: the state home is fenced from
 *    every worker, and the registered `daemon-` FILE prefix is the place a crew store may add a file
 *    without a core release (a new directory there would refuse every launch).
 *
 * Every change to an app runs under that app's lock (one daemon per state home), and every change a
 * person makes carries the version it was made on: a stale `base` is refused (compare-and-swap), so two
 * tabs cannot both step back. A turn in flight holds the app read-only. The record is the authority on
 * which commit is the app's head; the repo's `main` mirrors it and is re-pointed when it has moved (an
 * agent seat could move it; nothing crew serves reads `main`).
 */

import { ENGINE_LAUNCH_REFUSED } from '../core/engine-roster.js';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type {
  Actor,
  AppCheckFinding,
  AppCheckSummary,
  AppDetail,
  AppEditOp,
  AppHistory,
  AppLock,
  AppReceipt,
  AppReceiptKind,
  AppSpec,
  AppArchived,
  AppSummary,
  AppTurnRecord,
  AppTurnRule,
  AppTurnState,
  AppVersion,
  AppPublishBody,
  AppPublishManifest,
  AppPublished,
  AppsCheckResponse,
  RepoEntry,
} from '../core/types.js';
import { EMPTY_LOCK, LOCK_PATH, QUERIES_DIR, QUERY_EXT, SPEC_PATH, lockBytes, ownText, readAppTree, specBytes, stagedCheck, type AppFiles, type CheckOutcome, type AppSourceStage } from './check.js';
import { AppGit, gitProblem, SHA_RE } from './git.js';
import { AppGitIdentityError, ensureAppGitIdentity } from './git-identity.js';
import { parseRecallQueryText } from './exec/texts.js';
import { wickedHomeDir } from '../core/wicked-home.js';
import type { ImageSources } from './publish/layout.js';
import type { PublishCheckDeps } from './publish/check.js';
import { appsRuntime } from './publish/artifacts.js';
import type { ManifestInput, ManifestOutcome, PublishFinding } from './publish/manifest.js';

/** The state-home file name (the registered `daemon-` file prefix). */
export const APPS_STATE_FILENAME = 'daemon-apps.json';

/**
 * App slugs: a path component, a URL segment, and the app repo's id in crew's repo registry. The registry
 * keys a repo by the first four kebab words of its name (core `repo.rs` `slug`), so a slug is at most four
 * words: then the registry id IS the slug, and two apps can never share one. `check` and `uploads` are
 * routes, not apps.
 */
export const APP_SLUG_RE = /^(?=.{1,48}$)[a-z][a-z0-9]*(?:-[a-z0-9]+){0,3}$/;
export const RESERVED_APP_SLUGS: ReadonlySet<string> = new Set(['check', 'produce', 'uploads']);

/** What the person is shown and accepts: sha256 of the checked tree, spec and query texts. The preview returns it; accept must echo it. */
export function candidateDigest(tree: string, spec: AppSpec, queryText: Record<string, string>): string {
  return createHash('sha256').update(JSON.stringify({ tree, spec, queryText })).digest('hex');
}

/** The receipts that make a tree part of an app's accepted history (DES §6.4). */
const ACCEPTED: ReadonlySet<AppReceiptKind> = new Set(['you', 'reviewed', 'accepted', 'restored']);

export class AppStoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: { head?: number; turn?: AppTurnState; findings?: AppCheckFinding[] | PublishFinding[]; suggestion?: string } = {},
  ) {
    super(message);
  }
}

/** A turn in flight, as crew keeps it: who launched it, and the tree its check offered. */
interface StoredTurn extends AppTurnState {
  launchedBy: Actor;
  /** The commit `POST /apps/check` wrote the lock on; the only tree a review can land. */
  checked: string | null;
  /** That commit's tree, kept as checked (never re-resolved from the agent-writable repo). */
  checkedTree?: string | null;
  /** What that check ran. */
  checkedSummary: AppCheckSummary | null;
  /** The person's explicit one-seat choice: the run is `apps-turn-solo` and lands only on `acceptTurn`. */
  solo?: boolean;
}

interface StoredApp {
  slug: string;
  name: string;
  projectId: string;
  repoId: string;
  root: string;
  createdAt: number;
  /** The empty commit the first version stands on. */
  baseCommit: string;
  versions: AppVersion[];
  /** Tree → every receipt it holds IN THIS APP. */
  receipts: Record<string, AppReceipt[]>;
  history: { states: number[]; pointer: number };
  turn: StoredTurn | null;
  publishes?: Record<string, StoredPublish>;
  /** (K5) The app's turns, oldest first, the last {@link TURN_LOG_MAX}: the chat reads them (no new thread store). */
  turnLog?: AppTurnRecord[];
  /**
   * (G16, operator ruling D5) Archived: hidden from the lists, and its version changes (edits, undo, redo, restore, new
   * turns) are refused until it is restored; never deleted. Reads, queries and actions are not changed. Absent on a
   * record written before archiving existed, which reads as active.
   */
  archived?: AppArchived | null;
}

/** The manifest and source descriptors the run checks, consents to and produces, kept outside the app repo. */
export interface StoredPublish {
  runId: string;
  base: number;
  tree: string;
  commit: string;
  body: AppPublishBody;
  manifest: AppPublishManifest;
  digest: string;
  sources: ImageSources;
  launchedBy: Actor;
  at: number;
  state: 'running' | 'published' | 'failed' | 'cancelled';
  published?: AppPublished;
}

export interface AppPublisher {
  manifestFor(input: Pick<ManifestInput, 'app' | 'files' | 'body'>): Promise<ManifestOutcome>;
  launch(publish: StoredPublish, input: { repoId: string; projectId: string; excludeSeats: string[] }): Promise<void>;
  status(runId: string): Promise<'running' | 'failed' | 'cancelled'>;
}

/** Which apps a list holds: the active ones (the default), the archived ones, or all of them. */
export type AppListScope = 'active' | 'archived' | 'all';

/** (crew#1678) Where an app sits in the list's order: when it was made, then its slug. */
export interface AppListKey {
  createdAt: number;
  slug: string;
}

/** The list's order: oldest first, then by slug. */
function listOrder(x: AppListKey, y: AppListKey): number {
  return x.createdAt - y.createdAt || x.slug.localeCompare(y.slug);
}

/** How many turns an app's record keeps, and how many its detail answers. */
export const TURN_LOG_MAX = 50;
export const TURN_LOG_SHOWN = 20;

/** How a turn whose run is no longer running ends: it lands, or it ends with a reason (DES §9.2). */
export type AppTurnSettlement =
  | { kind: 'land'; builder: string; reviewer: string; summary: string; change: string }
  /** A one-seat turn whose check passed: held for the person's acceptance (nothing lands, the app stays read-only). */
  | { kind: 'hold'; builder: string; summary: string; change: string }
  /** `rules`: (crew#1379) the steering rules the refused step broke, when any did. */
  | { kind: 'end'; state: 'refused' | 'failed' | 'cancelled'; code: string; reason: string; rules?: AppTurnRule[] }
  /** Not known yet (the engine did not answer, or would not stop a refused run): the turn stays in flight. */
  | { kind: 'pending'; why: string };

interface StateFile {
  version: 1;
  apps: Record<string, StoredApp>;
}

/** The turn seam: launching an `apps-turn` run, asking whether one still runs, and how one that ended ends. */
export interface AppTurnLauncher {
  /** Launch the run under `runId`, which crew chose and recorded first (a crash between the two leaves a turn crew can check). */
  launch(input: {
    runId: string; app: string; repoId: string; base: number; message: string; about: string[]; actor: Actor;
    /** (K5) The app as the builder starts from it: its project, name, spec at head and last turns. */
    projectId?: string; name?: string; spec?: AppSpec; recent?: AppTurnRecord[];
    /** The person's explicit one-seat choice (the `apps-turn-solo` preset). */
    solo?: boolean;
  }): Promise<void>;
  isActive(runId: string): Promise<boolean>;
  /** Why a one-seat turn may not land now (the requirement became independent), or `null`. Absent = refuse (fails closed). */
  oneSeatRefusal?(): Promise<string | null>;
  /**
   * (K5) How a turn whose run is no longer running ends, read from the engine's record (never from the
   * worker): `land` only when its review by a seat distinct from its builder passed on exactly `checkedTree`.
   * Absent on a launcher that cannot tell: the turn then ends with no version.
   */
  settlement?(input: { slug: string; runId: string; solo?: boolean; checkedTree: string | null; base: () => Promise<AppFiles>; landedSpec: (tree: string) => Promise<AppFiles> }): Promise<AppTurnSettlement>;
}

/** crew's repo registry, as the store needs it. */
export interface AppRepoRegistry {
  /** Register the repo at `root` under `name`. */
  register(name: string, root: string): Promise<RepoEntry>;
  /** Whether a repo already holds `id` (a registration would replace it). */
  idTaken(id: string): Promise<boolean>;
}

/** The most query text a turn preview shows in full (UTF-8 bytes of all the candidate's query files together). */
export const PREVIEW_TEXT_MAX = 512 * 1024;

export interface AppStoreOptions {
  /** TESTS: a smaller {@link PREVIEW_TEXT_MAX}. */
  previewTextMax?: number;
  /** `<state home>/daemon-apps.json`. */
  stateFile: string;
  /** Where app repos are made (`~/.wicked/apps`). */
  appsRoot: string;
  /** Where an app's repo is registered. */
  registry: AppRepoRegistry;
  /** The source stage, when this daemon has one (the sources slice wires it). */
  sourceStage?: AppSourceStage | null;
  turns?: AppTurnLauncher | null;
  now?: () => number;
  log?: (msg: string) => void;
}

/** The person-or-crew author of a version from the actor that made it. */
const humanAuthor = (actor: Actor): AppVersion['author'] => ({ kind: 'human', id: actor.id });

export class AppStore {
  readonly stateFile: string;
  readonly appsRoot: string;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private state: StateFile;
  private readonly locks = new Map<string, Promise<unknown>>();
  /**
   * Runs whose launch THIS process has in flight: the engine may not know them yet, so no poll may release
   * their turn. In memory on purpose (codex/pi r3): after a restart nothing is launching, and the engine is
   * asked about every turn.
   */
  private readonly launching = new Set<string>();
  /** Parsed trees, by (repo root, tree): trees are immutable. */
  private readonly treeCache = new Map<string, AppFiles>();
  sourceStage: AppSourceStage | null;
  turns: AppTurnLauncher | null;
  publisher: AppPublisher | null = null;
  private readonly registry: AppRepoRegistry;

  private readonly previewTextMax: number;

  constructor(opts: AppStoreOptions) {
    this.stateFile = opts.stateFile;
    this.appsRoot = opts.appsRoot;
    this.registry = opts.registry;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => undefined);
    this.sourceStage = opts.sourceStage ?? null;
    this.previewTextMax = opts.previewTextMax ?? PREVIEW_TEXT_MAX;
    this.turns = opts.turns ?? null;
    this.state = this.read();
  }

  private read(): StateFile {
    if (!existsSync(this.stateFile)) return { version: 1, apps: {} };
    const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as StateFile;
    if (parsed.version !== 1 || typeof parsed.apps !== 'object' || parsed.apps === null) {
      throw new Error(`${this.stateFile} is not an apps store this daemon can read`);
    }
    return parsed;
  }

  /** Atomic: a temp file beside it (same `daemon-` prefix), then a rename. */
  private persist(): void {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 1)}\n`, 'utf8');
    renameSync(tmp, this.stateFile);
  }

  /**
   * Apply `mutate` to `slug`'s record and persist it, or put the record back as it was: memory never holds
   * a change the file does not (codex r1 on the store: a failed write left a version accepted in memory).
   */
  private transact(slug: string, mutate: () => void): void {
    const before = Object.hasOwn(this.state.apps, slug) ? structuredClone(this.state.apps[slug]!) : undefined;
    mutate();
    try {
      this.persist();
    } catch (err) {
      if (before === undefined) delete this.state.apps[slug];
      else this.state.apps[slug] = before;
      throw err;
    }
  }

  /** Run `fn` holding `slug`'s lock: one change to an app at a time. */
  /** Apps runs git only where git honours its lazy-fetch switch (git.ts); else every operation says why. */
  private async requireGit(): Promise<void> {
    const problem = await gitProblem();
    if (problem !== null) throw new AppStoreError(503, 'apps_unavailable', problem);
  }

  private async withApp<T>(slug: string, fn: () => Promise<T>): Promise<T> {
    await this.requireGit();
    const prev = this.locks.get(slug) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(slug, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(slug) === tail) this.locks.delete(slug);
    }
  }

  private app(slug: string): StoredApp {
    const a = Object.hasOwn(this.state.apps, slug) ? this.state.apps[slug] : undefined;
    if (a === undefined) throw new AppStoreError(404, 'unknown_app', `no app ${JSON.stringify(slug)}`);
    return a;
  }

  private head(a: StoredApp): AppVersion {
    return a.versions[a.versions.length - 1]!;
  }

  private git(a: StoredApp): AppGit {
    return new AppGit(a.root);
  }

  // ── Reads ───────────────────────────────────────────────────────────────────────────────────────

  has(slug: string): boolean {
    return Object.hasOwn(this.state.apps, slug);
  }

  /**
   * (crew#1324) Each app's repository: its registry id (`''` until registered) and its root, where its files and its
   * turns' worktrees live (an app made under an earlier `WICKED_CREW_APPS_ROOT` keeps its root). A repo made by
   * `POST /repos {create: true}` under the apps root is no app's: it has no record here.
   */
  appRepos(): Array<{ repoId: string; root: string }> {
    return Object.values(this.state.apps).map((a) => ({ repoId: a.repoId, root: a.root }));
  }

  private summary(a: StoredApp): AppSummary {
    const h = this.head(a);
    const turn = a.turn === null ? null : { runId: a.turn.runId, startedAt: a.turn.startedAt, base: a.turn.base, actor: a.turn.actor };
    const archived = a.archived == null ? null : { at: a.archived.at, by: a.archived.by };
    const published = Object.values(a.publishes ?? {}).flatMap((p) => p.published === undefined ? [] : [p.published]).sort((x, y) => y.at - x.at)[0] ?? null;
    return { slug: a.slug, name: a.name, projectId: a.projectId, repoId: a.repoId, createdAt: a.createdAt, head: { version: h.version, tree: h.tree, receipt: h.receipt?.kind ?? null }, turn, archived, published };
  }

  /**
   * (wicked-crew#1957) Every produced publish: the app, the version its image serves, the site origin its manifest
   * names (the share link's) and how many named queries it serves (each a `POST /q/<id>`). The demo launch matches one
   * against what the running site says it is (`GET /healthz`), never against the origin alone.
   */
  publishedSites(): Array<{ slug: string; version: number; origin: string; queries: number }> {
    return Object.values(this.state.apps).flatMap((a) =>
      Object.values(a.publishes ?? {}).flatMap((p) =>
        p.published === undefined ? [] : [{ slug: a.slug, version: p.base, origin: p.manifest.site.origin, queries: p.manifest.queries.length }]));
  }

  /** The project an app belongs to, or `null` when there is no such app (a knowledge query reads only its project's). */
  projectOf(slug: string): string | null {
    const a = Object.hasOwn(this.state.apps, slug) ? this.state.apps[slug] : undefined;
    return a === undefined || typeof a.projectId !== 'string' || a.projectId === '' ? null : a.projectId;
  }

  /**
   * (crew#1514) The apps, active and archived, any of whose trees that can run (a version, or any tree holding a
   * receipt) uses source `name`: a query or an action on it, or a recall text that names it. A tree that can't be read
   * now counts as using it (it may be readable, and run, later). Sorted by slug.
   */
  async appsUsing(name: string): Promise<Array<{ slug: string; name: string }>> {
    if (Object.keys(this.state.apps).length === 0) return [];
    await this.requireGit();
    const out: Array<{ slug: string; name: string }> = [];
    for (const a of Object.values(this.state.apps)) {
      const trees = new Set([...a.versions.map((v) => v.tree), ...Object.keys(a.receipts)]);
      for (const tree of trees) {
        let files: AppFiles;
        try {
          files = await this.files(a, tree);
        } catch {
          // A version crew cannot read now may run later: listed, so the person confirms it too (fail closed).
          out.push({ slug: a.slug, name: a.name });
          break;
        }
        if (filesUseSource(files, name)) {
          out.push({ slug: a.slug, name: a.name });
          break;
        }
      }
    }
    return out.sort((x, y) => (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
  }

  /** The apps of one project (or every project), the active ones unless `scope` says otherwise. */
  list(projectId?: string, scope: AppListScope = 'active'): AppSummary[] {
    return this.listed(projectId, scope).map((a) => this.summary(a));
  }

  /**
   * (crew#1678) One page of {@link list}, in the same order: up to `limit` apps after `after` (the key of the previous
   * page's last app; `null` = the first page), and the key to continue from (`null` on the last page). Keyed by
   * position, never by offset, so an app made or removed between pages neither repeats one nor skips one.
   */
  listPage(projectId: string | undefined, scope: AppListScope, limit: number, after: AppListKey | null): { apps: AppSummary[]; next: AppListKey | null } {
    const rest = this.listed(projectId, scope).filter((a) => after === null || listOrder(a, after) > 0);
    const page = rest.slice(0, limit);
    const last = page.at(-1);
    return { apps: page.map((a) => this.summary(a)), next: rest.length > limit && last !== undefined ? { createdAt: last.createdAt, slug: last.slug } : null };
  }

  private listed(projectId: string | undefined, scope: AppListScope): StoredApp[] {
    return Object.values(this.state.apps)
      .filter((a) => projectId === undefined || a.projectId === projectId)
      .filter((a) => scope === 'all' || (scope === 'archived') === (a.archived != null))
      .sort(listOrder);
  }

  private historyOf(a: StoredApp): AppHistory {
    const { states, pointer } = a.history;
    return { states: [...states], pointer, canUndo: pointer > 0, canRedo: pointer >= 0 && pointer < states.length - 1 };
  }

  /** A tree crew landed, read from the repo's objects (cached: trees are immutable). */
  private async files(a: StoredApp, tree: string): Promise<AppFiles> {
    const key = `${a.root}\0${tree}`;
    const hit = this.treeCache.get(key);
    if (hit !== undefined) return hit;
    const read = await readAppTree(this.git(a), tree, { requireLock: true });
    if (!read.ok) throw new AppStoreError(409, 'unreadable_tree', `app ${a.slug} tree ${tree} cannot be read from its repo (it may have been changed): ${read.findings.map((f) => f.message).join('; ')}`);
    const files: AppFiles = { ...read.files, lock: read.files.lock ?? EMPTY_LOCK };
    if (this.treeCache.size > 256) this.treeCache.clear();
    this.treeCache.set(key, files);
    return files;
  }

  async detail(slug: string): Promise<AppDetail> {
    await this.requireGit();
    const a = this.app(slug);
    await this.refreshTurn(a, { locked: false });
    // The record may have been replaced meanwhile (a settlement's rollback swaps in a clone): read it again.
    const now = this.app(slug);
    // One snapshot: the summary, versions, pointer AND turn log are taken together with the head whose files are
    // read, so a landing during the read cannot pair a new base with an old spec (codex r1 on the store), nor a
    // turn log that says landed with the head before it (xreview r1 on K5).
    const snap = structuredClone({ summary: this.summary(now), versions: now.versions, history: this.historyOf(now), root: now.root, turns: (now.turnLog ?? []).slice(-TURN_LOG_SHOWN) });
    const files = await this.files({ ...now, root: snap.root }, snap.summary.head.tree);
    return { ...snap.summary, spec: files.spec, lock: files.lock, queryText: { ...files.queryText }, versions: snap.versions, history: snap.history, turns: snap.turns };
  }

  /** (K5) The app whose turn in flight is `runId`, or `null`. */
  turnApp(runId: string): string | null {
    for (const a of Object.values(this.state.apps)) if (a.turn?.runId === runId) return a.slug;
    return null;
  }

  publishRunApp(runId: string): string | null {
    for (const a of Object.values(this.state.apps)) if (Object.hasOwn(a.publishes ?? {}, runId)) return a.slug;
    return null;
  }

  publishOf(runId: string): StoredPublish | null {
    const slug = this.publishRunApp(runId);
    return slug === null ? null : structuredClone(this.app(slug).publishes![runId]!);
  }

  /**
   * (CS2 §P2) What the publish check of `slug`'s publish runs reads: the persisted publish, the files of a tree
   * (verified objects), the staged check of every query and action on that tree (`full`: no lock is written and
   * nothing lands), the manifest rebuilt from the persisted body against today's sources and grants, and the
   * standalone runtime.
   */
  publishCheckDeps(slug: string): PublishCheckDeps {
    return {
      publishOf: (runId) => {
        const p = this.publishRunApp(runId) === slug ? this.publishOf(runId) : null;
        return p === null ? null : { runId: p.runId, slug, base: p.base, tree: p.tree, commit: p.commit, manifest: p.manifest, digest: p.digest, sources: p.sources };
      },
      filesOf: async (tree) => this.files(this.app(slug), tree),
      recheck: async (tree) => {
        const files = await this.files(this.app(slug), tree);
        return stagedCheck({ app: slug, spec: files.spec, queryText: files.queryText, base: null, level: 'full', sourceStage: this.sourceStage });
      },
      rebuildManifest: async (rec, lock) => {
        const publisher = this.publisher;
        if (publisher === null) throw new AppStoreError(503, 'apps_unavailable', 'this daemon cannot check apps-publish runs yet');
        const a = this.app(slug);
        const stored = a.publishes?.[rec.runId];
        if (stored === undefined) throw new AppStoreError(404, 'no_publish', `run ${rec.runId} is not a publish of ${slug}`);
        return publisher.manifestFor({ app: { slug, name: a.name, version: stored.base, tree: stored.tree, commit: stored.commit }, files: { ...await this.files(a, stored.tree), lock }, body: structuredClone(stored.body) });
      },
      runtime: () => appsRuntime(),
    };
  }

  private async refreshPublishes(a: StoredApp): Promise<void> {
    if (this.publisher === null) return;
    for (const p of Object.values(a.publishes ?? {})) {
      if (p.state !== 'running' || this.launching.has(p.runId)) continue;
      // An unavailable engine keeps the app held; it is never evidence that a run ended.
      const state = await this.publisher.status(p.runId).catch(() => 'running' as const);
      if (state !== 'running') this.transact(a.slug, () => { p.state = state; });
    }
  }

  private publishBusy(a: StoredApp): boolean {
    return Object.values(a.publishes ?? {}).some((p) => p.state === 'running');
  }

  async beginPublish(slug: string, input: { body: AppPublishBody; actor: Actor }): Promise<StoredPublish> {
    return this.withApp(slug, async () => {
      const publisher = this.publisher;
      if (publisher === null) throw new AppStoreError(503, 'apps_unavailable', 'this daemon cannot launch apps-publish runs yet');
      let a = this.app(slug);
      const h = this.head(a);
      if (h.version !== input.body.base) throw new AppStoreError(409, 'stale_base', `publish was made on v${input.body.base}, but ${slug} is at v${h.version}`, { head: h.version });
      if (this.acceptedReceipt(slug, h.tree) === null) throw new AppStoreError(409, 'not_accepted', `v${h.version} holds no accepted receipt`);
      await this.refreshTurn(a, { locked: true });
      a = this.app(slug);
      await this.refreshPublishes(a);
      if (a.turn !== null || this.publishBusy(a)) throw new AppStoreError(409, 'busy', `a turn or publish is already running for ${slug}`);
      if (a.archived != null) throw this.archivedError(a, 'publishing it');
      if (a.repoId === '') throw new AppStoreError(409, 'not_registered', `${slug}'s repository is not registered yet`);
      // A turn settlement may have landed while refreshing; recheck the caller's base under this same lock.
      if (this.head(a).version !== h.version) throw new AppStoreError(409, 'stale_base', `${slug}'s head changed while its turn ended`, { head: this.head(a).version });
      const outcome = await publisher.manifestFor({ app: { slug, name: a.name, version: h.version, tree: h.tree, commit: h.commit }, files: await this.files(a, h.tree), body: input.body });
      if (!outcome.ok) throw new AppStoreError(422, 'publish_refused', outcome.findings.map((f) => f.message).join('; '), { findings: outcome.findings });
      const runId = `apps-publish-${slug}-${randomBytes(6).toString('hex')}`;
      const p: StoredPublish = { runId, base: h.version, tree: h.tree, commit: h.commit, body: structuredClone(input.body), manifest: outcome.manifest, digest: outcome.digest, sources: outcome.sources, launchedBy: input.actor, at: this.now(), state: 'running' };
      const receipts = Object.values(a.receipts).flat();
      const last = Math.max(0, ...receipts.filter((r) => r.kind === 'published').map((r) => r.version));
      const excludeSeats = [...new Set(receipts.filter((r) => (r.kind === 'reviewed' || r.kind === 'accepted') && r.version > last).flatMap((r) => (r.review ?? r.acceptance) === undefined ? [] : [(r.review ?? r.acceptance)!.builder]))];
      this.launching.add(runId);
      try {
        this.transact(slug, () => { (a.publishes ??= {})[runId] = p; });
        await publisher.launch(structuredClone(p), { repoId: a.repoId, projectId: a.projectId, excludeSeats });
      } catch (err) {
        if (a.publishes?.[runId] !== undefined) this.transact(slug, () => { a.publishes![runId]!.state = 'failed'; });
        throw new AppStoreError(409, 'launch_refused', err instanceof Error ? err.message : String(err));
      } finally {
        this.launching.delete(runId);
      }
      return structuredClone(p);
    });
  }

  /** Serialize production and persist its artifacts and receipt together. Concurrent retries build once. */
  async producePublish(runId: string, build: (p: StoredPublish, files: AppFiles, git: AppGit) => Promise<AppPublished>): Promise<AppPublished> {
    const slug = this.publishRunApp(runId);
    if (slug === null) throw new AppStoreError(403, 'not_the_produce', 'only a publish run can produce an app');
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      const p = a.publishes![runId]!;
      if (p.state === 'published' && p.published?.manifestDigest === p.digest) return structuredClone(p.published);
      if (p.state !== 'running') throw new AppStoreError(403, 'not_the_produce', 'this publish run is no longer running');
      const published = await build(structuredClone(p), await this.files(a, p.tree), this.git(a));
      const receipt: AppReceipt = { kind: 'published', version: p.base, tree: p.tree, at: published.at, actor: p.launchedBy, publish: { runId, manifestDigest: p.digest, artifacts: { image: published.image.id } } };
      this.transact(slug, () => {
        p.state = 'published';
        p.published = published;
        (a.receipts[p.tree] ??= []).push(receipt);
      });
      return structuredClone(published);
    });
  }

  /** (K5) The turns of `slug`, oldest first (at most {@link TURN_LOG_SHOWN}). */
  turnLog(slug: string): AppTurnRecord[] {
    return structuredClone((this.app(slug).turnLog ?? []).slice(-TURN_LOG_SHOWN));
  }

  /** (K5) Write `patch` onto `runId`'s turn record (inside a transaction). */
  private patchTurnRecord(a: StoredApp, runId: string, patch: Partial<AppTurnRecord>): void {
    const r = (a.turnLog ?? []).find((x) => x.runId === runId);
    if (r !== undefined) Object.assign(r, patch);
  }

  /**
   * After a version is committed to the record, point `main` at it. A failure here never undoes or fails
   * the landing (the record is the truth): it is logged, and the next change or the boot repairs `main`.
   */
  private async mirror(a: StoredApp, commit: string): Promise<void> {
    try {
      await this.git(a).setMain(commit);
    } catch (err) {
      this.log(`[apps] ${a.slug}: main could not be pointed at ${commit} (repaired on the next change): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The person's own request behind `version` (the message of the turn that made it): an ALLOW-LIST fact for a review packet. Only the
   * words the person sent, never the builder's lines or a verdict. `null` when the version came from an edit, has no turn on record
   * any more (the turn log is capped), or is unknown: the review then cannot judge the write against a request.
   */
  turnOriginOf(slug: string, version: number | null): { runId: string; message: string } | null {
    if (version === null || !this.has(slug)) return null;
    const a = this.app(slug);
    const v = a.versions[version - 1];
    if (v === undefined) return null;
    // The NEWEST such receipt for the tree: after a revert an earlier turn's tree comes back, and the latest turn that produced it is the origin.
    const receipt = [...(a.receipts[v.tree] ?? [])].reverse().find((r) => r.kind === 'reviewed' || r.kind === 'accepted');
    const runId = receipt?.review?.runId ?? receipt?.acceptance?.runId;
    if (runId === undefined) return null;
    const rec = (a.turnLog ?? []).find((r) => r.runId === runId);
    return rec === undefined ? null : { runId, message: rec.message };
  }

  /**
   * The seats that built any version of this app (a one-seat turn's builder or a reviewed turn's): parties to it, never its
   * independent reviewer. `null` = the receipts do not establish who built it (none at all, or an agent-built version whose
   * builder is not recorded): unknown, so a reviewer cannot be shown to be independent. An app only people edited is `[]`.
   */
  authorSeats(slug: string): string[] | null {
    const receipts = Object.values(this.app(slug).receipts).flat();
    if (receipts.length === 0) return null;
    const seats = new Set<string>();
    for (const r of receipts) {
      if (r.kind === 'reviewed') {
        const b = r.review?.builder;
        if (typeof b !== 'string' || b.trim() === '') return null;
        seats.add(b);
      } else if (r.kind === 'accepted') {
        const b = r.acceptance?.builder;
        if (typeof b !== 'string' || b.trim() === '') return null;
        seats.add(b);
      }
    }
    return [...seats];
  }

  /** Whether `runId` is a turn of `slug` on record (running, landed, refused...). */
  hasTurn(slug: string, runId: string): boolean {
    return this.has(slug) && (this.app(slug).turnLog ?? []).some((r) => r.runId === runId);
  }

  /** Every receipt of the app, flat (the assignments read model). */
  receiptList(slug: string): AppReceipt[] {
    return Object.values(this.app(slug).receipts).flat().map((r) => structuredClone(r));
  }

  /** The first accepted receipt `tree` holds in this app, or `null`. */
  acceptedReceipt(slug: string, tree: string): AppReceipt | null {
    const a = this.app(slug);
    return (Object.hasOwn(a.receipts, tree) ? a.receipts[tree]! : []).find((r) => ACCEPTED.has(r.kind)) ?? null;
  }

  /**
   * A version number of this app, or a commit of its repo → its commit and tree; `null` when the app has
   * no such version and its repo no such commit.
   */
  async resolve(slug: string, version: number | string): Promise<{ commit: string; tree: string; version: number | null } | null> {
    const a = this.app(slug);
    if (typeof version === 'number') {
      const v = Number.isInteger(version) && version >= 1 ? a.versions[version - 1] : undefined;
      return v === undefined ? null : { commit: v.commit, tree: v.tree, version: v.version };
    }
    const sha = version.toLowerCase();
    if (!SHA_RE.test(sha)) return null;
    const known = a.versions.find((v) => v.commit === sha);
    if (known !== undefined) return { commit: known.commit, tree: known.tree, version: known.version };
    const tree = await this.git(a).treeOf(sha);
    return tree === null ? null : { commit: sha, tree, version: null };
  }

  /** The spec at an accepted tree of this app (the query route's step 1-2). */
  async acceptedSpec(slug: string, version: number | string): Promise<{ spec: AppSpec; tree: string; receipt: AppReceipt }> {
    await this.requireGit();
    const a = this.app(slug);
    const r = await this.resolve(slug, version);
    if (r === null) throw new AppStoreError(404, 'unknown_version', `app ${slug} has no version ${JSON.stringify(version)}`);
    const receipt = this.acceptedReceipt(slug, r.tree);
    if (receipt === null) throw new AppStoreError(409, 'not_accepted', `tree ${r.tree} holds no accepted receipt for app ${slug}: it never runs against a source`);
    return { spec: (await this.files(a, r.tree)).spec, tree: r.tree, receipt };
  }

  /**
   * (K2b) The files at an accepted tree of this app: the spec, the query texts and the lock crew wrote, read
   * from the repo's verified objects. The executor's and the write path's step 1 (DES §7.2, §7.3).
   */
  async acceptedFiles(slug: string, version: number | string): Promise<{ files: AppFiles; tree: string; commit: string; version: number | null; receipt: AppReceipt }> {
    await this.requireGit();
    const a = this.app(slug);
    const r = await this.resolve(slug, version);
    if (r === null) throw new AppStoreError(404, 'unknown_version', `app ${slug} has no version ${JSON.stringify(version)}`);
    const receipt = this.acceptedReceipt(slug, r.tree);
    if (receipt === null) throw new AppStoreError(409, 'not_accepted', `tree ${r.tree} holds no accepted receipt for app ${slug}: it never runs against a source`);
    return { files: await this.files(a, r.tree), tree: r.tree, commit: r.commit, version: r.version, receipt };
  }

  /**
   * (G3, G16b) An earlier accepted version as it was: its record (when it is a version of this app) and its files, read
   * through {@link acceptedFiles} (the same verified objects the executor reads). A version with no accepted receipt
   * is `409 not_accepted`; one the app does not have is `404 unknown_version`.
   */
  async versionRead(slug: string, version: number | string): Promise<{ slug: string; version: AppVersion | null; commit: string; tree: string; receipt: AppReceipt; spec: AppSpec; lock: AppLock; queryText: Record<string, string> }> {
    const read = await this.acceptedFiles(slug, version);
    const a = this.app(slug);
    const record = read.version === null ? null : structuredClone(a.versions[read.version - 1] ?? null);
    return { slug, version: record, commit: read.commit, tree: read.tree, receipt: structuredClone(read.receipt), spec: read.files.spec, lock: read.files.lock, queryText: { ...read.files.queryText } };
  }

  // ── The turn lock ───────────────────────────────────────────────────────────────────────────────

  /**
   * A turn whose run has ended no longer holds the app (a lost end event, a restart). The engine is asked
   * outside any lock; the turn is cleared only under the app's lock (`locked`: the caller holds it), only if
   * it is still the turn that was asked about, and never while its launch is in flight (codex r2).
   */
  private async refreshTurn(a: StoredApp, opts: { locked: boolean }): Promise<void> {
    if (a.turn === null || this.launching.has(a.turn.runId) || this.turns === null) return;
    const runId = a.turn.runId;
    let active = true;
    try {
      active = await this.turns.isActive(runId);
    } catch (err) {
      this.log(`[apps] cannot tell whether turn ${runId} of ${a.slug} still runs (it keeps the app read-only): ${err instanceof Error ? err.message : String(err)}`);
    }
    if (active) return;
    const settle = async (): Promise<void> => {
      const current = Object.hasOwn(this.state.apps, a.slug) ? this.state.apps[a.slug]! : undefined;
      if (current === undefined || current.turn?.runId !== runId || this.launching.has(runId)) return;
      await this.settleLocked(current, runId);
    };
    if (opts.locked) await settle();
    else await this.withApp(a.slug, settle);
  }

  /**
   * (K5) A turn whose run ended, settled under the app's lock: it lands as a `reviewed` version only when the
   * launcher's reading of the engine's record says its review by a distinct seat passed on the tree the check
   * offered; otherwise it ends with the reason, and nothing lands. Either way the app is editable again.
   */
  private async settleLocked(a: StoredApp, runId: string): Promise<void> {
    const t = a.turn;
    if (t === null || t.runId !== runId) return;
    let outcome: AppTurnSettlement;
    if (this.turns?.settlement === undefined) {
      outcome = { kind: 'end', state: 'failed', code: 'unknown', reason: 'this daemon cannot read how the turn ended, so nothing landed' };
    } else {
      try {
        // The head's files are read only when a landed turn's change line needs them (xreview r4: a cold read failing
        // must never end a turn whose run is still parked).
        outcome = await this.turns.settlement({ slug: a.slug, runId, ...(t.solo === true ? { solo: true } : {}), checkedTree: t.checkedTree ?? null, base: () => this.files(a, this.head(a).tree), landedSpec: (tree) => this.files(a, tree) });
      } catch (err) {
        // The launcher throws only for a run the engine says has ENDED (a parked or running one answers `pending`):
        // a defect then ends the turn (failed), so the app is never wedged read-only (xreview r3, r4).
        outcome = { kind: 'end', state: 'failed', code: 'unknown', reason: `crew could not read how the turn ended (${err instanceof Error ? err.message : String(err)}), so nothing landed` };
      }
    }
    if (outcome.kind === 'pending') {
      // Not known yet: the turn stays in flight and settles on a later read; nothing is recorded that the engine's
      // record does not say, and no other turn starts meanwhile (xreview r2, r3).
      this.log(`[apps] turn ${runId} of ${a.slug} is not settled yet (it stays read-only): ${outcome.why}`);
      return;
    }
    if (outcome.kind === 'hold') {
      // Held for the person: recorded once (the turn stays in flight, the app read-only), never landed by crew itself.
      const held = outcome;
      const rec = (a.turnLog ?? []).find((r) => r.runId === runId);
      if (rec !== undefined && rec.state !== 'awaiting_acceptance') {
        this.transact(a.slug, () => this.patchTurnRecord(a, runId, { state: 'awaiting_acceptance', builder: held.builder, summary: held.summary.slice(0, 600) || null, change: held.change.slice(0, 300) || null }));
      }
      return;
    }
    if (outcome.kind === 'land') {
      try {
        await this.landTurnLocked(a, { runId, commit: t.checked ?? '', builder: outcome.builder, reviewer: outcome.reviewer, summary: outcome.summary, change: outcome.change });
        return;
      } catch (err) {
        // Only crew's own refusal ends the turn: a failure to write the record (a full disk) leaves the turn in
        // flight, to settle on the next read, rather than recording an outcome the file does not hold (xreview r1).
        if (!(err instanceof AppStoreError)) throw err;
        outcome = { kind: 'end', state: 'refused', code: err.code, reason: err.message };
      }
    }
    this.log(`[apps] turn ${runId} of ${a.slug} ended (${outcome.state}: ${outcome.code}); nothing landed, and the app is editable again`);
    const ended = outcome;
    // The record as it is now (a rolled-back transaction replaces it with a clone).
    const cur = this.app(a.slug);
    if (cur.turn?.runId !== runId) return;
    this.transact(a.slug, () => {
      cur.turn = null;
      this.patchTurnRecord(cur, runId, { state: ended.state, endedAt: this.now(), code: ended.code, reason: ended.reason.slice(0, 2000), ...(ended.rules !== undefined && ended.rules.length > 0 ? { rules: ended.rules } : {}) });
    });
    await this.git(a).dropRef(['wicked', 'apps-checked', runId]).catch(() => undefined);
  }

  /** (K5) Settle `runId`'s turn now (its run ended): the event path's entry. A turn still running is left alone. */
  async settleTurn(slug: string, runId: string): Promise<void> {
    if (!this.has(slug)) return;
    await this.withApp(slug, async () => {
      const a = this.app(slug);
      if (a.turn?.runId !== runId || this.launching.has(runId)) return;
      let active = true;
      try {
        active = this.turns === null ? false : await this.turns.isActive(runId);
      } catch {
        active = true;
      }
      if (!active) await this.settleLocked(a, runId);
    });
  }

  private turnInFlight(a: StoredApp, what: string): AppStoreError {
    const t = a.turn!;
    return new AppStoreError(409, 'turn_in_flight', `a turn (run ${t.runId}) is changing ${a.slug}; ${what} waits until it ends. Preview still works.`, {
      turn: { runId: t.runId, startedAt: t.startedAt, base: t.base, actor: t.actor },
    });
  }

  private archivedError(a: StoredApp, what: string): AppStoreError {
    return new AppStoreError(409, 'app_archived', `${a.slug} is archived; ${what} waits until it is restored`);
  }

  /**
   * The guard every change runs first: no turn in flight, not archived (checked before the base, so an archived app
   * answers `app_archived` even to a stale base), the base is the head, `main` mirrors the head.
   */
  private async guard(a: StoredApp, base: number, what: string, opts: { turnRun?: string } = {}): Promise<void> {
    // Landing a turn is that turn settling: asking the engine about it again would settle it twice.
    if (opts.turnRun === undefined) await this.refreshTurn(a, { locked: true });
    await this.refreshPublishes(a);
    if (this.publishBusy(a)) throw new AppStoreError(409, 'busy', `a publish is running for ${a.slug}; ${what} waits until it ends`);
    if (a.turn !== null && a.turn.runId !== opts.turnRun) throw this.turnInFlight(a, what);
    if (a.archived != null) throw this.archivedError(a, what);
    const h = this.head(a);
    if (base !== h.version) {
      throw new AppStoreError(409, 'stale_base', `${what} was made on v${base}, but ${a.slug} is at v${h.version}; reload and try again`, { head: h.version });
    }
    const main = await this.git(a).main();
    if (main !== h.commit) {
      this.log(`[apps] ${a.slug}: main was at ${main ?? '(none)'}, not crew's head ${h.commit}; re-pointing it`);
      await this.mirror(a, h.commit);
    }
  }

  async beginTurn(slug: string, input: { base: number; message: string; about: string[]; actor: Actor; oneSeat?: boolean }): Promise<AppTurnState> {
    const turns = this.turns;
    if (turns === null) throw new AppStoreError(501, 'not_implemented', 'this daemon cannot launch apps-turn runs yet');
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      await this.guard(a, input.base, 'a new turn');
      if (a.repoId === '') throw new AppStoreError(409, 'not_registered', `${slug}'s repository is not registered yet, so no turn can work in it; try again in a moment`);
      // The turn is recorded under the run id crew chose BEFORE the run starts, so a crash between the two
      // leaves a turn crew can ask about, never a run with no lock (codex r1 on the store).
      const runId = `apps-${slug}-${randomBytes(6).toString('hex')}`;
      const turn: StoredTurn = { runId, startedAt: this.now(), base: input.base, actor: input.actor.id, launchedBy: input.actor, checked: null, checkedTree: null, checkedSummary: null, ...(input.oneSeat === true ? { solo: true } : {}) };
      this.launching.add(runId);
      const record: AppTurnRecord = {
        runId, at: turn.startedAt, actor: input.actor.id, message: input.message, about: [...input.about], base: input.base,
        state: 'running', endedAt: null, version: null, change: null, summary: null, builder: null, reviewer: null, code: null, reason: null,
      };
      try {
        this.transact(slug, () => {
          a.turn = turn;
          a.turnLog = [...(a.turnLog ?? []), record].slice(-TURN_LOG_MAX);
        });
        // (crew#2138) The seats' commits need a git identity in the app repo, or the turn runs to a review that cannot
        // pass: crew sets a repo-local one where none resolves, or refuses here with the fix line.
        try {
          const made = await ensureAppGitIdentity(a.root);
          if (made.set.length > 0) this.log(`[apps] ${slug}: no git identity resolved for its repository; set ${made.set.join(' and ')} repo-locally (${made.identity.name} <${made.identity.email}>)`);
        } catch (err) {
          throw new AppStoreError(409, 'git_identity', err instanceof AppGitIdentityError ? err.message : `crew could not give ${slug}'s repository a git identity (${err instanceof Error ? err.message : String(err)}), so the turn's commits would be refused`);
        }
        const head = await this.files(a, this.head(a).tree);
        const recent = structuredClone((a.turnLog ?? []).filter((r) => r.runId !== runId).slice(-5));
        await turns.launch({ ...(input.oneSeat === true ? { solo: true } : {}), runId, app: slug, repoId: a.repoId, base: input.base, message: input.message, about: input.about, actor: input.actor, projectId: a.projectId, name: a.name, spec: head.spec, recent });
      } catch (err) {
        if (a.turn?.runId === runId) {
          // A launch the engine refused is a turn that never ran: its record says why, and nothing landed.
          const reason = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
          this.transact(slug, () => {
            a.turn = null;
            this.patchTurnRecord(a, runId, { state: 'refused', endedAt: this.now(), code: err instanceof AppStoreError ? err.code : 'launch_refused', reason });
          });
        }
        // (crew#2237) An engine refusal of the launch itself (too few usable seats for a distinct reviewer) is the
        // person's to act on, not a daemon fault: a 409 with the engine's words, as the other refusals above.
        if (!(err instanceof AppStoreError) && err instanceof Error && ENGINE_LAUNCH_REFUSED.test(err.message)) throw new AppStoreError(409, 'launch_refused', err.message.slice(0, 2000));
        throw err;
      } finally {
        this.launching.delete(runId);
      }
      return { runId, startedAt: turn.startedAt, base: turn.base, actor: turn.actor };
    });
  }

  /**
   * The person accepts a one-seat turn that is waiting (`awaiting_acceptance`): it lands as an `accepted` version, labelled
   * as accepted by the person with no independent review. Only on the tree crew's check offered, only for a turn launched
   * as one-seat, and never twice (the turn is cleared when it lands).
   */
  async acceptTurn(slug: string, runId: string, actor: Actor, expectedDigest?: string): Promise<AppVersion> {
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      const t = a.turn;
      if (t === null || t.runId !== runId) throw new AppStoreError(409, 'not_this_turn', `run ${runId} is not ${slug}'s turn waiting for you`);
      if (t.solo !== true) throw new AppStoreError(409, 'not_accepted_by_a_person', 'only a one-seat turn is accepted by a person; this one needs its distinct review');
      const rec = (a.turnLog ?? []).find((r) => r.runId === runId);
      if (rec?.state !== 'awaiting_acceptance') throw new AppStoreError(409, 'not_ready', 'this turn is not waiting for your acceptance: its run has not ended with a passing check');
      // The requirement is read again HERE, at the point of use: one that became independent since the launch stops the landing.
      const refusal = this.turns?.oneSeatRefusal === undefined ? 'the one-seat requirement cannot be read, so it reads as independent' : await this.turns.oneSeatRefusal();
      if (refusal !== null) throw new AppStoreError(409, 'independent_required', refusal);
      // The person accepts exactly what the preview showed: the digest of the candidate as it is NOW is checked inside the app's
      // lock, before anything lands. A missing digest, or one that is not this candidate's, lands nothing and the turn stays held.
      if (expectedDigest === undefined) throw new AppStoreError(409, 'digest_required', 'accept names the preview you were shown (expectedDigest, from GET .../turns/:runId/preview); nothing landed');
      const shown = t.checkedTree === null || t.checkedTree === undefined ? null : await this.files(a, t.checkedTree);
      if (shown === null || candidateDigest(t.checkedTree!, shown.spec, shown.queryText) !== expectedDigest) throw new AppStoreError(409, 'preview_stale', 'what you were shown is not what would land (the candidate is not the one you previewed); open the preview again; nothing landed');
      // A candidate whose query texts were too large to be SHOWN in full cannot be accepted by its digest: no one saw all of it.
      if (Object.values(shown.queryText).reduce((n, x) => n + Buffer.byteLength(x, 'utf8'), 0) > this.previewTextMax) throw new AppStoreError(409, 'preview_truncated', 'this change is too large to be shown in full, so it cannot be accepted from a preview; discard it and ask for a smaller change; nothing landed');
      return this.landTurnLocked(a, { runId, commit: t.checked ?? '', builder: rec.builder ?? '', reviewer: '', summary: rec.summary ?? '', ...(rec.change !== null ? { change: rec.change } : {}), acceptedBy: actor.id });
    });
  }

  /**
   * The person discards a one-seat turn that is waiting: nothing lands, the app is editable again. The state is read and the
   * turn ended under the app's lock, so a discard that races an accept either ends the turn (and the accept is `not_this_turn`)
   * or finds it landed (and is refused): it never reports a discard of a version that landed.
   */
  async discardTurn(slug: string, runId: string): Promise<void> {
    await this.withApp(slug, async () => {
      const a = this.app(slug);
      const rec = (a.turnLog ?? []).find((r) => r.runId === runId);
      if (a.turn?.runId !== runId || a.turn.solo !== true || rec?.state !== 'awaiting_acceptance') throw new AppStoreError(409, 'not_this_turn', `run ${runId} is not a one-seat turn of ${slug} waiting for you`);
      this.transact(slug, () => {
        a.turn = null;
        this.patchTurnRecord(a, runId, { state: 'cancelled', endedAt: this.now(), code: 'discarded', reason: 'you discarded this one-seat turn; nothing landed' });
      });
      await this.git(a).dropRef(['wicked', 'apps-checked', runId]);
    });
  }

  /**
   * What a one-seat turn waiting for the person's acceptance would land: its CHECKED files and lock (read from crew's verified
   * objects, never the head), the version it started on and the head now. Read-only: nothing is written. Anything but a one-seat
   * turn in `awaiting_acceptance` is `409 not_awaiting_acceptance`.
   */
  async turnCandidate(slug: string, runId: string): Promise<{ truncated: boolean; files: AppFiles; tree: string; commit: string; base: number; head: number; builder: string; summary: string | null; change: string | null; check: AppCheckSummary | null }> {
    const a = this.app(slug);
    const rec = (a.turnLog ?? []).find((r) => r.runId === runId);
    if (rec === undefined) throw new AppStoreError(404, 'unknown_turn', `${slug} has no turn ${runId}`);
    const t = a.turn;
    if (t === null || t.runId !== runId || t.solo !== true || rec.state !== 'awaiting_acceptance' || t.checked === null || (t.checkedTree ?? null) === null) {
      throw new AppStoreError(409, 'not_awaiting_acceptance', `turn ${runId} is not a one-seat turn waiting for your acceptance (it is ${rec.state})`);
    }
    await this.requireGit();
    const tree = t.checkedTree!;
    const files = await this.files(a, tree);
    const truncated = Object.values(files.queryText).reduce((n, x) => n + Buffer.byteLength(x, 'utf8'), 0) > this.previewTextMax;
    return { truncated, files, tree, commit: t.checked, base: t.base, head: this.head(a).version, builder: rec.builder ?? '', summary: rec.summary, change: rec.change, check: t.checkedSummary };
  }

  /** The turn's run ended (any outcome): the app is editable again. Idempotent; another run's end is ignored. */
  async endTurn(slug: string, runId: string, outcome: { state: 'refused' | 'failed' | 'cancelled'; code: string; reason: string } = { state: 'cancelled', code: 'ended', reason: 'the turn ended' }): Promise<void> {
    await this.withApp(slug, async () => {
      const a = this.app(slug);
      if (a.turn?.runId !== runId) return;
      this.transact(slug, () => {
        a.turn = null;
        this.patchTurnRecord(a, runId, { state: outcome.state, endedAt: this.now(), code: outcome.code, reason: outcome.reason.slice(0, 2000) });
      });
      await this.git(a).dropRef(['wicked', 'apps-checked', runId]);
    });
  }

  /** Check the builder's files against head without changing the turn or writing any objects. */
  async selfCheckTurn(slug: string, runId: string, files: Pick<AppFiles, 'spec' | 'queryText'>): Promise<CheckOutcome | { ok: false; code: 'not_a_turn'; findings: AppCheckFinding[] }> {
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      if (a.turn?.runId !== runId) return { ok: false, code: 'not_a_turn', findings: [{ stage: 'files', code: 'not_a_turn', path: '$', message: 'this run is not an app turn in flight' }] };
      const base = await this.files(a, this.head(a).tree);
      return stagedCheck({ app: slug, spec: files.spec, queryText: files.queryText, base, level: 'auto', sourceStage: this.sourceStage });
    });
  }

  /**
   * `apps_check` for the turn in flight (DES §9.2 `check`): the candidate commit the builder made, read
   * from the repo's objects, through the staged check against the head; on a pass crew writes the lock
   * and commits it on the candidate. That commit is the tree the turn offers, and the only one a review
   * can land.
   */
  async checkTurn(slug: string, runId: string, given: string | { commit: string } | { tree: string }): Promise<AppsCheckResponse> {
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      if (a.turn?.runId !== runId) throw new AppStoreError(409, 'not_this_turn', `run ${runId} is not ${slug}'s turn in flight`);
      // The candidate of a turn waiting for the person's acceptance is IMMUTABLE: a later check (a late or replayed call of the
      // check step) cannot change the tree the person was shown. A new edit is a new turn, a new digest.
      if ((a.turnLog ?? []).find((r) => r.runId === runId)?.state === 'awaiting_acceptance') throw new AppStoreError(409, 'candidate_locked', `turn ${runId} is waiting for your acceptance: its checked candidate no longer changes; discard it and make a new change instead`);
      const git = this.git(a);
      let candidate: string;
      let tree: string | null;
      if (typeof given === 'string' || 'commit' in given) {
        candidate = (typeof given === 'string' ? given : given.commit).toLowerCase();
        tree = await git.treeOf(candidate);
        if (tree === null) throw new AppStoreError(404, 'unknown_version', `${slug}'s repo has no commit ${candidate}`);
      } else {
        // (K5) The engine's snapshot of the builder's worktree, a TREE in the app repo's objects (`WICKED_TREE`):
        // crew makes the candidate commit itself, on the head, reading only verified objects.
        tree = given.tree.toLowerCase();
        if (!SHA_RE.test(tree)) throw new AppStoreError(400, 'bad_request', 'tree must be a 40-hex object id');
        try {
          await git.readTree(tree);
        } catch {
          throw new AppStoreError(404, 'unknown_version', `${slug}'s repo has no tree ${tree}`);
        }
        candidate = await git.commitTree(tree, this.head(a).commit, `apps-turn ${runId}: the builder's tree`, this.now());
      }
      const read = await readAppTree(git, tree);
      if (!read.ok) return { ok: false, code: 'check_failed', findings: read.findings };
      const base = await this.files(a, this.head(a).tree);
      const outcome = await stagedCheck({ app: slug, spec: read.files.spec, queryText: read.files.queryText, base, level: 'auto', sourceStage: this.sourceStage });
      if (!outcome.ok) return { ok: false, code: outcome.code, findings: outcome.findings };
      const checkedTree = await this.writeTree(git, read.files.spec, read.files.queryText, outcome.lock);
      const commit = await git.commitTree(checkedTree, candidate, `apps-check: lock for turn ${runId}`, this.now());
      const t = a.turn;
      // Anchored under a crew ref so a gc in the builder's seat cannot prune it before it lands (pi r3).
      await git.writeRef(['wicked', 'apps-checked', runId], commit);
      this.transact(slug, () => {
        t.checked = commit;
        t.checkedTree = checkedTree;
        t.checkedSummary = outcome.summary;
      });
      return { ok: true, commit, tree: checkedTree, summary: outcome.summary, files: this.treeFiles(read.files.spec, read.files.queryText, outcome.lock) };
    });
  }

  /**
   * (K5) The files of a tree {@link writeTree} makes, as text: what `wicked-crew apps-check` writes into the
   * turn's worktree so the review is dispatched on exactly the checked tree.
   */
  private treeFiles(spec: AppSpec, queryText: Record<string, string>, lock: AppLock): Array<{ path: string; text: string }> {
    return [
      { path: SPEC_PATH, text: specBytes(spec) },
      { path: LOCK_PATH, text: lockBytes(lock) },
      ...spec.queries.map((q) => ({ path: `${QUERIES_DIR}/${q.id}.${QUERY_EXT[q.kind]}`, text: ownText(queryText, q.id) ?? '' })),
    ];
  }

  /**
   * A turn whose review by a seat distinct from its builder named `commit` lands it (DES §9.1 `reviewed`).
   * Refused unless `commit` is exactly the tree this turn's check offered, the seats differ, and the app is
   * still at the turn's base.
   */
  async landTurn(slug: string, input: { runId: string; commit: string; builder: string; reviewer: string; summary: string; change?: string }): Promise<AppVersion> {
    return this.withApp(slug, async () => this.landTurnLocked(this.app(slug), input));
  }

  private async landTurnLocked(a: StoredApp, input: { runId: string; commit: string; builder: string; reviewer: string; summary: string; change?: string; acceptedBy?: string }): Promise<AppVersion> {
    const slug = a.slug;
    {
      const t = a.turn;
      if (t === null || t.runId !== input.runId) throw new AppStoreError(409, 'not_this_turn', `run ${input.runId} is not ${slug}'s turn in flight`);
      if (t.checked === null || t.checked !== input.commit.toLowerCase()) {
        throw new AppStoreError(409, 'not_checked', `commit ${input.commit} is not the tree this turn's check offered`);
      }
      // A one-seat turn lands ONLY through the person's acceptance, and an acceptance lands ONLY a one-seat turn: neither path
      // can stand in for the other (a reviewed turn needs its distinct reviewer; a solo turn has none to name).
      if ((t.solo === true) !== (input.acceptedBy !== undefined)) {
        throw new AppStoreError(409, 'not_accepted_by_a_person', t.solo === true ? 'a one-seat turn lands only when the person accepts it' : 'only a one-seat turn is accepted by a person; this one needs its distinct review');
      }
      if (input.acceptedBy === undefined && (input.builder.trim() === '' || input.reviewer.trim() === '' || input.builder === input.reviewer)) {
        throw new AppStoreError(409, 'reviewer_not_distinct', 'a turn lands only after a review by a seat distinct from its builder');
      }
      if (input.acceptedBy !== undefined && input.builder.trim() === '') throw new AppStoreError(409, 'builder_unknown', 'the seat that built this turn is not known, so it cannot be recorded');
      await this.guard(a, t.base, 'the turn', { turnRun: t.runId });
      const git = this.git(a);
      const tree = t.checkedTree ?? null;
      if (tree === null) throw new AppStoreError(409, 'not_checked', 'this turn has no checked tree');
      const at = this.now();
      const version = a.versions.length + 1;
      const receipt: AppReceipt = input.acceptedBy !== undefined
        ? { kind: 'accepted', tree, version, at, actor: t.launchedBy, acceptance: { runId: t.runId, builder: input.builder, acceptedBy: input.acceptedBy } }
        : { kind: 'reviewed', tree, version, at, actor: t.launchedBy, review: { runId: t.runId, builder: input.builder, reviewer: input.reviewer } };
      // The version is a commit on the head whose tree is the checked one (the builder's intermediate
      // commits stay on the run's branch).
      const commit = await git.commitTree(tree, this.head(a).commit, `v${version}: ${(input.change ?? input.summary).replace(/\s+/g, ' ').trim()}`, at);
      const check: AppCheckSummary = t.checkedSummary ?? { level: 'data', checked: [] };
      const name = (await this.files(a, tree)).spec.name;
      let landed: AppVersion | null = null;
      this.transact(slug, () => {
        // The version strip's summary is one line (the turn record keeps the builder's lines as written).
        landed = this.record(a, { commit, tree, at, author: { kind: 'seat', id: input.builder }, receipt, summary: (input.change ?? input.summary).replace(/\s+/g, ' ').trim() || 'A turn', check, base: t.base });
        a.turn = null;
        this.pushHistory(a, landed.version);
        // The app is called what its spec calls it (a turn or an edit may rename it).
        if (typeof name === 'string' && name.trim() !== '') a.name = name;
        this.patchTurnRecord(a, t.runId, {
          state: 'landed', endedAt: at, version: landed.version, change: (input.change ?? '').slice(0, 300) || null,
          summary: input.summary.slice(0, 600) || null, builder: input.builder, reviewer: input.acceptedBy !== undefined ? null : input.reviewer, code: null, reason: null,
        });
      });
      await this.mirror(a, commit);
      await git.dropRef(['wicked', 'apps-checked', t.runId]);
      return landed!;
    }
  }

  // ── Creating an app ─────────────────────────────────────────────────────────────────────────────

  /** Whether anything (a file, a directory, a dangling link) holds `name` under the apps root. */
  private pathTaken(name: string): boolean {
    try {
      lstatSync(join(this.appsRoot, name));
      return true;
    } catch {
      return false;
    }
  }

  private async free(slug: string): Promise<boolean> {
    return APP_SLUG_RE.test(slug) && !RESERVED_APP_SLUGS.has(slug) && !this.has(slug) && !this.pathTaken(slug) && !(await this.registry.idTaken(slug));
  }

  /**
   * A free slug like `slug`: `<slug>-2`, `-3`, … while it has fewer than four words, else its last word
   * numbered (`a-b-c-d2`), always a valid slug that is neither an app, a path under the root, nor a
   * registered repo id.
   */
  async suggest(slug: string): Promise<string> {
    const words = slug.split('-');
    /** `slug` with `suffix` added, shortened (longest word first, each kept to one letter at least) to fit 48. */
    const candidate = (suffix: string): string => {
      const w = words.length < 4 ? [...words, suffix] : [...words.slice(0, 3), `${words[3]}${suffix}`];
      const last = w.length - 1;
      const keep = (i: number): number => (i === last ? suffix.length + 1 : 1);
      while (w.join('-').length > 48) {
        let longest = -1;
        for (let i = 0; i < w.length; i++) if (w[i]!.length > keep(i) && (longest < 0 || w[i]!.length > w[longest]!.length)) longest = i;
        if (longest < 0) break;
        w[longest] = longest === last ? `${w[longest]!.slice(0, w[longest]!.length - suffix.length - 1)}${suffix}` : w[longest]!.slice(0, -1);
      }
      return w.join('-');
    };
    for (let i = 2; i < 100; i++) {
      const c = candidate(String(i));
      if (await this.free(c)) return c;
    }
    for (let i = 0; i < 20; i++) {
      const c = candidate(randomBytes(3).toString('hex'));
      if (await this.free(c)) return c;
    }
    throw new AppStoreError(409, 'slug_taken', `${slug} is taken and no free name like it was found`);
  }

  /** The slug rules a new app or a new empty repo meets; throws the refusal. */
  async assertNewSlug(slug: string): Promise<void> {
    if (!APP_SLUG_RE.test(slug)) throw new AppStoreError(400, 'bad_request', 'an app slug is 1-48 of a-z 0-9 in at most four words joined by -, starting with a letter');
    if (RESERVED_APP_SLUGS.has(slug)) throw new AppStoreError(422, 'reserved_slug', `${slug} is reserved`, { suggestion: await this.suggest(`${slug}-app`) });
    if (!(await this.free(slug))) throw new AppStoreError(409, 'slug_taken', `${slug} is taken`, { suggestion: await this.suggest(slug) });
  }

  /** A new empty repo at `<apps root>/<slug>` (the `POST /repos {create: true}` path). */
  async createEmptyRepo(slug: string): Promise<{ root: string; commit: string }> {
    const root = join(this.appsRoot, slug);
    try {
      const { commit } = await AppGit.createEmpty(root);
      return { root, commit };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new AppStoreError(409, 'slug_taken', `${slug} is taken`, { suggestion: await this.suggest(slug) });
      throw err;
    }
  }

  /** `POST /repos {create: true}`: a new empty repo, registered (its id is the slug); no app record. */
  async createRepo(slug: string): Promise<{ root: string; repo: RepoEntry }> {
    return this.withApp(slug, async () => {
      await this.assertNewSlug(slug);
      const { root } = await this.createEmptyRepo(slug);
      try {
        if (await this.registry.idTaken(slug)) throw new AppStoreError(409, 'slug_taken', `${slug} was registered by something else meanwhile`, { suggestion: await this.suggest(slug) });
        return { root, repo: await this.registry.register(slug, root) };
      } catch (err) {
        await rm(root, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
    });
  }

  /**
   * A new app: the empty repo and crew's first version (one empty page) are made first, then the record
   * is written, then the repo is registered: a failure at any step leaves nothing behind that blocks a
   * retry, and a crash after the record leaves an app whose registration {@link reconcile} finishes. The
   * first version holds a `you` receipt only when a human made it (an agent-kind caller may add an app,
   * never accept a tree).
   */
  async create(input: { slug: string; name: string; projectId: string; actor: Actor }): Promise<AppDetail> {
    const { slug } = input;
    return this.withApp(slug, async () => {
      await this.assertNewSlug(slug);
      const { root, commit: empty } = await this.createEmptyRepo(slug);
      const at = this.now();
      const a: StoredApp = { slug, name: input.name, projectId: input.projectId, repoId: '', root, createdAt: at, baseCommit: empty, versions: [], receipts: {}, history: { states: [], pointer: -1 }, turn: null };
      const human = input.actor.kind === 'human';
      try {
        const spec: AppSpec = { schema: 'wicked.apps/v1', name: input.name, pages: [{ id: 'page-1', title: 'Page 1', components: [] }], queries: [], actions: [], linkHosts: [] };
        const git = this.git(a);
        const tree = await this.writeTree(git, spec, {}, EMPTY_LOCK);
        const commit = await git.commitTree(tree, empty, 'v1: a new app', at);
        await git.setMain(commit);
        const receipt: AppReceipt | null = human ? { kind: 'you', tree, version: 1, at, actor: input.actor } : null;
        this.transact(slug, () => {
          this.state.apps[slug] = a;
          this.record(a, { commit, tree, at, author: { kind: 'crew', id: 'wicked-crew' }, receipt, summary: 'A new app', check: { level: 'spec', checked: [] }, base: null });
          if (human) this.pushHistory(a, 1);
        });
      } catch (err) {
        await rm(root, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
      await this.registerApp(slug, { compensate: true });
      return this.detail(slug);
    });
  }

  /**
   * Register an app whose record has no repo id yet. At creation (`compensate`) a refusal removes the app
   * and its repo, so the slug can be tried again; at recovery it never does (the app may already hold
   * accepted versions): the app stays, and the next boot tries again (codex r2). Just before registering,
   * the id is checked again, narrowing the window in which another registration could take it.
   */
  private async registerApp(slug: string, opts: { compensate: boolean }): Promise<void> {
    const a = this.app(slug);
    let repoId: string;
    try {
      const existing = await this.registry.idTaken(slug);
      if (existing && opts.compensate) throw new AppStoreError(409, 'slug_taken', `${slug} was registered by something else meanwhile`, { suggestion: await this.suggest(slug) });
      repoId = (await this.registry.register(slug, a.root)).id;
    } catch (err) {
      if (opts.compensate) {
        this.transact(slug, () => {
          delete this.state.apps[slug];
        });
        await rm(a.root, { recursive: true, force: true }).catch(() => undefined);
      }
      throw err;
    }
    this.transact(slug, () => {
      a.repoId = repoId;
    });
  }

  /** At boot: finish any registration a crash interrupted, and point every app's `main` at its head. */
  async reconcile(): Promise<void> {
    if ((await gitProblem()) !== null) return;
    for (const slug of Object.keys(this.state.apps)) {
      await this.withApp(slug, async () => {
        const a = this.app(slug);
        if (a.repoId === '') await this.registerApp(slug, { compensate: false });
        const head = this.head(a).commit;
        if ((await this.git(a).main()) !== head) await this.mirror(a, head);
      }).catch((err: unknown) => this.log(`[apps] ${slug} could not be reconciled: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  // ── Changes a person makes (human-only routes) ──────────────────────────────────────────────────

  private async writeTree(git: AppGit, spec: AppSpec, queryText: Record<string, string>, lock: AppLock): Promise<string> {
    const queryEntries: Array<{ mode: string; type: 'blob'; sha: string; name: string }> = [];
    for (const q of spec.queries) {
      queryEntries.push({ mode: '100644', type: 'blob', sha: await git.writeBlob(ownText(queryText, q.id) ?? ''), name: `${q.id}.${QUERY_EXT[q.kind]}` });
    }
    const root: Array<{ mode: string; type: 'blob' | 'tree'; sha: string; name: string }> = [
      { mode: '100644', type: 'blob', sha: await git.writeBlob(specBytes(spec)), name: SPEC_PATH },
      { mode: '100644', type: 'blob', sha: await git.writeBlob(lockBytes(lock)), name: LOCK_PATH },
    ];
    if (queryEntries.length > 0) root.push({ mode: '040000', type: 'tree', sha: await git.mktree(queryEntries), name: QUERIES_DIR });
    return git.mktree(root);
  }

  private record(
    a: StoredApp,
    v: { commit: string; tree: string; at: number; author: AppVersion['author']; receipt: AppReceipt | null; summary: string; check: AppCheckSummary; base: number | null },
  ): AppVersion {
    const version: AppVersion = { version: a.versions.length + 1, commit: v.commit, tree: v.tree, base: v.base, at: v.at, author: v.author, receipt: v.receipt, summary: v.summary.slice(0, 200), check: v.check };
    a.versions.push(version);
    if (v.receipt !== null) (a.receipts[v.tree] ??= []).push(v.receipt);
    return version;
  }

  /** A new accepted state: everything after the pointer is dropped (a new edit clears redo). */
  private pushHistory(a: StoredApp, version: number): void {
    a.history.states = [...a.history.states.slice(0, a.history.pointer + 1), version];
    a.history.pointer = a.history.states.length - 1;
  }

  /** Check `candidate` against the head and land it as a new version with `receipt`. */
  private async land(
    a: StoredApp,
    candidate: { spec: AppSpec; queryText: Record<string, string> },
    opts: { level: 'auto' | 'full'; actor: Actor; summary: string; receipt: (version: number, tree: string, at: number) => AppReceipt; history: (version: number) => void },
  ): Promise<AppVersion> {
    const h = this.head(a);
    const base = await this.files(a, h.tree);
    const outcome = await stagedCheck({ app: a.slug, spec: candidate.spec, queryText: candidate.queryText, base, level: opts.level, sourceStage: this.sourceStage });
    if (!outcome.ok) {
      const status = outcome.code === 'source_check_unavailable' ? 409 : 422;
      throw new AppStoreError(status, outcome.code, outcome.findings.map((f) => f.message).slice(0, 5).join('; '), { findings: outcome.findings });
    }
    const git = this.git(a);
    const tree = await this.writeTree(git, candidate.spec, candidate.queryText, outcome.lock);
    const at = this.now();
    const version = a.versions.length + 1;
    const commit = await git.commitTree(tree, h.commit, `v${version}: ${opts.summary}`, at);
    let landed: AppVersion | null = null;
    this.transact(a.slug, () => {
      landed = this.record(a, { commit, tree, at, author: humanAuthor(opts.actor), receipt: opts.receipt(version, tree, at), summary: opts.summary, check: outcome.summary, base: h.version });
      opts.history(version);
      if (candidate.spec.name.trim() !== '') a.name = candidate.spec.name;
    });
    await this.mirror(a, commit);
    return landed!;
  }

  /** `POST /apps/:app/edits`: one `you` version from one edit burst. */
  async edit(slug: string, input: { base: number; ops: AppEditOp[]; summary?: string | undefined; actor: Actor }): Promise<AppVersion> {
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      await this.guard(a, input.base, 'this edit');
      const head = await this.files(a, this.head(a).tree);
      let spec = head.spec;
      const queryText = { ...head.queryText };
      for (const op of input.ops) {
        if (op.op === 'spec') spec = op.spec;
        else queryText[op.query] = op.text;
      }
      // The text of a query the spec no longer declares goes with it.
      const declared = new Set(spec.queries.map((q) => q.id));
      for (const id of Object.keys(queryText)) if (!declared.has(id)) delete queryText[id];
      return this.land(a, { spec, queryText }, {
        level: 'auto',
        actor: input.actor,
        summary: input.summary ?? 'Edited',
        receipt: (version, tree, at) => ({ kind: 'you', tree, version, at, actor: input.actor }),
        history: (version) => this.pushHistory(a, version),
      });
    });
  }

  /** The `restored` receipt for landing the tree of `from` (a version holding `held`), with its provenance. */
  private restoredReceipt(from: number, held: AppReceipt, actor: Actor): (version: number, tree: string, at: number) => AppReceipt {
    const origin = held.kind === 'restored' && held.restoredFrom !== undefined
      ? { originKind: held.restoredFrom.originKind, originVersion: held.restoredFrom.originVersion }
      : { originKind: held.kind as 'you' | 'reviewed' | 'accepted', originVersion: held.version };
    return (version, tree, at) => ({ kind: 'restored', tree, version, at, actor, restoredFrom: { version: from, ...origin } });
  }

  /** `POST /apps/:app/undo` and `/redo`: move the pointer one accepted state, landing that state's tree after the full check. */
  async move(slug: string, direction: 'undo' | 'redo', input: { base: number; actor: Actor }): Promise<AppVersion> {
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      await this.guard(a, input.base, direction === 'undo' ? 'this undo' : 'this redo');
      const { states, pointer } = a.history;
      const to = direction === 'undo' ? pointer - 1 : pointer + 1;
      if (to < 0 || to >= states.length || pointer < 0) {
        throw new AppStoreError(409, direction === 'undo' ? 'nothing_to_undo' : 'nothing_to_redo', direction === 'undo' ? 'there is no earlier accepted version to go back to' : 'there is nothing to redo');
      }
      const target = a.versions[states[to]! - 1]!;
      const held = target.receipt !== null && ACCEPTED.has(target.receipt.kind) ? target.receipt : this.acceptedReceipt(slug, target.tree);
      if (held === null) throw new AppStoreError(409, 'not_accepted', `v${target.version} holds no accepted receipt`);
      const files = await this.files(a, target.tree);
      return this.land(a, { spec: files.spec, queryText: files.queryText }, {
        level: 'full',
        actor: input.actor,
        summary: `${direction === 'undo' ? 'Undo' : 'Redo'} to v${target.version}`,
        receipt: this.restoredReceipt(target.version, held, input.actor),
        history: () => {
          a.history.pointer = to;
        },
      });
    });
  }

  /** `POST /apps/:app/restore`: land an accepted version's tree as a new version (a new accepted state; redo is cleared). */
  async restore(slug: string, input: { base: number; version: number | string; actor: Actor }): Promise<AppVersion> {
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      await this.guard(a, input.base, 'this restore');
      const r = await this.resolve(slug, input.version);
      if (r === null) throw new AppStoreError(404, 'unknown_version', `${slug} has no version ${JSON.stringify(input.version)}`);
      // A known version's OWN accepted receipt carries its provenance; a tree-level one only for a commit
      // that is no accepted version of this app (codex r2: two versions can share a tree).
      const own = r.version !== null ? a.versions[r.version - 1]!.receipt : null;
      const held = own !== null && ACCEPTED.has(own.kind) ? own : this.acceptedReceipt(slug, r.tree);
      if (held === null) {
        throw new AppStoreError(409, 'not_accepted', `${typeof input.version === 'number' ? `v${input.version}` : input.version} is not in ${slug}'s accepted history (no you, reviewed or restored receipt); it cannot be restored`);
      }
      const read = await readAppTree(this.git(a), r.tree);
      if (!read.ok) throw new AppStoreError(422, 'check_failed', read.findings.map((f) => f.message).join('; '), { findings: read.findings });
      const from = r.version ?? held.version;
      return this.land(a, { spec: read.files.spec, queryText: read.files.queryText }, {
        level: 'full',
        actor: input.actor,
        summary: `Restored v${from}`,
        receipt: this.restoredReceipt(from, held, input.actor),
        history: (version) => this.pushHistory(a, version),
      });
    });
  }

  // ── Archive (G16, operator ruling D5: archive with Restore, never a hard delete) ────────────────────

  /**
   * `POST /apps/:app/archive`: hide the app from the lists and close it to every change, under the app's lock (so it
   * waits for an edit, a move or a restore in flight, and none starts meanwhile). A turn in flight refuses it
   * (`409 turn_in_flight`): a turn must never land into an app nobody sees. Archiving an archived app changes nothing.
   * Answers whether it changed.
   */
  async archive(slug: string, input: { actor: Actor }): Promise<boolean> {
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      if (a.archived != null) return false;
      await this.refreshTurn(a, { locked: true });
      // A settlement may have swapped the record for a clone: read it again.
      const cur = this.app(slug);
      if (cur.turn !== null) throw this.turnInFlight(cur, 'archiving it');
      this.transact(slug, () => {
        cur.archived = { at: this.now(), by: input.actor.id };
      });
      return true;
    });
  }

  /** `POST /apps/:app/unarchive`: the app is listed and open to changes again, exactly as it was. Answers whether it changed. */
  async unarchive(slug: string): Promise<boolean> {
    return this.withApp(slug, async () => {
      const a = this.app(slug);
      if (a.archived == null) return false;
      this.transact(slug, () => {
        a.archived = null;
      });
      return true;
    });
  }
}

/**
 * The apps root: `WICKED_CREW_APPS_ROOT`, else `${WICKED_HOME:-~/.wicked}/apps` (crew#1823, the wicked home's one
 * resolver). An app already made keeps the root its record names (`StoredApp.root`), so nothing moves.
 */
/** (crew#1514) Whether an app's files use source `name`: a query, an action, a lock pin or a recall text naming it. */
export function filesUseSource(files: AppFiles, name: string): boolean {
  if (files.spec.queries.some((q) => q.source === name) || files.spec.actions.some((a) => a.source === name)) return true;
  if (Object.hasOwn(files.lock.sources, name)) return true;
  return files.spec.queries.some((q) => {
    if (q.kind !== 'recall') return false;
    const text = Object.hasOwn(files.queryText, q.id) ? files.queryText[q.id] : undefined;
    if (text === undefined) return false;
    const r = parseRecallQueryText(text);
    return r.ok && r.value.source === name;
  });
}

export function defaultAppsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return wickedHomeDir('WICKED_CREW_APPS_ROOT', 'apps', env);
}
