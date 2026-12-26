// DES-KNOWLEDGE-DATA-001 §7 (B2): the data gate's parts that need no database. The predicate and the
// disclosure class, the per-source scheduler and its fail-closed reservation, the unit envelope's cell and
// byte caps, the Postgres rewrite (statement cut, LIMIT, per-cell projection, the policy again), and the
// Toolbox document's spawn policy and YAML-escaped secret.

import { appendFileSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { parseAllDocuments } from 'yaml';

import { DataGate } from '../src/knowledge/gate/gate.js';
import type { GateSource } from '../src/knowledge/gate/sources.js';
import type { McpRegistry } from '../src/mcp/registry.js';
import { testConnection } from '../src/sources/connection-test.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import { SourceCatalogStore } from '../src/sources/store.js';
import { readRules } from '../src/sources/policy/rules.js';
import { builderCatalog } from './fixtures/apps-sources/builder-catalog.js';

import { agentAccessOf, agentMay, AGENT_ACCESS_DEFAULT, neededFor } from '../src/knowledge/gate/access.js';
import { citeOf, rowsWithin, sqlstateOf, UNIT_CELL_CHARS, unitCell, unitRows } from '../src/knowledge/gate/envelope.js';
import { admitPg, boundedType, cellExpression, limitRewrite, projectedRewrite, recheckPg, statementOf } from '../src/knowledge/gate/pg.js';
import { DEFAULT_LIMITS, GateBusyError, type Lease, SourceScheduler } from '../src/knowledge/gate/scheduler.js';
import { mkdirDurable, SourceReadLog } from '../src/knowledge/gate/record.js';
import { applicationNameOf, toolboxDocument, ToolboxDocumentError, yamlQuotedBody } from '../src/knowledge/adapters/toolbox/document.js';
import { splitQualified } from '../src/knowledge/adapters/toolbox/catalog.js';
import { StderrTail } from '../src/knowledge/adapters/toolbox/supervisor.js';
import { platformKey, TOOLBOX_PINS, toolboxPath, toolboxUrl, ToolboxBinary } from '../src/knowledge/adapters/toolbox/binary.js';
import { type PolicyCatalog, relKey } from '../src/sources/policy/types.js';

const LOOPBACK = { allow: ['127.0.0.0/8'], plaintext: false };

describe('saved source credentials', () => {
  const ref = 'keychain:wicked-mcp/support-pg';
  const source = {
    id: 'src-locked', name: 'support-pg', enabled: true, queryable: true,
    access: agentAccessOf({ agents: { see: true, query: true, projects: ['proj_a'] } }),
    description: { catalog: builderCatalog(), descriptorHash: 'h' }, descriptorHash: 'h',
    viewsAllowed: [], dialect: 'postgres', runtime: 'native', address: LOOPBACK,
    config: { name: 'support-pg', kind: 'sql', command: null, args: [], url: null, auth: { ref } },
    tools: [{ name: 'execute_sql', disclosure: 'rows', description: 'query' }],
  } satisfies GateSource;

  it('reports an inaccessible saved credential in a connection test', async () => {
    const hasSavedSecret = vi.fn(async () => true);
    const registry = {
      source: async () => source,
      callSecret: async () => ({ secret: null, missing: true }),
      hasSavedSecret,
    } as unknown as McpRegistry;
    expect(await testConnection({ registry, dial: {} }, source.name, true)).toMatchObject({
      ok: false, code: 'secret_unavailable', error: expect.stringContaining('system credential store'),
    });
    expect(hasSavedSecret).toHaveBeenCalledWith(ref);
  });

  it('holds the agent query before connecting when the saved credential cannot be read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-saved-credential-'));
    const append = vi.fn(async () => undefined);
    const gate = new DataGate({
      store: new McpRegistryStore(join(dir, 'mcp')), catalogs: new SourceCatalogStore(join(dir, 'catalogs')),
      secret: async () => null, hasSavedSecret: async () => true, record: { append },
      audit: { record: () => undefined }, resolver: () => null, lister: () => null,
    });
    vi.spyOn(gate, 'sources').mockResolvedValue([source]);
    try {
      const scope = { projectId: 'proj_a', unit: { runId: 'r', ord: 1, attempt: 1, phase: 'build', seat: 'codex' } };
      const result = await gate.unitCall(scope, source.name, 'execute_sql', { sql: 'SELECT count(*) FROM work.cases' }, 'locked');
      expect(result).toMatchObject({ ok: true, isError: true, answer: { refused: 'secret_unavailable', reason: expect.stringContaining('saved credential') } });
      expect(append).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'secret_unavailable', rows: 0, released: false }));
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('list_tables on a large catalog', () => {
  it('selects named tables before the detail cut and carries the read rules', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'gate-structure-'));
    const catalog = builderCatalog();
    const src = {
      id: 'src-1', name: 'support-pg', enabled: true, queryable: true,
      access: agentAccessOf({ agents: { see: true, query: true, projects: ['proj_a'] } }),
      description: { catalog, descriptorHash: 'h' }, descriptorHash: 'h', viewsAllowed: [], dialect: 'postgres', runtime: 'native',
      address: LOOPBACK, config: { name: 'support-pg', kind: 'sql', command: null, args: [], url: null, auth: null },
      tools: [{ name: 'list_tables', disclosure: 'structure', description: 'structure' }],
    } satisfies GateSource;
    const gate = new DataGate({
      store: new McpRegistryStore(join(dir, 'mcp')), catalogs: new SourceCatalogStore(join(dir, 'catalogs')),
      secret: async () => null, record: { append: async () => undefined }, audit: { record: () => undefined },
      resolver: () => null, lister: () => null,
    });
    vi.spyOn(gate, 'sources').mockResolvedValue([src]);
    const scope = { projectId: 'proj_a', unit: { runId: 'r', ord: 1, attempt: 1, phase: 'build', seat: 'codex' } };
    try {
      const all = await gate.unitCall(scope, src.name, 'list_tables', {}, 'all');
      expect(all).toMatchObject({ ok: true, isError: false });
      if (!all.ok) throw new Error(all.reason);
      expect(all.answer['notListed']).toBeGreaterThan(0);
      expect(all.answer['relations']).not.toEqual(expect.arrayContaining([expect.objectContaining({ table: 'work.cases' })]));
      for (const table_names of ['work.cases', 'cases']) {
        const selected = await gate.unitCall(scope, src.name, 'list_tables', { table_names }, 'selected');
        expect(selected).toMatchObject({ ok: true, isError: false, answer: {
          notListed: 0, rules: readRules('postgres'), relations: [expect.objectContaining({
            table: 'work.cases', columns: expect.arrayContaining([{ name: 'assignee', type: 'text', nullable: true }]),
          })],
        } });
      }
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the predicate and the disclosure class (§7.1)', () => {
  const src = { enabled: true, queryable: true };
  it('a new source: see on, query off, no project, so nothing reaches an agent', () => {
    const a = agentAccessOf({});
    expect(a).toEqual({ see: true, query: false, projects: [], everyProject: false });
    expect(agentMay(a, src, 'proj_a', 'see')).toBe(false);
    expect(agentMay(a, src, null, 'see')).toBe(false);
    expect(AGENT_ACCESS_DEFAULT.query).toBe(false);
  });
  it('a project is named, or every project chosen; query needs see, the switch, and a source the gate governs', () => {
    const a = agentAccessOf({ agents: { see: true, query: true, projects: ['proj_a', 'proj_a', 'bad name'] } });
    expect(a.projects).toEqual(['proj_a']);
    expect(agentMay(a, src, 'proj_a', 'query')).toBe(true);
    expect(agentMay(a, src, 'proj_b', 'see')).toBe(false);
    expect(agentMay(a, src, null, 'see')).toBe(false);
    expect(agentMay(a, { enabled: false, queryable: true }, 'proj_a', 'see')).toBe(false);
    expect(agentMay(a, { enabled: true, queryable: false }, 'proj_a', 'query')).toBe(false);
    expect(agentMay({ ...a, everyProject: true }, src, null, 'query')).toBe(true);
    // query never outlives see
    expect(agentAccessOf({ agents: { see: false, query: true, everyProject: true } }).query).toBe(false);
  });
  it('rows needs query, structure and none need see, no class means no agent', () => {
    expect(neededFor('rows')).toBe('query');
    expect(neededFor('structure')).toBe('see');
    expect(neededFor('none')).toBe('see');
    expect(neededFor(null)).toBe(null);
    expect(neededFor(undefined)).toBe(null);
  });
});

