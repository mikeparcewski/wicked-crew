// The audit shipper (crew#2155, DES-governance slice B): files -> team store by offset, with the engine stubbed (its own Rust tests
// cover the append: one transaction, idempotent, append-only). The record shapes below are the ones crew's own writers produce:
// src/api/audit.ts entryOf ({ts, action, actor, runId?, detail?}), src/decisions/ledger.ts (record/outcome lines), the broker ledger.

import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditDryRun, runAudit } from '../src/cli/audit-ship.js';
import { AuditShipper, activeShipperStatus, setActiveShipper, shipSources, type AppendFn, type AppendReport } from '../src/team/shipper.js';
import { auditTeamDbSpec } from '../src/core/governance-store.js';
import { governanceHealth } from '../src/api/governance-health.js';
import { emptyDeadletterFold } from '../src/api/governance-health.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'crew-shipper-'));
});
afterEach(() => {
  setActiveShipper(null);
  rmSync(home, { recursive: true, force: true });
});

const audit = (ts: number, action: string): string =>
  `${JSON.stringify({ ts, action, actor: { id: 'daemon', kind: 'system', trust: 'admin' }, runId: 'r1', detail: { workflow: 'onboarding' } })}\n`;

interface Call { kind: string; records: Array<{ id: string; line: Record<string, unknown> }> }

function fake(opts: { fail?: () => boolean; reject?: (id: string) => string | null } = {}): { append: AppendFn; calls: Call[]; stored: Map<string, string> } {
  const calls: Call[] = [];
  const stored = new Map<string, string>();
  const append: AppendFn = async (kind, json) => {
    if (opts.fail?.() === true) throw new Error('the team store is unreachable: postgres://u:Zx9Qv7Lm2Rt@h/d');
    const records = JSON.parse(json) as Call['records'];
    calls.push({ kind, records });
    const rejected: Array<[number, string]> = [];
    records.forEach((r, i) => {
      const why = opts.reject?.(r.id) ?? null;
      if (why !== null) rejected.push([i, why]);
    });
    const report: AppendReport = { received: records.length, appended: 0, already_present: 0, dry_run: false, rejected };
    if (rejected.length === 0) {
      for (const r of records) {
        if (stored.has(r.id)) report.already_present += 1;
        else {
          stored.set(r.id, JSON.stringify(r.line));
          report.appended += 1;
        }
      }
    }
    return report;
  };
  return { append, calls, stored };
}

