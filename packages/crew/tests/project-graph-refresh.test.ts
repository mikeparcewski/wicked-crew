/**
 * The REFRESH path — the half of the project graph that was proved in throwaway scripts and left
 * unpinned by the suite.
 *
 * # Why this file exists
 *
 * project-graph-route.test.ts stops one step short of `wicked-estate` on purpose: every case it
 * covers is decided before a binary would run. That left the build itself — the `--repo` label on
 * every invocation, the capability probe, the post-index evidence check, the incremental skip rule,
 * the label-uniqueness pre-flight, the stale-repo bookkeeping — with no test at all. An adversarial
 * mutation pass confirmed it: dropping `--repo` from the index command, indexing only the FIRST
 * member and stopping, skipping every repo that has any prior manifest row, and making the
 * capability probe return `true` for every binary ALL passed the suite unchanged. Those are the
 * four mutations that reproduce wicked-estate#117's silent data loss exactly.
 *
 * # Why a stub binary rather than the real estate
 *
 * `WICKED_ESTATE_BIN` is the seam the module already publishes, and the properties under test are
 * properties of the CALL crew makes and of what it does with the answer — which repos it indexes,
 * under which labels, in which order, and what it refuses. A stub can also be a wicked-estate that
 * ACCEPTS `--repo` AND IGNORES IT (0.14.4's actual behaviour), which is the failure the probe and
 * the evidence check exist for and which no installed binary can be made to reproduce on demand.
 *
 * POSIX-only: the stub is a `#!/usr/bin/env node` script and `execFile` cannot run a `.cmd` shim
 * without a shell. Skipped rather than silently vacuous on Windows.
 */
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { registerProjectRoutes } from '../src/projects/routes.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import { ProjectSettingsStore } from '../src/projects/settings.js';
import { projectGraphRoot, repoLabel } from '../src/projects/graph-paths.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { Project, ProjectGraphRefreshState, ProjectMember, RepoEntry } from '../src/core/types.js';
import { armDeadline, projectGraphRefreshState, resetProjectGraphRefreshStates, resolveProjectGraphBinding } from '../src/projects/graph.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';

// Every refresh here spawns the stub estate (a node process) several times per member. On a loaded host or CI runner
// a three-refresh case passed the 30 s default, and its refresh, still running, was joined by the NEXT test's first
// refresh, which then read "skipped-head-unchanged" (coord, crew#1597). So this file's tests get room, and afterEach
// waits for a refresh a test left running before the next test starts.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
import { removeScratch } from './setup/scratch.js';

/** The harness-armed state home, restored after each test that moves it (never left unset, crew#986). */
const armedStateHome = crewStateHome();

const POSIX = process.platform !== 'win32';
const PROJECT_ID = 'proj_refresh';

/**
 * The real-binary closure lane (see the CLOSURE test at the bottom of the refresh suite).
 * `CLOSURE_ESTATE_BIN` = an integrated wicked-estate (scheme-2 ids); `CLOSURE_ESTATE_BIN_OLD` = a
 * pre-scheme-2 release, needed because only an old binary can seed an old-scheme database. Read at
 * module load like every other gate in this suite; unset (the normal case, CI included) the
 * closure test skips.
 */
const CLOSURE_BIN = process.env['CLOSURE_ESTATE_BIN'] ?? '';
const CLOSURE_BIN_OLD = process.env['CLOSURE_ESTATE_BIN_OLD'] ?? '';
const CLOSURE_READY = CLOSURE_BIN !== '' && CLOSURE_BIN_OLD !== '';

/**
 * A wicked-estate stand-in.
 *
 * Records every `index` invocation verbatim so a test can assert the exact argv crew built, and
 * enforces the one refusal that matters here — `repo_scope.rs::guard`'s "label already bound to
 * another repo", the one a moved checkout trips.
 *
 * Two env switches reproduce the two broken binaries this surface has to survive:
 *   STUB_NO_REPO_FLAG=1  — a pre-#117 usage banner (no `--repo`), what the probe must catch.
 *   STUB_DROPS_REPO=1    — 0.14.4 exactly: takes `--repo`, ignores it, exits 0. Nothing but the
 *                          post-index read of `stats` can tell this one from a working build.
 * And one reproduces a binary that has something to SAY:
 *   STUB_INDEX_STDERR=…  — written to stderr by every `index` (exit 0), the shape of estate's
 *                          id_scheme migration notice. crew used to discard it entirely.
 * And the X1 linker (wicked-estate >= 0.34.0):
 *   STUB_LINK=1          — `--help` advertises `link --project`; `link` records its argv to
 *                          `<db>.links` and answers a report; `blast-radius` adds a crossing.
 *   STUB_LINK_FAIL=1     — `link` exits 1.
 */
const STUB = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (name) => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };

if (argv.includes('--help') || cmd === undefined) {
  const repoLine = process.env.STUB_NO_REPO_FLAG === '1' ? '' : ' [--repo <name>]';
  process.stdout.write('stub-estate 9.9.9 — usage:\\n');
  process.stdout.write('  wicked-estate index <path>         [--db <file|:memory:>]' + repoLine + ' [--force]\\n');
  if (process.env.STUB_LINK === '1') {
    process.stdout.write('  wicked-estate link --project <id> [--labels a,b] [--json] [--status] [--db <file>]\\n');
  }
  process.exit(0);
}

if (cmd === 'link') {
  const db0 = opt('--db');
  fs.appendFileSync(db0 + '.links', JSON.stringify(argv) + '\\n');
  fs.appendFileSync(db0 + '.events', 'link ' + (opt('--labels') || '') + '\\n');
  if (process.env.STUB_LINK_FAIL === '1') {
    process.stderr.write('Error: WRITER-BUSY: another estate writer holds the db\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    project: opt('--project'), generation: 3, replayed: false, links: 2,
    links_by_identity: { 'registry-source': 2 }, boundaries_by_reason: { 'dep:undeclared': 1 },
    possible: [], incomplete: [], members: (opt('--labels') || '').split(','), fingerprint: 'f',
  }));
  process.exit(0);
}

const db = opt('--db');
const state = () => { try { return JSON.parse(fs.readFileSync(db, 'utf8')); } catch { return { repos: {} }; } };
const save = (s) => fs.writeFileSync(db, JSON.stringify(s, null, 2));

if (cmd === 'index') {
  const root = argv[1];
  const label = process.env.STUB_DROPS_REPO === '1' ? undefined : opt('--repo');
  fs.appendFileSync(db + '.calls', JSON.stringify(argv) + '\\n');
  fs.appendFileSync(db + '.events', 'index ' + (opt('--repo') || '') + '\\n');
  // An indexer that handles SIGTERM and exits 1 (a wrapper): the timeout still reads as a timeout (codex r1, #1481).
  if (process.env.STUB_TRAP_TERM !== undefined) {
    process.on('SIGTERM', () => process.exit(Number(process.env.STUB_TRAP_TERM)));
    setInterval(() => undefined, 1000);
    return;
  }
  // The loud-notice seam: estate's id_scheme migration gate speaks on stderr and exits 0.
  if (process.env.STUB_INDEX_STDERR) process.stderr.write(process.env.STUB_INDEX_STDERR + '\\n');
  // A real index takes seconds; a stub returns in a millisecond. STUB_INDEX_DELAY_MS widens the
  // window a second caller has to arrive in, so the coalescing test is testing coalescing rather
  // than the luck of an event-loop ordering.
  const delay = Number(process.env.STUB_INDEX_DELAY_MS || 0);
  if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  const s = state();
  // guard #4: a label is bound to the root it was first indexed from.
  if (label !== undefined && s.repos[label] !== undefined && s.repos[label].root !== root) {
    process.stderr.write("Error: invalid argument: REPO COLLISION: label '" + label +
      "' is already bound to " + s.repos[label].root + " in this graph\\n");
    process.exit(1);
  }
  // An UNLABELLED index is 0.14.4's: paths are not namespaced, so it overwrites whatever was in
  // the database and leaves no labelled-repo registry behind at all. Verified against the real
  // 0.14.4 — two labelled repos in, then \`stats\` prints an empty \`repo:\` block and the first
  // repo's symbols resolve to nothing.
  if (label === undefined) s.repos = {};
  const key = label === undefined ? '__unlabelled__' : label;
  let names = [];
  try {
    names = String(fs.readFileSync(path.join(root, 'src', 'index.ts'), 'utf8'))
      .split(/\\r?\\n/)
      .map((l) => (l.match(/function ([A-Za-z0-9_]+)/) || [])[1])
      .filter(Boolean);
  } catch { names = []; }
  s.repos[key] = { root, names };
  save(s);
  process.stdout.write('indexed ' + root + '\\n');
  process.exit(0);
}