describe('one scheduler per source (§7.4) and the remote-work reservation (§7.3)', () => {
  const tick = () => new Promise((r) => setImmediate(r));
  it('priority person > unit > describe, FIFO within a class', async () => {
    const s = new SourceScheduler({ ...DEFAULT_LIMITS, concurrency: 1, perMinute: {} }, 'src');
    const first = await s.admit('unit');
    const order: string[] = [];
    const go = (cls: 'unit' | 'person' | 'describe', tag: string) =>
      s.admit(cls).then((l: Lease) => {
        order.push(tag);
        l.done({ outcome: 'ok' });
      });
    const all = Promise.all([go('describe', 'd1'), go('unit', 'u1'), go('person', 'p1'), go('unit', 'u2')]);
    first.done({ outcome: 'ok' });
    await all;
    expect(order).toEqual(['p1', 'u1', 'u2', 'd1']);
  });
  it('a call refused for a full queue does not spend the rate', async () => {
    const s = new SourceScheduler({ ...DEFAULT_LIMITS, concurrency: 1, queueMax: 1, perMinute: { unit: 2 } }, 'src');
    const held = await s.admit('unit');
    const queued = s.admit('unit');
    for (let i = 0; i < 5; i++) await expect(s.admit('unit')).rejects.toMatchObject({ code: 'busy' });
    held.done({ outcome: 'ok' });
    (await queued).done({ outcome: 'ok' });
    await expect(s.admit('unit')).rejects.toMatchObject({ code: 'rate_limited' }); // 2 spent: the held and the queued
  });
  it('a full queue is busy, the unit rate is 30 a minute', async () => {
    const s = new SourceScheduler({ ...DEFAULT_LIMITS, concurrency: 1, queueMax: 1, perMinute: { unit: 2 } }, 'src');
    const held = await s.admit('person');
    const queued = s.admit('person');
    await expect(s.admit('person')).rejects.toMatchObject({ code: 'busy' });
    held.done({ outcome: 'ok' });
    (await queued).done({ outcome: 'ok' });
    (await s.admit('unit')).done({ outcome: 'ok' });
    (await s.admit('unit')).done({ outcome: 'ok' });
    await expect(s.admit('unit')).rejects.toMatchObject({ code: 'rate_limited' });
  });
  it('after a kill with no source deadline the source stays closed until the check says gone; unknown and errors keep it closed', async () => {
    const s = new SourceScheduler({ ...DEFAULT_LIMITS, concurrency: 1, perMinute: {}, recheckMs: 60_000 }, 'src');
    const answers: Array<'running' | 'unknown' | 'throw' | 'gone'> = ['running', 'unknown', 'throw', 'gone'];
    let checks = 0;
    const check = async () => {
      const a = answers[checks++] ?? 'gone';
      if (a === 'throw') throw new Error('cannot reach the source');
      return a;
    };
    const l = await s.admit('unit');
    const queued = s.admit('person');
    l.done({ outcome: 'killed', remoteCheck: check });
    await expect(queued).rejects.toMatchObject({ code: 'remote_work_pending' });
    await tick();
    expect(s.state().reserved).toBe(true);
    await expect(s.admit('person')).rejects.toBeInstanceOf(GateBusyError);
    expect(await s.recheck()).toBe(false); // unknown
    expect(await s.recheck()).toBe(false); // the check failed: fail closed
    expect(await s.recheck()).toBe(true); // gone
    expect(checks).toBe(4);
    (await s.admit('unit')).done({ outcome: 'ok' });
  });
  it('a kill on a source WITH a deadline holds nothing', async () => {
    const s = new SourceScheduler({ ...DEFAULT_LIMITS, perMinute: {} }, 'src');
    (await s.admit('unit')).done({ outcome: 'killed' });
    expect(s.state().reserved).toBe(false);
  });
});

