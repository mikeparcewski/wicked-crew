// core#2173 (crew PR C): in team mode a repo's `code_graph_db` is a credential-free Postgres spec
// (`postgres://user@host:port/db?schema=estate_graph__…`), never a file. Every repo surface that
// decided "is there a graph?" with `existsSync(code_graph_db)` said "no graph" for every team repo.
// A Postgres spec now asks the engine (core-ts `repoGraphIndexed`); a file spec keeps `existsSync`,
// so a local repo behaves exactly as before (pinned here too).
//
// The estate CLI these routes spawn is a stub `wicked-estate` that reports only whether the child got
// the team store's password (`pg-ok`), another value (`pg-other`) or none (`pg-unset`): estate reads
// a credential-free spec's password from `PGPASSWORD`, which crew sets for its own team store only.
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { forgetRequirementsReads, readRequirementsGraph, retireRequirement, type EstateRequirementsRead, type RequirementsGraphReader } from '../src/api/requirements.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import { TEAM_PROBE_TIMING } from '../src/core/repoPaths.js';
import type { RepoEntry } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';

const PW = 'm4de-up-team-pw'; // ggignore: made-up test value
const STORE_URL = `postgres://wicked:${PW}@db.example:5432/wicked`;
const SPEC = 'postgres://wicked@db.example:5432/wicked?schema=estate_graph__github_com_o_r_1a2b3c4d';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'team-graph-routes-'));
  const estate = join(dir, 'wicked-estate');
  writeFileSync(
    estate,
    [
      '#!/bin/sh',
      `if [ "$PGPASSWORD" = "${PW}" ]; then pg=pg-ok; elif [ -n "$PGPASSWORD" ]; then pg=pg-other; else pg=pg-unset; fi`,
      'case "$1" in',
      '  graph-view) printf \'{"nodes":[{"id":"n1","name":"%s","kind":"function","file":"a.rs","lang":"rust","score":1,"inDeg":0,"outDeg":0}],"edges":[]}\\n\' "$pg" ;;',
      '  stats) echo "nodes=1 edges=0 files=1" ;;',
      '  *) echo "stub estate $1 $pg" >&2; exit 3 ;;',
      'esac',
      '',
    ].join('\n'),
  );
  chmodSync(estate, 0o755);
  const core = join(dir, 'core-cli-stub');
  writeFileSync(core, '#!/bin/sh\necho \'{"stub":"coverage"}\'\n');
  chmodSync(core, 0o755);
});

afterAll(() => {
  if (dir) removeScratch(dir);
});