if (cmd === 'stats') {
  if (process.env.STUB_JOURNAL_FAIL && argv.includes('--journal')) {
    process.stderr.write('could not leave the graph in DELETE journal mode: database is locked\\n');
    process.exit(1);
  }
  const s = state();
  const labels = Object.keys(s.repos).filter((l) => l !== '__unlabelled__');
  process.stdout.write('nodes=1 edges=0 files=1\\n');
  if (labels.length > 0) {
    process.stdout.write('repos (' + labels.length + '):\\n');
    for (const l of labels.sort()) process.stdout.write('  ' + l + '  files=1  root=' + s.repos[l].root + '\\n');
  }
  process.exit(0);
}

if (cmd === 'resolve' || cmd === 'blast-radius') {
  const want = argv[1];
  const s = state();
  const hits = [];
  for (const [label, rec] of Object.entries(s.repos)) {
    if (!rec.names.includes(want)) continue;
    const prefix = label === '__unlabelled__' ? '' : label + '/';
    hits.push({ id: 'sym ' + prefix + want, name: want, kind: 'Function', file: prefix + 'src/index.ts', line: 1 });
  }
  const linked = process.env.STUB_LINK === '1' && hits.length > 0;
  if (linked) hits[0].via_crossing = 'x0000000000000001';
  const from = process.env.STUB_CROSS_FROM || 'beta';
  const crossings = linked
    ? [{ id: 'x0000000000000001', depth: 1, from: { repo: from, symbol: 'file . ' + from + '/src/index.ts:' },
         to: { repo: 'alpha', symbol: 'file . alpha/src/index.ts:' }, hops: [{ kind: 'imports', resolved_by: 'wicked-link' }],
         evidence: { identity: 'registry-source', ranks: ['package-manifest'] } }]
    : [];
  const stale = process.env.STUB_LINK_STALE === '1';
  process.stdout.write(
    cmd === 'resolve'
      ? JSON.stringify(hits)
      : JSON.stringify({ target: want, dependents: hits, unresolved: 0, crossings, crossings_total: crossings.length,
          link: [{ project: 'proj_refresh', generation: 3, stale, stale_labels: stale ? ['beta'] : [], coverage: [] }] }),
  );
  process.exit(0);
}
process.stderr.write('stub-estate: unexpected ' + argv.join(' ') + '\\n');
process.exit(2);
`;

interface Fixture {
  app: FastifyInstance;
  work: string;
  graphRoot: string;
  dbPath: string;
  repos: Map<string, RepoEntry>;
  members: string[];
  /** Everything the route deps' `log` received — where index stderr must land. */
  logs: string[];
  /** What the engine's `indexBudget` answers for every member (wicked-crew#1481). */
  budgetMs: number;
  /** The trees `indexBudget` was asked about, in order. */
  budgetAsked: string[];
  adapter?: CoreAdapter;
}
let fx: Fixture;

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** A real git repo whose `src/index.ts` exports a symbol unique to it plus one every repo shares. */
function makeRepo(name: string): string {
  const root = join(fx.work, 'repos', name);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(
    join(root, 'src', 'index.ts'),
    `export function sharedName(): string { return '${name}'; }\nexport function only_${name}(): number { return 1; }\n`,
  );
  git(['init', '-q', '-b', 'main'], root);
  git(['config', 'user.email', 'test@example.invalid'], root);
  git(['config', 'user.name', 'test'], root);
  git(['add', '-A'], root);
  git(['commit', '-qm', 'init'], root);
  return root;
}

function register(id: string, root: string): void {
  fx.repos.set(id, {
    id,
    name: id,
    root_path: root,
    default_branch: 'main',
    registered_at: 0,
    code_graph_db: join(root, '.codegraph', 'estate.db'),
  });
}

function attach(...ids: string[]): void {
  fx.members = ids;
}

function member(ref: string): ProjectMember {
  return {
    id: `${PROJECT_ID}:crew.repo:${ref}`,
    project_id: PROJECT_ID,
    member_kind: 'crew.repo',
    member_ref: ref,
    meta: null,
    attached_at: 0,
    attached_by: 'api',
  };
}

/** Every `index` argv the stub was handed, in order. */
function indexCalls(): string[][] {
  if (!existsSync(`${fx.dbPath}.calls`)) return [];
  return readFileSync(`${fx.dbPath}.calls`, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as string[]);
}

/**
 * Poll until the stub has recorded `n` index invocations. The stub appends the argv line BEFORE
 * its STUB_INDEX_DELAY_MS sleep, so this resolves while the observed build is still in-flight
 * inside its child — which is what makes the force-aware coalescing tests deterministic about
 * WHICH refresh was running when the second request arrived, instead of racing two injects.
 *
 * The bound is a ceiling on that condition, not a pacing: the refresh spawns the estate `--help`
 * probe and git before the index child starts, and under host load that alone took more than the
 * old 5 s (crew#1173: "stub never reached 1 index calls" at load ~90). 20 s stays inside the 30 s
 * test timeout (60 s for the cases that wait twice), so a stub that never starts fails here, by name.
 */
async function waitForIndexCalls(n: number, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (indexCalls().length < n) {
    if (Date.now() - start > timeoutMs) throw new Error(`stub never reached ${n} index calls`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Hit {
  repoId: string;
  repo: string;
  file: string;
  name: string;
  kind: string;
  line: number;
}
interface StatusBody {
  state: string;
  detail: string;
  dbPath: string | null;
  missingRepos: string[];
  staleRepos: string[];
  repos: Array<{ repoId: string; label: string; indexed: boolean; reason?: string }>;
  linkage: string;
  note: string;
  refresh?: ProjectGraphRefreshState;
}
interface RefreshRepoRow {
  repoId: string;
  label: string;
  action: 'indexed' | 'skipped-head-unchanged' | 'failed';
  stderrTail?: string;
  error?: string;
  timedOut?: true;
  budget?: { budgetMs: number; trackedFiles: number | null };
}
interface RefreshBody {
  status: StatusBody;
  indexed: string[];
  skipped: string[];
  failed: Array<{ repoId: string; label: string; error: string }>;
  repos?: RefreshRepoRow[];
  error?: string;
}
interface QueryBase {
  byRepo: Array<{ repoId: string; repo: string; count: number }>;
  reposSearched: string[];
  missingRepos: string[];
  linkage: string;
  note: string;
}
interface SearchBody extends QueryBase {
  matches: Hit[];
}
interface BlastBody extends QueryBase {
  dependents: Hit[];
  unresolved: number;
}

async function refresh(body?: { force?: boolean }): Promise<{ code: number; body: RefreshBody }> {
  const res = await fx.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${PROJECT_ID}/graph/refresh`,
    // No payload at all when the caller sent none — the route must keep accepting the
    // body-less POST every pre-force client sends.
    ...(body === undefined ? {} : { payload: body }),
  });
  return { code: res.statusCode, body: res.json() as RefreshBody };
}

async function get<T>(path: string): Promise<{ code: number; body: T }> {
  const res = await fx.app.inject({ method: 'GET', url: `/api/v1/projects/${PROJECT_ID}${path}` });
  return { code: res.statusCode, body: res.json() as T };
}

const status = async (): Promise<StatusBody> =>
  (await get<{ status: StatusBody }>('/graph')).body.status;

