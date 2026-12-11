// core#2173 (crew PR C): the crew seams a team (Postgres) code graph passes through.
//
//  - Registration hands core the repo's remote and its canonical key (`{ gitUrl, repoKey }`), which
//    names the repo's schema on the team store; without it a team repo has no graph.
//  - Every estate child crew starts for a team graph gets `PGPASSWORD`, and only for a spec on this
//    daemon's own team store (core's `connect_for` rule): the spec core hands is credential-free.
//  - Chat grounding, the shapes code search and the checkout watcher ask the engine whether a team
//    graph is built (core-ts `repoGraphIndexed`); a file graph keeps `existsSync`.
//  - `codeGraphDb()` names core's team finding instead of a stale addon.
//
// Stub `wicked-estate` / `wicked-estate-mcp` children report only whether they got the team store's
// password (`pg-ok`), another value (`pg-other`) or none (`pg-unset`). The password is made up.
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveChatScope, type ChatScopeDeps } from '../src/api/chat-scope.js';
import { CoreAdapter } from '../src/core/adapter.js';
import { callEstateTool } from '../src/core/estate-mcp-client.js';
import { execCapped } from '../src/core/exec.js';
import { estateChildEnv, estateRepoKey } from '../src/core/governance-store.js';
import { codeGraphDb, codeGraphErrorStatus } from '../src/core/repoPaths.js';
import type { Actor, RepoEntry } from '../src/core/types.js';
import { registerShapeRoutes } from '../src/knowledge/shapes/routes.js';
import { defaultEstateInvoker, type EstateUnitScope } from '../src/mcp/estate-relay.js';
import { RepoWatcher } from '../src/projects/repo-watch.js';
import type { SqlReadResult } from '../src/sources/drivers/types.js';
import { removeScratch } from './setup/scratch.js';

const PW = 'm4de-up-team-pw'; // ggignore: made-up test value
const STORE_URL = `postgres://wicked:${PW}@db.example:5432/wicked`;
const SCHEMA = 'estate_graph__github_com_o_r_1a2b3c4d';
const SPEC = `postgres://wicked@db.example:5432/wicked?schema=${SCHEMA}`;
const PG_STATUS = `if [ "$PGPASSWORD" = "${PW}" ]; then pg=pg-ok; elif [ -n "$PGPASSWORD" ]; then pg=pg-other; else pg=pg-unset; fi`;

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'team-graph-seams-'));
  // `stats` prints a node count only for the team password, so a chat bound through it proves both.
  const estate = join(dir, 'wicked-estate');
  writeFileSync(estate, ['#!/bin/sh', PG_STATUS, 'case "$1" in', '  stats) if [ "$pg" = pg-unset ]; then echo "nodes=0 edges=0 files=0 ($pg)"; else echo "nodes=7 edges=1 files=2 ($pg)"; fi ;;', '  *) echo "$pg" ;;', 'esac', ''].join('\n'));
  chmodSync(estate, 0o755);
  const mcp = join(dir, 'wicked-estate-mcp');
  writeFileSync(
    mcp,
    `#!/usr/bin/env node
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const pw = process.env.PGPASSWORD;
const pg = pw === ${JSON.stringify(PW)} ? 'pg-ok' : pw ? 'pg-other' : 'pg-unset';
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'wicked-estate' } } });
  if (msg.method !== 'tools/call') return;
  send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ pg, db: process.env.WICKED_ESTATE_DB }) }], isError: false } });
});
`,
  );
  chmodSync(mcp, 0o755);
  mkdirSync(join(dir, 'state'));
  mkdirSync(join(dir, 'checkout'));
});

afterAll(() => {
  if (dir) removeScratch(dir);
});

