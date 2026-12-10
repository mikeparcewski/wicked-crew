import * as cp from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_ACTOR, resolveAuthMode } from '../src/api/auth.js';
import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import { callEstateTool } from '../src/core/estate-mcp-client.js';
import { estateGraphSpec, estateRepoKey } from '../src/core/governance-store.js';
import type { KnowledgeMapResponse, RepoEntry } from '../src/core/types.js';
import { registerShapeRoutes } from '../src/knowledge/shapes/routes.js';
import { shapeProposals } from '../src/knowledge/shapes/shapes.js';
import { removeScratch } from './setup/scratch.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof cp>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const SOURCE = '00000000-0000-4000-8000-000000002125';
const A = 'typescript fixture src/customer.ts/Customer#';
const B = 'typescript fixture src/account.ts/Account#';
const SHAPE = 'kconcept synthetic proposal:approved-shape:';
const TABLE = `kdoc synthetic source:${SOURCE}/support.customers:`;

// Production shapeProposals supplies the payload and evidence. The subprocess implements
// Estate's MCP framing and the neighbor wire from wicked-estate-knowledge/src/shape.rs
// code_neighbor:950-987 and neighbors_once:1193 at 53521304: graph.get_node(id) hydrates
// the name, but the endpoint's repo dependency comes from the link, NOT the selected graph.
// Selecting the wrong graph can therefore supply a plausible, wrong name. RetrieveEntity
// follows wicked-estate-retrieve/src/lib.rs:623-704 at the same revision (found/symbol/name).
const SERVER = `
const fs = require('fs');
const fixture = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const args = process.argv.slice(3);
const at = args.indexOf('--db');
const graph = at >= 0 ? args[at + 1] : process.env.WICKED_STORE_URL || process.env.WICKED_ESTATE_DB;
const send = (id, value, isError = false) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', id,
  result:{content:[{type:'text',text:JSON.stringify(value)}],isError}}) + '\\n');
require('readline').createInterface({input:process.stdin}).on('line', line => {
  const q = JSON.parse(line);
  if (q.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'estate',version:'fixture'}}}) + '\\n');
    return;
  }
  if (q.method !== 'tools/call') return;
  const {name, arguments: params} = q.params;
  if (name === 'knowledge.source_catalog') return send(q.id, {generation:1,pages:1,docs:fixture.proposals.map(p => ({key:p.payload.shape.relation}))});
  if (name === 'proposal.list') return send(q.id, {proposals:fixture.proposals});
  if (graph !== ':memory:' && fixture.slow) return setTimeout(() => send(q.id, {message:'stalled graph'}, true), 3000);
  if (name === 'RetrieveEntity') {
    const label = fixture.graphs[graph]?.[params.symbol];
    if (!fixture.graphs[graph]) return send(q.id, {message:'selected graph unavailable'}, true);
    return send(q.id, {found:label !== undefined,symbol:params.symbol,name:label,
      nodes:[{store:'estate',id:'not-in-baseline',label:'must not be admitted'}],edges:[{rel:'injected'}]});
  }
  if (name !== 'knowledge.neighbors') return send(q.id, {message:'unexpected tool'}, true);
  if (graph !== ':memory:' && !fixture.graphs[graph]) return send(q.id, {message:'selected graph unavailable'}, true);
  const proposal = fixture.proposals.find(p => params.id === 'kconcept synthetic proposal:' + p.id + ':') || fixture.proposals[0];
  const shape = 'kconcept synthetic proposal:' + proposal.id + ':';
  const table = proposal.payload.relate_code[0].from;
  const links = proposal.payload.relate_code;
  const deps = ['source:' + fixture.source, ...links.map(c => 'repo:' + c.repo)];
  if (!deps.every(d => params.visible.includes(d))) return send(q.id, {message:'no visible knowledge node'}, true);
  let nodes = [
    {store:'knowledge',id:shape,class:'kconcept',label:proposal.payload.content,scope:'source:'+fixture.source,deps,hydrated:true},
    {store:'knowledge',id:table,class:'kdoc',label:'support.customers',scope:'source:'+fixture.source,deps:['source:'+fixture.source],hydrated:true},
    ...links.map(c => {
      const label = fixture.graphs[graph]?.[c.code_id];
      return {store:'estate',id:c.code_id,class:label ? 'class' : null,label:label ?? c.code_id,
        deps:fixture.ambiguous ? ['repo:repo-a','repo:repo-b'] : fixture.duplicateDeps ? ['repo:'+c.repo,'repo:'+c.repo] : ['repo:'+c.repo],hydrated:label !== undefined};
    }),
  ];
  nodes = nodes.filter((n, i) => nodes.findIndex(other => other.store === n.store && other.id === n.id) === i);
  if (graph !== ':memory:' && fixture.epoch) nodes = nodes.filter(n => n.store !== 'estate');
  if (graph !== ':memory:') nodes.push({store:'estate',id:'not-in-baseline',label:'must not be admitted',deps:['repo:repo-a'],hydrated:true});
  const edges = [{rel:'derived_from',from:{store:'knowledge',id:shape},to:{store:'knowledge',id:table},owner:shape,confidence:1,meta:{}},
    ...links.map(c => ({rel:c.rel,from:{store:'knowledge',id:table},to:{store:'estate',id:c.code_id},owner:shape,confidence:c.confidence,meta:{repo:c.repo,evidence:c.evidence}}))];
  send(q.id, {nodes,edges,truncated:false});
});
`;