beforeEach(() => {
  const work = mkdtempSync(join(tmpdir(), 'crew-graph-refresh-'));
  setCrewStateHome(work); // the graphs follow the state home (crew#2013)
  const graphRoot = projectGraphRoot();
  const exe = join(work, 'stub-estate');
  writeFileSync(exe, STUB);
  chmodSync(exe, 0o755);
  process.env['WICKED_ESTATE_BIN'] = exe;
  delete process.env['STUB_NO_REPO_FLAG'];
  delete process.env['STUB_DROPS_REPO'];
  delete process.env['STUB_INDEX_DELAY_MS'];
  delete process.env['STUB_INDEX_STDERR'];
  delete process.env['STUB_JOURNAL_FAIL'];
  delete process.env['STUB_LINK'];
  delete process.env['STUB_LINK_FAIL'];
  delete process.env['STUB_CROSS_FROM'];
  delete process.env['STUB_LINK_STALE'];

  fx = {
    app: undefined as unknown as FastifyInstance,
    work,
    graphRoot,
    dbPath: join(graphRoot, PROJECT_ID, 'code-graph.db'),
    repos: new Map(),
    members: [],
    logs: [],
    budgetMs: 600_000,
    budgetAsked: [],
  };
  resetProjectGraphRefreshStates();

  const adapter = {
    projectGet: vi.fn(async (id: string) => ({ id, name: id, status: 'active' }) as unknown as Project),
    projectMembers: vi.fn(async () => fx.members.map(member)),
    listRepos: vi.fn(async () => [...fx.repos.values()]),
    projectList: vi.fn(async () => []),
    sessions: vi.fn(async () => []),
    chatList: vi.fn(async () => []),
    indexBudget: vi.fn(async (tree: string) => {
      fx.budgetAsked.push(tree);
      return { budgetMs: fx.budgetMs, trackedFiles: 3, counted: 'git' as const };
    }),
  } as unknown as CoreAdapter;
  fx.adapter = adapter;

  fx.app = Fastify({ logger: false });
  registerProjectRoutes(fx.app, adapter, {
    bus: null,
    index: new MembershipIndex(),
    log: (msg) => fx.logs.push(msg),
    settings: new ProjectSettingsStore(join(work, 'settings.json')),
  });
});

afterEach(async () => {
  for (const start = Date.now(); projectGraphRefreshState(PROJECT_ID)?.state === 'refreshing' && Date.now() - start < 90_000; ) {
    await new Promise((r) => setTimeout(r, 100));
  }
  await fx.app?.close();
  setCrewStateHome(armedStateHome);
  delete process.env['WICKED_ESTATE_BIN'];
  delete process.env['STUB_NO_REPO_FLAG'];
  delete process.env['STUB_DROPS_REPO'];
  delete process.env['STUB_INDEX_DELAY_MS'];
  delete process.env['STUB_INDEX_STDERR'];
  delete process.env['STUB_JOURNAL_FAIL'];
  delete process.env['STUB_LINK'];
  delete process.env['STUB_LINK_FAIL'];
  delete process.env['STUB_CROSS_FROM'];
  delete process.env['STUB_LINK_STALE'];
  removeScratch(fx.work);
});

describe.skipIf(!POSIX)('POST /projects/:id/graph/refresh — the build itself', () => {
  it('indexes EVERY member repo, each under its own --repo label', async () => {
    for (const n of ['alpha', 'beta', 'gamma']) register(n, makeRepo(n));
    attach('alpha', 'beta', 'gamma');

    const res = await refresh();
    expect(res.code).toBe(200);
    expect([...res.body['indexed']].sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(res.body['failed']).toEqual([]);

    // Not "three calls happened" — the exact flag that makes co-location possible, on each of them.
    // Dropping `--repo` is wicked-estate#117's silent loss: three repos in, a graph holding one.
    const calls = indexCalls();
    expect(calls).toHaveLength(3);
    for (const label of ['alpha', 'beta', 'gamma']) {
      const call = calls.find((c) => c[1] === fx.repos.get(label)!.root_path);
      expect(call, `no index call for ${label}`).toBeDefined();
      expect(call).toContain('--repo');
      expect(call![call!.indexOf('--repo') + 1]).toBe(label);
      expect(call![call!.indexOf('--db') + 1]).toBe(fx.dbPath);
    }
    expect(res.body['status']['state']).toBe('ready');
    // Customer copy (crew#1036): studio shows `detail` as is, so it never names the raw project id.
    expect(res.body['status']['detail']).toMatch(/^This project's code graph holds 3 co-located repos/);
    expect(res.body['status']['detail']).not.toContain(PROJECT_ID);
  });

  it('a symbol every repo shares comes back once per repo, each attributed', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    await refresh();

    const found = await get<SearchBody>('/graph/search?name=sharedName');
    expect(found.code).toBe(200);
    expect(found.body['matches'].map((m) => [m.repo, m.repoId, m.file])).toEqual([
      ['alpha', 'alpha', 'src/index.ts'],
      ['beta', 'beta', 'src/index.ts'],
    ]);
    expect(found.body['byRepo']).toEqual([
      { repoId: 'alpha', repo: 'alpha', count: 1 },
      { repoId: 'beta', repo: 'beta', count: 1 },
    ]);
  });

  it('a symbol unique to one repo is attributed to THAT repo only', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    await refresh();
    const found = await get<SearchBody>('/graph/search?name=only_beta');
    expect(found.body['matches'].map((m) => m.repo)).toEqual(['beta']);
  });

  it('REFUSES to index anything through an estate whose usage banner has no --repo', async () => {
    process.env['STUB_NO_REPO_FLAG'] = '1';
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');

    const res = await refresh();
    expect(res.code).toBe(400);
    expect(res.body['error']).toMatch(/does not support 'index --repo/);
    // The point of probing BEFORE the first index: nothing was written, so there is no half-built
    // graph holding one repo of three to mistake for a whole one.
    expect(indexCalls()).toEqual([]);
    expect(existsSync(fx.dbPath)).toBe(false);
  });

  it('REFUSES an estate that accepts --repo and ignores it — the help text is a claim, stats is the evidence', async () => {
    // 0.14.4 exactly. The banner advertises the flag; the database never records a label.
    process.env['STUB_DROPS_REPO'] = '1';
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');

    const res = await refresh();
    expect(res.code).toBe(400);
    expect(res.body['error']).toMatch(/records no repo labelled/);
    // It stops at the FIRST repo's evidence rather than letting repo 2 overwrite repo 1. Collecting
    // this in `failed` and carrying on — which is what it used to do — runs a full index per member
    // against a binary that cannot keep them apart, each clobbering the last, while every entry's
    // message says "Refusing to continue". One index call, and only one.
    expect(indexCalls()).toHaveLength(1);
    expect((await status())['state']).not.toBe('ready');
  });

  it('re-indexes only what changed — clean and unmoved and at the same commit is skipped', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    await refresh();
    expect(indexCalls()).toHaveLength(2);

    const second = await refresh();
    expect(second.body['indexed']).toEqual([]);
    expect([...second.body['skipped']].sort()).toEqual(['alpha', 'beta']);
    expect(indexCalls()).toHaveLength(2); // no new invocation at all

    // A new commit in beta is positive evidence of change: beta re-indexes, alpha still does not.
    writeFileSync(join(fx.repos.get('beta')!.root_path, 'src', 'added.ts'), 'export const x = 1;\n');
    git(['add', '-A'], fx.repos.get('beta')!.root_path);
    git(['commit', '-qm', 'more'], fx.repos.get('beta')!.root_path);
    const third = await refresh();
    expect(third.body['indexed']).toEqual(['beta']);
    expect(third.body['skipped']).toEqual(['alpha']);
  });

  it('a DIRTY checkout is re-indexed — a working tree cannot be identified by its HEAD', async () => {
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    await refresh();
    writeFileSync(join(fx.repos.get('alpha')!.root_path, 'src', 'dirty.ts'), 'export const y = 2;\n');
    const res = await refresh();
    expect(res.body['indexed']).toEqual(['alpha']);
    expect(res.body['skipped']).toEqual([]);
  });

  it('a DELETED database re-indexes everything — a surviving manifest must never fake a fresh graph', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    await refresh();
    rmSync(fx.dbPath);
    rmSync(`${fx.dbPath}.calls`);
    // The manifest still describes both repos. Trusting it here would skip both, leave the graph
    // empty, and make the project answer "nothing found" for ever.
    const res = await refresh();
    expect([...res.body['indexed']].sort()).toEqual(['alpha', 'beta']);
    expect(res.body['skipped']).toEqual([]);
    expect(indexCalls()).toHaveLength(2);
  });

  it('REFUSES before indexing when two members would share one estate label', async () => {
    // `acme/widgets` is not a legal estate label and is minted to this sanitized+digested form,
    // which another repo happens to carry as its literal registry id. One label, two repos: the
    // second would overwrite the first under a name that looks right in every result.
    const minted = repoLabel('acme/widgets');
    register('acme/widgets', makeRepo('slashy'));
    register(minted, makeRepo('collider'));
    attach('acme/widgets', minted);

    const res = await refresh();
    expect(res.code).toBe(400);
    expect(res.body['error']).toMatch(/both map to the estate label/);
    expect(indexCalls()).toEqual([]);
  });

  it('indexes an illegal repo id under a minted label and maps hits back to the ORIGINAL id', async () => {
    register('acme/widgets', makeRepo('slashy'));
    attach('acme/widgets');
    const res = await refresh();
    expect(res.body['indexed']).toEqual([repoLabel('acme/widgets')]);
    const found = await get<SearchBody>('/graph/search?name=only_slashy');
    expect(found.body['matches']).toHaveLength(1);
    expect(found.body['matches'][0]!['repoId']).toBe('acme/widgets');
    expect(found.body['matches'][0]!['repo']).toBe(repoLabel('acme/widgets'));
  });

  it('crew#1476: refresh rebuilds without detached labels and re-indexes every remaining member', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    await refresh();
    for (const suffix of ['-wal', '-shm', '-journal']) writeFileSync(`${fx.dbPath}${suffix}`, 'old');
    attach('alpha');
    const res = await refresh();
    expect(res.body).toMatchObject({ pruned: ['beta'], indexed: ['alpha'], skipped: [] });
    expect(indexCalls().filter((argv) => argv[argv.indexOf('--repo') + 1] === 'alpha')).toHaveLength(2);
    expect((await status()).staleRepos).toEqual([]);
    expect(Object.keys((JSON.parse(readFileSync(fx.dbPath, 'utf8')) as { repos: object }).repos)).toEqual(['alpha']);
    for (const suffix of ['-wal', '-shm', '-journal']) expect(existsSync(`${fx.dbPath}${suffix}`)).toBe(false);
    expect(fx.logs.some((line) => line.includes('beta') && line.includes('rebuild'))).toBe(true);
    attach();
    const empty = await refresh();
    expect(empty.body).toMatchObject({ pruned: ['alpha'], status: { staleRepos: [] } });
    expect(existsSync(fx.dbPath)).toBe(false);
  });

  it('crew#1476: a pruning rebuild is not ready while remaining members are still re-indexing', async () => {
    for (const n of ['alpha', 'beta', 'gamma']) register(n, makeRepo(n));
    attach('alpha', 'beta', 'gamma');
    await refresh();
    expect(indexCalls()).toHaveLength(3);
    attach('alpha', 'gamma');
    process.env['STUB_INDEX_DELAY_MS'] = '250';
    const rebuild = refresh();
    await waitForIndexCalls(5); // alpha has rebuilt the db; gamma's index child is still asleep
    const mid = await status();
    expect(mid.state).not.toBe('ready');
    expect(mid.repos.find((r) => r.label === 'gamma')?.indexed).toBe(false);
    const done = await rebuild;
    expect(done.body).toMatchObject({ pruned: ['beta'], indexed: ['alpha', 'gamma'] });
    expect((await status()).state).toBe('ready');
  });

  it('names a detached member as stale and stops answering about it', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    await refresh();

    attach('alpha'); // beta detached; estate has no per-label delete, so its rows remain
    const status = await get<{ status: StatusBody }>('/graph');
    expect(status.body['status']['staleRepos']).toEqual(['beta']);
    const found = await get<SearchBody>('/graph/search?name=sharedName');
    expect(found.body['matches'].map((m) => m.repo)).toEqual(['alpha']);
    expect(found.body['reposSearched']).toEqual(['alpha']);
  });
});

