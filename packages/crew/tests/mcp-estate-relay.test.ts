// wicked-core#1018 option A — the broker's estate relay (`mcp:estate/<tool>`, src/mcp/estate-relay.ts).
//
// A container seat has no estate of its own, so garden's shim sends its estate calls to the broker
// as `mcp:estate/<tool>`. These tests pin what the relay promises:
//   1. the token is resolved by the ENGINE (a fake here: only core's carriers can mint one; core's
//      `a_token_resolves_to_its_units_estate_scope_while_bound` pins the real resolver), and an
//      unknown token is a 401, an engine without the resolver a refusal;
//   2. only the read-only lookups and `proposal.submit` are relayed; a graph lookup needs the run's
//      code graph; a proposal needs a memory store to land in;
//   3. a recall's intent and a proposal's facets are the RUN's project and repo, never the worker's,
//      and a worker's provenance is dropped (the server stamps it from the unit);
//   4. sizes are clamped, a result over the bound is withheld, a deadline is a 504, and every call
//      spends the unit's budget and is recorded against its run; a landed proposal is audited;
//   5. the real invocation spawns `wicked-estate-mcp --readonly` with the run's graph (never the
//      daemon's boot store), this daemon's memory store and the unit's provenance;
//   6. no registered server may take the reserved name;
//   7. `rules.recall` is answered from the rules in force for the run's project (the set the rule judge reads),
//      never from the code graph, by id or whole, and an unreadable set is a failure, never "no rules".

import Fastify, { type FastifyInstance } from 'fastify';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { readInForce, type InForceRead } from '../src/decisions/consider.js';
import { LOCAL_ACTOR } from '../src/api/auth.js';
import { registerMcpRoutes } from '../src/api/mcp.js';
import type { ConformanceRule, McpCallRecord, McpCallResponse } from '../src/core/types.js';
import { McpBroker } from '../src/mcp/broker.js';
import { McpCallRecordFile } from '../src/mcp/call-records.js';
import { recallLearnings } from '../src/learnings/recall.js';
import {
  ARG_CAPS,
  defaultEstateInvoker,
  ESTATE_RELAY_MAX_RESULT_BYTES,
  EstateRelay,
  estateRelayEnv,
  estateRefusal,
  scopeEstateArgs,
  type EstateProposalLanded,
  type EstateRelayAnswer,
  type EstateRelayInvocation,
  type EstateUnitScope,
} from '../src/mcp/estate-relay.js';
import { McpRegistry, McpRegistryError } from '../src/mcp/registry.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import { removeScratch } from './setup/scratch.js';

const UNIT = { runId: 'run-b445', ord: 4, attempt: 1, phase: 'unit-4', seat: 'pi' };
const SCOPED: EstateUnitScope = { unit: UNIT, projectId: 'proj_abc', repoId: 'repo-core', codeGraphDb: '/state/repo-graphs/k1/estate.db' };
const BARE: EstateUnitScope = { unit: UNIT, projectId: null, repoId: null, codeGraphDb: null };

function envelope(payload: unknown, diagnostics?: string): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: JSON.stringify(payload) }];
  if (diagnostics !== undefined) content.push({ type: 'text', text: diagnostics });
  return { content, isError: false };
}

describe('scopeEstateArgs: the run decides project and repo, never the worker', () => {
  it("crew#2135: a recall's intent is the run's project and repo alone, and a worker's scope and scope_prefix never reach estate", () => {
    const out = scopeEstateArgs('memory.recall', { query: 'q', seeds: ['s'], token_budget: 1e9, scope: 'org:acme', scope_prefix: '', intent: { project: 'someone-else', cli: 'pi' } }, SCOPED);
    // scope_prefix "" is estate's root subtree (every scope); the worker's own axis (cli) would widen what estate admits.
    expect(out).toEqual({ intent: { project: 'proj_abc', repo: 'repo-core' }, query: 'q', seeds: ['s'], token_budget: 16_000 });
  });

  it('removes a project or repo axis the run has none for, so no other project is reachable', () => {
    const out = scopeEstateArgs('memory.recall', { query: 'q', intent: { project: 'someone-else', repo: 'x' } }, BARE);
    expect(out['intent']).toEqual({});
  });

  it("files a proposal under the run's project and repo and drops the worker's provenance", () => {
    const out = scopeEstateArgs(
      'proposal.submit',
      { kind_type: 'memory', payload: { content: 'c' }, facets: { project: 'forged', repo: 'forged' }, provenance: { run_id: 'forged' } },
      SCOPED,
    );
    expect(out['facets']).toEqual({ project: 'proj_abc', repo: 'repo-core' });
    expect(out).not.toHaveProperty('provenance');
  });

  it("keeps the worker's own project on a proposal only when the run is filed into none", () => {
    const out = scopeEstateArgs('proposal.submit', { kind_type: 'memory', payload: {}, facets: { project: 'wicked', repo: 'x' } }, BARE);
    expect(out['facets']).toEqual({ project: 'wicked' });
  });

  it('crew#2099: a relayed memory proposal is filed with reach "project", whatever the worker asked (only the operator widens one, at accept)', () => {
    for (const reach of ['operator', 'pattern', 'project', undefined]) {
      const payload = { content: 'c', tier: 'semantic', ...(reach !== undefined ? { reach } : {}) };
      const out = scopeEstateArgs('proposal.submit', { kind_type: 'memory', payload, facets: {} }, SCOPED);
      expect(out['payload'], String(reach)).toEqual({ content: 'c', tier: 'semantic', reach: 'project' });
      expect(out['facets']).toEqual({ project: 'proj_abc', repo: 'repo-core' });
    }
  });

  it("crew#2096: a memory from a run filed into no project but on a repo is keyed on the run's repo alone, never the worker's project", () => {
    const capture: EstateUnitScope = { ...BARE, repoId: 'tiny-math-sui' };
    const facets = { project: 'tiny-math-sui.wicked', repo: 'tiny-math-sui' };
    expect(scopeEstateArgs('proposal.submit', { kind_type: 'memory', payload: {}, facets }, capture)['facets']).toEqual({ repo: 'tiny-math-sui' });
    // A policy's project facet is resolved against the known projects when it lands (crew#1774), so it is left as filed.
    expect(scopeEstateArgs('proposal.submit', { kind_type: 'policy:architecture', payload: {}, facets }, capture)['facets']).toEqual(facets);
  });

  it("crew#2130 D2: memory.list is admission on the run's project and repo alone; nothing the worker sends reaches estate", () => {
    const out = scopeEstateArgs('memory.list', { scope_prefix: '', retired: true, admit_for: { scope: 'org:acme', intent: { project: 'other', cli: 'pi' } }, limit: 5 }, SCOPED);
    // R-A: the worker's scope and its other axes (cli) would widen what estate admits; neither is sent.
    expect(out).toEqual({ admit_for: { intent: { project: 'proj_abc', repo: 'repo-core' } } });
    expect(scopeEstateArgs('memory.list', { admit_for: { scope: 'org:acme', intent: { cli: 'pi' } } }, { ...SCOPED, projectId: null })).toEqual({ admit_for: { intent: { repo: 'repo-core' } } });
    // No admit_for at all still lists only what recall would admit for the run, never the whole store.
    expect(scopeEstateArgs('memory.list', {}, BARE)).toEqual({ admit_for: { intent: {} } });
  });

  it("crew#2130 D2: knowledge.recall_about_code carries crew's visible set, never the worker's, and at most 200 code ids", () => {
    const ids = Array.from({ length: 500 }, (_, i) => `sym-${i}`);
    const out = scopeEstateArgs('knowledge.recall_about_code', { code_ids: ids, visible: ['source:elsewhere'] }, SCOPED, ['repo:repo-core']);
    expect(out['visible']).toEqual(['repo:repo-core']);
    expect(out['code_ids']).toEqual(ids.slice(0, ARG_CAPS['code_ids']));
  });

  it('lowers every capped size argument to its cap and leaves smaller ones alone', () => {
    const out = scopeEstateArgs('BlastRadius', { symbol: 's', depth: 99, limit: 5, token_budget: 1e9 }, SCOPED);
    expect(out).toEqual({ symbol: 's', depth: ARG_CAPS['depth'], limit: 5, token_budget: ARG_CAPS['token_budget'] });
  });
});