describe('the unit envelope (§7.4, §7.7, §7.8)', () => {
  it('an int8 column keeps its type: a number inside 2^53, its text past it', () => {
    expect(unitCell('42', 'bigint')).toEqual({ value: 42, cut: false });
    expect(unitCell('9007199254740993', 'bigint')).toEqual({ value: '9007199254740993', cut: false });
    expect(unitCell('42', 'text')).toEqual({ value: '42', cut: false });
    expect(unitCell(7n, null)).toEqual({ value: 7, cut: false });
  });
  it('a cell is cut at 2,000 characters and says so', () => {
    const c = unitCell('x'.repeat(UNIT_CELL_CHARS + 1), 'text');
    expect(c.cut).toBe(true);
    expect((c.value as string).length).toBe(UNIT_CELL_CHARS + 1);
    expect((c.value as string).endsWith('…')).toBe(true);
  });
  it('cells are scrubbed of the secret BEFORE the byte cap, and only whole rows fit', () => {
    const secret = 'pw"\nx';
    const r = unitRows([[secret], ['ok']], [{ name: 'a', type: 'text' }], [secret]);
    expect(JSON.stringify(r.rows)).not.toContain('pw');
    expect(rowsWithin([['a'.repeat(10)], ['b']], 20)).toEqual({ rows: [['a'.repeat(10)]], cut: true });
  });
  it('a source error is its SQLSTATE only', () => {
    expect(sqlstateOf('ERROR: invalid input syntax for type integer: "k3-secret-value-123" (SQLSTATE 22P02)')).toBe('22P02');
    expect(sqlstateOf('ORA-01017: invalid username/password')).toBe('ORA-01017');
    expect(sqlstateOf('no code here')).toBe(null);
  });
  it('the cite names the read, never its rows', () => {
    const c = citeOf('support-pg', 'id-1', 'call-1', 'h', '2026-11-04T03:00:12.000Z');
    expect(c).toMatch(/^src:support-pg@2026-11-04T03:00:12\.000Z#[0-9a-f]{8}$/);
  });
});

describe('the Postgres rewrite (§6.3, §7.2)', () => {
  const k = relKey('s', 't');
  const cat: PolicyCatalog = { relations: new Map([[k, 'table']]), columns: new Map([[k, new Set(['id', 'note', 'big'])]]), viewsAllowed: new Set() };
  it('the statement is cut by libpg_query: a trailing ; or comment never reaches the wrapper', async () => {
    expect(await statementOf('SELECT t.id FROM s.t AS t;')).toBe('SELECT t.id FROM s.t AS t');
    expect(await statementOf('  SELECT 1 -- note')).toBe('SELECT 1 -- note');
    const w = limitRewrite('SELECT 1 -- note', 200);
    expect(w).toBe('SELECT * FROM (\nSELECT 1 -- note\n) AS q LIMIT 201');
    expect((await recheckPg(w, cat)).ok).toBe(true);
    expect(await statementOf('SELECT 1; SELECT 2')).toBe(null);
  });
  it('refuses SET, BEGIN, DDL, DML, two statements, pg_sleep and current_setting before anything runs', async () => {
    for (const [text, code] of [
      ['SET default_transaction_read_only = off', 'not_select'],
      ['BEGIN', 'not_select'],
      ['CREATE TEMP TABLE x (a int)', 'not_select'],
      ['UPDATE s.t SET note = $1', 'not_select'],
      ['SELECT 1; SELECT 2', 'statements'],
      ['SELECT pg_sleep(20)', 'function'],
      ["SELECT current_setting('transaction_read_only')", 'function'],
      ["SELECT pg_read_file('/etc/passwd')", 'function'],
      ['SELECT inet_server_addr(), version()', 'function'],
    ] as const) {
      const r = await admitPg(text, cat);
      expect(r.ok, text).toBe(false);
      if (!r.ok) expect(r.code, text).toBe(code);
    }
  });
  it('the unit projection: bounded types keep, bytea is cut by substring, everything else by left(c::text)', async () => {
    expect(boundedType('bigint')).toBe(true);
    // numeric is not bounded by its type (prepare reports no typmod; an unconstrained one holds 131,072 digits)
    expect(boundedType('numeric')).toBe(false);
    expect(cellExpression('q."c1"', 'numeric', 2000)).toBe('pg_catalog.left(q."c1"::pg_catalog.text, 2001)');
    expect(boundedType('timestamp(3) with time zone')).toBe(true);
    expect(boundedType('text')).toBe(false);
    expect(boundedType('support.ticket_status')).toBe(false);
    expect(cellExpression('q."c1"', 'bigint', 2000)).toBe('q."c1"');
    expect(cellExpression('q."c1"', 'bytea', 2000)).toBe('pg_catalog.substring(q."c1", 1, 1000)');
    expect(cellExpression('q."c1"', 'jsonb', 2000)).toBe('pg_catalog.left(q."c1"::pg_catalog.text, 2001)');
    const a = await admitPg('SELECT t.id, t.note, t.id AS id FROM s.t AS t', cat);
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    const text = projectedRewrite(a.statement, ['integer', 'text', 'integer'], 200, 2000);
    expect(text).toBe('SELECT q."c1", pg_catalog.left(q."c2"::pg_catalog.text, 2001), q."c3" FROM (\nSELECT t.id, t.note, t.id AS id FROM s.t AS t\n) AS q("c1", "c2", "c3") LIMIT 201');
    // the final text passes the same policy
    expect(await recheckPg(text, cat)).toEqual({ ok: true });
  });
});

describe('the Toolbox document (§5.1 deployment policy at spawn, §7.5 host mode, §7.6 secrets)', () => {
  const base = { kind: 'source', type: 'postgres', host: '127.0.0.1', port: '55431', user: 'reader', password: '${WICKED_SRC_1}', database: 'support' };
  const input = (document: Record<string, unknown>, extra: Partial<Parameters<typeof toolboxDocument>[0]> = {}) =>
    toolboxDocument({ id: '3f0c9a1e-0000-4000-8000-000000000001', document, address: { ...LOOPBACK, plaintext: false }, tls: 'disable', statementTimeoutMs: 10_000, ...extra });
  it('refuses connectionString, queryExecMode, queryParams and any field off the allowlist', async () => {
    for (const f of ['connectionString', 'queryExecMode', 'queryParams', 'sqlCommenter', 'tnsAdmin', 'name', 'connectTimeout']) {
      await expect(input({ ...base, [f]: 'x' })).rejects.toMatchObject({ code: 'field_refused' });
    }
  });
  it('refuses a password that is a value, a placeholder anywhere else, and a type it does not serve', async () => {
    await expect(input({ ...base, password: 'hunter2' })).rejects.toMatchObject({ code: 'secret_inline' });
    await expect(input({ ...base, user: '${WICKED_SRC_2}' })).rejects.toMatchObject({ code: 'field_invalid' });
    await expect(input({ ...base, type: 'oracle' })).rejects.toMatchObject({ code: 'type_unsupported' });
  });
  it('host mode admits an IP literal the dialer checked (loopback here) and refuses a host name and an unconfirmed range', async () => {
    await expect(input({ ...base, host: 'db.example.com' })).rejects.toMatchObject({ code: 'host_mode_hostname' });
    await expect(input({ ...base, host: '10.1.2.3' })).rejects.toMatchObject({ code: 'address_unconfirmed' });
    await expect(input({ ...base, host: '169.254.169.254' })).rejects.toMatchObject({ code: 'address_refused' });
    await expect(input(base)).resolves.toMatchObject({ host: '127.0.0.1', port: 55431, secretVar: 'WICKED_SRC_1', sourceDeadline: true });
  });
  it('writes the startup parameters of §7.2, and none when the simulation removes the timeout', async () => {
    const d = await input(base);
    const docs = parseAllDocuments(d.yaml).map((x) => x.toJS() as Record<string, unknown>);
    const src = docs.find((x) => x['kind'] === 'source') as Record<string, unknown>;
    expect(src['queryParams']).toEqual({
      application_name: applicationNameOf('3f0c9a1e-0000-4000-8000-000000000001'),
      default_transaction_read_only: 'on',
      search_path: 'pg_catalog,pg_temp',
      standard_conforming_strings: 'on',
      statement_timeout: '10000',
      idle_in_transaction_session_timeout: '15000',
      sslmode: 'disable',
    });
    expect(docs.filter((x) => x['kind'] === 'tool').map((x) => x['name'])).toEqual(['execute_sql', 'list_tables']);
    expect(d.yaml).toContain('password: "${WICKED_SRC_1}"');
    const sim = await input(base, { omitStatementTimeout: true });
    expect(sim.sourceDeadline).toBe(false);
    expect(sim.yaml).not.toContain('statement_timeout');
  });
  it('a secret with a quote, a newline, a backslash and a dollar-brace comes back byte for byte after text substitution', async () => {
    const d = await input(base);
    for (const secret of ['pa"ss\nword\\x${HOME}', 'tab\there\r\n', 'ünï cødé', '#not a comment']) {
      const substituted = d.yaml.replace('${WICKED_SRC_1}', yamlQuotedBody(secret));
      const src = parseAllDocuments(substituted).map((x) => x.toJS() as Record<string, unknown>).find((x) => x['kind'] === 'source') as Record<string, unknown>;
      expect(src['password']).toBe(secret);
    }
  });
  it('crew writes sslmode=verify-full unless plaintext is allowed for the address', async () => {
    const d = await input(base, { tls: 'verify-full' });
    expect(d.yaml).toContain('sslmode: "verify-full"');
    await expect(input({ ...base, host: '10.1.2.3' }, { tls: 'disable', address: { allow: ['10.0.0.0/8'], plaintext: false } })).rejects.toBeInstanceOf(ToolboxDocumentError);
  });
});

describe('the read record is durable before a release (§7.9)', () => {
  const entry = { callId: 'c1', at: '2026-11-04T00:00:00.000Z', runId: 'r1', unit: 1, attempt: 1, seat: 'claude', source: 's', sourceId: 'id', sqlHash: 'h', outcome: 'ok', rows: 1, truncated: false, ms: 1, released: true };
  it('folds only new bytes across appends and reads (crew#1319)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kd-fold-'));
    try {
      const log = new SourceReadLog(base);
      expect(await log.recent('s')).toEqual([]);
      for (let i = 0; i < 20; i++) {
        await log.append({ ...entry, callId: `c${i}` });
        expect(await log.recent('s')).toHaveLength(i + 1);
        await log.dataUse('r1');
      }
      expect(log.bytesFolded).toBe(statSync(log.path).size);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('compacts to each call’s last entry without changing recent or data use (crew#1319)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kd-compact-'));
    try {
      const log = new SourceReadLog(join(base, 'compact'), undefined, { compactMinLines: 4 });
      const original = new SourceReadLog(join(base, 'original'));
      for (const released of [false, true]) {
        for (let i = 0; i < 4; i++) {
          const e = { ...entry, callId: `c${i}`, released, outcome: released ? 'ok' : 'unconfirmed' };
          await log.append(e);
          await original.append(e);
        }
      }
      expect(readFileSync(log.path, 'utf8').trim().split('\n')).toHaveLength(4);
      expect(statSync(log.path).mode & 0o777).toBe(0o600);
      expect(await log.recent('s')).toEqual(await original.recent('s'));
      expect(await log.dataUse('r1')).toEqual(await original.dataUse('r1'));
      await log.append({ ...entry, callId: 'next' });
      expect((await log.recent('s'))?.[0]?.callId).toBe('next');
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('compacts again each time the redundant lines cross the threshold, not only once (crew#1719 coord r1)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kd-compact-twice-'));
    try {
      const log = new SourceReadLog(base, undefined, { compactMinLines: 2 });
      const lines = () => readFileSync(log.path, 'utf8').trim().split('\n').length;
      const counts: number[] = [];
      for (let i = 0; i < 6; i++) {
        await log.append({ ...entry, callId: `c${i}`, outcome: 'unconfirmed', released: false });
        await log.append({ ...entry, callId: `c${i}` });
        counts.push(lines());
      }
      // Two redundant lines (two superseded unconfirmed entries) trigger each compaction: after calls 2, 4 and 6.
      expect(counts).toEqual([2, 2, 4, 4, 6, 6]);
      expect(await log.dataUse('r1')).toEqual([{ source: 's', queries: 6, released: 6, rows: 6, truncated: false, lastAt: entry.at }]);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('keeps an append durable when the compaction barrier fails and refolds on the next read (crew#1319)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kd-compact-failure-'));
    try {
      let barriers = 0;
      const log = new SourceReadLog(base, async () => {
        if (++barriers > 1) throw new Error('compaction directory sync failed');
      }, { compactMinLines: 1 });
      await log.append({ ...entry, outcome: 'unconfirmed', released: false });
      await expect(log.append(entry)).resolves.toBeUndefined();
      expect(barriers).toBe(2);
      expect(readdirSync(base)).toEqual(['source-queries.ndjson']);
      expect(await log.all()).toEqual([entry]);
      await log.append({ ...entry, callId: 'next' });
      expect((await log.all())?.map((e) => e.callId)).toEqual(['c1', 'next']);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('ignores a torn tail, refuses corrupt whole lines, and resets on replacement or truncation (crew#1319)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kd-fold-recovery-'));
    try {
      const log = new SourceReadLog(base, undefined, { compactMinLines: 2 });
      await log.append(entry);
      await log.recent('s');
      appendFileSync(log.path, JSON.stringify({ ...entry, callId: 'torn' }));
      expect((await log.all())?.map((e) => e.callId)).toEqual(['c1']);
      await log.append({ ...entry, callId: 'c2' });
      expect((await log.all())?.map((e) => e.callId)).toEqual(['c1', 'c2']);
      appendFileSync(log.path, 'broken\n');
      expect(await log.all()).toBeNull();
      await log.append({ ...entry, callId: 'c2' });
      expect(await log.all()).toBeNull();
      expect(readFileSync(log.path, 'utf8')).toContain('broken\n');
      writeFileSync(`${log.path}.new`, `${JSON.stringify({ ...entry, callId: 'replacement' })}\n`);
      renameSync(`${log.path}.new`, log.path);
      expect((await log.all())?.map((e) => e.callId)).toEqual(['replacement']);
      writeFileSync(log.path, '');
      expect(await log.all()).toEqual([]);
      await log.append(entry);
      expect((await log.all())?.map((e) => e.callId)).toEqual(['c1']);
      rmSync(log.path);
      expect(await log.all()).toEqual([]);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('a new directory chain is synced into each parent, deepest first, before the first append resolves', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const base = mkdtempSync(join(tmpdir(), 'kd-rec-'));
    const synced: string[] = [];
    const log = new SourceReadLog(join(base, 'a', 'b', 'mcp'), async (d) => void synced.push(d));
    await log.append(entry);
    expect(synced).toEqual([join(base, 'a', 'b'), join(base, 'a'), base, join(base, 'a', 'b', 'mcp')]);
    expect(await mkdirDurable(join(base, 'a'), async () => undefined)).toBe(false);
  });
  it('a directory barrier that fails rejects the append, so the rows are withheld', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const base = mkdtempSync(join(tmpdir(), 'kd-rec-'));
    const log = new SourceReadLog(join(base, 'mcp'), async () => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    await expect(log.append(entry)).rejects.toThrow('permission denied');
  });
});

