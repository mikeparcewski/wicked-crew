// The production spawn paths must select an explicit graph independently of Crew's auth.
import * as cp from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAuthMode } from '../src/api/auth.js';
import { estateReadonlyCall, probeEstate } from '../src/api/system-snapshot.js';
import { callEstateTool } from '../src/core/estate-mcp-client.js';
import { childEnvFor } from '../src/core/exec.js';
import { submitLearning } from '../src/learnings/estate.js';
import { defaultEstateInvoker, EstateRelay, estateRelayEnv, type EstateUnitScope } from '../src/mcp/estate-relay.js';
import { removeScratch } from './setup/scratch.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof cp>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const scope: EstateUnitScope = {
  unit: { runId: 'r', ord: 1, attempt: 1, phase: 'code', seat: 'codex' },
  projectId: 'p', repoId: 'repo-a', codeGraphDb: '/graphs/repo-a.db',
};

describe('Estate child profiles at the real spawn boundary', () => {
  let root: string;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'crew-estate-profile-'));
    const script = join(root, 'estate.cjs');
    // MCP framing from wicked-estate-mcp/src/main.rs: initialize then id:2
    // tools/call, result.content text JSON and isError. No real store is opened.
    writeFileSync(script, `
      require('readline').createInterface({input:process.stdin}).on('line', line => {
        const q=JSON.parse(line);
        if(q.method==='initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'estate',version:'fixture'}}})+'\\n');
        if(q.method==='tools/call') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{content:[{type:'text',text:JSON.stringify({total:0,id:'proposal'})}],isError:false}})+'\\n');
      });
    `);
    const actual = await vi.importActual<typeof cp>('node:child_process');
    vi.mocked(cp.spawn).mockImplementation((_file, _args, opts) => actual.spawn(process.execPath, [script], opts));
    vi.stubEnv('WICKED_RUNTIME', 'team');
    vi.stubEnv('WICKED_STORE_URL', 'postgres://db.example/team?schema=ambient_graph');
    vi.stubEnv('WICKED_MEMORY_DB', 'postgres://db.example/team?schema=memories');
    vi.stubEnv('WICKED_KNOWLEDGE_DB', 'postgres://db.example/team?schema=knowledge');
    vi.stubEnv('WICKED_XEDGE_DB', 'postgres://db.example/team?schema=xedge');
  });
  afterEach(() => {
    vi.mocked(cp.spawn).mockReset();
    vi.unstubAllEnvs();
    removeScratch(root);
  });

  it.each(['operator', 'system', 'relay', 'learning'] as const)('%s pins its graph, forwards domain stores and leaves parent team auth required', async (path) => {
    if (path === 'operator') await callEstateTool('memory.coverage', {});
    if (path === 'system') await estateReadonlyCall(process.env['WICKED_MEMORY_DB']!)(2000);
    if (path === 'relay') await defaultEstateInvoker()({ tool: 'SearchEntity', args: {}, scope, timeoutMs: 2000 });
    if (path === 'learning') await submitLearning('r', 'codex', { kind_type: 'memory', payload: { content: 'example' }, facets: {} });
    const [, args, opts] = vi.mocked(cp.spawn).mock.calls.at(-1)!;
    const graph = path === 'relay' ? scope.codeGraphDb : ':memory:';
    expect(args).toContain('--db');
    expect(args?.[args.indexOf('--db') + 1]).toBe(graph);
    expect(opts?.env?.['WICKED_ESTATE_DB']).toBe(graph);
    expect(opts?.env?.['WICKED_RUNTIME']).toBeUndefined();
    expect(opts?.env?.['WICKED_STORE_URL']).toBeUndefined();
    for (const key of ['WICKED_MEMORY_DB', 'WICKED_KNOWLEDGE_DB', 'WICKED_XEDGE_DB']) {
      expect(opts?.env?.[key]).toBe(process.env[key]);
    }
    expect(resolveAuthMode()).toBe('required');
  });

  for (const format of ['leading', 'trailing'] as const) {
    it.each(['operator', 'system', 'relay', 'learning'] as const)(`%s forwards normalized domain pins (${format})`, async (path) => {
      const expected = Object.fromEntries(['WICKED_MEMORY_DB', 'WICKED_KNOWLEDGE_DB', 'WICKED_XEDGE_DB'].map((key) => [key, process.env[key]!]));
      for (const [key, pin] of Object.entries(expected)) vi.stubEnv(key, format === 'leading' ? ` \t${pin}` : `${pin}\n`);
      if (path === 'operator') await callEstateTool('memory.coverage', {});
      if (path === 'system') await estateReadonlyCall(process.env['WICKED_MEMORY_DB']!)(2000);
      if (path === 'relay') await defaultEstateInvoker()({ tool: 'SearchEntity', args: {}, scope, timeoutMs: 2000 });
      if (path === 'learning') await submitLearning('r', 'codex', { kind_type: 'memory', payload: { content: 'example' }, facets: {} });
      // This fixture proves the real spawn environment, not backend availability.
      // The native Estate health reproduction is recorded separately.
      expect(vi.mocked(cp.spawn).mock.calls.at(-1)?.[2]?.env).toMatchObject(expected);
    });
  }

  it.each(['WICKED_MEMORY_DB', 'WICKED_KNOWLEDGE_DB', 'WICKED_XEDGE_DB'])('refuses an uppercase PG scheme in %s before spawning', async (key) => {
    vi.stubEnv(key, ' POSTGRES://db.example/team?schema=domain ');
    await expect(callEstateTool('memory.coverage', {})).rejects.toThrow(/lowercase/);
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it('derives separate stable schemas only for an explicitly PG run graph', async () => {
    const pg = { ...scope, repoKey: 'github.com/Owner/Wicked-Estate', codeGraphDb: 'postgres://user:fixture-password@db.example/team?sslmode=require' /* ggignore: synthetic credential */ };
    const a = estateRelayEnv(pg);
    const b = estateRelayEnv({ ...pg, repoKey: 'github.com/Owner/Other' });
    const url = new URL(a['WICKED_STORE_URL']!);
    // PgSchema::for_store(Graph, Some(...)), pg_spec.rs::tests::the_naming_rule.
    expect(url.searchParams.get('schema')).toBe('estate_graph__github_com_owner_wicked_estate_bca999ab');
    expect(url.searchParams.get('sslmode')).toBe('require');
    expect(a['WICKED_STORE_URL']).toBe(a['WICKED_ESTATE_DB']);
    expect(a['WICKED_STORE_URL']).toBe(estateRelayEnv(pg)['WICKED_STORE_URL']);
    expect(a['WICKED_STORE_URL']).not.toBe(b['WICKED_STORE_URL']);
    await defaultEstateInvoker()({ tool: 'SearchEntity', args: {}, scope: pg, timeoutMs: 2000 });
    const [, args, opts] = vi.mocked(cp.spawn).mock.calls.at(-1)!;
    expect(args).toEqual(['--readonly']);
    expect(JSON.stringify(args)).not.toContain('postgres://');
    expect(JSON.stringify(args)).not.toContain('fixture-password');
    expect(opts?.env?.['WICKED_STORE_URL']).toBe(a['WICKED_STORE_URL']);
  });

  it('current MCP legacy env selection refuses PG with its cause through /system, never empty coverage', async () => {
    // wicked-estate-mcp/src/main.rs resolve_db_path lines44-68: no explicit --db uses
    // the legacy DB env with runtime absent, then refuses a PG graph before reading stdin.
    const refusal = "WICKED_RUNTIME=team: wicked-estate-mcp cannot serve a Postgres store yet — the MCP async graph path and the memory/knowledge stores are SQLite-only today. Team mode currently covers the `wicked-estate` CLI and the store layer (see docs/team-runtime.md, 'MCP on Postgres' follow-up). Unset WICKED_RUNTIME (or set WICKED_RUNTIME=local) to serve the local store.";
    const script = join(root, 'legacy-refusal.cjs');
    writeFileSync(script, `
      const at=process.argv.indexOf('--db');
      const graph=at>=0?process.argv[at+1]:(process.env.WICKED_ESTATE_DB||'.wicked-estate/graph.db');
      if(graph.startsWith('postgres://')) process.stderr.write(${JSON.stringify(refusal)},()=>process.exit(1));
      else { process.stdin.resume(); process.stdin.on('end',()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:2,result:{content:[{type:'text',text:'{"total":0}'}],isError:false}})+'\\n')); }
    `);
    const actual = await vi.importActual<typeof cp>('node:child_process');
    vi.mocked(cp.spawn).mockImplementation((_file, args, opts) => actual.spawn(process.execPath, [script, ...args as string[]], opts));
    const pg = { ...scope, codeGraphDb: 'postgres://db.example/team?schema=chosen' };
    const row = await probeEstate({ memoryStore: { path: ':memory:', source: 'explicit', notice: null }, resolvable: () => true,
      call: async () => {
        const out = await defaultEstateInvoker()({ tool: 'memory.coverage', args: {}, scope: pg, timeoutMs: 2000 });
        return 'result' in out ? { result: out.result } : { error: out.rpcError };
      },
    });
    const [, args, opts] = vi.mocked(cp.spawn).mock.calls.at(-1)!;
    expect(args).toEqual(['--readonly']);
    expect(opts?.env?.['WICKED_STORE_URL']).toBe(pg.codeGraphDb);
    expect(opts?.env?.['WICKED_ESTATE_DB']).toBe(pg.codeGraphDb);
    expect(opts?.env?.['WICKED_RUNTIME']).toBeUndefined();
    expect(row.state).toBe('down');
    expect(row.reason).toContain('cannot serve a Postgres store yet');
    expect(String(row.details?.['error']).length).toBeLessThanOrEqual(200);
  });
  it.each(['upper', 'leading', 'trailing'] as const)('relay never places a formatted PG URL in argv: %s', async (format) => {
    const graph = 'postgres://user:fixture-password@db.example/team?schema=graph'; // ggignore: synthetic credential
    const supplied = format === 'upper' ? graph.replace('postgres:', 'POSTGRES:') : format === 'leading' ? ` ${graph}` : `${graph}\n`;
    const call = defaultEstateInvoker()({ tool: 'SearchEntity', args: {}, scope: { ...scope, codeGraphDb: supplied }, timeoutMs: 2000 });
    if (format === 'upper') {
      await expect(call).rejects.toThrow(/lowercase/);
      expect(cp.spawn).not.toHaveBeenCalled();
    } else {
      await call;
      const [, args, opts] = vi.mocked(cp.spawn).mock.calls.at(-1)!;
      expect(args).toEqual(['--readonly']);
      expect(opts?.env?.['WICKED_STORE_URL']).toBe(graph);
      expect(opts?.env?.['WICKED_ESTATE_DB']).toBe(graph);
    }
  });

  it.each([
    ['org/a-b', 'estate_graph__org_a_b_75b67ba1'],
    ['org/a_b', 'estate_graph__org_a_b_ebeff23c'],
    ['日本', 'estate_graph__44da6bbc'],
    [' github.com/Owner/Wicked-Estate\n', 'estate_graph__github_com_owner_wicked_estate_bca999ab'],
  ])('matches the Rust naming-rule vector %s', (repoKey, expected) => {
    const env = estateRelayEnv({ ...scope, repoKey, codeGraphDb: 'postgres://db.example/team' });
    expect(new URL(env['WICKED_STORE_URL']!).searchParams.get('schema')).toBe(expected);
  });

  it.each(['https://github.com/Owner/Wicked-Estate.git', 'git@github.com:Owner/Wicked-Estate.git', 'ssh://git@github.com/Owner/Wicked-Estate'])('uses the engine repo remote for %s, not its internal id or a supplied key', async (remote) => {
    const repoRemote = vi.fn(async () => remote);
    const relay = new EstateRelay({
      resolver: () => async () => JSON.stringify({ ...scope, repoKey: 'untrusted', codeGraphDb: 'postgres://db.example/team' }),
      repoRemote,
    });
    const resolved = await relay.resolve('fixture-token');
    expect(repoRemote).toHaveBeenCalledWith(scope.repoId);
    expect(resolved?.repoKey).toBe('github.com/owner/wicked-estate');
    expect(new URL(estateRelayEnv(resolved!)['WICKED_STORE_URL']!).searchParams.get('schema')).toBe('estate_graph__github_com_owner_wicked_estate_2a635fe6');
  });

  it('preserves an explicitly configured schema byte for byte and refuses an unscoped bare PG graph', () => {
    const spec = 'postgresql://db.example/team?schema=chosen_graph&sslmode=require';
    expect(estateRelayEnv({ ...scope, codeGraphDb: spec })['WICKED_STORE_URL']).toBe(spec);
    expect(() => estateRelayEnv({ ...scope, repoId: null, codeGraphDb: 'postgres://db.example/team' })).toThrow(/schema.*repo|repo.*schema/i);
    expect(estateRelayEnv({ ...scope, codeGraphDb: null })['WICKED_ESTATE_DB']).toBe(':memory:');
    expect(estateRelayEnv({ ...scope, codeGraphDb: null })['WICKED_STORE_URL']).toBeUndefined();
  });

  it('also separates direct Estate CLI children from Crew auth, including an executable override', () => {
    const env = { WICKED_RUNTIME: 'team', WICKED_STORE_URL: 'postgres://db.example/team?schema=ambient', WICKED_ESTATE_BIN: '/tools/custom-estate' };
    for (const file of ['wicked-estate', '/tools/wicked-estate.exe', '/tools/custom-estate']) {
      expect(childEnvFor(file, env)['WICKED_RUNTIME']).toBeUndefined();
      expect(childEnvFor(file, env)['WICKED_STORE_URL']).toBeUndefined();
    }
    expect(childEnvFor('node', env)['WICKED_RUNTIME']).toBe('team');
    expect(resolveAuthMode(env)).toBe('required');
  });

});