describe('estateRefusal: what the relay never makes', () => {
  const store = (present: boolean) => () => present;
  it('refuses a tool off the list (a write, an approval) by name', () => {
    for (const tool of ['memory.capture', 'proposal.approve', 'knowledge.ingest', 'memory.coverage', 'SemanticSearch']) {
      expect(estateRefusal(tool, SCOPED, '/m.db', store(true))?.ruleId).toBe('estate:not-relayed');
    }
  });
  it('refuses a graph lookup for a run with no code graph, and relays memory and knowledge recall and the rules in force', () => {
    expect(estateRefusal('BlastRadius', BARE, '/m.db', store(true))?.ruleId).toBe('estate:no-code-graph');
    expect(estateRefusal('rules.recall', BARE, '/m.db', store(true))).toBeNull();
    expect(estateRefusal('memory.recall', BARE, '/m.db', store(true))).toBeNull();
    expect(estateRefusal('knowledge.recall', BARE, '/m.db', store(true))).toBeNull();
    expect(estateRefusal('BlastRadius', SCOPED, '/m.db', store(true))).toBeNull();
  });
  it("(wicked-garden#1652) relays ExportScope as a graph lookup: answered on the run's graph, refused without one", () => {
    expect(estateRefusal('ExportScope', SCOPED, '/m.db', store(true))).toBeNull();
    expect(estateRefusal('ExportScope', BARE, '/m.db', store(true))?.ruleId).toBe('estate:no-code-graph');
  });
  it('crew#2130 D2: relays memory.list, proposal.list and knowledge.recall_about_code; refuses the coverage counts with a remedy that names the read to use', () => {
    for (const tool of ['memory.list', 'proposal.list', 'knowledge.recall_about_code']) {
      expect(estateRefusal(tool, BARE, '/m.db', store(true)), tool).toBeNull();
    }
    const mem = estateRefusal('memory.coverage', SCOPED, '/m.db', store(true));
    expect(mem?.ruleId).toBe('estate:not-relayed');
    expect(mem?.reason).toMatch(/every project's memories/);
    expect(mem?.remedy).toMatch(/memory\.list/);
    const know = estateRefusal('knowledge.coverage', SCOPED, '/m.db', store(true));
    expect(know?.ruleId).toBe('estate:not-relayed');
    expect(know?.remedy).toMatch(/knowledge\.recall/);
    // An inherited object key is not a tool name with a remedy.
    expect(estateRefusal('constructor', SCOPED, '/m.db', store(true))?.ruleId).toBe('estate:not-relayed');
  });
  it("crew#2130: relays FetchContent and ContextBundle as graph lookups: answered on the run's graph, refused without one", () => {
    for (const tool of ['FetchContent', 'ContextBundle']) {
      expect(estateRefusal(tool, SCOPED, '/m.db', store(true)), tool).toBeNull();
      expect(estateRefusal(tool, BARE, '/m.db', store(true))?.ruleId, tool).toBe('estate:no-code-graph');
    }
  });
  it('crew#2099: refuses a memory proposal from a run with no project and no repo (it would apply in every project once approved)', () => {
    const memory = { kind_type: 'memory', payload: { content: 'c' } };
    expect(estateRefusal('proposal.submit', BARE, '/m.db', store(true), memory)?.ruleId).toBe('estate:unscoped-memory');
    // Named before a missing store: creating the store would not let it land.
    expect(estateRefusal('proposal.submit', BARE, '/m.db', store(false), memory)?.ruleId).toBe('estate:unscoped-memory');
    expect(estateRefusal('proposal.submit', { ...BARE, repoId: 'r' }, '/m.db', store(true), memory)).toBeNull();
    expect(estateRefusal('proposal.submit', { ...BARE, projectId: 'proj_a' }, '/m.db', store(true), memory)).toBeNull();
    expect(estateRefusal('proposal.submit', BARE, '/m.db', store(true), { kind_type: 'policy:architecture', payload: {} })).toBeNull();
    expect(estateRefusal('memory.recall', BARE, '/m.db', store(true), memory)).toBeNull();
  });

  it('refuses a proposal when this daemon has no memory store for it to land in', () => {
    expect(estateRefusal('proposal.submit', SCOPED, '/m.db', store(false))?.ruleId).toBe('estate:no-memory-store');
    expect(estateRefusal('proposal.submit', SCOPED, '/m.db', store(true))).toBeNull();
  });
  it('lets Estate check a configured PG proposal store instead of statting its URL as a local file', () => {
    expect(estateRefusal('proposal.submit', SCOPED, 'postgres://db.example/team?schema=memories', () => false)).toBeNull();
  });
});

describe('estateRelayEnv: which store, whose provenance', () => {
  it('does not let Crew team auth replace the run graph with an ambient team store', () => {
    const base = { WICKED_RUNTIME: 'team', WICKED_STORE_URL: 'postgres://db.example/team?schema=shared_graph' };
    const env = estateRelayEnv(SCOPED, base);
    expect(env['WICKED_RUNTIME']).toBeUndefined();
    expect(env['WICKED_STORE_URL']).toBeUndefined();
    expect(env['WICKED_ESTATE_DB']).toBe(SCOPED.codeGraphDb);
    expect(base.WICKED_RUNTIME).toBe('team');
  });

  it("opens the run's graph (never the daemon's boot store) and stamps the unit's provenance", () => {
    const env = estateRelayEnv(SCOPED, { WICKED_ESTATE_DB: '/daemon/core.db', WICKED_RUN_PROJECT: 'leaked', WICKED_MEMORY_DB: '/mem/memory.db', PATH: '/bin' });
    expect(env['WICKED_ESTATE_DB']).toBe('/state/repo-graphs/k1/estate.db');
    expect(env['WICKED_MEMORY_DB']).toBe('/mem/memory.db');
    expect([env['WICKED_RUN_ID'], env['WICKED_RUN_UNIT'], env['WICKED_RUN_AGENT']]).toEqual(['run-b445', '4', 'pi']);
    expect(env['WICKED_RUN_PROJECT']).toBeUndefined();
  });
  it('opens no graph at all for a run that has none', () => {
    expect(estateRelayEnv(BARE, { WICKED_ESTATE_DB: '/daemon/core.db' })['WICKED_ESTATE_DB']).toBe(':memory:');
  });
});

describe('the broker relays mcp:estate/<tool>', () => {
  let base: string;
  let app: FastifyInstance;
  let records: McpCallRecordFile;
  let published: McpCallRecord[];
  let invocations: EstateRelayInvocation[];
  let landed: EstateProposalLanded[];
  let answer: (call: EstateRelayInvocation) => Promise<EstateRelayAnswer>;
  let scope: EstateUnitScope;
  let resolverPresent: boolean;
  let memoryStorePresent: boolean;
  let visibleSet: string[] | undefined;
  let relayTimeoutMs: number | undefined;

  async function boot(budgetPerUnit = 200, rules?: (projectId: string | null) => Promise<InForceRead>): Promise<void> {
    const relay = new EstateRelay({
      ...(rules !== undefined ? { rules } : {}),
      ...(visibleSet !== undefined ? { visible: async () => visibleSet! } : {}),
      resolver: () =>
        resolverPresent
          ? async (requestJson: string) => {
              const { token } = JSON.parse(requestJson) as { token: string };
              if (token !== 'wmt_good') throw new Error('invalid_token: the MCP token is not bound to a running unit');
              return JSON.stringify(scope);
            }
          : null,
      invoke: async (call) => {
        invocations.push(call);
        return answer(call);
      },
      memoryDb: () => '/daemon/memory.db',
      exists: () => memoryStorePresent,
      onProposal: (p) => landed.push(p),
      ...(relayTimeoutMs !== undefined ? { timeoutMs: relayTimeoutMs } : {}),
    });
    const broker = new McpBroker({
      registry: { resolveCall: async () => null, callSecret: async () => ({ secret: null, missing: false }) } as never,
      // A gate is never consulted for an estate call: the relay judges it (wicked-core#1018).
      engine: () => null,
      records,
      budgetPerUnit,
      publish: (r) => {
        published.push(r);
      },
      estate: relay,
    });
    app = Fastify();
    registerMcpRoutes(app, { broker, audit: AuditLog.noop(), actorOf: () => LOCAL_ACTOR });
    await app.ready();
  }

  async function call(subject: string, args: Record<string, unknown> = {}, token = 'wmt_good') {
    const res = await app.inject({ method: 'POST', url: '/api/v1/mcp/call', payload: { token, subject, args } });
    return { status: res.statusCode, body: res.json() as McpCallResponse & { code?: string } };
  }

  function recorded(): McpCallRecord[] {
    return readFileSync(records.path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as McpCallRecord);
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'crew-estate-relay-'));
    records = new McpCallRecordFile(join(base, 'mcp'));
    published = [];
    invocations = [];
    landed = [];
    scope = SCOPED;
    resolverPresent = true;
    memoryStorePresent = true;
    visibleSet = undefined;
    relayTimeoutMs = undefined;
    answer = async () => ({ result: envelope({ dependents: ['a', 'b'] }, 'STALENESS: 0 commits behind') });
  });

  afterEach(async () => {
    await app?.close();
    removeScratch(base);
  });

  it('answers a graph lookup with the envelope as estate wrote it, diagnostics included, recorded against the run', async () => {
    await boot();
    const r = await call('mcp:estate/BlastRadius', { symbol: 'arm_worker_mcp_channel', depth: 50 });
    expect(r.status).toBe(200);
    expect(r.body.outcome).toBe('ok');
    expect(r.body.result).toEqual(envelope({ dependents: ['a', 'b'] }, 'STALENESS: 0 commits behind'));
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.args).toEqual({ symbol: 'arm_worker_mcp_channel', depth: ARG_CAPS['depth'] });
    expect(invocations[0]?.scope).toEqual(SCOPED);
    const [rec] = recorded();
    expect(rec?.traceId).toBe('run-b445');
    expect(rec?.parentSpanId).toBe('4:1');
    expect(rec?.outcome).toBe('ok');
    expect(rec?.decision.by).toBe('broker:estate');
    expect(rec?.attrs['mcp.subject']).toBe('mcp:estate/BlastRadius');
    expect(rec?.attrs['mcp.class']).toBe('read');
    expect(rec?.attrs['wicked.seat']).toBe('pi');
    expect(published).toHaveLength(1);
    expect(r.body.callId).toBe(rec?.spanId);
  });

  it("(wicked-garden#1652) relays a real ExportScope page whole, with the seat's head and cursor untouched, and estate's refusal as a tool error", async () => {
    await boot();
    // Page 1 of 6 exactly as wicked-estate-mcp wrote it (40-hex head and revision, a cursor, 78 node records, the
    // STALENESS line): the scrub must hand it over unchanged, or garden refuses the scope.
    const page = JSON.parse(readFileSync(new URL('./fixtures/estate-export-scope/hub-page-1.json', import.meta.url), 'utf8')) as {
      args: Record<string, unknown>;
      envelope: Record<string, unknown>;
    };
    const args = { ...page.args, cursor: 'p1.78-0.b681500b2202f2ec' };
    answer = async () => ({ result: page.envelope });
    const ok = await call('mcp:estate/ExportScope', args);
    expect(ok.body.outcome).toBe('ok');
    expect(ok.body.result).toEqual(page.envelope);
    expect(invocations[0]?.tool).toBe('ExportScope');
    expect(invocations[0]?.args).toEqual(args);
    expect(invocations[0]?.scope).toEqual(SCOPED);
    expect(recorded().at(-1)?.outcome).toBe('ok');
    // The relay's depth cap still applies: a deeper request reaches estate at 12, and estate's echo says 12, which
    // garden refuses as a changed request.
    await call('mcp:estate/ExportScope', { ...args, depth: 14 });
    expect(invocations[1]?.args['depth']).toBe(ARG_CAPS['depth']);
    const refusal = 'ExportScope refused: stale graph: it was indexed at b, and your tree is at a';
    answer = async () => ({ result: { content: [{ type: 'text', text: refusal }], isError: true } });
    const stale = await call('mcp:estate/ExportScope', args);
    expect(stale.body.outcome).toBe('ok');
    expect(stale.body.result).toEqual({ content: [{ type: 'text', text: refusal }], isError: true });
    expect(recorded().at(-1)?.status.errorClass).toBe('tool_error');
  });

  it("crew#2130: FetchContent and ContextBundle reach estate on the run's graph, with the worker's seed and a capped budget", async () => {
    await boot();
    // As estate answers FetchContent (wicked-estate-retrieve FetchContent::invoke): the stored slice, file:line, and
    // the staleness and privacy diagnostics.
    const fetched = { found: true, symbol: 'rust:crate/src/lib.rs#fn:arm', name: 'arm', file: 'src/lib.rs', line: 12, source: 'fn arm() -> u32 { 7 }' };
    answer = async () => ({ result: envelope(fetched, 'STALENESS: 0 commits behind') });
    const f = await call('mcp:estate/FetchContent', { symbol: fetched.symbol });
    expect(f.status).toBe(200);
    expect(f.body.outcome).toBe('ok');
    expect(f.body.result).toEqual(envelope(fetched, 'STALENESS: 0 commits behind'));
    expect(invocations[0]).toMatchObject({ tool: 'FetchContent', args: { symbol: fetched.symbol }, scope: SCOPED });
    answer = async () => ({ result: envelope({ seed: 'arm', included: 3, omitted: 0, context: 'fn arm() -> u32 { 7 }' }) });
    const b = await call('mcp:estate/ContextBundle', { query: 'arm', budget: 1e9 });
    expect(b.body.outcome).toBe('ok');
    expect(invocations[1]).toMatchObject({ tool: 'ContextBundle', args: { query: 'arm', budget: ARG_CAPS['budget'] }, scope: SCOPED });
    expect(recorded().map((r) => r.attrs['mcp.subject'])).toEqual(['mcp:estate/FetchContent', 'mcp:estate/ContextBundle']);
  });

  it('crew#2130: a run with no code graph gets neither, and estate is not asked', async () => {
    scope = BARE;
    await boot();
    for (const tool of ['FetchContent', 'ContextBundle']) {
      const r = await call(`mcp:estate/${tool}`, { symbol: 's' });
      expect(r.body.outcome, tool).toBe('denied');
      expect(r.body.ruleIds, tool).toEqual(['estate:no-code-graph']);
    }
    expect(invocations).toEqual([]);
  });

  it("crew#2130: the broker's token-shape scrub covers FetchContent and ContextBundle answers too", async () => {
    await boot();
    // A made-up bearer value inside a slice: the broker's value-shape layer replaces it (not a real secret). Estate's
    // store-time redaction is the main layer for source text (estate-relay-real-binary.test.ts); this one catches token
    // shapes only.
    const leaky = 'const auth = "Bearer abcdefghijklmnop0123";'; // ggignore: made-up test value
    for (const tool of ['FetchContent', 'ContextBundle']) {
      answer = async () => ({ result: envelope({ found: true, source: leaky, context: leaky }) });
      const r = await call(`mcp:estate/${tool}`, { symbol: 's' });
      expect(r.body.outcome, tool).toBe('ok');
      const text = JSON.stringify(r.body.result);
      expect(text, tool).not.toContain('abcdefghijklmnop0123');
      expect(text, tool).toContain('[REDACTED:bearer]');
    }
  });

  it('crew#2130 D2: knowledge.recall_about_code releases only items inside the visible set, and ignores a visible the seat sends', async () => {
    visibleSet = ['repo:repo-core', 'source:support'];
    // Estate answers an item outside the set anyway (a store that ignored visible): the relay's release check drops it.
    answer = async () => ({ result: envelope({ items: [{ id: 'k1', deps: ['source:support'] }, { id: 'k2', deps: ['source:billing'] }] }) });
    await boot();
    const r = await call('mcp:estate/knowledge.recall_about_code', { code_ids: ['sym-1'], visible: ['source:billing'] });
    expect(r.body.outcome).toBe('ok');
    expect(invocations[0]?.args['visible']).toEqual(['repo:repo-core', 'source:support']);
    const text = JSON.stringify(r.body.result);
    expect(text).toContain('k1');
    expect(text).not.toContain('k2');
    // An answer with no items list is withheld, never passed unchecked.
    answer = async () => ({ result: envelope({ hits: [{ id: 'k2' }] }) });
    const bad = await call('mcp:estate/knowledge.recall_about_code', { code_ids: ['sym-1'] });
    expect(bad.body.outcome).toBe('withheld');
    expect(JSON.stringify(bad.body)).not.toContain('k2');
  });

  it("crew#2130 D2: proposal.list releases only this run's own proposals; an answer it cannot check is withheld", async () => {
    const mine = { id: 'p1', kind_type: 'memory', provenance: { run_id: 'run-b445', run_unit: '4' }, state: 'pending' };
    const theirs = { id: 'p2', kind_type: 'memory', provenance: { run_id: 'run-other', run_unit: '1' }, state: 'pending' };
    const unstamped = { id: 'p3', kind_type: 'memory', state: 'pending' };
    answer = async () => ({ result: envelope({ proposals: [mine, theirs, unstamped] }, 'a diagnostics line') });
    await boot();
    const r = await call('mcp:estate/proposal.list', { state: 'pending' });
    expect(r.body.outcome).toBe('ok');
    expect(r.body.result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ proposals: [mine] }) }], isError: false });
    answer = async () => ({ result: { content: [{ type: 'text', text: 'not json' }], isError: false } });
    const bad = await call('mcp:estate/proposal.list', {});
    expect(bad.body.outcome).toBe('withheld');
    expect(bad.body.ruleIds).toEqual(['estate:own-proposals']);
  });

  it("crew#2130 D2: memory.list reaches estate as admission on the run's facets, never the whole-store inventory", async () => {
    answer = async () => ({ result: envelope({ items: [] }) });
    await boot();
    const r = await call('mcp:estate/memory.list', { scope_prefix: '', retired: true });
    expect(r.body.outcome).toBe('ok');
    expect(invocations[0]?.args).toEqual({ admit_for: { intent: { project: 'proj_abc', repo: 'repo-core' } } });
  });

  it("crew#2130 D2 R-A: memory.list releases only what launch recall could brief the run with, even when estate lists the whole store", async () => {
    // An estate that predates admit_for ignores it and answers the whole store (estate memory.list's default inventory):
    // the run's approved learnings sit beside another project's, another repo's, and memories nobody approved.
    const item = (memory_id: string, facets: unknown) => ({ memory_id, scope: 'project:x', content: `content of ${memory_id}`, tier: 'semantic', facets, created_at: 1 });
    const mine = item('proposal:p-mine', { project: 'proj_abc', repo: 'repo-core' });
    const general = item('proposal:p-general', {});
    const projectWide = item('proposal:p-project', { project: 'proj_abc' });
    const theirs = [
      item('proposal:p-other-project', { project: 'proj_other', repo: 'repo-core' }),
      item('proposal:p-other-repo', { project: 'proj_abc', repo: 'repo-billing' }),
      item('m-unapproved', { project: 'proj_abc', repo: 'repo-core' }),
      item('proposal:', {}),
      item('proposal:p-no-facets', 'not-an-object'),
      { memory_id: 'proposal:p-shapeless' },
    ];
    answer = async () => ({ result: envelope({ items: [mine, ...theirs, general, projectWide] }, 'a diagnostics line') });
    await boot();
    const r = await call('mcp:estate/memory.list', {});
    expect(r.body.outcome).toBe('ok');
    expect(r.body.result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ items: [mine, general, projectWide] }) }], isError: false });
    const released = (JSON.parse((r.body.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}') as { items: Array<{ memory_id: string }> }).items;
    expect(released.map((m) => m.memory_id)).toEqual(['proposal:p-mine', 'proposal:p-general', 'proposal:p-project']);
    // An answer with no items list is withheld (fail closed), with a remedy the seat can act on.
    answer = async () => ({ result: { content: [{ type: 'text', text: JSON.stringify({ memories: [mine] }) }], isError: false } });
    const bad = await call('mcp:estate/memory.list', {});
    expect(bad.body.outcome).toBe('withheld');
    expect(bad.body.ruleIds).toEqual(['estate:run-memories']);
    expect(bad.body.remedy).toMatch(/memory\.recall/);
  });

  it("crew#2135: memory.recall releases only memories in the run's own list (approved, applying to the run), whatever estate recalled", async () => {
    // Estate's recall items carry no facets (estate tools/memory.rs dispatch_recall), so the relay checks them against
    // the run's memory.list. Here estate recalls across scopes and projects, as a seat's scope_prefix "" or an estate
    // that ignores intent would.
    const recalled = (memory_id: string) => ({ memory_id, scope: 'project:x', content: `recalled ${memory_id}`, tier: 'semantic', score: 1, kind: 'fact', created_at: 1 });
    const listed = (memory_id: string, facets: unknown) => ({ memory_id, scope: 'project:x', content: `listed ${memory_id}`, tier: 'semantic', facets, created_at: 1 });
    const store = [
      listed('proposal:p-mine', { project: 'proj_abc', repo: 'repo-core' }),
      listed('proposal:p-general', {}),
      listed('proposal:p-other-project', { project: 'proj_other' }),
      listed('m-unapproved', { repo: 'repo-core' }),
    ];
    // Recall names a memory by its graph node id (`mem synthetic <memory_id>:`, the estate 0.39.2 wire); the bare id and
    // that form both match, and nothing else does (a near miss of the form included).
    const ids = ['mem synthetic proposal:p-mine:', 'proposal:p-other-project', 'mem synthetic m-unapproved:', 'proposal:p-general', 'proposal:p-not-listed', 'mem synthetic proposal:p-mine:x'];
    let list: () => Promise<EstateRelayAnswer> = async () => ({ result: envelope({ items: store }) });
    answer = async (c) => (c.tool === 'memory.list' ? list() : { result: envelope({ items: ids.map(recalled) }, 'a diagnostics line') });
    await boot();
    const r = await call('mcp:estate/memory.recall', { query: 'q', scope_prefix: '', scope: 'org:acme', intent: { cli: 'pi' } });
    expect(r.body.outcome).toBe('ok');
    expect(invocations.map((i) => [i.tool, i.args])).toEqual([
      ['memory.recall', { intent: { project: 'proj_abc', repo: 'repo-core' }, query: 'q' }],
      ['memory.list', { admit_for: { intent: { project: 'proj_abc', repo: 'repo-core' } } }],
    ]);
    // Ranked as estate recalled them, with only the run's approved learnings left.
    expect(r.body.result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ items: [recalled('mem synthetic proposal:p-mine:'), recalled('proposal:p-general')] }) }], isError: false });

    // No list to check against (an RPC error, a list the relay cannot read, a transport failure): withheld, never passed.
    for (const broken of [
      async () => ({ rpcError: { code: -32603, message: 'store unavailable' } }),
      async () => ({ result: { content: [{ type: 'text', text: 'not json' }], isError: false } }),
      async () => {
        throw new Error('wicked-estate-mcp exited');
      },
    ] as Array<() => Promise<EstateRelayAnswer>>) {
      list = broken;
      const bad = await call('mcp:estate/memory.recall', { query: 'q' });
      expect(bad.body.outcome).toBe('withheld');
      expect(bad.body.ruleIds).toEqual(['estate:run-memories']);
      expect(JSON.stringify(bad.body)).not.toContain('recalled proposal:');
    }
    // A recall answer the relay cannot read is withheld too.
    list = async () => ({ result: envelope({ items: store }) });
    answer = async (c) => (c.tool === 'memory.list' ? list() : { result: envelope({ memories: ids.map(recalled) }) });
    expect((await call('mcp:estate/memory.recall', { query: 'q' })).body.outcome).toBe('withheld');
  });

  it("crew#2135 R-A: a recall and its list check share one relay deadline, so the seat's answer never outlasts a single call", async () => {
    // Each read alone is inside the deadline; together they are not. The list gets only what is left, and a recall
    // whose check cannot finish in that time is withheld rather than answered late (garden's broker client waits 35 s
    // against the relay's 30 s).
    relayTimeoutMs = 200;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const item = { memory_id: 'proposal:p1', content: 'c', facets: {} };
    // How long the recall really took, read the way the broker reads its deadline (Date.now). A 120 ms timer can end
    // after 119 ms of Date.now (CI read 81 against `<= 200 - 120`), so the bound is the measured time,
    // not the timer's nominal length.
    let recallTook = 0;
    answer = async (c) => {
      const start = Date.now();
      await sleep(c.tool === 'memory.recall' ? 120 : 1_000);
      if (c.tool === 'memory.recall') recallTook = Date.now() - start;
      return { result: envelope({ items: [item] }) };
    };
    await boot();
    const t0 = Date.now();
    const slow = await call('mcp:estate/memory.recall', { query: 'q' });
    expect(slow.body.outcome).toBe('withheld');
    expect(slow.body.ruleIds).toEqual(['estate:run-memories']);
    // It answers at the deadline, not when the slow list would have (120 + 1000 ms).
    expect(Date.now() - t0).toBeLessThan(800);
    expect(invocations[1]?.tool).toBe('memory.list');
    // The broker started its clock before the recall began and read it after the recall ended, so the list's budget is
    // at most the deadline less what the recall measurably took (and the recall took most of it).
    expect(recallTook).toBeGreaterThanOrEqual(100);
    expect(invocations[1]?.timeoutMs).toBeLessThanOrEqual(200 - recallTook);
    // The same two reads inside the deadline answer.
    answer = async () => {
      await sleep(10);
      return { result: envelope({ items: [item] }) };
    };
    expect((await call('mcp:estate/memory.recall', { query: 'q' })).body.outcome).toBe('ok');
  });

  it('lands a proposal under the run, scoped, and hands it to the audit hook', async () => {
    answer = async () => ({ result: envelope({ id: 'prop-123' }) });
    await boot();
    const r = await call('mcp:estate/proposal.submit', {
      kind_type: 'memory',
      payload: { content: 'the container floor reaches estate through the broker', tier: 'semantic' },
      facets: { project: 'forged' },
    });
    expect(r.status).toBe(200);
    expect(invocations[0]?.args['facets']).toEqual({ project: 'proj_abc', repo: 'repo-core' });
    expect(landed).toEqual([{ ...UNIT, proposalId: 'prop-123', kindType: 'memory', callId: r.body.callId }]);
    expect(recorded()[0]?.attrs['mcp.class']).toBe('write');
  });

  it("crew#2096 + wicked-program#3: a repo capture's approved learning comes back in every run on that repo (in any project, or in none), and no project's learning crosses into another", async () => {
    // Estate stores what the relay sends: approving a memory proposal writes the memory `proposal:<id>` with the
    // proposal's facets as filed (wicked-estate crates/wicked-estate-memory/src/proposal.rs approve_proposal, reach
    // "project"); memory.list then reads it back (the :7742 sweep row: proposal:01a24cf0, its facets as filed).
    const filed: Array<{ id: string; content: string; facets: unknown }> = [];
    answer = async (c) => {
      const id = `p${filed.length + 1}`;
      filed.push({ id, content: String((c.args['payload'] as Record<string, unknown>)['content']), facets: c.args['facets'] });
      return { result: envelope({ id }) };
    };
    await boot();
    const sum = 'In tiny-math-sui, sum() skips index 0 on purpose: index 0 holds the count.';
    const billing = 'Project B only: the billing schema is frozen until the audit closes.';
    // "Add a repository" with capture on: a capture run with no project on the registered repo, whose seat names a
    // project of its own (the sweep's capture filed project "tiny-math-sui.wicked").
    scope = { unit: { ...UNIT, runId: 'run-capture' }, projectId: null, repoId: 'tiny-math-sui', codeGraphDb: null };
    const a = await call('mcp:estate/proposal.submit', {
      kind_type: 'memory',
      payload: { content: sum, tier: 'semantic', reach: 'project' },
      facets: { project: 'tiny-math-sui.wicked', repo: 'tiny-math-sui' },
    });
    // A run filed in project B learns something private to B; its seat names project A's id and repo.
    scope = { unit: { ...UNIT, runId: 'run-b' }, projectId: 'proj_b', repoId: 'billing-svc', codeGraphDb: null };
    const b = await call('mcp:estate/proposal.submit', {
      kind_type: 'memory',
      payload: { content: billing, tier: 'semantic', reach: 'project' },
      facets: { project: 'proj_a', repo: 'tiny-math-sui' },
    });
    // And project B's run on the SAME repo learns something private to B.
    const sameRepo = 'Project B only: its sum() callers pass a pre-counted list.';
    scope = { unit: { ...UNIT, runId: 'run-b2' }, projectId: 'proj_b', repoId: 'tiny-math-sui', codeGraphDb: null };
    const b2 = await call('mcp:estate/proposal.submit', {
      kind_type: 'memory',
      payload: { content: sameRepo, tier: 'semantic', reach: 'project' },
      facets: { project: 'tiny-math-sui.wicked', repo: 'tiny-math-sui' },
    });
    expect([a.body.outcome, b.body.outcome, b2.body.outcome]).toEqual(['ok', 'ok', 'ok']);
    expect(filed.map((f) => f.facets)).toEqual([{ repo: 'tiny-math-sui' }, { project: 'proj_b', repo: 'billing-svc' }, { project: 'proj_b', repo: 'tiny-math-sui' }]);
    // Both approved, then every later launch reads the store through the launch hook.
    const memoryList = async (tool: string) => {
      expect(tool).toBe('memory.list');
      return { items: filed.map((f, i) => ({ memory_id: `proposal:${f.id}`, content: f.content, facets: f.facets, created_at: i + 1 })) };
    };
    const brief = async (repo: string | null, project: string | null) => (await recallLearnings(memoryList, 'Is the sum() loop right?', repo, project)).problem;
    // Project A on the repo: the capture's learning is in its brief; neither of B's is, the one on the same repo included.
    const inA = await brief('tiny-math-sui', 'proj_a');
    expect(inA).toContain(sum);
    expect(inA).not.toContain(billing);
    expect(inA).not.toContain(sameRepo);
    // Project B on the same repo gets the capture's learning and its own; on its other repo, only that repo's.
    const inBSame = await brief('tiny-math-sui', 'proj_b');
    expect(inBSame).toContain(sum);
    expect(inBSame).toContain(sameRepo);
    expect(inBSame).not.toContain(billing);
    const inB = await brief('billing-svc', 'proj_b');
    expect(inB).toContain(billing);
    expect(inB).not.toContain(sum);
    expect(inB).not.toContain(sameRepo);
    // A run on the repo filed into no project gets the repo's learning, never a project's.
    const unfiled = await brief('tiny-math-sui', null);
    expect(unfiled).toContain(sum);
    expect(unfiled).not.toContain(sameRepo);
    // None reaches a run on another repo, a repo-less run in any project, or a repo-less run filed in no project.
    for (const [repo, project] of [['other-repo', 'proj_c'], ['other-repo', 'proj_a'], [null, 'proj_a'], [null, 'proj_b'], [null, null], ['other-repo', null]] as const) {
      expect(await brief(repo, project), `${repo} in ${project}`).toBe('Is the sum() loop right?');
    }
  });

  it("hands estate's JSON-RPC error back as a tool error that keeps its code (-32602 = fix the args)", async () => {
    answer = async () => ({ rpcError: { code: -32602, message: 'invalid memory tier "durable"' } });
    await boot();
    const r = await call('mcp:estate/proposal.submit', { kind_type: 'memory', payload: { tier: 'durable' } });
    expect(r.status).toBe(200);
    expect(r.body.result).toEqual({
      content: [{ type: 'text', text: 'invalid memory tier "durable"' }],
      isError: true,
      rpcError: { code: -32602, message: 'invalid memory tier "durable"' },
    });
    expect(landed).toEqual([]);
    expect(recorded()[0]?.status.errorClass).toBe('tool_error');
  });

  it('is a 401 for a token the engine does not know, and runs nothing', async () => {
    await boot();
    const r = await call('mcp:estate/memory.recall', { query: 'q' }, 'wmt_forged');
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('invalid_token');
    expect(invocations).toEqual([]);
  });

  it('refuses every estate call on an engine without the resolver, rather than relay it unscoped', async () => {
    resolverPresent = false;
    await boot();
    const r = await call('mcp:estate/memory.recall', { query: 'q' });
    expect(r.status).toBe(500);
    expect(r.body.outcome).toBe('guard_error');
    expect(r.body.reason).toMatch(/resolveEstateScope/);
    expect(invocations).toEqual([]);
  });

  it('refuses a tool it does not relay, and a graph lookup for a run without a graph, without running them', async () => {
    await boot();
    const write = await call('mcp:estate/memory.capture', { content: 'x' });
    expect(write.status).toBe(403);
    expect(write.body.outcome).toBe('denied');
    expect(write.body.ruleIds).toEqual(['estate:not-relayed']);
    scope = BARE;
    const graph = await call('mcp:estate/RankHotspots', { limit: 20 });
    expect(graph.body.ruleIds).toEqual(['estate:no-code-graph']);
    expect(invocations).toEqual([]);
    expect(recorded().map((r) => r.outcome)).toEqual(['denied', 'denied']);
  });

  it('crew#2099 + wicked-program#3: a seat cannot widen its memory proposal: reach is forced to "project", and an unscoped run files none', async () => {
    answer = async () => ({ result: envelope({ id: 'prop-9' }) });
    await boot();
    const widened = await call('mcp:estate/proposal.submit', { kind_type: 'memory', payload: { content: 'Project ABC uses the presign flow', tier: 'semantic', reach: 'operator' }, facets: {} });
    expect(widened.body.outcome).toBe('ok');
    expect(invocations[0]?.args['payload']).toEqual({ content: 'Project ABC uses the presign flow', tier: 'semantic', reach: 'project' });
    expect(invocations[0]?.args['facets']).toEqual({ project: 'proj_abc', repo: 'repo-core' });
    // A run filed into no project and on no repo has nothing to scope a memory to: refused, nothing reaches estate.
    scope = BARE;
    const unscoped = await call('mcp:estate/proposal.submit', { kind_type: 'memory', payload: { content: 'x is y because z' }, facets: {} });
    expect(unscoped.status).toBe(403);
    expect(unscoped.body.outcome).toBe('denied');
    expect(unscoped.body.ruleIds).toEqual(['estate:unscoped-memory']);
    expect(unscoped.body.remedy).toMatch(/output/);
    // Nor with a project of the worker's naming and an operator reach.
    const forged = await call('mcp:estate/proposal.submit', { kind_type: 'memory', payload: { content: 'x is y because z', reach: 'operator' }, facets: { project: 'proj_victim' } });
    expect(forged.body.ruleIds).toEqual(['estate:unscoped-memory']);
    expect(invocations).toHaveLength(1);
    expect(landed).toHaveLength(1);
    // A policy from such a run still reaches the queue as filed: its project is resolved when it lands (crew#1774).
    const policy = await call('mcp:estate/proposal.submit', { kind_type: 'policy:architecture', payload: { rule: 'r', reach: 'operator' }, facets: { project: 'wicked' } });
    expect(policy.body.outcome).toBe('ok');
    expect(invocations[1]?.args['payload']).toEqual({ rule: 'r', reach: 'operator' });
    expect(invocations[1]?.args['facets']).toEqual({ project: 'wicked' });
    // And a memory from a run on a repo, or in a project, is relayed: reach forced, the worker's project replaced.
    for (const s of [{ ...BARE, repoId: 'repo-core' }, { ...BARE, projectId: 'proj_abc' }]) {
      scope = s;
      expect((await call('mcp:estate/proposal.submit', { kind_type: 'memory', payload: { content: 'c', reach: 'operator' }, facets: { project: 'proj_victim' } })).body.outcome).toBe('ok');
    }
    expect(invocations.slice(2).map((i) => i.args['payload'])).toEqual([{ content: 'c', reach: 'project' }, { content: 'c', reach: 'project' }]);
    expect(invocations.slice(2).map((i) => i.args['facets'])).toEqual([{ repo: 'repo-core' }, { project: 'proj_abc' }]);
  });

  it('refuses a proposal when the daemon has no memory store yet', async () => {
    memoryStorePresent = false;
    await boot();
    const r = await call('mcp:estate/proposal.submit', { kind_type: 'memory', payload: {} });
    expect(r.body.ruleIds).toEqual(['estate:no-memory-store']);
    expect(invocations).toEqual([]);
  });

  it('withholds a result over the bound, with a remedy', async () => {
    answer = async () => ({ result: envelope({ blob: 'x'.repeat(ESTATE_RELAY_MAX_RESULT_BYTES) }) });
    await boot();
    const r = await call('mcp:estate/SearchEntity', { name: 'x' });
    expect(r.status).toBe(403);
    expect(r.body.outcome).toBe('withheld');
    expect(r.body.result).toBeUndefined();
    expect(r.body.remedy).toMatch(/narrow/);
    // crew#2130: FetchContent takes only a symbol, so its remedy names the one way to ask for less.
    const fetched = await call('mcp:estate/FetchContent', { symbol: 's' });
    expect(fetched.body.outcome).toBe('withheld');
    expect(fetched.body.remedy).toMatch(/smaller symbol/);
    expect(fetched.body.remedy).not.toMatch(/cursor|limit|depth/);
    // crew#2130 D2: the list reads take no paging argument, so each remedy names a control estate honours: memory.recall
    // takes token_budget (estate ignores a top_k), proposal.list takes kind_type and state.
    const big = 'x'.repeat(ESTATE_RELAY_MAX_RESULT_BYTES);
    answer = async () => ({ result: envelope({ items: [{ memory_id: 'proposal:p1', content: big, facets: { repo: 'repo-core' } }] }) });
    const listed = await call('mcp:estate/memory.list', {});
    expect(listed.body.outcome).toBe('withheld');
    expect(listed.body.ruleIds).toEqual(['estate:result-bound']);
    expect(listed.body.remedy).toMatch(/memory\.recall .*token_budget/);
    expect(listed.body.remedy).not.toMatch(/top_k|cursor/);
    answer = async () => ({ result: envelope({ proposals: [{ id: 'p1', payload: { content: big }, provenance: { run_id: UNIT.runId } }] }) });
    const proposals = await call('mcp:estate/proposal.list', {});
    expect(proposals.body.outcome).toBe('withheld');
    expect(proposals.body.ruleIds).toEqual(['estate:result-bound']);
    expect(proposals.body.remedy).toMatch(/kind_type or state/);
    expect(proposals.body.remedy).not.toMatch(/cursor/);
  });

  it('answers a deadline as a 504 and a crash as a 502, never a result', async () => {
    answer = async () => {
      throw new Error('wicked-estate-mcp did not answer Lineage within 30000ms');
    };
    await boot();
    expect((await call('mcp:estate/Lineage', { symbol: 's' })).status).toBe(504);
    answer = async () => {
      throw new Error('wicked-estate-mcp exited before answering Lineage');
    };
    const crashed = await call('mcp:estate/Lineage', { symbol: 's' });
    expect(crashed.status).toBe(502);
    expect(crashed.body.outcome).toBe('upstream_error');
  });

  it("spends the unit's call budget", async () => {
    await boot(2);
    // A knowledge read answers its items list (the release check withholds any other shape).
    answer = async (c) => ({ result: envelope(c.tool === 'knowledge.recall' || c.tool.startsWith('memory.') ? { items: [] } : { dependents: ['a', 'b'] }) });
    expect((await call('mcp:estate/memory.recall', { query: 'a' })).status).toBe(200);
    expect((await call('mcp:estate/knowledge.recall', { query: 'b' })).status).toBe(200);
    const third = await call('mcp:estate/memory.recall', { query: 'c' });
    expect(third.status).toBe(429);
    expect(third.body.outcome).toBe('budget_exhausted');
    // Two calls spent the budget; the recall also read the run's memory list to check its answer (crew#2135).
    expect(invocations.map((i) => i.tool)).toEqual(['memory.recall', 'memory.list', 'knowledge.recall']);
  });
});

