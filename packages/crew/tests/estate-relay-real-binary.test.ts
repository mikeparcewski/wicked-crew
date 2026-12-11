// crew#2130 (PR D1): FetchContent and ContextBundle through the broker's estate relay to a REAL wicked-estate-mcp.
//
// The relay tests in mcp-estate-relay.test.ts pin crew's side with a stub server. What only the real server can show:
//   1. FetchContent answers from the GRAPH: the slice the indexer stored, even after the file on disk changes or is
//      deleted (estate `symbol_source` reads the graph's `content` table, never the checkout);
//   2. it takes nothing but `symbol`: a path a worker adds is refused by estate's argument check, so no path reaches a
//      reader;
//   3. what reaches the seat is redacted: a credential-shaped value in the source is stored scrubbed (estate's
//      store-time redaction, the layer that covers source text; the broker's scrub only adds token shapes);
//   4. ContextBundle packs from the same graph: its seed is the indexed symbol and its signature is the stored one;
//   5. (D2) proposal.list releases only the run's own proposals, by the run_id estate stamped when it landed them;
//   6. (D2) memory.list is answered for the admit_for crew forces, whatever the seat asked for.
//
// It needs real estate binaries, which crew CI does not build. Set WICKED_ESTATE_REAL_BIN_DIR to a directory holding
// `wicked-estate` and `wicked-estate-mcp` (a release's out/ directory) to run it; without it the suite is skipped and
// says so. Every store the binaries could open is pinned to a scratch directory.

import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { LOCAL_ACTOR } from '../src/api/auth.js';
import { registerMcpRoutes } from '../src/api/mcp.js';
import type { McpCallResponse } from '../src/core/types.js';
import { McpBroker } from '../src/mcp/broker.js';
import { McpCallRecordFile } from '../src/mcp/call-records.js';
import { defaultEstateInvoker, EstateRelay, type EstateUnitScope } from '../src/mcp/estate-relay.js';
import { removeScratch } from './setup/scratch.js';

const BIN_DIR = process.env['WICKED_ESTATE_REAL_BIN_DIR'] ?? '';
const HAVE_BINARIES = BIN_DIR !== '' && existsSync(join(BIN_DIR, 'wicked-estate')) && existsSync(join(BIN_DIR, 'wicked-estate-mcp'));

// A made-up bearer value (not a real secret): estate's store scrub and crew's result scrub must both keep it from the seat.
const FAKE_SECRET = 'abcdefghijklmnop0123'; // ggignore: made-up test value
// The value sits in the signature (a default argument) so that ContextBundle, which renders signatures, carries it too.
const SOURCE = [`def arm_worker(auth="Bearer ${FAKE_SECRET}"):`, '    return 7', ''].join('\n');