describe('the audit shipper', () => {
  it('ships the three kinds of file by offset, with ids <source>/<file>/<byte offset>, and a second tick ships nothing', async () => {
    const a = audit(1000, 'run.launched');
    writeFileSync(join(home, 'audit.log'), a + audit(2000, 'gate.answered'));
    mkdirSync(join(home, 'decisions'));
    writeFileSync(join(home, 'decisions', '_unscoped.jsonl'), `${JSON.stringify({ op: 'record', words: 'deploy it' })}\n`);
    mkdirSync(join(home, 'mcp'));
    writeFileSync(join(home, 'mcp', 'calls.ndjson'), `${JSON.stringify({ ts: 5, tool: 'estate/memory.recall', decision: 'allow' })}\n`);
    const f = fake();
    const s = new AuditShipper({ stateHome: home, append: f.append });
    expect(await s.tick()).toBe('shipped');
    expect(f.calls.map((c) => c.kind).sort()).toEqual(['audit_record', 'broker_call', 'decision_line']);
    const ids = [...f.stored.keys()].sort();
    expect(ids).toHaveLength(4);
    const source = ids[0]!.split('/')[0]!;
    expect(ids).toContain(`${source}/audit.log/0`);
    expect(ids).toContain(`${source}/audit.log/${Buffer.byteLength(a)}`);
    expect(ids).toContain(`${source}/decisions/_unscoped.jsonl/0`);
    expect(await s.tick()).toBe('idle');
    expect(f.calls).toHaveLength(3);
    // The cursor is on disk (atomic file) and a NEW shipper resumes from it.
    const f2 = fake();
    expect(await new AuditShipper({ stateHome: home, append: f2.append }).tick()).toBe('idle');
    expect(f2.calls).toHaveLength(0);
  });

  it('ships a line appended later from where it left off, and waits for a torn tail', async () => {
    writeFileSync(join(home, 'audit.log'), audit(1, 'a'));
    const f = fake();
    const s = new AuditShipper({ stateHome: home, append: f.append });
    await s.tick();
    appendFileSync(join(home, 'audit.log'), '{"ts":2,"action":"half');
    expect(await s.tick()).toBe('idle');
    expect(f.stored.size).toBe(1);
    appendFileSync(join(home, 'audit.log'), '"}\n');
    expect(await s.tick()).toBe('shipped');
    expect(f.stored.size).toBe(2);
  });

  it('an outage moves no offset and loses nothing: the same ids land once when the store is back, redacted in the status', async () => {
    writeFileSync(join(home, 'audit.log'), audit(1000, 'a') + audit(2000, 'b'));
    let down = true;
    const f = fake({ fail: () => down });
    const s = new AuditShipper({ stateHome: home, append: f.append, now: () => 5000 });
    expect(await s.tick()).toBe('failed');
    expect(f.stored.size).toBe(0);
    const st = s.getStatus();
    expect(st.unshippedBytes).toBeGreaterThan(0);
    expect(st.lastError).not.toContain('Zx9Qv7Lm2Rt');
    expect(st.oldestUnshippedTs).toBe(1000);
    down = false;
    expect(await s.tick()).toBe('shipped');
    expect(f.stored.size).toBe(2);
    expect(s.getStatus()).toMatchObject({ unshippedBytes: 0, lastError: null });
  });

  it('a crash between the engine ack and the cursor write re-sends the batch under the same ids (a no-op for the engine)', async () => {
    writeFileSync(join(home, 'audit.log'), audit(1, 'a') + audit(2, 'b'));
    const f = fake();
    await new AuditShipper({ stateHome: home, append: f.append }).tick();
    // The cursor write is lost (crash): delete it.
    rmSync(join(home, 'daemon-shipper-cursors.json'));
    const again = fake();
    again.stored.forEach(() => undefined);
    for (const [k, v] of f.stored) again.stored.set(k, v);
    await new AuditShipper({ stateHome: home, append: again.append }).tick();
    expect(again.stored.size).toBe(2);
    expect(again.calls[0]!.records.map((r) => r.id)).toEqual([...f.stored.keys()]);
  });

  it('a record the engine refuses goes to the dead-letter file and the rest still ships (a poison line cannot wedge the stream)', async () => {
    writeFileSync(join(home, 'audit.log'), audit(1, 'a') + audit(2, 'POISON') + audit(3, 'c'));
    const f = fake({ reject: (id) => (id.endsWith(`/${Buffer.byteLength(audit(1, 'a'))}`) ? 'a different record already holds this id: not overwritten' : null) });
    const s = new AuditShipper({ stateHome: home, append: f.append });
    expect(await s.tick()).toBe('shipped');
    expect(f.stored.size).toBe(2);
    expect(readFileSync(join(home, 'daemon-shipper-dead.ndjson'), 'utf8')).toContain('not overwritten');
    expect(s.getStatus().deadLetters).toBe(1);
    expect(await s.tick()).toBe('idle');
  });

  it('a replaced (shorter) file starts a new epoch: its records get new ids and nothing is overwritten', async () => {
    writeFileSync(join(home, 'audit.log'), audit(1, 'a') + audit(2, 'b'));
    const f = fake();
    const log = vi.fn();
    const s = new AuditShipper({ stateHome: home, append: f.append, log });
    await s.tick();
    truncateSync(join(home, 'audit.log'), 0);
    appendFileSync(join(home, 'audit.log'), audit(9, 'new'));
    await s.tick();
    const ids = [...f.stored.keys()];
    expect(ids).toHaveLength(3);
    expect(ids.some((i) => /\.e1\/audit\.log\/0$/.test(i))).toBe(true);
    expect(s.getStatus().epochs).toBe(1);
    expect(log).toHaveBeenCalled();
  });

  it('a malformed line ships as a marked raw record so the offset still moves', async () => {
    writeFileSync(join(home, 'audit.log'), `not json at all\n${audit(1, 'a')}`);
    const f = fake();
    await new AuditShipper({ stateHome: home, append: f.append }).tick();
    const lines = [...f.stored.values()].map((v) => JSON.parse(v) as Record<string, unknown>);
    expect(lines.some((l) => l['malformed'] === true)).toBe(true);
    expect(f.stored.size).toBe(2);
  });

  it('is inert where there is nothing to ship, and the source id is stable across restarts', async () => {
    const f = fake();
    const s1 = new AuditShipper({ stateHome: home, append: f.append });
    expect(await s1.tick()).toBe('idle');
    writeFileSync(join(home, 'audit.log'), audit(1, 'a'));
    await s1.tick();
    const id1 = [...f.stored.keys()][0]!.split('/')[0];
    const f2 = fake();
    rmSync(join(home, 'daemon-shipper-cursors.json'));
    await new AuditShipper({ stateHome: home, append: f2.append }).tick();
    expect([...f2.stored.keys()][0]!.split('/')[0]).toBe(id1);
    expect(shipSources(home).map((x) => x.file)).toEqual(['audit.log', 'mcp/calls.ndjson']);
  });
});