/**
 * REGRESSION — a repo that moved on disk.
 *
 * wicked-estate binds a label to the root it first saw and refuses to rebind it, so the refresh of
 * a moved checkout FAILS. Before this was fixed the manifest's prior row survived that failure and
 * `buildStatus` read it as proof the repo was indexed: `GET /graph` answered `state: "ready"`,
 * `missingRepos: []`, `repos[i].indexed: true` with the CURRENT root printed beside a commit that
 * was only ever read from the OLD one — while `/graph/search` kept serving the old checkout's
 * symbols. Every subsequent refresh failed identically, so it never healed and never said so.
 */
describe.skipIf(!POSIX)('a member repo re-registered at a new path', () => {
  it('is reported NOT indexed, is excluded from answers, and names both roots', async () => {
    for (const n of ['alpha', 'gamma']) register(n, makeRepo(n));
    attach('alpha', 'gamma');
    await refresh();
    expect((await get<{ status: StatusBody }>('/graph')).body['status']['state']).toBe('ready');

    const from = fx.repos.get('gamma')!.root_path;
    const to = join(fx.work, 'repos', 'gamma-moved');
    renameSync(from, to);
    register('gamma', to);

    const res = await refresh();
    expect(res.body['failed']).toHaveLength(1);
    expect(res.body['failed'][0]!['error']).toMatch(/REPO COLLISION/);

    const status = (await get<{ status: StatusBody }>('/graph')).body['status'];
    expect(status['missingRepos']).toEqual(['gamma']);
    expect(status['state']).toBe('ready-single-repo');
    expect(status['detail']).toMatch(/^This project's code graph holds exactly one repo \(alpha\), with 1 member repo\(s\) missing from it/);
    expect(status['detail']).not.toContain(PROJECT_ID);
    const row = status['repos'].find((r) => r.repoId === 'gamma');
    expect(row!['indexed']).toBe(false);
    expect(row!['reason']).toContain(from);
    expect(row!['reason']).toContain(to);
    // The stale rows are excluded rather than served as if they described the current checkout.
    const found = await get<SearchBody>('/graph/search?name=only_gamma');
    expect(found.body['matches']).toEqual([]);
    expect(found.body['reposSearched']).toEqual(['alpha']);
    expect(found.body['missingRepos']).toEqual(['gamma']);
  });
});

/**
 * REGRESSION — the evidence check must re-run on EVERY refresh, not once per database.
 *
 * The check used to be seeded `verifiedLabelling = dbExisted && priorByLabel.size > 0`, which made
 * it a one-time initiation: once any run had written labels, no later run looked at the database
 * again. But the thing it guards is a property of the BINARY, not of the graph. Swap in one that
 * advertises `--repo` and drops it — a downgrade, a vendored build, a re-pointed
 * `WICKED_ESTATE_BIN` — and it clears the help-text probe, indexes over the labelled rows, and the
 * refresh answers 200 / `indexed: [...]` / `failed: []` while `GET /graph` still reads `ready`,
 * `missingRepos: []`, and every query returns `[]` at 200. Reproduced end to end against the real
 * wicked-estate 0.14.4 wearing a newer usage banner.
 */
describe.skipIf(!POSIX)('an estate downgraded AFTER the graph was built', () => {
  it('is caught on the next refresh, and the graph stops claiming to be ready', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    await refresh();
    expect((await status())['state']).toBe('ready');
    expect((await get<SearchBody>('/graph/search?name=only_alpha')).body['matches']).toHaveLength(1);

    // The binary changes under a graph that is already good, and one repo changes so it is not
    // skipped. Nothing about the DATABASE says anything is wrong — only the next `stats` does.
    process.env['STUB_DROPS_REPO'] = '1';
    writeFileSync(join(fx.repos.get('beta')!.root_path, 'src', 'more.ts'), 'export const q = 1;\n');

    const res = await refresh();
    expect(res.code).toBe(400);
    expect(res.body['error']).toMatch(/records no repo labelled/);

    // Loud on the READ path too. The offending index already overwrote the labelled rows, so a
    // manifest that still describes them would answer `ready` about a graph holding nothing this
    // surface can attribute — 200 with `matches: []`, which reads as "not in this project".
    const after = await status();
    expect(after['state']).toBe('not-indexed');
    expect([...after['missingRepos']].sort()).toEqual(['alpha', 'beta']);
    const q = await get<SearchBody>('/graph/search?name=only_alpha');
    expect(q.code).toBe(404);
  });
});