beforeEach(() => {
  vi.stubEnv('WICKED_STORE_URL', STORE_URL);
  vi.stubEnv('WICKED_ESTATE_BIN', join(dir, 'wicked-estate'));
  vi.stubEnv('WICKED_CORE_EXE', join(dir, 'core-cli-stub'));
  vi.stubEnv('PATH', `${dir}${delimiter}${process.env['PATH'] ?? ''}`);
  vi.stubEnv('PGPASSWORD', '');
  delete process.env['PGPASSWORD'];
  forgetRequirementsReads();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function teamRepo(id = 'team'): RepoEntry {
  return { id, name: id, root_path: dir, default_branch: 'main', registered_at: 0, code_graph_db: SPEC, findings: [] } as RepoEntry;
}

function localRepo(id: string, db: string): RepoEntry {
  return { id, name: id, root_path: dir, default_branch: 'main', registered_at: 0, code_graph_db: db, findings: [] } as RepoEntry;
}

type Indexed = (repoId: string) => Promise<boolean>;

async function build(repos: RepoEntry[], extra: Record<string, unknown> = {}): Promise<FastifyInstance> {
  const adapter = {
    listRepos: vi.fn().mockResolvedValue(repos),
    getSettings: vi.fn().mockResolvedValue({ graphNodeLimit: 100 }),
    getRequirementsGraphForRepo: vi.fn().mockResolvedValue({ graph: { stub: 'requirements' }, coverage: null }),
    ...extra,
  } as unknown as CoreAdapter;
  const app = Fastify({ logger: false });
  registerRoutes(app, adapter, new GateCache(), new ElicitationCache(), undefined, undefined, {});
  await app.ready();
  return app;
}

describe.skipIf(process.platform === 'win32')('team repo surfaces ask the engine whether the graph is built (core#2173, crew PR C)', () => {
  it('GET /repos/:id/graph reads an indexed team graph, and its estate child gets the team password', async () => {
    const repoGraphIndexed = vi.fn<Indexed>().mockResolvedValue(true);
    const app = await build([teamRepo()], { repoGraphIndexed });
    const res = await app.inject({ method: 'GET', url: '/api/v1/repos/team/graph' });
    await app.close();
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { graph: { nodes: Array<{ name: string }> } | null };
    expect(body.graph?.nodes.map((n) => n.name)).toEqual(['pg-ok']);
    expect(repoGraphIndexed).toHaveBeenCalledWith('team');
  });

  it('GET /repos/:id/graph answers "not built" for a team graph the engine says was never indexed', async () => {
    const app = await build([teamRepo()], { repoGraphIndexed: vi.fn<Indexed>().mockResolvedValue(false) });
    const res = await app.inject({ method: 'GET', url: '/api/v1/repos/team/graph' });
    await app.close();
    expect(res.statusCode).toBe(200);
    const body = res.json() as { graph: unknown; reason: string };
    expect(body.graph).toBeNull();
    expect(body.reason).toMatch(/no code graph has been built/);
  });

  it('a team graph the engine cannot read is a 500 with the reason, never "not built"', async () => {
    const why = 'the team graph could not be read: connection refused';
    const app = await build([teamRepo()], { repoGraphIndexed: vi.fn<Indexed>().mockRejectedValue(new Error(why)) });
    for (const url of ['/api/v1/repos/team/graph', '/api/v1/repos/team/graph/blast-radius?name=thing']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(500);
      expect((res.json() as { error: string }).error).toContain(why);
    }
    await app.close();
  });

  it('an engine that never answers: the graph routes answer 500 naming the timeout, and a requirements read rejects (R-B r1)', async () => {
    const saved = TEAM_PROBE_TIMING.callMs;
    TEAM_PROBE_TIMING.callMs = 40;
    try {
      const never = (): Promise<boolean> => new Promise<boolean>(() => undefined);
      const app = await build([teamRepo()], {
        repoGraphIndexed: never,
        getCoverageReportForRepo: vi.fn().mockRejectedValue(new Error('open team code graph at "postgres://": connection refused')),
      });
      for (const url of ['/api/v1/repos/team/graph', '/api/v1/repos/team/graph/blast-radius?name=thing', '/api/v1/repos/team/domain-graph']) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(500);
        expect((res.json() as { error: string }).error, url).toMatch(/did not answer within/);
      }
      // Governance coverage: "cannot tell" is never "not indexed", so the engine's own 500 stands.
      const cov = await app.inject({ method: 'GET', url: '/api/v1/governance/coverage?repo=team' });
      expect(cov.statusCode).toBe(500);
      await app.close();
      const reader = { repoGraphIndexed: never, getRequirementsGraphForRepo: vi.fn() } as unknown as RequirementsGraphReader;
      await expect(readRequirementsGraph(teamRepo(), reader)).rejects.toThrow(/did not answer within/);
    } finally {
      TEAM_PROBE_TIMING.callMs = saved;
    }
  });

  it('a requirements read the engine never answers, after the probe said built: "cannot tell" within the deadline, not cached, never graph: null (R-B r2)', async () => {
    const saved = TEAM_PROBE_TIMING.callMs;
    TEAM_PROBE_TIMING.callMs = 40;
    try {
      const never = vi.fn(() => new Promise<never>(() => undefined));
      const reader = { repoGraphIndexed: async () => true, getRequirementsGraphForRepo: never } as unknown as RequirementsGraphReader;
      forgetRequirementsReads();
      await expect(readRequirementsGraph(teamRepo(), reader)).rejects.toThrow(/cannot tell its requirements graph for repo 'team': the engine did not answer within/);
      // The timed-out read is not kept: the next read asks the engine again.
      await expect(readRequirementsGraph(teamRepo(), reader)).rejects.toThrow(/did not answer within/);
      expect(never).toHaveBeenCalledTimes(2);

      // Through the domain-graph route, which reads requirements after the probe: a 500 naming it, within the deadline.
      forgetRequirementsReads();
      const app = await build([teamRepo()], { repoGraphIndexed: async () => true, getRequirementsGraphForRepo: never });
      const started = Date.now();
      const res = await app.inject({ method: 'GET', url: '/api/v1/repos/team/domain-graph' });
      expect(res.statusCode).toBe(500);
      expect((res.json() as { error: string }).error).toMatch(/cannot tell its requirements graph .*did not answer within/);
      expect(Date.now() - started).toBeLessThan(5_000);
      await app.close();
    } finally {
      TEAM_PROBE_TIMING.callMs = saved;
      forgetRequirementsReads();
    }
  });

  it('an engine without repoGraphIndexed is named, never read as "not built"', async () => {
    const app = await build([teamRepo()]);
    const res = await app.inject({ method: 'GET', url: '/api/v1/repos/team/graph' });
    await app.close();
    expect(res.statusCode).toBe(501);
    expect(res.json()).toMatchObject({ code: 'team_graph_unsupported', error: expect.stringMatching(/repoGraphIndexed.*wicked-core-ts/) });
  });

  it('GET /repos/:id/graph/blast-radius reaches estate for an indexed team graph (not the "not built" 404)', async () => {
    const app = await build([teamRepo()], { repoGraphIndexed: vi.fn<Indexed>().mockResolvedValue(true) });
    const res = await app.inject({ method: 'GET', url: '/api/v1/repos/team/graph/blast-radius?name=thing' });
    await app.close();
    expect(res.statusCode, res.body).not.toBe(404);
    expect(res.body).toContain('stub estate blast-radius pg-ok');
  });

  it('reads of one team repo within the TTL share one engine check and one read (review r1)', async () => {
    const reader = {
      repoGraphIndexed: vi.fn<Indexed>().mockResolvedValue(true),
      getRequirementsGraphForRepo: vi.fn().mockResolvedValue({ graph: { stub: 'requirements' }, coverage: null }),
    } as unknown as RequirementsGraphReader;
    await readRequirementsGraph(teamRepo(), reader);
    await readRequirementsGraph(teamRepo(), reader);
    expect(reader.repoGraphIndexed).toHaveBeenCalledTimes(1);
    expect(reader.getRequirementsGraphForRepo).toHaveBeenCalledTimes(1);
  });

  it('GET /repos/:id/domain-graph reads coverage and the requirements graph of an indexed team graph', async () => {
    const app = await build([teamRepo()], { repoGraphIndexed: vi.fn<Indexed>().mockResolvedValue(true) });
    const res = await app.inject({ method: 'GET', url: '/api/v1/repos/team/domain-graph' });
    await app.close();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ graph: { stub: 'requirements' }, coverage: { stub: 'coverage' } });
  });

  it('a team repo the engine says was never indexed is 404 not_indexed on a repo read, not a 500', async () => {
    const app = await build([teamRepo()], {
      repoGraphIndexed: vi.fn<Indexed>().mockResolvedValue(false),
      getCoverageReportForRepo: vi.fn().mockRejectedValue(new Error(`open team code graph at "postgres://": the schema holds no complete estate store`)),
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/governance/coverage?repo=team' });
    await app.close();
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_indexed' });
  });

  it('retireRequirement reads a team repo\'s requirements and sends --db <spec> to the engine', async () => {
    const graph = { metadata: {}, domains: { src: { requirements: { 'REQ-003': { title: 'sum', status: 'active', business_rules: [] } } } } };
    let retired = false;
    const reader: RequirementsGraphReader & { repoGraphIndexed: Indexed } = {
      repoGraphIndexed: async () => true,
      async getRequirementsGraphForRepo() {
        return {
          graph: retired ? { ...graph, domains: { src: { requirements: {} } } } : graph,
          coverage: null,
          rows: { src: { 'REQ-003': { real: false, uncounted: 'unindexed', code_mismatch: null } } },
        } as unknown as EstateRequirementsRead;
      },
    };
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      if (args.includes('--help')) return 'wicked-core domain-graph [--db <path>] --retire <domain>::<REQ-NNN>';
      retired = true;
      return '';
    };
    expect(await retireRequirement(teamRepo(), 'src::REQ-003', reader, run)).toBe('retired');
    expect(calls).toContainEqual(['domain-graph', '--db', SPEC, '--retire', 'src::REQ-003']);
  });
});