describe.skipIf(!HAVE_BINARIES)('crew#2130: graph and list reads through the relay to a real wicked-estate-mcp', () => {
  let base: string;
  let repo: string;
  let db: string;
  let app: FastifyInstance;
  let symbol: string;

  async function call(subject: string, args: Record<string, unknown>, token = 'wmt_good') {
    const res = await app.inject({ method: 'POST', url: '/api/v1/mcp/call', payload: { token, subject, args } });
    return { status: res.statusCode, body: res.json() as McpCallResponse };
  }

  /**
   * The operator's side, on the host: one writable wicked-estate-mcp session over the scratch stores (no run unit, so
   * nothing is stamped as a run's). Answers each call's parsed payload, in order.
   */
  async function operator(calls: Array<[string, Record<string, unknown>]>): Promise<Array<Record<string, unknown>>> {
    const rpc = (id: number, method: string, params: unknown): string => JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const lines = [rpc(0, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'crew-test', version: '0' } })];
    calls.forEach(([name, args], i) => lines.push(rpc(i + 1, 'tools/call', { name, arguments: args })));
    const out = execFileSync(join(BIN_DIR, 'wicked-estate-mcp'), ['--db', db], { env: { ...process.env }, input: `${lines.join('\n')}\n`, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000 }).toString();
    const byId = new Map<number, Record<string, unknown>>();
    for (const line of out.split('\n')) {
      if (line.trim() === '') continue;
      const msg = JSON.parse(line) as { id?: number; error?: unknown; result?: { content?: Array<{ text: string }>; isError?: boolean } };
      if (typeof msg.id !== 'number' || msg.id === 0) continue;
      // A seed that failed (a JSON-RPC error or a tool error) fails here, so no assertion below rests on a missing seed.
      expect(msg.error, `operator call ${calls[msg.id - 1]?.[0]}: ${line}`).toBeUndefined();
      expect(msg.result?.isError, `operator call ${calls[msg.id - 1]?.[0]}: ${line}`).not.toBe(true);
      byId.set(msg.id, JSON.parse(msg.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>);
    }
    return calls.map(([name], i) => {
      const answer = byId.get(i + 1);
      expect(answer, `operator call ${name} got no answer`).toBeDefined();
      return answer ?? {};
    });
  }

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'crew-estate-real-'));
    repo = join(base, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'worker.py'), SOURCE);
    db = join(base, 'graph.db');
    // Every store the binaries could open is scratch: never the operator's home or a daemon's state home.
    for (const [k, v] of [
      ['HOME', base],
      ['WICKED_HOME', join(base, 'wicked-home')],
      ['WICKED_CREW_STATE_HOME', join(base, 'state')],
      ['WICKED_MEMORY_DB', join(base, 'memory.db')],
      ['WICKED_KNOWLEDGE_DB', join(base, 'knowledge.db')],
      ['WICKED_XEDGE_DB', join(base, 'xedge.db')],
      ['WICKED_ESTATE_MCP_EXE', join(BIN_DIR, 'wicked-estate-mcp')],
    ] as const) {
      vi.stubEnv(k, v);
    }
    const env = { ...process.env };
    execFileSync(join(BIN_DIR, 'wicked-estate'), ['index', repo, '--db', db], { env, stdio: 'pipe', timeout: 60_000 });
    const rows = JSON.parse(execFileSync(join(BIN_DIR, 'wicked-estate'), ['query', 'arm_worker', '--json', '--db', db], { env, timeout: 30_000 }).toString()) as Array<{ symbol_id: string; name: string }>;
    symbol = rows.find((r) => r.name === 'arm_worker')?.symbol_id ?? '';
    expect(symbol).not.toBe('');
    // A read-only server lands a proposal only in an existing memory store, so one writable start creates the scratch
    // store first (as the operator's Steering does once on a daemon).
    await operator([['memory.coverage', {}]]);
    expect(existsSync(join(base, 'memory.db'))).toBe(true);

    const scope: EstateUnitScope = { unit: { runId: 'run-d1', ord: 1, attempt: 1, phase: 'unit-1', seat: 'pi' }, projectId: null, repoId: 'repo', codeGraphDb: db };
    // (crew#2130 D2) A second run on the same repo, for the proposal list: its token resolves to its own unit.
    const other: EstateUnitScope = { ...scope, unit: { ...scope.unit, runId: 'run-other' } };
    const relay = new EstateRelay({
      resolver: () => async (requestJson: string) => JSON.stringify((JSON.parse(requestJson) as { token: string }).token === 'wmt_other' ? other : scope),
      invoke: defaultEstateInvoker(),
      memoryDb: () => join(base, 'memory.db'),
      exists: () => true,
    });
    const broker = new McpBroker({
      registry: { resolveCall: async () => null, callSecret: async () => ({ secret: null, missing: false }) } as never,
      engine: () => null,
      records: new McpCallRecordFile(join(base, 'mcp')),
      budgetPerUnit: 50,
      estate: relay,
    });
    app = Fastify();
    registerMcpRoutes(app, { broker, audit: AuditLog.noop(), actorOf: () => LOCAL_ACTOR });
    await app.ready();
  }, 90_000);

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
    if (base !== undefined) removeScratch(base);
  });

  const payloadOf = (body: McpCallResponse): Record<string, unknown> => {
    const blocks = (body.result as { content: Array<{ text: string }> }).content;
    return JSON.parse(blocks[0]?.text ?? '{}') as Record<string, unknown>;
  };

  it('FetchContent answers the stored slice, redacted, and the same slice after the file on disk changes and is deleted', async () => {
    const first = await call('mcp:estate/FetchContent', { symbol });
    expect(first.body.outcome).toBe('ok');
    const stored = payloadOf(first.body);
    expect(stored['found']).toBe(true);
    expect(String(stored['source'])).toContain('def arm_worker');
    // The slice covers the line that held the value, and estate stored it scrubbed (a same-length REDACTED run), so
    // its absence below is redaction, not a shorter slice.
    expect(String(stored['source'])).toMatch(/arm_worker\(auth="(?:REDACTED)+[A-Z]*"\)/);
    expect(JSON.stringify(first.body.result)).not.toContain(FAKE_SECRET);

    writeFileSync(join(repo, 'worker.py'), 'def arm_worker():\n    return "CHANGED ON DISK"\n');
    const changed = await call('mcp:estate/FetchContent', { symbol });
    expect(payloadOf(changed.body)['source']).toBe(stored['source']);
    expect(JSON.stringify(changed.body.result)).not.toContain('CHANGED ON DISK');

    rmSync(join(repo, 'worker.py'));
    const deleted = await call('mcp:estate/FetchContent', { symbol });
    expect(payloadOf(deleted.body)['source']).toBe(stored['source']);
  });

  it('FetchContent takes nothing but a symbol: a path a worker adds is refused by estate, and no file is read', async () => {
    writeFileSync(join(base, 'outside.txt'), 'OUTSIDE THE GRAPH');
    const r = await call('mcp:estate/FetchContent', { symbol, path: join(base, 'outside.txt') });
    expect(r.body.outcome).toBe('ok');
    const text = JSON.stringify(r.body.result);
    expect((r.body.result as { isError?: boolean }).isError).toBe(true);
    expect(text).toMatch(/unknown argument 'path'/);
    expect(text).not.toContain('OUTSIDE THE GRAPH');
  });

  it('ContextBundle packs from the same graph, redacted', async () => {
    const r = await call('mcp:estate/ContextBundle', { query: 'arm_worker', budget: 1e9 });
    expect(r.body.outcome).toBe('ok');
    expect((r.body.result as { isError?: boolean }).isError).not.toBe(true);
    // The seed is the indexed symbol (an unresolved seed answers resolved:false), and the rendered signature is the
    // stored one: the value it held is a REDACTED run, so its absence is redaction, not an empty bundle.
    const bundle = payloadOf(r.body) as { resolved?: boolean; seed?: { symbol?: string }; rendered?: string };
    expect(bundle.resolved).toBe(true);
    expect(bundle.seed?.symbol).toBe(symbol);
    expect(bundle.rendered).toMatch(/arm_worker\(auth="(?:REDACTED)+[A-Z]*"\)/);
    expect(JSON.stringify(r.body.result)).not.toContain(FAKE_SECRET);
  });

  it("(crew#2130 D2) proposal.list releases only the run's own proposals, by the provenance estate stamped", async () => {
    const filed = await call('mcp:estate/proposal.submit', { kind_type: 'memory', payload: { content: 'arm_worker returns 7', tier: 'semantic' }, facets: { repo: 'repo' } });
    expect(filed.body.outcome).toBe('ok');
    const mine = await call('mcp:estate/proposal.list', { state: 'pending' });
    expect(mine.body.outcome).toBe('ok');
    const own = payloadOf(mine.body)['proposals'] as Array<{ provenance: Record<string, string>; payload: { content: string } }>;
    expect(own).toHaveLength(1);
    expect(own[0]?.provenance['run_id']).toBe('run-d1');
    expect(own[0]?.payload.content).toBe('arm_worker returns 7');
    const theirs = await call('mcp:estate/proposal.list', { state: 'pending' }, 'wmt_other');
    expect(theirs.body.outcome).toBe('ok');
    expect(payloadOf(theirs.body)['proposals']).toEqual([]);
  });

  it("(crew#2130 D2) memory.list releases exactly the approved learnings that apply to the run, whatever the seat asked", async () => {
    // The run's own learning, filed by its seat and approved by the operator (estate writes it as memory proposal:<id>).
    const filed = await call('mcp:estate/proposal.submit', { kind_type: 'memory', payload: { content: 'MINE: arm_worker returns 7', tier: 'semantic' }, facets: { repo: 'repo' } });
    expect(filed.body.outcome).toBe('ok');
    const mineId = String(payloadOf(filed.body)['id']);
    // Beside it, on the host: an approved learning for every run (no facets), one for another repo, and two memories
    // nobody approved (one faceted to the run's repo, which estate's admission alone would let through).
    const [general, otherRepo, hostNote, nobodyNote] = await operator([
      ['proposal.submit', { kind_type: 'memory', payload: { content: 'GENERAL: approved for every run', tier: 'semantic' }, facets: {} }],
      ['proposal.submit', { kind_type: 'memory', payload: { content: 'OTHER REPO: approved for another repo', tier: 'semantic' }, facets: { repo: 'other-repo' } }],
      ['memory.capture', { content: 'UNAPPROVED: a host note on the run repo', tier: 'semantic', facets: { repo: 'repo' } }],
      ['memory.capture', { content: 'UNAPPROVED: a host note for nobody', tier: 'semantic' }],
    ]);
    // Both unapproved memories landed, so their absence below is the release check, not a missing seed.
    for (const note of [hostNote, nobodyNote]) expect(String(note?.['memory_id'] ?? '')).toMatch(/\S/);
    const generalId = String(general?.['id']);
    const otherId = String(otherRepo?.['id']);
    await operator([mineId, generalId, otherId].map((id) => ['proposal.approve', { id }]));

    // The seat asks for the whole inventory and for retired memories; crew sends neither.
    const r = await call('mcp:estate/memory.list', { scope_prefix: '', retired: true, admit_for: { scope: '', intent: { repo: 'other-repo' } } });
    expect(r.body.outcome).toBe('ok');
    expect((r.body.result as { isError?: boolean }).isError).not.toBe(true);
    const items = payloadOf(r.body)['items'] as Array<{ memory_id: string; content: string; facets: Record<string, unknown> }>;
    const byId = Object.fromEntries(items.map((m) => [m.memory_id, m]));
    expect(Object.keys(byId).sort()).toEqual([`proposal:${generalId}`, `proposal:${mineId}`].sort());
    expect(byId[`proposal:${mineId}`]?.content).toBe('MINE: arm_worker returns 7');
    expect(byId[`proposal:${mineId}`]?.facets).toEqual({ repo: 'repo' });
    expect(byId[`proposal:${generalId}`]?.content).toBe('GENERAL: approved for every run');
    const text = JSON.stringify(r.body.result);
    for (const hidden of ['OTHER REPO', 'UNAPPROVED']) expect(text).not.toContain(hidden);
  });

  it("(crew#2135) memory.recall releases only the run's approved learnings, whatever scope the seat asks for", async () => {
    const filed = await call('mcp:estate/proposal.submit', { kind_type: 'memory', payload: { content: 'ZEBRA MINE: the zebra flag is read once at boot', tier: 'semantic' }, facets: { repo: 'repo' } });
    expect(filed.body.outcome).toBe('ok');
    const mineId = String(payloadOf(filed.body)['id']);
    // On the host: an approved zebra learning for another repo, and zebra notes nobody approved, one in another scope.
    const [otherRepo, hostNote, otherScope] = await operator([
      ['proposal.submit', { kind_type: 'memory', payload: { content: 'ZEBRA OTHER REPO: approved for another repo', tier: 'semantic' }, facets: { repo: 'other-repo' } }],
      ['memory.capture', { content: 'ZEBRA UNAPPROVED: a host zebra note on the run repo', tier: 'semantic', facets: { repo: 'repo' } }],
      ['memory.capture', { content: 'ZEBRA UNAPPROVED: a zebra note in another scope', tier: 'semantic', scope: 'project:other' }],
    ]);
    for (const note of [hostNote, otherScope]) expect(String(note?.['memory_id'] ?? '')).toMatch(/\S/);
    await operator([mineId, String(otherRepo?.['id'])].map((id) => ['proposal.approve', { id }]));

    // The seat asks for every scope (scope_prefix "" is estate's root subtree), another scope and another repo.
    const r = await call('mcp:estate/memory.recall', { query: 'zebra flag note', scope_prefix: '', scope: 'project:other', intent: { repo: 'other-repo' }, token_budget: 100_000 });
    expect(r.body.outcome).toBe('ok');
    expect((r.body.result as { isError?: boolean }).isError).not.toBe(true);
    const items = payloadOf(r.body)['items'] as Array<{ memory_id: string; content: string }>;
    // Recall names a memory by its graph node id (estate tools/memory.rs dispatch_recall `item.id`), not memory.list's id.
    expect(items.map((m) => m.memory_id)).toEqual([`mem synthetic proposal:${mineId}:`]);
    expect(items[0]?.content).toBe('ZEBRA MINE: the zebra flag is read once at boot');
    const text = JSON.stringify(r.body.result);
    for (const hidden of ['ZEBRA OTHER REPO', 'ZEBRA UNAPPROVED']) expect(text).not.toContain(hidden);
  });
});

// Crew CI builds no estate, so there this names what was not run (E6 runs it on the batch's estate release).
describe.skipIf(HAVE_BINARIES)('crew#2130: the real-binary relay checks', () => {
  it('did NOT run: set WICKED_ESTATE_REAL_BIN_DIR to a directory with wicked-estate and wicked-estate-mcp to run them', () => {
    expect(HAVE_BINARIES).toBe(false);
  });
});
