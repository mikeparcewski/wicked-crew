// The E6 proof, end to end (crew#2155): the crew writers' REAL files -> the shipper -> the REAL engine on a REAL Postgres -> `audit prove`
// and the read side. Opt-in: needs TEST_POSTGRES_URL (a scratch server) and WICKED_TEST_CORE_NODE (a build of wicked-core-ts's cdylib
// renamed `.node`, from the change that adds appendTeamRecords/listTeamRecords/teamRecordIds); CI without both skips it.

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { auditProve } from '../src/cli/audit-ship.js';
import { CoreAdapter } from '../src/core/adapter.js';
import { deriveTeamDomainSpec } from '../src/core/governance-store.js';
import { McpCallRecordFile } from '../src/mcp/call-records.js';
import { createServer } from '../src/api/server.js';
import type { Actor } from '../src/core/types.js';
import { AuditShipper } from '../src/team/shipper.js';

const pg = process.env['TEST_POSTGRES_URL'];
const nodeFile = process.env['WICKED_TEST_CORE_NODE'];
const run = pg !== undefined && pg !== '' && nodeFile !== undefined && nodeFile !== '';

describe.skipIf(!run)('audit shipper -> engine -> Postgres -> prove -> read', () => {
  const home = mkdtempSync(join(tmpdir(), 'crew-e2e-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it('lands every real line once, proves it by id, and reads each kind back by its own date field', async () => {
    const addon = createRequire(import.meta.url)(nodeFile as string) as { Core: Record<string, unknown> };
    const { Core } = createRequire(import.meta.url)('wicked-core-ts') as { Core: Record<string, unknown> };
    // Native methods are read-only when testing against the already installed addon.
    // Preserve the injection hook for older bindings that do not yet provide the methods.
    for (const k of ['appendTeamRecords', 'listTeamRecords', 'teamRecordIds', 'countTeamRecords']) {
      if (Core[k] !== addon.Core[k]) Core[k] = addon.Core[k];
      expect(typeof Core[k]).toBe('function');
    }

    const schema = `e2e_${Date.now().toString(36)}`;
    const spec = deriveTeamDomainSpec(`${(pg as string).split('?')[0]}?schema=${schema}`, 'audit') as string;

    // The writers' own files: the trail through AuditLog, the broker ledger through McpCallRecordFile, decisions as types.ts writes them.
    const now = Date.now();
    const log = new AuditLog(join(home, 'audit.log'), () => undefined, () => now);
    await log.recordDurable('run.launched', { id: 'alice', kind: 'human', trust: 'admin' }, { runId: 'r1', detail: { workflow: 'onboarding' } });
    mkdirSync(join(home, 'decisions'));
    writeFileSync(join(home, 'decisions', '_unscoped.jsonl'), `${JSON.stringify({ op: 'outcome', id: 'd1', at: now, state: 'applied', by: { id: 'alice', kind: 'human' } })}\n`);
    const calls = new McpCallRecordFile(join(home, 'mcp'));
    await calls.append({
      traceId: 'r1', spanId: 's1', parentSpanId: null, name: 'mcp.tool.call', start: new Date(now).toISOString(), end: new Date(now + 5).toISOString(), ms: 5,
      status: { code: 'ok', errorClass: null }, decision: { decision: 'allow', by: 'rule', ruleIds: [], claimId: null }, outcome: 'ok',
      attrs: { 'mcp.subject': 'estate/memory.recall', 'mcp.class': null, 'mcp.kind': 'tool', 'wicked.seat': null, 'wicked.phase': null, 'wicked.carrier': 'shim', 'bytes.out': 1, retries: 0 },
    } as never);

    const s = new AuditShipper({ stateHome: home, append: (kind, json, dry) => CoreAdapter.appendTeamRecords(spec, kind, json, dry) });
    expect(await s.tick()).toBe('shipped');
    expect(await s.tick()).toBe('idle');

    const proof = await auditProve(home, (kind) => CoreAdapter.teamRecordIds(spec, kind));
    expect(proof).toMatchObject({ ok: true, deadLetters: 0 });
    if ('kinds' in proof) expect(proof.kinds.map((k) => [k.local, k.team, k.missing])).toEqual([[1, 1, 0], [1, 1, 0], [1, 1, 0]]);

    // A line the shipper has not shipped yet is named by the proof.
    appendFileSync(join(home, 'audit.log'), `${JSON.stringify({ ts: now + 1, action: 'late', actor: { id: 'bob', kind: 'human', trust: 'admin' } })}\n`);
    expect(await auditProve(home, (kind) => CoreAdapter.teamRecordIds(spec, kind))).toMatchObject({ ok: false });

    // The read side finds each kind in its day (decisions by `at`, the broker's by its ISO `start`) and filters by who and which run.
    const dec = await CoreAdapter.listTeamRecords(spec, 'decision_line', { actor: 'alice' });
    expect(dec.records).toHaveLength(1);
    const brk = await CoreAdapter.listTeamRecords(spec, 'broker_call', { run_id: 'r1' });
    expect(brk.records).toHaveLength(1);
    expect((await CoreAdapter.listTeamRecords(spec, 'audit_record', { actor: 'alice', run_id: 'r1' })).records).toHaveLength(1);

    // THROUGH THE ROUTE with the short names (review W18: the route once sent the URL kind, which the engine refuses): a team daemon
    // over the same store reads each kind back.
    const saved = { rt: process.env['WICKED_RUNTIME'], url: process.env['WICKED_STORE_URL'] };
    process.env['WICKED_RUNTIME'] = 'team';
    process.env['WICKED_STORE_URL'] = `${(pg as string).split('?')[0]}?schema=${schema}`;
    const ACTORS = {
      admin: { id: 'op-1', kind: 'human', trust: 'admin' },
      operator: { id: 'op-2', kind: 'human', trust: 'operator' },
      agent: { id: 'seat-1', kind: 'agent', trust: 'operator' },
    } as const;
    const app = await createServer({ stub: true, projectsSupported: () => false, getSettings: async () => ({}), onLaunch: () => () => undefined, onEvent: () => () => {} } as unknown as CoreAdapter, {
      auth: { mode: 'required', verifiers: [{ name: 'e2e', verify: async (t: string) => (ACTORS as unknown as Record<string, Actor>)[t] ?? null }] },
      auditPath: join(home, 'route-audit.log'), projectEvents: { disabled: true }, interactiveWsRelay: { disabled: true }, stallWatchdog: { enabled: false }, studioRoot: join(home, 'no-studio'),
    });
    try {
      await app.ready();
      for (const [name, query, n] of [['decisions', 'actor=alice', 1], ['broker', 'run=r1', 1], ['audit', 'actor=alice&run=r1', 1]] as const) {
        const url = `/api/v1/team-audit/${name}?${query}`;
        const res = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer admin' } });
        expect([name, res.statusCode]).toEqual([name, 200]);
        expect((res.json() as { records: unknown[] }).records).toHaveLength(n);
        // Admin only, GET included: an operator, an agent and no token never reach the store.
        expect((await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer operator' } })).statusCode).toBe(403);
        expect((await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer agent' } })).statusCode).toBe(403);
        expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
      }
    } finally {
      await app.close();
      for (const [k, v] of [['WICKED_RUNTIME', saved.rt], ['WICKED_STORE_URL', saved.url]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