describe.skipIf(process.platform === 'win32')('a local (file) graph keeps today\'s rule: existsSync, no engine call', () => {
  it('a missing graph file is "not built" on /graph, 404 on blast radius, no coverage on domain-graph; the engine is not asked', async () => {
    const repoGraphIndexed = vi.fn<Indexed>().mockResolvedValue(true);
    const app = await build([localRepo('loc', join(dir, 'missing', 'estate.db'))], { repoGraphIndexed });
    const graph = await app.inject({ method: 'GET', url: '/api/v1/repos/loc/graph' });
    expect(graph.statusCode).toBe(200);
    expect((graph.json() as { graph: unknown }).graph).toBeNull();
    const blast = await app.inject({ method: 'GET', url: '/api/v1/repos/loc/graph/blast-radius?name=thing' });
    expect(blast.statusCode).toBe(404);
    const dg = await app.inject({ method: 'GET', url: '/api/v1/repos/loc/domain-graph' });
    expect(dg.statusCode).toBe(200);
    expect(dg.json()).toEqual({ graph: null, coverage: null });
    await app.close();
    expect(repoGraphIndexed).not.toHaveBeenCalled();
  });

  it('a built graph file is read, and its estate child gets no team password', async () => {
    const db = join(dir, 'built.db');
    writeFileSync(db, 'graph fixture');
    const repoGraphIndexed = vi.fn<Indexed>().mockResolvedValue(false);
    const app = await build([localRepo('built', db)], { repoGraphIndexed });
    const res = await app.inject({ method: 'GET', url: '/api/v1/repos/built/graph' });
    const dg = await app.inject({ method: 'GET', url: '/api/v1/repos/built/domain-graph' });
    await app.close();
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { graph: { nodes: Array<{ name: string }> } }).graph.nodes.map((n) => n.name)).toEqual(['pg-unset']);
    expect(dg.json()).toEqual({ graph: { stub: 'requirements' }, coverage: { stub: 'coverage' } });
    expect(repoGraphIndexed).not.toHaveBeenCalled();
  });

  it('a missing local graph is still 404 not_indexed from the SQLite open failure', async () => {
    const db = join(dir, 'gone', 'estate.db');
    const app = await build([localRepo('gone', db)], {
      getCoverageReportForRepo: vi.fn().mockRejectedValue(new Error(`open graph ${db}: storage error: unable to open database file: ${db}`)),
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/governance/coverage?repo=gone' });
    await app.close();
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_indexed' });
  });
});
