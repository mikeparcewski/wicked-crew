// The audit shipper (crew#2155, DES-governance slice B): files -> team store by offset, with the engine stubbed (its own Rust tests
// cover the append: one transaction, idempotent, append-only). The record shapes below are the ones crew's own writers produce:
// src/api/audit.ts entryOf ({ts, action, actor, runId?, detail?}), src/decisions/ledger.ts (record/outcome lines), the broker ledger.

import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditDryRun, auditProve, runAudit } from '../src/cli/audit-ship.js';
import { AuditShipper, activeShipperStatus, setActiveShipper, shipSources, type AppendFn, type AppendReport } from '../src/team/shipper.js';
import { CoreAdapter } from '../src/core/adapter.js';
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

  describe('the folds of the codex check (broker rewrite, disk full, oversize, shutdown)', () => {
    const call = (n: number): string => `${JSON.stringify({ ts: n, start: new Date(n).toISOString(), tool: 'estate/memory.recall', decision: 'allow', n })}\n`;

    it('a rewritten broker ledger ships every call once: no duplicates under new offsets, none skipped', async () => {
      mkdirSync(join(home, 'mcp'));
      const file = join(home, 'mcp', 'calls.ndjson');
      writeFileSync(file, call(1) + call(2) + call(3));
      const f = fake();
      const s = new AuditShipper({ stateHome: home, append: f.append });
      await s.tick();
      expect(f.stored.size).toBe(3);
      // The writer's compaction (src/mcp/call-records.ts read()): the oldest lines leave, the rest moves, a new call lands.
      writeFileSync(file, call(3) + call(4) + call(5));
      await s.tick();
      expect([...f.stored.values()].map((v) => (JSON.parse(v) as { n: number }).n).sort()).toEqual([1, 2, 3, 4, 5]);
      // The anchor line is gone entirely (everything replaced): the shipper starts over and the content ids make it a no-op.
      writeFileSync(file, call(6));
      await s.tick();
      expect(f.stored.size).toBe(6);
    });

    it('a cursor write that fails after the engine stored a batch does not throw out of tick, and the batch is not lost', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a.b'));
      const f = fake();
      const s = new AuditShipper({ stateHome: home, append: f.append });
      const real = (s as unknown as { saveCursors: () => void }).saveCursors.bind(s);
      let failing = true;
      (s as unknown as { saveCursors: () => void }).saveCursors = () => {
        if (failing) throw new Error('ENOSPC: no space left on device');
        real();
      };
      expect(await s.tick()).toBe('failed');
      expect(s.getStatus().lastError).toMatch(/ENOSPC/);
      failing = false;
      await s.tick();
      expect(f.stored.size).toBe(1); // re-sent under the same id: one record
      expect(await s.tick()).toBe('idle');
    });

    it('a line longer than a batch ships as a marker that says how long it was and its hash, and a half-written one waits', async () => {
      const big = `${JSON.stringify({ ts: 9, action: 'x', detail: 'y'.repeat(1_200_000) })}\n`;
      writeFileSync(join(home, 'audit.log'), big.slice(0, -1)); // no newline yet: still being written
      const f = fake();
      const s = new AuditShipper({ stateHome: home, append: f.append });
      expect(await s.tick()).toBe('idle');
      appendFileSync(join(home, 'audit.log'), '\n' + audit(10, 'next'));
      await s.tick();
      const rows = [...f.stored.values()].map((v) => JSON.parse(v) as Record<string, unknown>);
      const marker = rows.find((r) => r.oversize === true);
      expect(marker).toMatchObject({ oversize: true, bytes: big.length - 1 });
      expect(String(marker?.sha256)).toMatch(/^[0-9a-f]{64}$/);
      expect(rows.some((r) => r.action === 'next')).toBe(true);
    });

    it('a big catch-up yields to the event loop between batches', async () => {
      writeFileSync(join(home, 'audit.log'), Array.from({ length: 5000 }, (_, i) => audit(i, 'a.b')).join(''));
      const f = fake();
      const s = new AuditShipper({ stateHome: home, append: f.append });
      let ticks = 0;
      const t = setInterval(() => { ticks += 1; }, 0);
      await s.tick();
      clearInterval(t);
      expect(f.calls.length).toBeGreaterThan(1);
      expect(ticks).toBeGreaterThan(0);
    });
  });

  describe('audit prove (the local files are not the system of record)', () => {
    const call = (n: number): string => `${JSON.stringify({ traceId: 'r', spanId: `s${n}`, start: new Date(n).toISOString(), name: 'mcp.tool.call' })}\n`;

    it('passes when every id the files should have is stored, and names the ones that are not', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a.b') + audit(2, 'c.d'));
      mkdirSync(join(home, 'mcp'));
      writeFileSync(join(home, 'mcp', 'calls.ndjson'), call(1) + call(2));
      const f = fake();
      const s = new AuditShipper({ stateHome: home, append: f.append });
      await s.tick();
      const byKind = (k: string): string[] => f.calls.filter((c) => c.kind === k).flatMap((c) => c.records.map((r) => r.id));
      const fetch = async (k: string): Promise<string[]> => byKind(k);
      const ok = await auditProve(home, fetch);
      expect(ok).toMatchObject({ ok: true, deadLetters: 0, shared_origin_files_proven: ['audit.log', 'mcp/calls.ndjson'] });
      expect('kinds' in ok && ok.kinds.map((k) => [k.kind, k.local, k.team, k.missing])).toEqual([
        ['audit_record', 2, 2, 0],
        ['decision_line', 0, 0, 0],
        ['broker_call', 2, 2, 0],
      ]);
      // A line written after the last ship, or one the store lost: not stored, so the proof fails and names it.
      appendFileSync(join(home, 'audit.log'), audit(3, 'e.f'));
      const bad = await auditProve(home, async (k) => (k === 'audit_record' ? byKind(k).slice(1) : byKind(k)));
      expect(bad).toMatchObject({ ok: false, shared_origin_files_proven: ['mcp/calls.ndjson'] });
      expect('kinds' in bad && bad.kinds[0]).toMatchObject({ local: 3, team: 1, missing: 2 });
    });

    it('does NOT certify a file that was replaced since the shipper last looked (same offsets, other content): the new records are missing until they ship as the next epoch', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a.b') + audit(2, 'c.d'));
      const f = fake();
      const s = new AuditShipper({ stateHome: home, append: f.append, log: () => undefined });
      await s.tick();
      const stored = (): string[] => f.calls.flatMap((c) => c.records.map((r) => r.id));
      expect(await auditProve(home, async (k) => (k === 'audit_record' ? stored() : []))).toMatchObject({ ok: true });
      // Replaced by a same-or-longer file BEFORE the shipper's next tick: the old epoch's ids still match its offsets.
      writeFileSync(join(home, 'audit.log'), audit(10, 'x.y') + audit(11, 'z.w') + audit(12, 'v.u'));
      const proof = await auditProve(home, async (k) => (k === 'audit_record' ? stored() : []));
      expect(proof).toMatchObject({ ok: false });
      expect('kinds' in proof && proof.kinds[0]).toMatchObject({ local: 3, missing: 3 });
      // After the shipper ships it as epoch 1, the proof passes.
      await s.tick();
      expect(await auditProve(home, async (k) => (k === 'audit_record' ? stored() : []))).toMatchObject({ ok: true });
    });

    it('a file that cannot be read fails the proof loudly instead of being skipped into an ok', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a.b'));
      await new AuditShipper({ stateHome: home, append: fake().append }).tick();
      if (process.getuid?.() === 0) return;
      chmodSync(join(home, 'audit.log'), 0o000);
      try {
        expect(await auditProve(home, async () => [])).toEqual({ error: expect.stringMatching(/cannot read audit\.log/) });
      } finally {
        chmodSync(join(home, 'audit.log'), 0o600);
      }
    });

    it('an unreadable decisions directory fails the proof; a ledger file outside the shipper pattern is reported as not covered', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a.b'));
      mkdirSync(join(home, 'decisions'));
      writeFileSync(join(home, 'decisions', 'run-1.jsonl'), '{"op":"outcome","id":"d","at":1}\n');
      const f = fake();
      await new AuditShipper({ stateHome: home, append: f.append }).tick();
      const stored = (k: string): string[] => f.calls.filter((c) => c.kind === k).flatMap((c) => c.records.map((r) => r.id));
      expect(await auditProve(home, async (k) => stored(k))).toMatchObject({ ok: true, not_covered: [] });
      writeFileSync(join(home, 'decisions', 'weird name.jsonl'), '{"op":"outcome","id":"e","at":2}\n');
      const odd = await auditProve(home, async (k) => stored(k));
      expect(odd).toMatchObject({ ok: false, not_covered: [{ file: 'decisions/weird name.jsonl' }] });
      rmSync(join(home, 'decisions', 'weird name.jsonl'));
      if (process.getuid?.() === 0) return;
      chmodSync(join(home, 'decisions'), 0o000);
      try {
        expect(await auditProve(home, async (k) => stored(k))).toEqual({ error: expect.stringMatching(/cannot read decisions\//) });
      } finally {
        chmodSync(join(home, 'decisions'), 0o700);
      }
    });

    it('a missing or corrupt cursor file is "unknown", never epoch 0: a replaced file is not certified by its old epoch-0 ids', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a.b') + audit(2, 'c.d'));
      const f = fake();
      const s = new AuditShipper({ stateHome: home, append: f.append, log: () => undefined });
      await s.tick();
      const stored = (): string[] => f.calls.flatMap((c) => c.records.map((r) => r.id));
      const prove = (): ReturnType<typeof auditProve> => auditProve(home, async (k) => (k === 'audit_record' ? stored() : []));
      expect(await prove()).toMatchObject({ ok: true });
      writeFileSync(join(home, 'audit.log'), audit(1, 'a.b') + audit(2, 'c.d')); // same offsets, as if replaced by an equal-length file
      writeFileSync(join(home, 'daemon-shipper-cursors.json'), '{not json');
      const corrupt = await prove();
      expect(corrupt).toMatchObject({ ok: false, shared_origin_files_proven: [] });
      expect('not_covered' in corrupt && corrupt.not_covered[0]).toMatchObject({ file: 'audit.log', reason: expect.stringMatching(/missing or corrupt/) });
      rmSync(join(home, 'daemon-shipper-cursors.json'));
      expect(await prove()).toMatchObject({ ok: false });
    });

    it('the CLI prints a fixed message when the store cannot be read: no engine text, no libpq password', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a.b'));
      await new AuditShipper({ stateHome: home, append: fake().append }).tick();
      const saved = { rt: process.env['WICKED_RUNTIME'], url: process.env['WICKED_STORE_URL'] };
      process.env['WICKED_RUNTIME'] = 'team';
      process.env['WICKED_STORE_URL'] = 'postgres://u:pw@db.example:5432/w?schema=team_x';
      vi.spyOn(CoreAdapter, 'teamRecordIdsSupported').mockReturnValue(true);
      vi.spyOn(CoreAdapter, 'teamRecordIds').mockRejectedValue(new Error('connection to server failed: host=db.example user=u password=hunter2 dbname=w'));
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        expect(await runAudit(['prove', '--state-home', home])).toBe(1);
        const text = err.mock.calls.flat().join('\n');
        expect(text).toMatch(/could not read the team store/);
        expect(text).not.toMatch(/hunter2|db\.example|host=/);
      } finally {
        for (const [k, v] of [['WICKED_RUNTIME', saved.rt], ['WICKED_STORE_URL', saved.url]] as const) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    it('says so when the shipper never ran here', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a.b'));
      expect(await auditProve(home, async () => [])).toEqual({ error: expect.stringMatching(/never run/) });
    });
  });

  describe('follow-ups from the fresh review of #2204', () => {
    const decision = (at: number): string => `${JSON.stringify({ op: 'outcome', id: `d${at}`, at, state: 'applied', by: { id: 'alice', kind: 'human' } })}\n`;
    const call = (n: number): string => `${JSON.stringify({ ts: n, start: new Date(n).toISOString(), tool: 't', n })}\n`;

    it('a decision line (it carries `at`, not `ts`) stamps the oldest unshipped record, so the lag warning waits its two minutes; a line with no stamp counts from the first failure', async () => {
      mkdirSync(join(home, 'decisions'));
      writeFileSync(join(home, 'decisions', '_unscoped.jsonl'), decision(5_000));
      let t = 1_000_000;
      const f = fake({ fail: () => true });
      const s = new AuditShipper({ stateHome: home, append: f.append, now: () => t });
      expect(await s.tick()).toBe('failed');
      expect(s.getStatus().oldestUnshippedTs).toBe(5_000);
      // No stamp at all: the first failure is the clock.
      rmSync(join(home, 'decisions', '_unscoped.jsonl'));
      writeFileSync(join(home, 'audit.log'), '{"action":"x"}\n');
      const s2 = new AuditShipper({ stateHome: home, append: f.append, now: () => t });
      await s2.tick();
      expect(s2.getStatus().oldestUnshippedTs).toBe(1_000_000);
      t += 30_000;
      await s2.tick();
      expect(s2.getStatus().oldestUnshippedTs).toBe(1_000_000); // still the first failure, not "now"
      const base = { location: null, records: { total: 0, sinceBoot: 0 }, fold: emptyDeadletterFold(null), legacyOutbox: null };
      const kinds = (now: number): string[] => governanceHealth({ ...base, audit: s2.getStatus(), now }).findings.map((x) => x.kind);
      expect(kinds(1_000_000 + 30_000)).not.toContain('governance.audit-lag');
      expect(kinds(1_000_000 + 3 * 60_000)).toContain('governance.audit-lag');
    });

    it('a broker call carries its ISO `start`: that is its stamp', async () => {
      mkdirSync(join(home, 'mcp'));
      writeFileSync(join(home, 'mcp', 'calls.ndjson'), `${JSON.stringify({ start: new Date(7_000).toISOString(), tool: 't' })}\n`);
      const s = new AuditShipper({ stateHome: home, append: fake({ fail: () => true }).append });
      await s.tick();
      expect(s.getStatus().oldestUnshippedTs).toBe(7_000);
    });

    it('the dry run honours the broker anchor (a compacted ledger counts only what follows the last shipped call) and counts in pieces', async () => {
      mkdirSync(join(home, 'mcp'));
      const file = join(home, 'mcp', 'calls.ndjson');
      writeFileSync(file, call(1) + call(2) + call(3));
      await new AuditShipper({ stateHome: home, append: fake().append }).tick();
      writeFileSync(file, call(3) + call(4) + call(5)); // the writer's compaction: the offsets moved
      const row = auditDryRun(home).find((r) => r.file === 'mcp/calls.ndjson');
      expect(row).toMatchObject({ unshippedLines: 2 }); // 4 and 5, not 3 + 4 + 5 and not "nothing beyond the old offset"
    });

    it('the dry run counts a file larger than its read piece without holding it (1.5 MiB of lines)', () => {
      const line = `${JSON.stringify({ ts: 1, action: 'x'.repeat(1000) })}\n`;
      const n = 1500;
      writeFileSync(join(home, 'audit.log'), line.repeat(n));
      expect(auditDryRun(home)[0]).toMatchObject({ unshippedLines: n, unshippedBytes: Buffer.byteLength(line) * n });
    });

    it('a poison line is dead-lettered once however many times its batch is sent again (a restart before the cursor was saved, a full disk)', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a') + audit(2, 'bad') + audit(3, 'c'));
      const reject = (id: string): string | null => (id.endsWith('/' + String(Buffer.byteLength(audit(1, 'a')))) ? 'not a record' : null);
      const f = fake({ reject });
      await new AuditShipper({ stateHome: home, append: f.append }).tick();
      rmSync(join(home, 'daemon-shipper-cursors.json')); // a restart that lost the cursor: the batch goes again
      const s = new AuditShipper({ stateHome: home, append: f.append });
      await s.tick();
      const dead = readFileSync(join(home, 'daemon-shipper-dead.ndjson'), 'utf8').split('\n').filter((l) => l !== '');
      expect(dead).toHaveLength(1);
      expect(s.getStatus().deadLetters).toBe(1);
    });

    it('a replacement file that is LONGER than the old one is told by its first bytes: shipped again as a new epoch', async () => {
      writeFileSync(join(home, 'audit.log'), audit(1, 'a') + audit(2, 'b'));
      const f = fake();
      const s = new AuditShipper({ stateHome: home, append: f.append, log: () => undefined });
      await s.tick();
      expect(f.stored.size).toBe(2);
      writeFileSync(join(home, 'audit.log'), audit(10, 'other') + audit(11, 'other2') + audit(12, 'other3') + audit(13, 'other4'));
      await s.tick();
      expect(s.getStatus().epochs).toBe(1);
      expect(f.stored.size).toBe(6);
      expect([...f.stored.keys()].some((i) => /\.e1\/audit\.log\/0$/.test(i))).toBe(true);
      // An ordinary append (the file still starts as it did) is NOT a replacement.
      appendFileSync(join(home, 'audit.log'), audit(14, 'more'));
      await s.tick();
      expect(s.getStatus().epochs).toBe(1);
      expect(f.stored.size).toBe(7);
    });
  });
});