/**
 * CONCURRENCY — the one property a mutation pass found completely uncovered.
 *
 * Two `wicked-estate index` processes writing one SQLite file is a writer race, and nothing in the
 * refresh path serializes at the filesystem: the guard is the in-flight map alone. Deleting that
 * map passed the whole suite, which meant the only thing standing between a double-clicked Refresh
 * and two concurrent writers was a comment.
 *
 * The assertion is INVOCATION COUNT, not response equality. Two uncoalesced refreshes of a
 * deterministic build produce identical bodies too — comparing them proves nothing about whether
 * the work ran once.
 */
describe.skipIf(!POSIX)('two refreshes at once', () => {
  it('COALESCE onto one build — never two estate writers on one database', async () => {
    process.env['STUB_INDEX_DELAY_MS'] = '250';
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');

    const [a, b] = await Promise.all([refresh(), refresh()]);
    expect(a.code).toBe(200);
    expect(b.code).toBe(200);
    // Two repos, TWO index calls total. Four means both refreshes ran the build.
    expect(indexCalls()).toHaveLength(2);
    // And the second caller is served the first's answer rather than a fabricated one.
    expect(b.body).toEqual(a.body);
    expect([...a.body['indexed']].sort()).toEqual(['alpha', 'beta']);
  });

  it('releases the slot when the build finishes, so a later refresh really runs', async () => {
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    await Promise.all([refresh(), refresh()]);
    expect(indexCalls()).toHaveLength(1);

    // A stuck in-flight entry would make every subsequent refresh return the old result for ever.
    writeFileSync(join(fx.repos.get('alpha')!.root_path, 'src', 'later.ts'), 'export const z = 3;\n');
    const after = await refresh();
    expect(after.body['indexed']).toEqual(['alpha']);
    expect(indexCalls()).toHaveLength(2);
  });

  it('releases the slot after a FAILED build too', async () => {
    process.env['STUB_NO_REPO_FLAG'] = '1';
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    expect((await refresh()).code).toBe(400);

    delete process.env['STUB_NO_REPO_FLAG'];
    const ok = await refresh();
    expect(ok.code).toBe(200);
    expect(ok.body['indexed']).toEqual(['alpha']);
  });
});

/**
 * FORCE-AWARE COALESCING — what "one refresh at a time" means when the callers disagree.
 *
 * Plain-plain coalescing is pinned above; these pin the force-aware half of the in-flight map.
 * The requests are not interchangeable: a forced caller served a plain refresh's result has been
 * SILENTLY un-forced — the migration it asked for never ran, and its 200 body says nothing about
 * it. So a forced request queues behind an in-flight plain build and runs its own, while a plain
 * request is served by ANY in-flight refresh (a forced build does strictly more work), and a
 * forced request is served by an in-flight FORCED one.
 *
 * Ordering is pinned by `waitForIndexCalls`, not by Promise.all luck: the first build is proven
 * in-flight (its child is sleeping inside STUB_INDEX_DELAY_MS) before the second request fires.
 */
// Up to two `waitForIndexCalls` ceilings (20 s each) in one case: the budget covers both, so a stub
// that never starts fails by name rather than at the test timeout.
describe.skipIf(!POSIX)('two refreshes at once, one of them forced', { timeout: 60_000 }, () => {
  it('a FORCED request during a plain build queues behind it and runs its own forced build', async () => {
    process.env['STUB_INDEX_DELAY_MS'] = '250';
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');

    const plain = refresh();
    await waitForIndexCalls(1); // the plain build is in-flight — its first index child is asleep
    const forced = refresh({ force: true });

    const [p, f] = await Promise.all([plain, forced]);
    expect(p.code).toBe(200);
    expect(f.code).toBe(200);
    // Two waves of two. Coalescing the forced caller onto the plain build would leave this at 2
    // with no `--force` anywhere — the silent un-force the force-aware map exists to prevent.
    const calls = indexCalls();
    expect(calls).toHaveLength(4);
    for (const call of calls.slice(0, 2)) expect(call).not.toContain('--force');
    for (const call of calls.slice(2)) expect(call).toContain('--force');
    // And the forced wave really rebuilt: nothing changed on disk between the waves, so only the
    // clean-HEAD-skip bypass explains repos landing in `indexed` rather than `skipped`.
    expect([...f.body['indexed']].sort()).toEqual(['alpha', 'beta']);
    expect(f.body['skipped']).toEqual([]);
  });

  it('a PLAIN request during a forced build coalesces onto it — forced does strictly more', async () => {
    process.env['STUB_INDEX_DELAY_MS'] = '250';
    register('alpha', makeRepo('alpha'));
    attach('alpha');

    const forced = refresh({ force: true });
    await waitForIndexCalls(1);
    const plain = refresh();

    const [f, p] = await Promise.all([forced, plain]);
    expect(f.code).toBe(200);
    expect(p.code).toBe(200);
    // ONE build, and it was the forced one.
    const calls = indexCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--force');
    // The plain caller is served the forced build's answer rather than a fabricated one.
    expect(p.body).toEqual(f.body);
  });

  it('a FORCED request during a forced build coalesces — the in-flight one already forces', async () => {
    process.env['STUB_INDEX_DELAY_MS'] = '250';
    register('alpha', makeRepo('alpha'));
    attach('alpha');

    const first = refresh({ force: true });
    await waitForIndexCalls(1);
    const second = refresh({ force: true });

    const [a, b] = await Promise.all([first, second]);
    expect(a.code).toBe(200);
    expect(b.code).toBe(200);
    expect(indexCalls()).toHaveLength(1);
    expect(b.body).toEqual(a.body);
  });

  it("the plain build settling must NOT evict its queued forced successor from the map", async () => {
    // The finally-delete is identity-guarded: the queued forced entry REPLACED the plain one in
    // the map, so the plain one settling deletes nothing. Unguarded, it would evict the successor
    // and a third caller would start a THIRD build concurrent with the forced one still running —
    // two estate writers on one database, the exact race the map exists to prevent.
    process.env['STUB_INDEX_DELAY_MS'] = '250';
    register('alpha', makeRepo('alpha'));
    attach('alpha');

    const plain = refresh();
    await waitForIndexCalls(1);
    const forced = refresh({ force: true });
    await plain; // the plain build settles; its finally runs while the forced entry owns the slot
    await waitForIndexCalls(2); // the forced build is now in-flight, asleep inside its index child
    const third = refresh();

    const [f, t] = await Promise.all([forced, third]);
    expect(f.code).toBe(200);
    expect(t.code).toBe(200);
    // The third caller coalesced onto the still-in-flight forced build — no third writer.
    expect(indexCalls()).toHaveLength(2);
    expect(t.body).toEqual(f.body);
  });

  it('the queued forced build still runs when the plain one FAILS', async () => {
    // The plain build fails AFTER its index ran: STUB_DROPS_REPO reproduces 0.14.4, whose damage
    // only the post-index evidence check catches — a REJECTION from deep inside the refresh,
    // which is exactly the settled shape the queue's catch has to absorb without letting the
    // prior caller's failure poison the forced build queued behind it.
    process.env['STUB_INDEX_DELAY_MS'] = '250';
    process.env['STUB_DROPS_REPO'] = '1';
    register('alpha', makeRepo('alpha'));
    attach('alpha');

    const plain = refresh();
    await waitForIndexCalls(1); // the broken index is in-flight; its child inherited DROPS_REPO
    delete process.env['STUB_DROPS_REPO']; // children the queued forced build spawns are healthy
    const forced = refresh({ force: true });

    const [p, f] = await Promise.all([plain, forced]);
    expect(p.code).toBe(400);
    expect(p.body['error']).toMatch(/records no repo labelled/);
    // The prior refresh's failure belongs to its own caller; the queued forced one still ran.
    expect(f.code).toBe(200);
    expect(f.body['indexed']).toEqual(['alpha']);
    const calls = indexCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('--force');
  });
});