describe("an adapter's stderr as crew keeps it (§7.6)", () => {
  it('a secret form longer than the kept tail, split across chunks (multi-byte at the split), is never shown in part', () => {
    const secret = `ü${'s"\n'.repeat(2700)}é`;
    const forms = [secret, yamlQuotedBody(secret), JSON.stringify(secret).slice(1, -1)];
    expect(forms[1]!.length).toBeGreaterThan(8192);
    const t = new StderrTail(forms);
    const text = Buffer.from(`before ${forms[1]} after`, 'utf8');
    // split inside a multi-byte character, and in the middle of the long form
    const cuts = [8, 9, 4000, 9000, text.length];
    let at = 0;
    for (const c of cuts) {
      t.push(text.subarray(at, c));
      at = c;
    }
    const v = t.view();
    expect(v).toContain('[redacted:secret]');
    expect(v.endsWith(' after')).toBe(true);
    for (const f of forms) for (const piece of [f.slice(0, 40), f.slice(-40), f.slice(5000, 5040)]) expect(v.includes(piece)).toBe(false);
  });
  it('a write that stops inside a secret form shows no fragment of it', () => {
    const t = new StderrTail(['hunter2-long-secret']);
    t.push(Buffer.from('connecting with hunter2-lo'));
    expect(t.view()).toBe('connecting with ');
  });
});

