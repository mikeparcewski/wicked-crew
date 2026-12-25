// DES-APPS-001 §5.1, §5.3, §7.5 — uploads become SQLite snapshots, read under the authorizer in a
// child process. Real files: CSV with and without a header, XLSX, a .sqlite holding a trigger, a
// workbook that expands past 200 MB.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppsSourceStage } from '../src/apps/exec/source-stage.js';
import type { AppQuery } from '../src/core/types.js';
import type { McpRegistry } from '../src/mcp/registry.js';
import type { McpUpstreamConfig } from '../src/mcp/probe.js';
import { specWith } from './support/apps-harness.js';
import { observeSqliteRunnerForTests, runnerEnv, sqliteIngest, sqliteRead } from '../src/sources/drivers/sqlite.js';
import { checkSqlQuery, readSqlQuery, SourcePolicyError } from '../src/sources/sql.js';
import { ingestUpload, snapshotPath, STALE_TMP_MS, sweepSettled, sweepStale, UploadError, UPLOAD_LIMITS } from '../src/sources/uploads.js';
import { detectHeader, looksLikeHeader } from '../runners/upload-parse.mjs';
import { makeSqlite, makeXlsx, makeZipBomb, zip } from './fixtures/apps-sources/uploads/make.mjs';

// Parsing and inference of 51 MB keep main busy past one second (crew#1289).
function largeCsv(): Buffer {
  return Buffer.from('a,b,c,d,e,f,g,h,i,j,k,l\n' + '1234,2345,3456,4567,5678,6789,7890,8901,9012,0123,1234,2345\n'.repeat(850_000));
}

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'apps-sources', 'uploads');
let dir = '';
let work = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'apps-snapshots-'));
  work = mkdtempSync(join(tmpdir(), 'apps-uploads-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

describe('uploads become content-addressed SQLite snapshots (DES §5.1)', () => {
  it('crew#1289: a large CSV leaves the daemon event loop responsive', async () => {
    const data = largeCsv();
    // crew#1762: two bounds, because a wall-clock gap alone also measures the runner (556 ms seen on macOS CI, with
    // the parse in its child, from a process the runner did not schedule for a while):
    //   - this thread's CPU time per gap, under 500 ms: a parse on the main thread holds it for the whole gap
    //     (past one second); a descheduled process accrues none;
    //   - the wall-clock gap, under 2000 ms: a loop blocked while idle (the parse moved to a spawnSync of its
    //     child) burns no CPU here but stalls for the whole parse (4-7 s on CI runners, 2.5 s locally). Well above
    //     the runner stalls seen.
    const cpuMs = (): number => {
      const u = process.threadCpuUsage();
      return (u.user + u.system) / 1000;
    };
    let last = performance.now();
    let lastCpu = cpuMs();
    let maxGap = 0;
    let maxBusy = 0;
    let ticks = 0;
    const ticker = setInterval(() => {
      const now = performance.now();
      const cpu = cpuMs();
      maxGap = Math.max(maxGap, now - last);
      maxBusy = Math.max(maxBusy, cpu - lastCpu);
      last = now;
      lastCpu = cpu;
      ticks++;
    }, 10);
    try {
      const result = await ingestUpload('responsive.csv', data, { dir });
      expect(result.catalog.relations[0]?.rowEstimate).toBe(850_000);
      expect(ticks).toBeGreaterThan(10);
      expect(maxBusy, `the longest gap between ticks was ${Math.round(maxGap)} ms of wall time`).toBeLessThan(500);
      expect(maxGap, `the loop stalled while idle (a synchronous wait on the parser?); its longest busy stretch was ${Math.round(maxBusy)} ms`).toBeLessThan(2000);
    } finally {
      clearInterval(ticker);
    }
  }, 60_000);

  it('crew#1289: a parser past its deadline is killed and a following upload answers', async () => {
    const pids: number[] = [];
    observeSqliteRunnerForTests((pid) => pids.push(pid));
    try {
      const data = largeCsv();
      await expect(ingestUpload('deadline.csv', data, { dir, parseMs: 2000 })).rejects.toMatchObject({ code: 'too_slow' });
      expect(pids).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(() => process.kill(pids[0]!, 0)).toThrow();
      expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([]);
      expect((await ingestUpload('after.csv', Buffer.from('id\n1\n'), { dir })).sample).toEqual([['1']]);
    } finally {
      observeSqliteRunnerForTests(null);
    }
  }, 30_000);

  it('crew#1289: a stopped parser reports unreadable and a following upload answers', async () => {
    observeSqliteRunnerForTests((pid) => { setImmediate(() => process.kill(pid, 'SIGKILL')); });
    try {
      await expect(ingestUpload('stopped.csv', Buffer.from('id\n1\n'), { dir })).rejects.toMatchObject({
        code: 'unreadable', message: 'crew could not read the file (its parser failed)',
      });
      expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([]);
    } finally {
      observeSqliteRunnerForTests(null);
    }
    expect((await ingestUpload('recovered.csv', Buffer.from('id\n2\n'), { dir })).sample).toEqual([['2']]);
  });

  it('crew#1721 coord r1: a preview past 64 KiB comes back whole from the runner (an exit before the pipe drains cut it)', async () => {
    const note = (i: number) => `${'n'.repeat(5_000)}${i}`;
    const csv = `id,notes\n${Array.from({ length: 25 }, (_v, i) => `${i},${note(i)}`).join('\n')}\n`;
    const result = await ingestUpload('wide.csv', Buffer.from(csv), { dir });
    expect(Buffer.byteLength(JSON.stringify(result.sample))).toBeGreaterThan(64 * 1024);
    expect(result.sample).toHaveLength(20);
    expect(result.sample[19]).toEqual(['19', note(19)]);
  });

  it('a CSV with a header: the header is detected, types inferred, the first rows for the person, the snapshot read-only', async () => {
    const up = await ingestUpload('refunds-2026.csv', readFileSync(join(FIX, 'with-header.csv')), { dir });
    expect(up.kind).toBe('csv');
    expect(up.header).toEqual({ detected: true, columns: ['id', 'region', 'amount', 'refunded_on'] });
    expect(up.table).toBe('refunds_2026');
    expect(up.sample[2]).toEqual(['3', 'APAC, south', '5', '2026-10-03']);
    const rel = up.catalog.relations[0];
    expect(rel?.columns.map((c) => [c.name, c.type])).toEqual([['id', 'INTEGER'], ['region', 'TEXT'], ['amount', 'REAL'], ['refunded_on', 'TEXT']]);
    const path = snapshotPath(up.digest, dir);
    expect(statSync(path).mode & 0o777).toBe(0o400);
    expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([]);
    // Content-addressed: the same file stores once.
    const again = await ingestUpload('refunds-2026.csv', readFileSync(join(FIX, 'with-header.csv')), { dir });
    expect(again.digest).toBe(up.digest);
    const r = await sqliteRead(path, up.catalog, 'SELECT region, amount FROM refunds_2026 WHERE amount > ? ORDER BY id', [6]);
    expect(r.rows).toEqual([['EMEA', 10.5], ['AMER', 99.99]]);
  });

  it('an uncoded parser failure reports unreadable without its JavaScript message', async () => {
    // An XML entity outside Unicode makes String.fromCodePoint throw an ordinary RangeError.
    const data = zip([{ name: 'xl/workbook.xml', data: Buffer.from('<workbook><sheets><sheet r:id="&#1114112;"/></sheets></workbook>') }]);
    await expect(ingestUpload('broken.xlsx', data, { dir })).rejects.toMatchObject({
      code: 'unreadable', message: 'crew could not read the file (its parser failed)',
    });
    expect(readdirSync(dir).filter((f) => f.startsWith('.tmp-'))).toEqual([]);
  });

  it('a CSV whose first row looks like data gets col_1… names', async () => {
    const up = await ingestUpload('plain.csv', readFileSync(join(FIX, 'no-header.csv')), { dir });
    expect(up.header).toEqual({ detected: false, columns: ['col_1', 'col_2', 'col_3'] });
    expect(up.sample[0]).toEqual(['1', 'EMEA', '10.50']);
    expect(looksLikeHeader(['id', 'id'])).toBe(false);
    expect(looksLikeHeader(['region', '2026-10-01'])).toBe(false);
  });

  it('an XLSX: the first sheet, header detected', async () => {
    const up = await ingestUpload('q3.xlsx', makeXlsx([['ticket', 'owner', 'hours'], ['T-1', 'priya', 3], ['T-2', 'sam & co', 4.5]]), { dir });
    expect(up.kind).toBe('xlsx');
    expect(up.header?.columns).toEqual(['ticket', 'owner', 'hours']);
    expect(up.sample).toEqual([['T-1', 'priya', '3'], ['T-2', 'sam & co', '4.5']]);
  });

  it('an XLSX that expands past 200 MB is refused before it is held (S11)', async () => {
    const bomb = await makeZipBomb(300);
    expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
    const err = await ingestUpload('bomb.xlsx', bomb, { dir }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect((err as UploadError).code).toBe('too_large');
  }, 60_000);

  it('a .sqlite holding a trigger (or a view) is refused; a plain one becomes a snapshot', async () => {
    makeSqlite(join(work, 'trig.sqlite'), { trigger: true });
    makeSqlite(join(work, 'view.sqlite'), { view: true });
    makeSqlite(join(work, 'ok.sqlite'));
    for (const f of ['trig.sqlite', 'view.sqlite']) {
      const err = await ingestUpload(f, readFileSync(join(work, f)), { dir }).catch((e: unknown) => e);
      expect(err, f).toBeInstanceOf(UploadError);
      expect((err as UploadError).code).toBe('sqlite_code');
    }
    const ok = await ingestUpload('ok.sqlite', readFileSync(join(work, 'ok.sqlite')), { dir });
    expect(ok.catalog.relations.map((r) => r.name)).toEqual(['refunds']);
  });

  it('the snapshot check refuses a table-reading CTE and prepares the same read as a FROM subquery', async () => {
    const up = await ingestUpload('t.csv', Buffer.from('a\n1\n2\n'), { dir });
    const h = { driver: 'sqlite' as const, snapshotPath: snapshotPath(up.digest, dir), catalog: up.catalog };
    expect(await checkSqlQuery(h, 'WITH x AS (SELECT a FROM t) SELECT a FROM x')).toMatchObject({
      ok: false, code: 'authorizer', detail: expect.stringMatching(/^access to t\.a is prohibited: a WITH clause that reads a table is refused here \(use a subquery in FROM\)$/),
    });
    expect(await checkSqlQuery(h, 'SELECT a FROM (SELECT a FROM t) AS x')).toMatchObject({ ok: true, describe: { columns: [{ name: 'a' }] } });
  });

  it('the Apps source stage carries the CTE hint while hiding the source refusal text', async () => {
    const up = await ingestUpload('t.csv', Buffer.from('a\n1\n2\n'), { dir });
    const config: McpUpstreamConfig = { name: 'snapshot', kind: 'sql', command: null, args: [], url: null, auth: null, sql: { driver: 'sqlite', snapshot: up.digest } };
    const registry = {
      snapshot: async () => ({ config, enabled: true }),
      source: async () => ({ config, enabled: true, allowWrites: false, description: { catalog: up.catalog } }),
    } as unknown as McpRegistry;
    const stage = new AppsSourceStage({ registry, visibleSources: async () => new Set(['snapshot']), projectOf: () => null, snapshotDir: dir });
    const q: AppQuery = { id: 'q', source: 'snapshot', kind: 'sql', output: [{ name: 'a', type: 'integer' }] };
    const check = (text: string) => stage.check({ app: 'x', spec: specWith([q]), queryText: { q: text }, queries: ['q'], actions: [] });
    for (const prefix of ['', '-- read\n/* structure */\n']) {
      expect((await check(`${prefix}WITH x AS (SELECT a FROM t) SELECT a FROM x`)).findings).toEqual([{
        stage: 'source', code: 'authorizer', path: '$.queries[0]',
        message: 'query q: the source refused the query: a WITH clause that reads a table is refused here (use a subquery in FROM)',
      }]);
    }
    expect((await check('SELECT a FROM (SELECT a FROM t) AS x')).findings).toEqual([]);
    expect((await check('SELECT missing_column FROM t')).findings).toEqual([{
      stage: 'source', code: 'authorizer', path: '$.queries[0]', message: 'query q: the source refused the query',
    }]);
  });

  it('the read policy on a snapshot: a recursive CTE, ATTACH, PRAGMA, a write and a second statement are refused', async () => {
    const up = await ingestUpload('ok.sqlite', readFileSync(join(work, 'ok.sqlite')), { dir });
    const h = { driver: 'sqlite' as const, snapshotPath: snapshotPath(up.digest, dir), catalog: up.catalog };
    for (const q of [
      'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 5) SELECT * FROM r',
      "ATTACH DATABASE '/etc/hosts' AS x",
      'PRAGMA table_info(refunds)',
      'DELETE FROM refunds',
      'SELECT * FROM refunds; SELECT 1',
      'SELECT * FROM sqlite_schema',
      "SELECT load_extension('x')",
    ]) {
      await expect(readSqlQuery(h, q, []), q).rejects.toThrow(/not authorized|prohibited|exactly one statement|is not a read|a WITH clause that reads a table is refused/);
    }
    // The authorizer holds on its own too (the statement-kind check before it aside).
    for (const q of ["ATTACH DATABASE '/etc/hosts' AS x", 'PRAGMA table_info(refunds)', 'DELETE FROM refunds']) {
      await expect(sqliteRead(h.snapshotPath, h.catalog, q, []), q).rejects.toThrow(/not authorized|prohibited/);
    }
    const r = await readSqlQuery(h, 'SELECT count(*) AS n, sum(amount) FROM refunds', []);
    expect(r.rows).toEqual([['2', 110.49]]);
    expect(SourcePolicyError).toBeDefined();
  });

  it('crew#2290: LIKE and GLOB run on an uploaded CSV and an uploaded .sqlite, bound or literal, with ESCAPE and NOT', async () => {
    const csv = await ingestUpload('tickets.csv', Buffer.from('id,title\n1,Login fails\n2,Slow search\n3,100% cpu\n'), { dir });
    const h = { driver: 'sqlite' as const, snapshotPath: snapshotPath(csv.digest, dir), catalog: csv.catalog };
    // The query the issue's builder wrote: checked first, then run with the person's text.
    const search = "SELECT id FROM tickets WHERE title LIKE '%' || ? || '%' ORDER BY id";
    expect(await checkSqlQuery(h, search)).toMatchObject({ ok: true });
    expect((await readSqlQuery(h, search, ['LOGIN'])).rows).toEqual([['1']]);
    expect((await readSqlQuery(h, "SELECT id FROM tickets WHERE title NOT LIKE '%s%' ORDER BY id", [])).rows).toEqual([['3']]);
    expect((await readSqlQuery(h, "SELECT id FROM tickets WHERE title LIKE ? ESCAPE '!'", ['%!%%'])).rows).toEqual([['3']]);
    expect((await readSqlQuery(h, 'SELECT id FROM tickets WHERE title GLOB ?', ['S*'])).rows).toEqual([['2']]);
    const file = await ingestUpload('ok.sqlite', readFileSync(join(work, 'ok.sqlite')), { dir });
    const f = { driver: 'sqlite' as const, snapshotPath: snapshotPath(file.digest, dir), catalog: file.catalog };
    expect((await readSqlQuery(f, "SELECT count(*) FROM refunds WHERE CAST(id AS TEXT) LIKE '%'", [])).rows).toEqual([['2']]);
  });

  it('crew#2290: LIKE opens nothing else: its operand is still read under the policy, its switch and the other match operators stay refused', async () => {
    const up = await ingestUpload('tickets.csv', Buffer.from('id,title\n1,Login fails\n'), { dir });
    const h = { driver: 'sqlite' as const, snapshotPath: snapshotPath(up.digest, dir), catalog: up.catalog };
    for (const q of [
      "SELECT id FROM tickets WHERE title LIKE (SELECT sql FROM sqlite_schema)",
      "SELECT id FROM tickets WHERE title LIKE load_extension('x')",
      "SELECT id FROM tickets WHERE title MATCH 'x'",
      "SELECT id FROM tickets WHERE title REGEXP 'x'",
      'PRAGMA case_sensitive_like = 1',
    ]) await expect(readSqlQuery(h, q, []), q).rejects.toThrow(/not authorized|prohibited|no such function|is not a read/);
  });

  it('crew#2290: a costly LIKE pattern is ended at the read\'s deadline, and SQLite refuses an over-long one', async () => {
    // Each row costs about 25,000 x 25,000 comparisons, and there are 400 of them.
    const up = await ingestUpload('long.csv', Buffer.from(`id,t\n${`1,${'a'.repeat(50_000)}\n`.repeat(400)}`), { dir });
    const path = snapshotPath(up.digest, dir);
    await expect(sqliteRead(path, up.catalog, 'SELECT count(*) FROM long WHERE t LIKE ?', [`%${'a'.repeat(25_000)}b%`], { deadlineMs: 1_500 })).rejects.toMatchObject({ errorClass: 'timeout' });
    await expect(sqliteRead(path, up.catalog, 'SELECT count(*) FROM long WHERE t LIKE ?', ['%'.repeat(50_001)])).rejects.toThrow(/pattern too complex/);
  }, 30_000);

  it('a long SQLite read is stopped at its deadline: the process running it is ended (codex r1)', async () => {
    const up = await ingestUpload('ok.sqlite', readFileSync(join(work, 'ok.sqlite')), { dir });
    const joins = Array.from({ length: 40 }, (_v, i) => `refunds t${i}`).join(', ');
    const pids: number[] = [];
    observeSqliteRunnerForTests((pid) => pids.push(pid));
    try {
      const t0 = Date.now();
      await expect(sqliteRead(snapshotPath(up.digest, dir), up.catalog, `SELECT count(*) FROM ${joins}`, [], { deadlineMs: 1_500 })).rejects.toMatchObject({ errorClass: 'timeout' });
      expect(Date.now() - t0).toBeLessThan(4_000);
    } finally {
      observeSqliteRunnerForTests(null);
    }
    expect(pids).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 300));
    expect(() => process.kill(pids[0] as number, 0)).toThrow(); // ESRCH: the process is gone, not just abandoned
  });

  it('an answer full of multibyte text survives the pipe: characters split across chunks stay whole (codex r2: C5)', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const file = join(work, 'utf8.sqlite');
    const text = 'é€😀'.repeat(60_000); // ~540 kB: many pipe chunks, boundaries inside characters
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE t (s TEXT)');
    db.prepare('INSERT INTO t VALUES (?)').run(text);
    db.close();
    const up = await ingestUpload('utf8.sqlite', readFileSync(file), { dir });
    const r = await sqliteRead(snapshotPath(up.digest, dir), up.catalog, 'SELECT s FROM t', []);
    expect(r.rows[0]?.[0] === text).toBe(true);
    // The other way too: a bound value crosses the pipe into the child whole (codex r3).
    const back = await sqliteRead(snapshotPath(up.digest, dir), up.catalog, 'SELECT count(*) FROM t WHERE s = ?', [text]);
    expect(back.rows).toEqual([['1']]);
  });

  it('an ingest runner ended at its deadline leaves the daemon alive (crew#1289)', async () => {
    await expect(sqliteIngest(join(work, 'ended.sqlite'), join(work, 'missing.upload'), 'csv', 't.csv', null, UPLOAD_LIMITS, 1)).rejects.toMatchObject({ errorClass: 'timeout' });
    await new Promise((r) => setTimeout(r, 300));
    expect((await ingestUpload('alive.csv', Buffer.from('id\n1\n'), { dir })).sample).toEqual([['1']]);
  });

  it('a runner ended while its request is still being written: the call is a timeout and the daemon lives on (codex r7)', async () => {
    const up = await ingestUpload('epipe.csv', Buffer.from('id\n1\n'), { dir });
    const path = snapshotPath(up.digest, dir);
    await expect(sqliteRead(path, up.catalog, 'SELECT id FROM epipe WHERE id = ?', ['x'.repeat(40 * 1024 * 1024)], { deadlineMs: 1 })).rejects.toMatchObject({ errorClass: 'timeout' });
    await new Promise((r) => setTimeout(r, 300)); // an unhandled EPIPE would surface here and fail the run
    expect((await sqliteRead(path, up.catalog, 'SELECT id FROM epipe', [])).rows).toEqual([['1']]);
  });

  it('the runner gets none of the daemon\'s environment, the estate store\'s connection string included (codex r7)', () => {
    expect(runnerEnv('postgres://crew:s3cret@estate.internal/db')).toEqual({});
    expect(runnerEnv()).toEqual({});
  });

  it('node:sqlite reports the FIRST statement as sourceSQL, which the tail check relies on (pi r1)', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    expect(db.prepare('SELECT 1; SELECT 2').sourceSQL.trim()).toBe('SELECT 1;');
    db.close();
  });

  it('a .sqlite holding a generated column is refused (codex r1)', async () => {
    makeSqlite(join(work, 'gen.sqlite'), { generated: true });
    const err = await ingestUpload('gen.sqlite', readFileSync(join(work, 'gen.sqlite')), { dir }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect((err as UploadError).code).toBe('sqlite_code');
  });

  it('crew#1731: a virtual table is dropped from the snapshot with its shadow tables and named, even with its kind hidden in the schema text or behind a table named pragma_table_list (fails before the fix)', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    makeSqlite(join(work, 'estate.sqlite'), { estateFts: true, implicitRowids: true });
    makeSqlite(join(work, 'vt.sqlite'), { hiddenVirtual: true });
    makeSqlite(join(work, 'shadow.sqlite'), { shadowPragma: true }); // codex r2: S3
    for (const [f, vtab, tables] of [
      ['estate.sqlite', 'nodes_fts', ['nodes', 'records', 'refs', 'refunds']],
      ['vt.sqlite', 'notes', ['refunds']],
      ['shadow.sqlite', 'geo', ['pragma_table_list', 'refunds']],
    ] as const) {
      const up = await ingestUpload(f, readFileSync(join(work, f)), { dir });
      expect(up.dropped, f).toEqual([vtab]);
      expect(up.catalog.relations.map((r) => r.name).sort(), f).toEqual(tables);
      // The snapshot holds plain tables and indexes only: nothing virtual, no shadow table left behind.
      const snap = new DatabaseSync(snapshotPath(up.digest, dir), { readOnly: true });
      const kinds = snap.prepare('PRAGMA main.table_list').all().map((r) => `${String(r['name'])}:${String(r['type'])}`).filter((k) => !k.startsWith('sqlite_'));
      snap.close();
      expect(kinds.sort(), f).toEqual(tables.map((t) => `${t}:table`));
    }
    // The index's own text, and what the file had freed before, are gone from the snapshot's bytes (the copy is rewritten
    // with VACUUM INTO: codex r2), the person's file is untouched, and a kept table's rowids are as uploaded (a plain
    // VACUUM renumbers them: codex r1).
    const estate = await ingestUpload('estate.sqlite', readFileSync(join(work, 'estate.sqlite')), { dir });
    for (const marker of ['zqxj-only-in-the-index', 'zqxj-freed-before-upload']) {
      expect(readFileSync(snapshotPath(estate.digest, dir)).includes(marker), marker).toBe(false);
      expect(readFileSync(join(work, 'estate.sqlite')).includes(marker), marker).toBe(true);
    }
    expect(readdirSync(dir).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
    const snap = new DatabaseSync(snapshotPath(estate.digest, dir), { readOnly: true });
    expect(snap.prepare('SELECT r.body FROM refs JOIN records r ON r.rowid = refs.record_rowid').all().map((x) => x['body'])).toEqual(['kept']);
    snap.close();
  });

  it('crew#1787: a plain .sqlite (no virtual table) is rewritten too: what it freed before the upload is not in the snapshot, its rowids are as uploaded (fails before the fix)', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    makeSqlite(join(work, 'plain.sqlite'), { implicitRowids: true, freed: true });
    const file = readFileSync(join(work, 'plain.sqlite'));
    const up = await ingestUpload('plain.sqlite', file, { dir });
    expect(up.dropped).toEqual([]);
    expect(up.catalog.relations.map((r) => r.name).sort()).toEqual(['records', 'refs', 'refunds']);
    const snapshot = readFileSync(snapshotPath(up.digest, dir));
    for (const marker of ['zqxj-deleted-row', 'zqxj-dropped-table']) {
      expect(file.includes(marker), marker).toBe(true);
      expect(snapshot.includes(marker), marker).toBe(false);
      expect(readFileSync(join(work, 'plain.sqlite')).includes(marker), marker).toBe(true);
    }
    expect(snapshot.equals(file)).toBe(false);
    expect(readdirSync(dir).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
    const snap = new DatabaseSync(snapshotPath(up.digest, dir), { readOnly: true });
    expect(snap.prepare('SELECT r.body FROM refs JOIN records r ON r.rowid = refs.record_rowid').all().map((x) => x['body'])).toEqual(['kept']);
    expect(snap.prepare('SELECT id, region FROM refunds ORDER BY id').all().map((x) => [x['id'], x['region']])).toEqual([[1, 'EMEA'], [2, 'AMER']]);
    snap.close();
    // The same file stores once.
    expect((await ingestUpload('plain.sqlite', file, { dir })).digest).toBe(up.digest);
  });

  it('crew#1731: a virtual table that cannot be dropped is refused by its own name, never a shadow table called virtual; code is refused first', async () => {
    makeSqlite(join(work, 'unknown.sqlite'), { unknownModule: true });
    const err = await ingestUpload('unknown.sqlite', readFileSync(join(work, 'unknown.sqlite')), { dir }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UploadError);
    expect((err as UploadError).code).toBe('sqlite_code');
    expect((err as UploadError).message).toMatch(/could not drop the virtual table notes \(no such module: nosuchmodule\) from its copy; drop it from a copy of the file \(DROP TABLE <name>\)/);
    // A table of the virtual table's that outlives its drop (a rewritten declaration) is refused, never kept as plain.
    makeSqlite(join(work, 'rewritten.sqlite'), { contentlessRewrite: true });
    const before = readdirSync(dir).length;
    const rewritten = await ingestUpload('rewritten.sqlite', readFileSync(join(work, 'rewritten.sqlite')), { dir }).catch((e: unknown) => e);
    expect((rewritten as UploadError).code).toBe('sqlite_code');
    expect((rewritten as UploadError).message).toBe('an uploaded .sqlite may hold only tables and indexes; after its virtual tables were dropped it still holds notes_content');
    expect(readdirSync(dir).length).toBe(before);
    makeSqlite(join(work, 'fts-trig.sqlite'), { estateFts: true, trigger: true });
    const both = await ingestUpload('fts-trig.sqlite', readFileSync(join(work, 'fts-trig.sqlite')), { dir }).catch((e: unknown) => e);
    expect((both as UploadError).message).toBe('an uploaded .sqlite may hold only tables and indexes; it holds the trigger t');
  });

  it('crew#1724: an upload removes the .tmp-* files a crashed upload left, and only stale ones (fails before the fix)', async () => {
    const store = mkdtempSync(join(tmpdir(), 'apps-sweep-'));
    try {
      const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
      const fresh = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
      const stale = [`.tmp-${id}.upload`, `.tmp-${id}.sqlite`, `.tmp-${id}.sqlite-journal`, `.tmp-${id}.sqlite-wal`];
      const old = new Date(Date.now() - STALE_TMP_MS - 60_000);
      for (const n of stale) {
        writeFileSync(join(store, n), 'left by a crash');
        utimesSync(join(store, n), old, old);
      }
      // A live upload's file (young), and a file that is not an upload's: both kept.
      writeFileSync(join(store, `.tmp-${fresh}.upload`), 'in flight');
      writeFileSync(join(store, '.tmp-notes.txt'), 'not ours');
      utimesSync(join(store, '.tmp-notes.txt'), old, old);
      await ingestUpload('ok.csv', Buffer.from('a,b\n1,2\n'), { dir: store });
      await sweepSettled();
      const left = readdirSync(store).filter((n) => n.startsWith('.tmp-')).sort();
      expect(left).toEqual([`.tmp-${fresh}.upload`, '.tmp-notes.txt']);
      // A live upload's files are never swept, however old they look (codex r1): a sweep while one runs keeps them.
      const live = ingestUpload('big.csv', Buffer.from('a,b,c\n' + '1234,2345,3456\n'.repeat(900_000)), { dir: store });
      const own = (): string[] => readdirSync(store).filter((n) => /^\.tmp-.*\.(upload|sqlite)$/.test(n) && n !== `.tmp-${fresh}.upload`);
      for (let i = 0; i < 2000 && own().length === 0; i++) await new Promise((r) => setTimeout(r, 2));
      const inFlight = own();
      expect(inFlight.length).toBeGreaterThan(0);
      await sweepStale(store, Date.now() + 10 * STALE_TMP_MS);
      expect(readdirSync(store).filter((n) => inFlight.includes(n))).toEqual(inFlight);
      expect(readdirSync(store)).not.toContain(`.tmp-${fresh}.upload`);
      expect((await live).table).toBe('big');
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });

  it('a header is taken only when it differs in shape from the data, or a person says so (codex r1)', async () => {
    const people = Buffer.from('Priya Shah,priya@example.com\nSam Lee,sam@example.com\n');
    const auto = await ingestUpload('people.csv', people, { dir });
    expect(auto.header).toEqual({ detected: false, columns: ['col_1', 'col_2'] }); // a record never becomes column names
    const chosen = await ingestUpload('people.csv', people, { dir, header: 'yes' });
    expect(chosen.header?.columns).toEqual(['Priya Shah', 'priya@example.com']);
    expect(detectHeader([['id', 'amount'], ['1', '2.5']], null)).toBe(true);
    expect(detectHeader([['name', 'email'], ['a', 'b']], null)).toBe(false);
    // codex r2 (S4): a record whose shape differs from the rows under it is still a record when its
    // cells are values (an email, a domain, a time), not names.
    const record = Buffer.from('unknown,alice@example.com\n1,bob@example.com\n2,carol@example.com\n');
    expect((await ingestUpload('r.csv', record, { dir })).header).toEqual({ detected: false, columns: ['col_1', 'col_2'] });
    for (const first of [['unknown', 'example.com'], ['note', '10:30'], ['x', 'https://a.b/c']]) expect(looksLikeHeader(first), first.join()).toBe(false);
    expect(looksLikeHeader(['Order ID', 'Amount (USD)', 'Q3 %', 'région'])).toBe(true);
  });

  it('CSV edge cases: exact large integers, a two-byte file, quoted delimiters, case-insensitive names, early column limit (codex r1)', async () => {
    const big = await ingestUpload('big.csv', Buffer.from('n,label\n9007199254740993,a\n12,b\n'), { dir });
    const r = await sqliteRead(snapshotPath(big.digest, dir), big.catalog, 'SELECT n FROM big ORDER BY label', []);
    expect(r.rows).toEqual([['9007199254740993'], ['12']]);
    const tiny = await ingestUpload('one.csv', Buffer.from('1\n'), { dir });
    expect(tiny.sample).toEqual([['1']]);
    const quoted = await ingestUpload('q.csv', Buffer.from('id,note\n1,"a;b;c;d"\n'), { dir });
    expect(quoted.catalog.relations[0]?.columns.map((c) => c.name)).toEqual(['id', 'note']);
    const dupes = await ingestUpload('d.csv', Buffer.from('a b,A  B,x\n1,2,3\n'), { dir });
    expect(dupes.header?.columns).toEqual(['a b', 'A B_2', 'x']);
    const wide = Buffer.from(`${Array.from({ length: 5_000 }, (_v, i) => `c${i}`).join(',')}\n`);
    await expect(ingestUpload('wide.csv', wide, { dir })).rejects.toMatchObject({ code: 'too_many_columns' });
  });

  it('a snapshot store inside a git work tree is refused, through a symlink too; the store ignores itself (codex r1, r2: S8)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'apps-repo-'));
    const outside = mkdtempSync(join(tmpdir(), 'apps-link-'));
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, 'state'));
    symlinkSync(join(repo, 'state'), join(outside, 'state'));
    try {
      await expect(ingestUpload('x.csv', readFileSync(join(FIX, 'with-header.csv')), { dir: join(repo, 'state', 'mcp', 'snapshots') })).rejects.toMatchObject({ code: 'snapshot_in_repo' });
      // The state directory is a symlink INTO the checkout: the lexical path is outside, the real one inside.
      await expect(ingestUpload('x.csv', readFileSync(join(FIX, 'with-header.csv')), { dir: join(outside, 'state', 'mcp', 'snapshots') })).rejects.toMatchObject({ code: 'snapshot_in_repo' });
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('one absolute deadline covers parsing, a row of a million cells and every inspection (codex r2: S9)', async () => {
    const oneRow = zip([
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(`<worksheet><sheetData><row r="1">${'<c r="A1"><v>1</v></c>'.repeat(1_000_000)}</row></sheetData></worksheet>`) },
    ]);
    await expect(ingestUpload('one-row.xlsx', oneRow, { dir, parseMs: 5 })).rejects.toMatchObject({ code: 'too_slow' });
    // A .sqlite's inspections share the same deadline (no fresh 30 s each).
    await expect(ingestUpload('ok.sqlite', readFileSync(join(work, 'ok.sqlite')), { dir, parseMs: 20 })).rejects.toMatchObject({ code: 'too_slow' });
  }, 30_000);

  it('XLSX: shared strings repeated past 200 MB are refused; unclosed rows end the scan at once (codex r1)', async () => {
    const huge = 'x'.repeat(1024 * 1024);
    const cells = Array.from({ length: 250 }, (_v, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>0</v></c></row>`).join('');
    const wb = zip([
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
      { name: 'xl/sharedStrings.xml', data: Buffer.from(`<sst><si><t>${huge}</t></si></sst>`) },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(`<worksheet><sheetData>${cells}</sheetData></worksheet>`) },
    ]);
    await expect(ingestUpload('rep.xlsx', wb, { dir })).rejects.toMatchObject({ code: 'too_large' });
    const unclosed = zip([
      { name: 'xl/workbook.xml', data: Buffer.from('<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(`<worksheet><sheetData>${'<row r="1"><c r="A1"><v>1</v></c>'.repeat(200_000)}</sheetData></worksheet>`) },
    ]);
    const t0 = Date.now();
    await expect(ingestUpload('unclosed.xlsx', unclosed, { dir })).rejects.toMatchObject({ code: 'empty' });
    expect(Date.now() - t0).toBeLessThan(5_000);
  }, 30_000);
});