/**
 * FORCE — the estate-migration path.
 *
 * The plain skip rule fires on git evidence alone (clean checkout, same HEAD, same root), so it
 * also skips a repo whose rows were written by an OLDER estate binary — after an estate upgrade an
 * UNCHANGED repo never re-indexes and keeps serving old-scheme ids and old unresolved accounting
 * indefinitely. `{ force: true }` exists for exactly that: bypass the skip AND pass `--force` so
 * estate's own digest skip cannot no-op the rebuild either.
 */
describe.skipIf(!POSIX)('POST /graph/refresh with { force: true }', () => {
  it('bypasses the clean-HEAD skip and passes --force to every index', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    await refresh();
    expect(indexCalls()).toHaveLength(2);
    // The situation force exists for: nothing changed, so a plain refresh would skip both.
    expect((await refresh()).body['skipped'].sort()).toEqual(['alpha', 'beta']);
    expect(indexCalls()).toHaveLength(2);

    const forced = await refresh({ force: true });
    expect(forced.code).toBe(200);
    expect([...forced.body['indexed']].sort()).toEqual(['alpha', 'beta']);
    expect(forced.body['skipped']).toEqual([]);
    const calls = indexCalls();
    expect(calls).toHaveLength(4);
    for (const call of calls.slice(2)) expect(call).toContain('--force');
    // And the plain calls before it did NOT carry the flag — force is opt-in, never ambient.
    for (const call of calls.slice(0, 2)) expect(call).not.toContain('--force');
  });

  it('a plain refresh sends no --force', async () => {
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    await refresh();
    expect(indexCalls()[0]).not.toContain('--force');
  });

  it('rejects a body the contract does not describe', async () => {
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    const res = await fx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${PROJECT_ID}/graph/refresh`,
      payload: { force: 'yes' },
    });
    expect(res.statusCode).toBe(400);
  });

  // CLOSURE SUITE — needs the real wicked-estate binaries: a forced refresh against a database
  // written by the OLD id scheme must trigger estate's id_scheme full re-extract, emit the
  // migration notice on stderr, and leave nested-scheme ids in the graph. The stub can only prove
  // crew's side of the call (argv + stderr plumbing), which the tests above do.
  //
  // Env-gated per the repo's `it.skipIf` convention (see tests/support/core-checkout.ts for the
  // policy discussion): set BOTH
  //   CLOSURE_ESTATE_BIN     — an integrated wicked-estate that mints scheme-2 (nested) ids
  //   CLOSURE_ESTATE_BIN_OLD — a pre-scheme-2 release (≤ the flat-id scheme) to SEED the
  //                            old-scheme database with; nothing else can mint scheme-1 rows
  // and the test runs against the real binaries; unset, it skips rather than reporting a green it
  // did not earn. Paths that are set but wrong fail loudly at the first spawn — a typo should
  // never demote a closure proof to a skip.
  it.skipIf(!CLOSURE_READY)(
    'CLOSURE (real wicked-estate): force migrates an old-scheme project graph end-to-end',
    async () => {
      // A method INSIDE a class is the one shape whose id differs between schemes: scheme 1 minted
      // module-flat `<module>/save().`; scheme 2 nests it as `<module>/Repo#save().` (ADR-002
      // amendment). Module-level functions get the same id under both, so they prove nothing.
      const root = makeRepo('alpha');
      writeFileSync(
        join(root, 'src', 'repo.ts'),
        'export class Repo {\n  save(): number {\n    return 1;\n  }\n}\n',
      );
      git(['add', '-A'], root);
      git(['commit', '-qm', 'add nested shape'], root);
      register('alpha', root);
      attach('alpha');

      // Full stored SymbolId strings (`<language> <pkg> <ver> <ns> <descriptors…>` — the three
      // `.` are the empty package/version/namespace slots), so a contains/not-contains pair reads
      // against exactly the row the store holds.
      const FLAT_ID = 'ts-typescript . . . alpha/src/repo/save().';
      const NESTED_ID = 'ts-typescript . . . alpha/src/repo/Repo#save().';
      // node:sqlite ships from Node 22.5; crew's floor is 22.0. Imported lazily so the module
      // keeps loading (and this test keeps SKIPPING cleanly) on a floor-version node.
      const { DatabaseSync } = await import('node:sqlite');
      /** The syms with a LIVE node row. The `symbols` table alone proves nothing — it is an
       *  append-only identity registry, so retired flat ids stay in it forever by design. */
      const liveSyms = (): string[] => {
        const db = new DatabaseSync(fx.dbPath, { readOnly: true });
        try {
          return (
            db.prepare('SELECT s.sym FROM nodes n JOIN symbols s ON s.sid = n.symbol').all() as Array<{
              sym: string;
            }>
          ).map((r) => r.sym);
        } finally {
          db.close();
        }
      };
      const idScheme = (): string | undefined => {
        const db = new DatabaseSync(fx.dbPath, { readOnly: true });
        try {
          const row = db.prepare("SELECT v FROM meta WHERE k = 'repo:alpha:id_scheme'").get() as
            | { v: string }
            | undefined;
          return row?.v;
        } finally {
          db.close();
        }
      };

      // ── Seed: the OLD binary builds the project graph, exactly as a pre-upgrade crew did ────
      process.env['WICKED_ESTATE_BIN'] = CLOSURE_BIN_OLD;
      const seeded = await refresh();
      expect(seeded.code).toBe(200);
      expect(seeded.body['indexed']).toEqual(['alpha']);
      expect(seeded.body['repos']?.find((r) => r.repoId === 'alpha')?.action).toBe('indexed');
      let syms = liveSyms();
      expect(syms).toContain(FLAT_ID);
      expect(syms).not.toContain(NESTED_ID);
      expect(idScheme()).toBeUndefined(); // pre-scheme binaries never stamp the key

      // ── Upgrade the binary. From here on, every call crew makes runs the integrated estate ──
      process.env['WICKED_ESTATE_BIN'] = CLOSURE_BIN;

      // ── CONTROL — the impact finding: a plain refresh CANNOT migrate an unchanged repo ──────
      // The clean-HEAD skip fires on git evidence alone, so crew never spawns the binary and
      // estate's scheme gate never gets to run: the graph silently stays old-scheme forever.
      const plain = await refresh();
      expect(plain.code).toBe(200);
      expect(plain.body['skipped']).toEqual(['alpha']);
      expect(plain.body['repos']?.find((r) => r.repoId === 'alpha')?.action).toBe(
        'skipped-head-unchanged',
      );
      syms = liveSyms();
      expect(syms).toContain(FLAT_ID);
      expect(syms).not.toContain(NESTED_ID);
      expect(idScheme()).toBeUndefined();

      // ── THE FIX — force: crew indexes with --force, estate migrates, and SAYS SO ────────────
      const forced = await refresh({ force: true });
      expect(forced.code).toBe(200);
      expect(forced.body['indexed']).toEqual(['alpha']);
      expect(forced.body['failed']).toEqual([]);
      const row = forced.body['repos']?.find((r) => r.repoId === 'alpha');
      expect(row?.action).toBe('indexed');
      // estate's migration notice, verbatim, surfaced on the row AND through the logger — the one
      // signal explaining why a one-second refresh suddenly ran a full re-extract.
      expect(row?.stderrTail).toContain('SYMBOL-ID SCHEME changed (v1 → v2): forcing full re-extraction');
      expect(fx.logs.some((l) => l.includes('SYMBOL-ID SCHEME changed') && l.includes('alpha'))).toBe(
        true,
      );
      // And the database is actually migrated: the nested id is live, the flat one is retired.
      syms = liveSyms();
      expect(syms).toContain(NESTED_ID);
      expect(syms).not.toContain(FLAT_ID);
      expect(idScheme()).toBe('2');
    },
    120_000,
  );
});