describe('knowledge-map repository graph hydration through the HTTP and MCP entry points', () => {
  let root: string;
  let fixtureFile: string;
  let app: FastifyInstance;
  let repos: RepoEntry[];
  let fixture: {
    source: string;
    shape: string;
    table: string;
    proposals: Array<{ id: string; payload: ReturnType<typeof shapeProposals>[number]['payload'] }>;
    graphs: Record<string, Record<string, string>>;
    ambiguous?: boolean;
    epoch?: boolean;
    slow?: boolean;
    duplicateDeps?: boolean;
  };
  const save = (): void => writeFileSync(fixtureFile, JSON.stringify(fixture));
  const readMap = async (): Promise<KnowledgeMapResponse> => {
    save();
    const response = await app.inject({ method: 'GET', url: '/api/v1/knowledge/map' });
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as KnowledgeMapResponse;
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'crew-map-graphs-'));
    fixtureFile = join(root, 'fixture.json');
    const script = join(root, 'estate.cjs');
    writeFileSync(script, SERVER);
    repos = ['a', 'b'].map((id) => ({ id: `repo-${id}`, git_url: `https://github.com/example/repo-${id}.git`, code_graph_db: join(root, `${id}.db`) } as RepoEntry));
    const proposal = shapeProposals({ id: SOURCE, name: 'support' }, {
      relations: [{ key: 'support.customers', rows: '1-99', columns: [], error: null }], joins: [],
    }, new Map([['support.customers', [
      { repo: 'repo-a', symbolId: A, name: 'old customer evidence', kind: 'class', file: 'src/customer.ts' },
      { repo: 'repo-b', symbolId: B, name: 'old account evidence', kind: 'class', file: 'src/account.ts' },
    ]]]), '2026-12-10T00:00:00Z')[0]!;
    fixture = { source: SOURCE, shape: SHAPE, table: TABLE, proposals: [{ id: 'approved-shape', payload: proposal.payload }], graphs: {
      [repos[0]!.code_graph_db!]: { [A]: 'Current Customer', [B]: 'WRONG account from repo-a' },
      [repos[1]!.code_graph_db!]: { [A]: 'WRONG customer from repo-b', [B]: 'Current Account' },
    } };
    const actual = await vi.importActual<typeof cp>('node:child_process');
    vi.mocked(cp.spawn).mockImplementation((_file, args, opts) => actual.spawn(process.execPath, [script, fixtureFile, ...args as string[]], opts));
    vi.stubEnv('WICKED_RUNTIME', 'team');
    vi.stubEnv('WICKED_STORE_URL', 'postgres://db.example/team?schema=ambient');
    for (const domain of ['MEMORY', 'KNOWLEDGE', 'XEDGE']) vi.stubEnv(`WICKED_${domain}_DB`, join(root, `${domain.toLowerCase()}.db`));
    app = Fastify({ logger: false });
    registerShapeRoutes(app, {
      estate: callEstateTool,
      repos: async () => repos,
      gate: { sources: async () => [{ id: SOURCE, name: 'support', description: {} }], personRead: async () => { throw new Error('map must not query a source'); } } as never,
      audit: { record: () => undefined },
      actorOf: () => LOCAL_ACTOR,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
    vi.mocked(cp.spawn).mockReset();
    vi.unstubAllEnvs();
    removeScratch(root);
  });

  it('hydrates each code label from its registered graph, never the other graph or ambient team store', async () => {
    const map = await readMap();
    expect(map.nodes.filter((n) => n.kind === 'code')).toEqual([
      { key: `estate:${A}`, kind: 'code', label: 'Current Customer', repo: 'repo-a' },
      { key: `estate:${B}`, kind: 'code', label: 'Current Account', repo: 'repo-b' },
    ]);
    expect(map.nodes.some((n) => n.key.includes('not-in-baseline'))).toBe(false);
    expect(map.shapes).toBe(1);
    expect(map.edges.filter((e) => e.rel === 'describes')).toHaveLength(2);
    const spawns = vi.mocked(cp.spawn).mock.calls;
    expect(spawns.map(([, , opts]) => opts?.env?.['WICKED_ESTATE_DB'])).toEqual(expect.arrayContaining([':memory:', ...repos.map((r) => r.code_graph_db)]));
    for (const [, args, opts] of spawns) {
      expect(opts?.env?.['WICKED_RUNTIME']).toBeUndefined();
      expect(opts?.env?.['WICKED_STORE_URL']).toBeUndefined();
      expect(args).toEqual([...(opts?.env?.['WICKED_ESTATE_DB'] === ':memory:' ? [] : ['--readonly']), '--db', opts?.env?.['WICKED_ESTATE_DB']]);
      for (const domain of ['MEMORY', 'KNOWLEDGE', 'XEDGE']) expect(opts?.env?.[`WICKED_${domain}_DB`]).toBe(process.env[`WICKED_${domain}_DB`]);
    }
    expect(resolveAuthMode()).toBe('required');
  });

  it('normalizes PG graph pins and derives a separate schema from each registered remote, in env only', async () => {
    for (const repo of repos) {
      const labels = fixture.graphs[repo.code_graph_db!]!;
      repo.code_graph_db = ' \tpostgres://db.example/team\n';
      fixture.graphs[estateGraphSpec(repo.code_graph_db, estateRepoKey(repo.git_url))] = labels;
    }
    const map = await readMap();
    expect(map.nodes.filter((n) => n.kind === 'code').map((n) => n.label)).toEqual(['Current Customer', 'Current Account']);
    const pg = vi.mocked(cp.spawn).mock.calls.filter(([, , opts]) => opts?.env?.['WICKED_STORE_URL']);
    expect(pg).toHaveLength(2);
    expect(new Set(pg.map(([, , opts]) => opts?.env?.['WICKED_STORE_URL'])).size).toBe(2);
    for (const [, args, opts] of pg) {
      expect(args).toEqual(['--readonly']);
      expect(opts?.env?.['WICKED_STORE_URL']).toBe(opts?.env?.['WICKED_ESTATE_DB']);
      expect(opts?.env?.['WICKED_STORE_URL']).toMatch(/^postgres:\/\/db.example\/team\?schema=estate_graph__/);
      expect(opts?.env?.['WICKED_RUNTIME']).toBeUndefined();
      for (const domain of ['MEMORY', 'KNOWLEDGE', 'XEDGE']) expect(opts?.env?.[`WICKED_${domain}_DB`]).toBe(process.env[`WICKED_${domain}_DB`]);
    }
  });

  it.each(['missing', 'unavailable'] as const)('keeps the evidence fallback for a %s graph while hydrating the other repository', async (mode) => {
    if (mode === 'missing') delete repos[1]!.code_graph_db;
    else delete fixture.graphs[repos[1]!.code_graph_db!];
    const map = await readMap();
    expect(map.nodes.filter((n) => n.kind === 'code').map((n) => n.label)).toEqual(['Current Customer', 'old account evidence']);
    expect(map.skipped).toBe(0);
  });

  it('keeps hidden shapes hidden when a linked repository is not registered', async () => {
    repos = repos.slice(0, 1);
    const map = await readMap();
    expect(map.nodes.filter((n) => n.kind === 'code')).toEqual([]);
    expect(map.skipped).toBe(1);
    expect(vi.mocked(cp.spawn).mock.calls.every(([, , opts]) => opts?.env?.['WICKED_ESTATE_DB'] === ':memory:')).toBe(true);
  });

  it('does not guess a graph when a code endpoint has ambiguous repository dependencies', async () => {
    fixture.ambiguous = true;
    const map = await readMap();
    expect(map.nodes.filter((n) => n.kind === 'code').map((n) => n.label)).toEqual(['old customer evidence', 'old account evidence']);
    expect(vi.mocked(cp.spawn).mock.calls.every(([, , opts]) => opts?.env?.['WICKED_ESTATE_DB'] === ':memory:')).toBe(true);
  });

  it('keeps fallback when graph-free edges bind one symbol to two repositories', async () => {
    fixture.proposals[0]!.payload.relate_code[1]!.code_id = A;
    const map = await readMap();
    expect(map.nodes.filter(n => n.kind === 'code')).toHaveLength(1);
    expect(map.nodes.find(n => n.kind === 'code')?.label).toMatch(/^old /);
    expect(vi.mocked(cp.spawn).mock.calls.every(([, , opts]) => opts?.env?.['WICKED_ESTATE_DB'] === ':memory:')).toBe(true);
  });

  it('names exact symbols even when graph epochs filter their knowledge links', async () => {
    fixture.epoch = true;
    const map = await readMap();
    expect(map.nodes.filter(n => n.kind === 'code').map(n => n.label)).toEqual(['Current Customer', 'Current Account']);
    expect(map.edges.some(e => e.rel === 'injected')).toBe(false);
  });

  it('bounds optional label work across stalled graphs and returns the baseline', async () => {
    fixture.slow = true;
    const started = performance.now();
    const map = await readMap();
    expect(performance.now() - started).toBeLessThan(4500);
    expect(map.nodes.filter(n => n.kind === 'code').map(n => n.label)).toEqual(['old customer evidence', 'old account evidence']);
  }, 10000);

  it.each(['pg://fixture:fixture@db.example/team', 'https://fixture:fixture@db.example/graph'])('refuses unsupported URL graph schemes before spawning', async (spec) => { // ggignore: synthetic credentials
    repos[0]!.code_graph_db = spec;
    const map = await readMap();
    expect(map.nodes.find(n => n.repo === 'repo-a' && n.kind === 'code')?.label).toBe('old customer evidence');
    expect(vi.mocked(cp.spawn).mock.calls.some(([, args]) => args?.includes(spec))).toBe(false);
  });

  it('forwards repository context through the full daemon route registration', async () => {
    await app.close();
    app = Fastify({ logger: false });
    registerRoutes(app, { listRepos: async () => repos, listProjects: async () => [] } as unknown as CoreAdapter, new GateCache(), new ElicitationCache(), undefined, undefined, {
      callEstateTool,
      dataGate: { sources: async () => [{ id: SOURCE, name: 'support', description: {} }] } as never,
    });
    const map = await readMap();
    expect(map.nodes.filter(n => n.kind === 'code').map(n => n.label)).toEqual(['Current Customer', 'Current Account']);
  });

  it.each(['', '   ', ':memory:', 'POSTGRES://db.example/team', 'postgres://db.example/team#fragment'])('falls back without spawning for an unusable binding: %s', async (spec) => {
    repos[0]!.code_graph_db = spec;
    const map = await readMap();
    expect(map.nodes.find(n => n.repo === 'repo-a' && n.kind === 'code')?.label).toBe('old customer evidence');
    expect(vi.mocked(cp.spawn).mock.calls.filter(([, , opts]) => opts?.env?.['WICKED_ESTATE_DB'] !== ':memory:')).toHaveLength(1);
  });

  it('preserves an explicit PG schema with no remote and keeps credentials out of argv', async () => {
    const repo = repos[0]!;
    const labels = fixture.graphs[repo.code_graph_db!]!;
    repo.code_graph_db = 'postgres://fixture:fixture@db.example/team?schema=explicit'; // ggignore: synthetic credentials
    delete repo.git_url;
    fixture.graphs[repo.code_graph_db] = labels;
    const map = await readMap();
    expect(map.nodes.find(n => n.repo === repo.id && n.kind === 'code')?.label).toBe('Current Customer');
    const pg = vi.mocked(cp.spawn).mock.calls.find(([, , opts]) => opts?.env?.['WICKED_STORE_URL']);
    expect(pg?.[1]).toEqual(['--readonly']);
    expect(pg?.[2]?.env?.['WICKED_STORE_URL']).toBe(repo.code_graph_db);
  });

  it('retains symbol-id fallback without evidence and refuses a bare PG graph without a remote', async () => {
    repos[0]!.code_graph_db = 'postgres://db.example/team';
    delete repos[0]!.git_url;
    fixture.proposals[0]!.payload.relate_code[0]!.evidence = {};
    const map = await readMap();
    expect(map.nodes.find(n => n.repo === 'repo-a' && n.kind === 'code')?.label).toBe('Customer');
    expect(vi.mocked(cp.spawn).mock.calls.some(([, , opts]) => opts?.env?.['WICKED_STORE_URL'])).toBe(false);
  });

  it('collects conflicting repository bindings across separate approved shapes before naming code', async () => {
    fixture.proposals[0]!.payload.relate_code = fixture.proposals[0]!.payload.relate_code.slice(0, 1);
    const other = shapeProposals({ id: SOURCE, name: 'support' }, {
      relations: [{ key: 'support.accounts', rows: '1-99', columns: [], error: null }], joins: [],
    }, new Map([['support.accounts', [{ repo: 'repo-b', symbolId: A, name: 'old shared evidence', kind: 'class', file: 'src/customer.ts' }]]]), '2026-12-10T00:00:00Z')[0]!;
    fixture.proposals.push({ id: 'second-shape', payload: other.payload });
    const map = await readMap();
    expect(map.shapes).toBe(2);
    expect(map.nodes.filter(n => n.kind === 'code')).toHaveLength(1);
    expect(map.nodes.find(n => n.kind === 'code')?.label).toMatch(/^old /);
    expect(vi.mocked(cp.spawn).mock.calls.every(([, , opts]) => opts?.env?.['WICKED_ESTATE_DB'] === ':memory:')).toBe(true);
  });

  it('deduplicates identical repository dependencies', async () => {
    fixture.duplicateDeps = true;
    const map = await readMap();
    expect(map.nodes.filter(n => n.kind === 'code').map(n => n.label)).toEqual(['Current Customer', 'Current Account']);
  });

  it('does not retry a failed repository for another code endpoint', async () => {
    fixture.proposals[0]!.payload.relate_code[1]!.repo = 'repo-a';
    delete fixture.graphs[repos[0]!.code_graph_db!];
    const map = await readMap();
    expect(map.nodes.filter(n => n.kind === 'code')).toHaveLength(2);
    expect(vi.mocked(cp.spawn).mock.calls.filter(([, , opts]) => opts?.env?.['WICKED_ESTATE_DB'] !== ':memory:')).toHaveLength(1);
  });
});