describe('audit ship --dry-run, the spec and the diagnostics', () => {
  it('the dry run counts what is beyond the cursor and writes nothing', async () => {
    writeFileSync(join(home, 'audit.log'), audit(1, 'a') + audit(2, 'b'));
    const rows = auditDryRun(home);
    expect(rows).toEqual([{ file: 'audit.log', kind: 'audit_record', unshippedLines: 2, unshippedBytes: Buffer.byteLength(audit(1, 'a') + audit(2, 'b')) }]);
    await new AuditShipper({ stateHome: home, append: fake().append }).tick();
    expect(auditDryRun(home)[0]).toMatchObject({ unshippedLines: 0, unshippedBytes: 0 });
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await runAudit(['ship', '--dry-run', '--state-home', home])).toBe(0);
    expect(out.mock.calls.flat().join('\n')).toContain('"dryRun": true');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runAudit(['ship'])).toBe(2);
    out.mockRestore();
  });

  it('auditTeamDbSpec is the <prefix>_audit schema in the team profile on a capable engine only', () => {
    const env = { WICKED_RUNTIME: 'team', WICKED_STORE_URL: 'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_store' } as NodeJS.ProcessEnv;
    expect(auditTeamDbSpec(env, true)).toBe('postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_audit');
    expect(auditTeamDbSpec(env, false)).toBeNull();
    expect(auditTeamDbSpec({ ...env, WICKED_RUNTIME: 'local' }, true)).toBeNull();
    expect(auditTeamDbSpec({ WICKED_RUNTIME: 'team' } as NodeJS.ProcessEnv, true)).toBeNull();
  });

  it('diagnostics: no shipper is null; a failing one warns after two minutes; a healthy one does not', async () => {
    const base = { location: null, records: { total: 1, sinceBoot: 1 }, fold: emptyDeadletterFold(null), legacyOutbox: null };
    expect(governanceHealth(base).audit).toBeNull();
    expect(activeShipperStatus()).toBeNull();
    const stale = { unshippedBytes: 90, oldestUnshippedTs: 1_000, lastAckAt: null, lastError: 'the team store is unreachable', deadLetters: 0, epochs: 0 };
    expect(governanceHealth({ ...base, audit: stale, now: 1_000 + 3 * 60_000 }).findings.map((f) => f.kind)).toContain('governance.audit-lag');
    expect(governanceHealth({ ...base, audit: stale, now: 1_000 + 30_000 }).findings.map((f) => f.kind)).not.toContain('governance.audit-lag');
    expect(governanceHealth({ ...base, audit: { ...stale, lastError: null }, now: 9e12 }).findings.map((f) => f.kind)).not.toContain('governance.audit-lag');
  });
});