/**
 * PER-REPO OUTCOME ROWS — why a repo did or did not migrate, and what the binary said.
 *
 * `indexed`/`skipped`/`failed` name the sets; the `repos` rows carry the WHY per repo plus the
 * bounded stderr tail. The tail is the whole point: estate's id_scheme migration gate explains a
 * suddenly-minutes-long refresh on stderr, and crew used to discard that stream unread.
 */
describe.skipIf(!POSIX)('per-repo refresh outcomes and index stderr', () => {
  it('says per repo whether the index ran or was skipped, and why', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');

    const first = await refresh();
    expect(first.body['repos']?.map((r) => [r.repoId, r.action]).sort()).toEqual([
      ['alpha', 'indexed'],
      ['beta', 'indexed'],
    ]);

    const second = await refresh();
    expect(second.body['repos']?.map((r) => [r.repoId, r.action]).sort()).toEqual([
      ['alpha', 'skipped-head-unchanged'],
      ['beta', 'skipped-head-unchanged'],
    ]);

    // One repo changes: the rows disagree, which is exactly what an operator diagnosing a
    // half-migrated project needs to see.
    writeFileSync(join(fx.repos.get('beta')!.root_path, 'src', 'grew.ts'), 'export const g = 1;\n');
    git(['add', '-A'], fx.repos.get('beta')!.root_path);
    git(['commit', '-qm', 'grow'], fx.repos.get('beta')!.root_path);
    const third = await refresh();
    expect(third.body['repos']?.map((r) => [r.repoId, r.action]).sort()).toEqual([
      ['alpha', 'skipped-head-unchanged'],
      ['beta', 'indexed'],
    ]);
  });

  it("attaches the index child's stderr tail to the repo row and hands it to the logger", async () => {
    const NOTICE = 'id_scheme=v1 detected: forcing a full re-extract (this runs once, minutes not seconds)';
    process.env['STUB_INDEX_STDERR'] = NOTICE;
    register('alpha', makeRepo('alpha'));
    attach('alpha');

    const res = await refresh();
    expect(res.code).toBe(200);
    const row = res.body['repos']?.find((r) => r.repoId === 'alpha');
    expect(row?.action).toBe('indexed');
    expect(row?.stderrTail).toContain(NOTICE);
    // And through the standard logger, where an operator tailing the daemon will actually see it.
    expect(fx.logs.some((l) => l.includes(NOTICE) && l.includes('alpha'))).toBe(true);
  });

  it('crew#1497: a graph that could not be prepared for read-only seats is a failed refresh, and is never bound', async () => {
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    process.env['STUB_JOURNAL_FAIL'] = '1';
    const res = await refresh();
    expect(res.code).toBe(200);
    expect(res.body.status.refresh?.lastFailure?.error).toMatch(/not ready for read-only seats: .*database is locked/);
    const st = await status();
    expect(st.dbPath).toBeNull();
    expect(st.detail).toMatch(/could not be prepared for its chats and runs/);
    // A chat of this project is told the graph is unavailable, and why; it is not bound to it.
    const chat = await resolveProjectGraphBinding(fx.adapter!, PROJECT_ID, undefined, { subject: 'chat' });
    expect(chat.binding).toBeNull();
    expect(chat.reason).toMatch(/could not be prepared for its chats and runs .*database is locked/);
    // The next refresh that prepares it clears both.
    delete process.env['STUB_JOURNAL_FAIL'];
    const ok = await refresh();
    expect(ok.body.status.refresh?.lastFailure).toBeNull();
    expect((await status()).dbPath).not.toBeNull();
  });

  it('emits NO stderr tail when the binary said nothing — absence means silence, not truncation', async () => {
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    const res = await refresh();
    const row = res.body['repos']?.find((r) => r.repoId === 'alpha');
    expect(row?.stderrTail).toBeUndefined();
    expect(fx.logs).toEqual([]);
  });

  it('bounds the tail — a chatty binary cannot flood the response', async () => {
    process.env['STUB_INDEX_STDERR'] = 'x'.repeat(10_000) + ' THE-END';
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    const res = await refresh();
    const tail = res.body['repos']?.find((r) => r.repoId === 'alpha')?.stderrTail ?? '';
    expect(tail.length).toBeLessThanOrEqual(2049); // 2 KiB + the elision mark
    // A tail keeps the END of the stream — the notice's conclusion, not its preamble.
    expect(tail.endsWith('THE-END')).toBe(true);
  });

  it('a failed index still carries what the binary said on the way down', async () => {
    for (const n of ['alpha', 'gamma']) register(n, makeRepo(n));
    attach('alpha', 'gamma');
    await refresh();
    // Move gamma: the stub refuses with REPO COLLISION on stderr (exit 1).
    const from = fx.repos.get('gamma')!.root_path;
    const to = join(fx.work, 'repos', 'gamma-moved');
    renameSync(from, to);
    register('gamma', to);

    const res = await refresh();
    const row = res.body['repos']?.find((r) => r.repoId === 'gamma');
    expect(row?.action).toBe('failed');
    expect(row?.error).toMatch(/REPO COLLISION/);
    expect(row?.stderrTail).toMatch(/REPO COLLISION/);
  });
});

/**
 * wicked-crew#1481: each member's index is bounded by ITS index budget, sized by the engine (`adapter.indexBudget`, no
 * copy of the formula in crew), and the refresh's budget is their sum. Fails without the fix: the bound was a fixed
 * 600 s, so this 3 s index under a 400 ms budget would have indexed.
 */