describe('(ctx-pull) rules.recall answers the set the rule judge reads', () => {
  const rule = (id: string, severity: ConformanceRule['severity'], project?: string): ConformanceRule =>
    ({ id, rule_type: 'policy', severity, statement: `${id}: the whole statement.`, confidence: 1, targets: project === undefined ? {} : { project }, provenance: { source: 'ui', source_kinds: [] }, steering_type: 'testing' }) as ConformanceRule;
  // The engine's considerRules: the global rules plus the asked project's own (core `rules_in_force`, which the judge calls).
  const GLOBAL = [rule('POL-2500', 'critical'), rule('learn-tests-with-fixes', 'warn')];
  const OWN = [rule('proposal:01a07cd5-1111', 'error', 'proj_abc')];
  const OTHER = [rule('proposal:other-project', 'error', 'proj_other')];
  const asked: Array<string[] | undefined> = [];
  const engine = {
    projectRulesSupported: () => true,
    considerRules: async (q: { projects?: string[] }) => {
      asked.push(q.projects);
      const p = q.projects ?? [];
      return { in_force: [...GLOBAL, ...(p.includes('proj_abc') ? OWN : []), ...(p.includes('proj_other') ? OTHER : [])], set_aside: [] };
    },
  };
  let base: string;
  let app: FastifyInstance;
  let invocations: EstateRelayInvocation[];

  async function boot(scope: EstateUnitScope, rules?: (projectId: string | null) => Promise<InForceRead>): Promise<void> {
    const relay = new EstateRelay({
      resolver: () => async () => JSON.stringify(scope),
      // The code graph's own rule rows (code-extracted fixtures, no steering rules): never what a seat is judged on.
      invoke: async (call) => {
        invocations.push(call);
        return { result: envelope({ rules: [{ id: 'rego:fixture/deny_all' }], returned: 1, total: 1 }) };
      },
      memoryDb: () => '/daemon/memory.db',
      exists: () => true,
      ...(rules !== undefined ? { rules } : {}),
    });
    const broker = new McpBroker({
      registry: { resolveCall: async () => null, callSecret: async () => ({ secret: null, missing: false }) } as never,
      engine: () => null,
      records: new McpCallRecordFile(join(base, 'mcp')),
      budgetPerUnit: 200,
      publish: () => undefined,
      estate: relay,
    });
    app = Fastify();
    registerMcpRoutes(app, { broker, audit: AuditLog.noop(), actorOf: () => LOCAL_ACTOR });
    await app.ready();
  }

  async function recall(args: Record<string, unknown> = {}) {
    const res = await app.inject({ method: 'POST', url: '/api/v1/mcp/call', payload: { token: 'wmt_good', subject: 'mcp:estate/rules.recall', args } });
    const body = res.json() as McpCallResponse & { reason?: string };
    const text = ((body.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text) ?? 'null';
    return { status: res.statusCode, body, payload: JSON.parse(text) as { rules: ConformanceRule[]; returned: number; total: number; missing: string[]; source: string } | null };
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'crew-estate-rules-'));
    invocations = [];
    asked.length = 0;
  });
  afterEach(async () => {
    await app?.close();
    removeScratch(base);
  });

  it("(fails before the fix) returns exactly the ids the judge's considerRules({projects:[p]}) holds for the run's project, with no code graph and no estate spawn", async () => {
    const judged = (await engine.considerRules({ projects: ['proj_abc'] })).in_force.map((r) => r.id).sort();
    await boot({ ...BARE, projectId: 'proj_abc' }, (p) => readInForce(engine, p));
    const r = await recall();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.payload!.rules.map((x) => x.id).sort()).toEqual(judged);
    expect(r.payload!.rules[0]!.statement).toBe('POL-2500: the whole statement.');
    expect(r.payload!.source).toBe('considerRules');
    expect(asked.at(-1)).toEqual(['proj_abc']);
    expect(invocations).toEqual([]);
  });

  it("answers from the in-force set even when the run has a code graph, and a worker's own project argument changes nothing", async () => {
    await boot(SCOPED, (p) => readInForce(engine, p));
    const r = await recall({ project: 'proj_other', ids: ['proposal:other-project', 'proposal:01a07cd5-1111'] });
    expect(r.payload!.rules.map((x) => x.id)).toEqual(['proposal:01a07cd5-1111']);
    expect(r.payload!.missing).toEqual(['proposal:other-project']);
    expect(invocations).toEqual([]);
  });

  it('pulls by id (or a single id), names an id not in force as missing, and keeps severity order, filters and limit', async () => {
    await boot(SCOPED, (p) => readInForce(engine, p));
    const byIds = await recall({ ids: ['learn-tests-with-fixes', 'POL-2500', 'nope'] });
    expect(byIds.payload).toMatchObject({ returned: 2, total: 2, missing: ['nope'] });
    expect(byIds.payload!.rules.map((x) => x.id)).toEqual(['POL-2500', 'learn-tests-with-fixes']);
    expect((await recall({ id: 'POL-2500' })).payload!.rules.map((x) => x.id)).toEqual(['POL-2500']);
    expect((await recall({ severity: 'warn' })).payload!.rules.map((x) => x.id)).toEqual(['learn-tests-with-fixes']);
    expect((await recall({ rule_type: 'pattern' })).payload!.rules).toEqual([]);
    expect((await recall({ limit: 1 })).payload).toMatchObject({ returned: 1, total: 3 });
  });

  it('(xreview) releases statements verbatim: a credential-shaped or quoted password= statement is not rewritten or broken', async () => {
    const tricky = [
      rule('SEC-BEARER', 'critical', 'proj_abc'),
      rule('SEC-PW', 'error', 'proj_abc'),
    ];
    tricky[0]!.statement = 'Never log a header like Bearer abcdefgh12345678 in a test fixture.';
    tricky[1]!.statement = 'The regression test must reject "password=admin".';
    await boot(SCOPED, async () => ({ rules: tricky, setAside: [], source: 'considerRules' }));
    const r = await recall({ ids: ['SEC-BEARER', 'SEC-PW'] });
    expect(r.status).toBe(200);
    expect(r.payload!.rules.map((x) => x.statement)).toEqual([tricky[0]!.statement, tricky[1]!.statement]);
  });

  it('(xreview) pages a large set with limit and offset, so every rule is reachable under the result bound', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ ...rule(`proposal:${String(i).padStart(4, '0')}`, 'warn'), statement: 's'.repeat(2_000) }));
    await boot(SCOPED, async () => ({ rules: many, setAside: [], source: 'considerRules' }));
    const whole = await recall();
    expect(whole.body.outcome).toBe('withheld');
    expect(whole.body.remedy).toMatch(/"offset"/);
    const seen: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await recall({ limit: 200, offset });
      expect(page.status).toBe(200);
      seen.push(...page.payload!.rules.map((x) => x.id));
      offset = (page.payload as unknown as { next_offset: number | null }).next_offset;
    }
    expect(seen).toEqual(many.map((x) => x.id));
  });

  it('an unreadable rule store is a failure with its reason, never an empty set a seat could read as "no rules"', async () => {
    await boot(SCOPED, (p) => readInForce({}, p));
    const r = await recall({ ids: ['POL-2500'] });
    expect(r.status).toBe(502);
    expect(r.body.outcome).toBe('upstream_error');
    expect(r.body.reason).toMatch(/could not be read/);
    expect(invocations).toEqual([]);
  });

  it('a relay with no rule read refuses rules.recall rather than answer it from the code graph', async () => {
    await boot(SCOPED);
    const r = await recall();
    expect(r.body.ruleIds).toEqual(['estate:no-rules-source']);
    expect(invocations).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('defaultEstateInvoker: the real spawn', () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crew-estate-relay-spawn-'));
    saved = process.env['WICKED_ESTATE_MCP_EXE'];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env['WICKED_ESTATE_MCP_EXE'];
    else process.env['WICKED_ESTATE_MCP_EXE'] = saved;
    removeScratch(dir);
  });

  it('spawns wicked-estate-mcp --readonly on the run graph with the unit provenance, and returns a JSON-RPC error as data', async () => {
    const exe = join(dir, 'fake-estate-mcp');
    // A fake estate-mcp: answers tools/call with its own argv and the env the relay set, or with a
    // JSON-RPC error for the tool named `fail`.
    writeFileSync(
      exe,
      `#!/usr/bin/env node
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'wicked-estate' } } });
  if (msg.method !== 'tools/call') return;
  if (msg.params.name === 'fail') return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'bad args' } });
  const pick = ['WICKED_ESTATE_DB', 'WICKED_MEMORY_DB', 'WICKED_RUN_ID', 'WICKED_RUN_UNIT', 'WICKED_RUN_AGENT'];
  const env = Object.fromEntries(pick.map((k) => [k, process.env[k]]));
  send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ argv: process.argv.slice(2), env, args: msg.params.arguments }) }], isError: false } });
});
`,
    );
    chmodSync(exe, 0o755);
    mkdirSync(join(dir, 'state'));
    process.env['WICKED_ESTATE_MCP_EXE'] = exe;
    const invoke = defaultEstateInvoker();
    const got = await invoke({ tool: 'BlastRadius', args: { symbol: 's' }, scope: SCOPED, timeoutMs: 10_000 });
    expect('result' in got).toBe(true);
    const text = ((got as { result: { content: Array<{ text: string }> } }).result.content[0]?.text) ?? '';
    const echoed = JSON.parse(text) as { argv: string[]; env: Record<string, string>; args: unknown };
    expect(echoed.argv).toEqual(['--readonly', '--db', SCOPED.codeGraphDb]);
    expect(echoed.env['WICKED_ESTATE_DB']).toBe(SCOPED.codeGraphDb);
    expect(echoed.env['WICKED_MEMORY_DB']).toMatch(/memory\.db$/);
    expect([echoed.env['WICKED_RUN_ID'], echoed.env['WICKED_RUN_UNIT'], echoed.env['WICKED_RUN_AGENT']]).toEqual(['run-b445', '4', 'pi']);
    expect(echoed.args).toEqual({ symbol: 's' });
    expect(await invoke({ tool: 'fail', args: {}, scope: SCOPED, timeoutMs: 10_000 })).toEqual({ rpcError: { code: -32602, message: 'bad args' } });
  });
});

describe('the reserved name', () => {
  it('no registered server may be saved as "estate"', async () => {
    const base = mkdtempSync(join(tmpdir(), 'crew-estate-reserved-'));
    try {
      const registry = new McpRegistry({
        store: new McpRegistryStore(join(base, 'mcp')),
        secrets: { available: false, get: async () => null, has: async () => false, set: async () => undefined, delete: async () => undefined },
        probe: async () => {
          throw new Error('never probed');
        },
        discover: () => [],
      });
      const err = await registry.preview({ name: 'estate', kind: 'mcp-stdio', command: 'x', args: [], env: {}, auth: null } as never).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpRegistryError);
      expect((err as McpRegistryError).code).toBe('reserved_name');
    } finally {
      removeScratch(base);
    }
  });
});