describe('the pinned binary (§16 supply chain)', () => {
  it('pins the five published platforms and has no linux/arm64 at v1.15.0', () => {
    expect(Object.keys(TOOLBOX_PINS).sort()).toEqual(['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-arm64', 'win32-x64']);
    expect(TOOLBOX_PINS['darwin-arm64']).toBe('ddf69a8cd52904f86532d5e195d06e5d4c158de61c69dc17bd4d8b6203fc52fc');
    expect(toolboxUrl('darwin', 'arm64')).toBe('https://storage.googleapis.com/mcp-toolbox-for-databases/v1.15.0/darwin/arm64/toolbox');
    expect(platformKey('linux', 'arm64')).toBe('linux-arm64');
    expect(toolboxPath('/s/mcp', 'linux', 'x64')).toBe('/s/mcp/adapters/toolbox/1.15.0/linux-x64/toolbox');
  });
  it('a download whose bytes do not match the pin is never kept, and an unsupported platform is refused', async () => {
    const { mkdtempSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = mkdtempSync(join(tmpdir(), 'tb-bin-'));
    const fake = (async () => new Response(new Uint8Array([1, 2, 3]))) as unknown as typeof fetch;
    await expect(new ToolboxBinary({ home, platform: 'linux', arch: 'x64', fetch: fake }).ensure()).rejects.toMatchObject({ code: 'toolbox_checksum_mismatch' });
    expect(existsSync(toolboxPath(home, 'linux', 'x64'))).toBe(false);
    await expect(new ToolboxBinary({ home, platform: 'linux', arch: 'arm64', fetch: fake }).ensure()).rejects.toMatchObject({ code: 'toolbox_unsupported_platform' });
    // the right bytes are kept, executable, and found again without a download
    const { createHash } = await import('node:crypto');
    const bytes = new Uint8Array([9, 8, 7]);
    const pins = { 'linux-x64': createHash('sha256').update(bytes).digest('hex') };
    let downloads = 0;
    const good = (async () => (downloads++, new Response(bytes))) as unknown as typeof fetch;
    const p = await new ToolboxBinary({ home, platform: 'linux', arch: 'x64', fetch: good, pins }).ensure();
    expect(p).toBe(toolboxPath(home, 'linux', 'x64'));
    await new ToolboxBinary({ home, platform: 'linux', arch: 'x64', fetch: good, pins }).ensure();
    expect(downloads).toBe(1);
  });
  it('splits a regclass name back into its parts', () => {
    expect(splitQualified('support.regions')).toEqual({ schema: 'support', table: 'regions' });
    expect(splitQualified('"we.ird"."ta""b"')).toEqual({ schema: 'we.ird', table: 'ta"b' });
  });
});