describe.skipIf(!POSIX)('index budgets (wicked-crew#1481)', { timeout: 60_000 }, () => {
  it('bounds each member by its engine-sized budget, says which budget it hit, and keeps the failure', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    fx.budgetMs = 400;
    process.env['STUB_INDEX_DELAY_MS'] = '3000';
    const out = await refresh();
    expect(out.code).toBe(200);
    // Sized up front (the refresh's sum) and again right before each member's own index (codex r1).
    expect(fx.budgetAsked.sort()).toEqual([fx.repos.get('alpha')!.root_path, fx.repos.get('beta')!.root_path].flatMap((r) => [r, r]).sort());
    const rows = out.body['repos'] ?? [];
    expect(rows.map((r) => [r.repoId, r.action, r.timedOut]).sort()).toEqual([
      ['alpha', 'failed', true],
      ['beta', 'failed', true],
    ]);
    for (const r of rows) {
      expect(r.budget).toEqual({ budgetMs: 400, trackedFiles: 3 });
      expect(r.error).toMatch(/ran past its budget \(0 s, sized from 3 files\) and was stopped/);
    }
    // The project page's refresh state: idle again, its budget the sum, the last failure a timeout.
    const refreshState = out.body.status.refresh;
    expect(refreshState?.state).toBe('idle');
    expect(refreshState?.budgetMs).toBe(800);
    expect(refreshState?.lastFailure).toMatchObject({ timedOut: true, budgetMs: 400, repoId: 'beta' });
    const st = await fx.app.inject({ method: 'GET', url: `/api/v1/projects/${PROJECT_ID}/graph` });
    expect((st.json() as { status: StatusBody }).status.refresh?.lastFailure?.timedOut).toBe(true);

    // Within budget the same index lands, and the failure is cleared.
    fx.budgetMs = 600_000;
    process.env['STUB_INDEX_DELAY_MS'] = '0';
    const ok = await refresh();
    expect(ok.body['indexed'].sort()).toEqual(['alpha', 'beta']);
    expect(ok.body['repos']?.every((r) => r.budget?.budgetMs === 600_000 && r.timedOut === undefined)).toBe(true);
    expect(ok.body.status.refresh?.lastFailure).toBeNull();
  });

  it('a timed-out indexer that traps SIGTERM (exiting 1, or 0) is still a timeout, never an index that landed (codex r1/r2)', async () => {
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    await refresh(); // an existing graph: a premature exit 0 would otherwise pass the label check
    writeFileSync(join(fx.repos.get('alpha')!.root_path, 'src', 'more.ts'), 'export const m = 1;\n');
    fx.budgetMs = 400;
    for (const code of ['1', '0']) {
      process.env['STUB_TRAP_TERM'] = code;
      try {
        const out = await refresh();
        expect(out.body['repos']?.map((r) => [r.repoId, r.action, r.timedOut])).toEqual([['alpha', 'failed', true]]);
      } finally {
        delete process.env['STUB_TRAP_TERM'];
      }
    }
  });

  it('a deadline past Node\'s timer cap is chained, never cut short (codex r2)', () => {
    vi.useFakeTimers();
    try {
      let fired = 0;
      armDeadline(250, () => { fired++; }, 100);
      vi.advanceTimersByTime(249);
      expect(fired).toBe(0);
      vi.advanceTimersByTime(1);
      expect(fired).toBe(1);
      const disarm = armDeadline(250, () => { fired++; }, 100);
      vi.advanceTimersByTime(150);
      disarm();
      vi.advanceTimersByTime(500);
      expect(fired).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a link step that did not publish is the refresh\'s last failure (codex r1)', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    process.env['STUB_LINK'] = '1';
    process.env['STUB_LINK_FAIL'] = '1';
    try {
      const out = await refresh();
      expect(out.body['indexed'].sort()).toEqual(['alpha', 'beta']);
      expect(out.body.status.refresh?.lastFailure).toMatchObject({ repoId: null, timedOut: false });
      expect(out.body.status.refresh?.lastFailure?.error).toMatch(/link step did not publish/);
    } finally {
      delete process.env['STUB_LINK'];
      delete process.env['STUB_LINK_FAIL'];
    }
  });
});

describe.skipIf(!POSIX)('what the answers promise', () => {
  it('never claims cross-repo linkage, and search states that it matches exact names only', async () => {
    register('alpha', makeRepo('alpha'));
    attach('alpha');
    await refresh();

    const found = await get<SearchBody>('/graph/search?name=shared'); // a PREFIX, not the name
    expect(found.code).toBe(200);
    expect(found.body['matches']).toEqual([]);
    // An empty result from an exact-name resolver must not read as "not in this project".
    expect(found.body['note']).toMatch(/exact-name/i);
    expect(found.body['note']).toMatch(/never "not in this project"/i);

    // Pinned as the DENIALS the note has to make, not as equality with the constant: comparing a
    // payload to the same string the payload is built from passes just as happily when that string
    // is rewritten to claim the opposite, which is what a mutation pass found it doing.
    const blast = (await get<BlastBody>('/graph/blast-radius?name=sharedName')).body;
    for (const payload of [found.body, blast] as QueryBase[]) {
      expect(payload['linkage']).toBe('co-located');
      expect(payload['note']).toMatch(/not linked/i);
      expect(payload['note']).toMatch(/edges do not resolve across repos/i);
      expect(payload['note']).toMatch(/never a cross-repo trace/i);
    }
  });
});

/** Every `link` argv the stub was handed, in order. */
function linkCalls(): string[][] {
  if (!existsSync(`${fx.dbPath}.links`)) return [];
  return readFileSync(`${fx.dbPath}.links`, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as string[]);
}

describe.skipIf(!POSIX)('POST /projects/:id/graph/refresh — the X1 link step (wicked-estate >= 0.34.0)', () => {
  it('links LAST, over the current member labels, and reports what the link did', async () => {
    process.env['STUB_LINK'] = '1';
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    const res = await refresh();
    expect(res.code).toBe(200);
    const links = linkCalls();
    expect(links).toHaveLength(1);
    const argv = links[0]!;
    expect(argv[argv.indexOf('--project') + 1]).toBe(PROJECT_ID);
    expect(argv[argv.indexOf('--db') + 1]).toBe(fx.dbPath);
    expect(argv[argv.indexOf('--labels') + 1]!.split(',').sort()).toEqual(['alpha', 'beta']);
    expect(argv).toContain('--json');
    // LAST: one ordered log of the stub's index and link events.
    const events = readFileSync(`${fx.dbPath}.events`, 'utf8').trim().split('\n');
    expect(events.map((e) => e.split(' ')[0])).toEqual(['index', 'index', 'link']);
    const link = (res.body as unknown as { link?: Record<string, unknown> }).link;
    expect(link).toMatchObject({ generation: 3, links: 2, replayed: false, incomplete: [] });
    expect(link?.['boundaries_by_reason']).toEqual({ 'dep:undeclared': 1 });
  });

  it('an estate without `link` keeps the refresh exactly as before: no link step, no field', async () => {
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    const res = await refresh();
    expect(res.code).toBe(200);
    expect(linkCalls()).toHaveLength(0);
    expect('link' in (res.body as object)).toBe(false);
  });

  it('a failed link is reported on the result and never fails the refresh', async () => {
    process.env['STUB_LINK'] = '1';
    process.env['STUB_LINK_FAIL'] = '1';
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    const res = await refresh();
    expect(res.code).toBe(200);
    expect(res.body['indexed']).toHaveLength(2);
    const link = (res.body as unknown as { link?: { error?: string } }).link;
    expect(link?.error).toMatch(/WRITER-BUSY|exit|Command failed/);
  });

  it('an answer that crossed a link says `linked`, lists the crossings and names them on the hit', async () => {
    process.env['STUB_LINK'] = '1';
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    expect((await refresh()).code).toBe(200);
    const res = await get<Record<string, unknown>>('/graph/blast-radius?name=sharedName');
    expect(res.code).toBe(200);
    expect(res.body['linkage']).toBe('linked');
    expect(String(res.body['note'])).toMatch(/^Linked:/);
    const crossings = res.body['crossings'] as Array<{ id: string }>;
    expect(crossings).toHaveLength(1);
    expect(res.body['crossings_total']).toBe(1);
    const deps = res.body['dependents'] as Array<{ via_crossing?: string }>;
    expect(deps.some((d) => d.via_crossing === crossings[0]!.id)).toBe(true);
  });
});

describe.skipIf(!POSIX)('linked answers stay honest (X1c review)', () => {
  it('a stale link generation still answers `linked`, but says so and names the moved members', async () => {
    process.env['STUB_LINK'] = '1';
    process.env['STUB_LINK_STALE'] = '1';
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    expect((await refresh()).code).toBe(200);
    const res = await get<Record<string, unknown>>('/graph/blast-radius?name=sharedName');
    expect(res.body['linkage']).toBe('linked');
    expect(res.body['link_stale']).toBe(true);
    expect(res.body['link_stale_labels']).toEqual(['beta']);
    expect(String(res.body['note'])).toMatch(/earlier refresh/);
  });

  it('a crossing from a repo that is no longer a member is dropped: the answer is co-located', async () => {
    process.env['STUB_LINK'] = '1';
    process.env['STUB_CROSS_FROM'] = 'gone';
    for (const n of ['alpha', 'beta']) register(n, makeRepo(n));
    attach('alpha', 'beta');
    expect((await refresh()).code).toBe(200);
    const res = await get<Record<string, unknown>>('/graph/blast-radius?name=sharedName');
    expect(res.body['linkage']).toBe('co-located');
    expect(res.body['crossings']).toEqual([]);
    const deps = res.body['dependents'] as Array<{ via_crossing?: string }>;
    expect(deps.every((d) => d.via_crossing === undefined)).toBe(true);
  });
});