beforeEach(() => {
  vi.stubEnv('WICKED_STORE_URL', STORE_URL);
  vi.stubEnv('WICKED_ESTATE_BIN', join(dir, 'wicked-estate'));
  vi.stubEnv('WICKED_ESTATE_MCP_EXE', join(dir, 'wicked-estate-mcp'));
  vi.stubEnv('WICKED_CREW_STATE_HOME', join(dir, 'state'));
  vi.stubEnv('PGPASSWORD', '');
  delete process.env['PGPASSWORD'];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function teamRepo(id = 'team', root = dir): RepoEntry {
  return { id, name: id, root_path: root, default_branch: 'main', registered_at: 0, code_graph_db: SPEC, git_url: 'https://github.com/o/r.git', findings: [] } as RepoEntry;
}

describe('estateChildEnv: PGPASSWORD only for a graph on this daemon\'s own team store (T17)', () => {
  const env = (url: string | undefined): NodeJS.ProcessEnv => (url === undefined ? {} : { WICKED_STORE_URL: url });

  it('a credential-free spec on the same host, port, database and user gets the decoded password', () => {
    expect(estateChildEnv(env(STORE_URL), SPEC)['PGPASSWORD']).toBe(PW);
    const encoded = 'postgres://wicked:p%40ss%3Aw0rd@db.example:5432/wicked?sslmode=require'; // ggignore: made-up test value
    expect(estateChildEnv(env(encoded), `postgres://wicked@db.example:5432/wicked?sslmode=require&schema=${SCHEMA}`)['PGPASSWORD']).toBe('p@ss:w0rd');
  });

  it.each([
    ['another host', `postgres://wicked@other.example:5432/wicked?schema=${SCHEMA}`],
    ['another port', `postgres://wicked@db.example:5433/wicked?schema=${SCHEMA}`],
    ['another user', `postgres://admin@db.example:5432/wicked?schema=${SCHEMA}`],
    ['another database', `postgres://wicked@db.example:5432/other?schema=${SCHEMA}`],
    ['not a repo graph schema', 'postgres://wicked@db.example:5432/wicked?schema=estate_memory'],
    ['a spec that carries a password itself', `postgres://wicked:x@db.example:5432/wicked?schema=${SCHEMA}`],
    ['an extra parameter', `postgres://wicked@db.example:5432/wicked?schema=${SCHEMA}&host=evil.example`],
    ['a file graph', '/state/repo-graphs/r/estate.db'],
  ])('%s gets none', (_why, spec) => {
    expect(estateChildEnv(env(STORE_URL), spec)['PGPASSWORD']).toBeUndefined();
  });

  it.each([
    ['local mode', undefined],
    ['a daemon URL with no password', 'postgres://wicked@db.example:5432/wicked'],
    ['a daemon URL core refuses (no port)', `postgres://wicked:${PW}@db.example/wicked`],
    ['a daemon URL with another parameter', `postgres://wicked:${PW}@db.example:5432/wicked?application_name=x`],
  ])('%s sets none', (_why, url) => {
    expect(estateChildEnv(env(url), SPEC)['PGPASSWORD']).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('a real estate CLI child gets it (execCapped, the path code search, blast radius and stats take)', async () => {
    const { stdout } = await execCapped(join(dir, 'wicked-estate'), ['query', 'Ticket', '--json', '--db', SPEC], { timeout: 10_000 });
    expect(stdout.trim()).toBe('pg-ok');
    const local = await execCapped(join(dir, 'wicked-estate'), ['query', 'Ticket', '--json', '--db', join(dir, 'g.db')], { timeout: 10_000 });
    expect(local.stdout.trim()).toBe('pg-unset');
  });
});

describe.skipIf(process.platform === 'win32')('estate MCP children for a team graph', () => {
  it('the knowledge map\'s label read (callEstateTool with the repo) gets the team password', async () => {
    const got = (await callEstateTool('RetrieveEntity', { symbol: 's' }, { repo: teamRepo(), readonly: true, timeoutMs: 10_000 })) as { pg: string; db: string };
    expect(got).toEqual({ pg: 'pg-ok', db: SPEC });
  });

  it('the relay\'s estate server for a host unit on a team graph gets it', async () => {
    const scope: EstateUnitScope = { unit: { runId: 'run-1', ord: 0, attempt: 0, phase: 'build', seat: 'claude' }, projectId: null, repoId: 'team', codeGraphDb: SPEC };
    const got = await defaultEstateInvoker()({ tool: 'SearchEntity', args: { name: 'x' }, scope, timeoutMs: 10_000 });
    const text = (got as { result: { content: Array<{ text: string }> } }).result.content[0]?.text ?? '';
    expect(JSON.parse(text)).toEqual({ pg: 'pg-ok', db: SPEC });
  });
});

describe.skipIf(process.platform === 'win32')('chat grounding on a team repo asks the engine (W4)', () => {
  function chatDeps(repos: RepoEntry[], extra: Partial<ChatScopeDeps> & { repoGraphIndexed?: (id: string) => Promise<boolean> }): ChatScopeDeps {
    // The repos sit beside the chats' scratch base, never around it (a scratch root inside a scoped repo is refused).
    return {
      listRepos: async () => repos.map((r) => ({ ...r, root_path: join(dir, 'checkout') })),
      projectRepoRefs: async () => [],
      bindProjectGraph: async () => ({ binding: null, reason: 'unused' }),
      scratchBase: join(dir, 'chats'),
      ...extra,
    } as ChatScopeDeps;
  }

  it('an indexed team graph binds the chat (counted through a child with the team password)', async () => {
    const repoGraphIndexed = vi.fn(async () => true);
    const res = await resolveChatScope({ chatId: 'team-chat', repoRefs: ['team'] }, chatDeps([teamRepo()], { repoGraphIndexed }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound, res.scope.graph.reason).toBe(true);
    expect(res.engine.codeGraphDb).toBe(SPEC);
    expect(repoGraphIndexed).toHaveBeenCalledWith('team');
  });

  it('a team graph never indexed leaves the chat unbound with today\'s reason', async () => {
    const res = await resolveChatScope({ chatId: 'team-new', repoRefs: ['team'] }, chatDeps([teamRepo()], { repoGraphIndexed: async () => false }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toContain('has no code graph built yet');
    expect(res.engine.codeGraphDb).toBeNull();
  });

  it('a team graph the engine cannot read leaves the chat unbound and says why', async () => {
    const res = await resolveChatScope({ chatId: 'team-down', repoRefs: ['team'] }, chatDeps([teamRepo()], { repoGraphIndexed: async () => { throw new Error('the team graph could not be read: connection refused'); } }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toContain('connection refused');
  });

  it('a local graph file is still checked on disk; the engine is not asked', async () => {
    const repoGraphIndexed = vi.fn(async () => true);
    const missing = { ...teamRepo('loc'), code_graph_db: join(dir, 'nope', 'estate.db') } as RepoEntry;
    const res = await resolveChatScope({ chatId: 'loc-chat', repoRefs: ['loc'] }, chatDeps([missing], { repoGraphIndexed }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toContain('has no code graph built yet');
    expect(repoGraphIndexed).not.toHaveBeenCalled();
  });
});

describe('the shapes code search reaches team repos (W3)', () => {
  const res = (cols: Record<string, number>): SqlReadResult => ({ columns: Object.keys(cols).map((name) => ({ name, type: 'bigint' })), rows: [Object.values(cols)], truncated: false, ms: 1 });
  const SID = '3f0c9a1e-0000-4000-8000-00000000c401';

  async function profile(repos: RepoEntry[], repoGraphIndexed: (id: string) => Promise<boolean>): Promise<{ body: Record<string, unknown>; looked: string[] }> {
    const looked: string[] = [];
    const catalog = { dialect: 'postgres', database: 'd', describedAt: '2026-11-04T00:00:00Z', relations: [{ schema: 's', name: 't', kind: 'table', rowEstimate: 1, comment: null, columns: [{ name: 'id', type: 'integer', nullable: false, default: null, comment: null }], primaryKey: ['id'], foreignKeys: [], enums: [] }] };
    const src = { id: SID, name: 'pg', enabled: true, runtime: 'native', dialect: 'postgres', viewsAllowed: [], description: { catalog }, config: { name: 'pg', kind: 'sql', auth: null, sql: { driver: 'postgres', host: '127.0.0.1', port: 5432, database: 'd', user: 'u', tls: 'disable' }, address: { allow: ['127.0.0.0/8'], plaintext: true } } };
    const app = Fastify({ logger: false });
    registerShapeRoutes(app, {
      registry: { callSecret: async () => ({ secret: 'pw', missing: false }) },
      gate: { sources: async () => [src] as never, personRead: async () => res({ n: 3, nn0: 3, d0: 3 }) } as never,
      estate: async (tool) => (tool === 'knowledge.source_catalog' ? { generation: 1, pages: 1, docs: [{ key: 's.t' }] } : tool === 'proposal.list' ? { proposals: [] } : { id: 'p1' }),
      repos: async () => repos,
      repoGraphIndexed,
      lookup: async (repo) => {
        looked.push(repo.id);
        return [];
      },
      audit: { record: () => undefined },
      actorOf: () => Object.freeze({ id: 'me', kind: 'human', trust: 'admin' }) as Actor,
    } as Parameters<typeof registerShapeRoutes>[1]);
    await app.ready();
    const r = await app.inject({ method: 'POST', url: '/api/v1/sources/pg/profile' });
    await app.close();
    expect(r.statusCode, r.body).toBe(200);
    return { body: r.json() as Record<string, unknown>, looked };
  }

  it('an indexed team repo is searched; one the engine cannot read is named as not searched', async () => {
    const got = await profile([teamRepo('team'), teamRepo('down')], async (id) => {
      if (id === 'down') throw new Error('the team graph could not be read: connection refused');
      return true;
    });
    expect(got.looked).toContain('team');
    expect(got.body['codeSearch']).toMatchObject({ searched: ['team'], notSearched: ['down'] });
  });

  it('a team repo never indexed is not searched, as a missing local graph is not', async () => {
    const got = await profile([teamRepo('team'), { ...teamRepo('loc'), code_graph_db: join(dir, 'missing.db') } as RepoEntry], async () => false);
    expect(got.looked).toEqual([]);
    expect(got.body['codeSearch']).toMatchObject({ searched: [], notSearched: [] });
  });
});

describe('the checkout watcher watches an indexed team repo (W10)', () => {
  function watcher(repos: RepoEntry[], repoGraphIndexed: (id: string) => Promise<boolean>): RepoWatcher {
    return new RepoWatcher({
      listRepos: async () => repos,
      runViews: async () => [],
      indexRepoGraph: async () => ({ outcome: 'indexed' }),
      refreshProjects: async () => true,
      repoGraphIndexed,
      statePath: join(dir, 'state', `repo-watch-${repos.map((r) => r.id).join('-')}.json`),
      stateHome: join(dir, 'state'),
      enabled: true,
      log: () => undefined,
    } as ConstructorParameters<typeof RepoWatcher>[0]);
  }

  it('an indexed team repo is watched; a never-indexed or unreadable one is not', async () => {
    const w = watcher([teamRepo('team'), teamRepo('new'), teamRepo('down')], async (id) => {
      if (id === 'down') throw new Error('the team graph could not be read: connection refused');
      return id === 'team';
    });
    await w.syncRepos(true);
    expect(w.status().repos.map((r) => r.repoId)).toEqual(['team']);
  });

  it('a local repo keeps the on-disk check; the engine is not asked', async () => {
    const db = join(dir, 'watched.db');
    writeFileSync(db, 'graph fixture');
    const asked = vi.fn(async () => true);
    const w = watcher([{ ...teamRepo('loc'), code_graph_db: db } as RepoEntry, { ...teamRepo('gone'), code_graph_db: join(dir, 'gone.db') } as RepoEntry], asked);
    await w.syncRepos(true);
    expect(w.status().repos.map((r) => r.repoId)).toEqual(['loc']);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === 'win32')('registration hands core the remote and its key (s11 row C, T19)', () => {
  type Remote = { gitUrl: string; repoKey: string } | undefined;

  function checkout(name: string, origin: string | null): string {
    const root = join(dir, name);
    mkdirSync(root, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    if (origin !== null) execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: root });
    return root;
  }

  function adapterWith(refuseRemote = false): { adapter: CoreAdapter; calls: Array<[string, string, Remote]> } {
    const calls: Array<[string, string, Remote]> = [];
    const adapter = Object.create(CoreAdapter.prototype) as CoreAdapter;
    Object.assign(adapter, {
      core: {
        registerRepo: async (name: string, root: string, remote?: Remote) => {
          calls.push([name, root, remote ?? undefined]);
          if (refuseRemote && remote !== undefined) throw new Error('git_url is not a remote crew can key (an ssh login core cannot keep as given); give an https:// or ssh:// clone URL or a scp-style login@host:path');
          return JSON.stringify({ id: name, name, root_path: root, default_branch: 'main', registered_at: 0, code_graph_db: SPEC, findings: [] });
        },
      },
    });
    return { adapter, calls };
  }

  it('a local checkout passes its origin and the origin\'s key; ssh and https of one repo give one key', async () => {
    const { adapter, calls } = adapterWith();
    await adapter.registerRepo('https-co', checkout('https-co', 'https://github.com/o/r.git'));
    await adapter.registerRepo('ssh-co', checkout('ssh-co', 'git@github.com:o/r.git'));
    expect(calls[0]?.[2]).toEqual({ gitUrl: 'https://github.com/o/r.git', repoKey: estateRepoKey('https://github.com/o/r.git') });
    expect(calls[1]?.[2]).toEqual({ gitUrl: 'git@github.com:o/r.git', repoKey: estateRepoKey('git@github.com:o/r.git') });
    expect(calls[0]?.[2]?.repoKey).toBeTruthy();
    expect(calls[1]?.[2]?.repoKey).toBe(calls[0]?.[2]?.repoKey);
  });

  it('a clone passes the clone URL, not whatever origin the folder has', async () => {
    const { adapter, calls } = adapterWith();
    const root = checkout('cloned', 'https://github.com/o/other.git');
    await adapter.cloneAndRegister('cloned', 'https://github.com/o/cloned.git', root);
    expect(calls[0]?.[2]).toEqual({ gitUrl: 'https://github.com/o/cloned.git', repoKey: estateRepoKey('https://github.com/o/cloned.git') });
  });

  it('no origin, or one crew cannot key, passes no remote', async () => {
    const { adapter, calls } = adapterWith();
    await adapter.registerRepo('no-origin', checkout('no-origin', null));
    await adapter.registerRepo('path-origin', checkout('path-origin', '/srv/git/r.git'));
    expect(calls.map((c) => c[2])).toEqual([undefined, undefined]);
  });

  it('a remote core refuses registers the repo without it', async () => {
    const { adapter, calls } = adapterWith(true);
    const entry = await adapter.registerRepo('refused', checkout('refused', 'ssh://_git@corp.example/~/r.git'));
    expect(entry.id).toBe('refused');
    expect(calls.map((c) => c[2] === undefined)).toEqual([false, true]);
  });
});

describe('codeGraphDb() names core\'s team finding (s11 row C)', () => {
  it.each(['team_graph_no_remote', 'team_store_unusable'])('%s: the finding, mapped to 503, never "the addon predates the field"', (code) => {
    const message = 'this daemon keeps repo code graphs on its team store, one per remote, and this repo was registered without its remote';
    const repo = { ...teamRepo(), code_graph_db: '', findings: [{ code, message, path: null }] } as RepoEntry;
    let thrown: unknown;
    try {
      codeGraphDb(repo);
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain(message);
    expect(String(thrown)).not.toMatch(/wicked-core#170|predates/);
    expect(codeGraphErrorStatus(thrown)).toBe(503);
  });
});
