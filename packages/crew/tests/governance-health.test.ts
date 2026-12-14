// `GET /diagnostics` → `governance` (crew#495 / F-022): the dead-letter fold, its cache, the
// record counter and the findings — over fixture outboxes, never a real engine.

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DeadletterFoldCache,
  emptyDeadletterFold,
  probeQueue,
  GOVERNANCE_QUEUE_STALE_MS,
  foldDeadletters,
  GovernanceDiagnostics,
  GovernanceRecordCounter,
  governanceHealth,
  isEpochMs,
  probeLegacyOutbox,
  reasonBucket,
  replayCommand,
  shellQuote,
} from '../src/api/governance-health.js';
import { resolveGovernanceStore } from '../src/core/governance-store.js';
import { removeScratch } from './setup/scratch.js';

/** Spool records exactly as the engine writes them (`emit.rs` `spool_record`): a pre-stamp entry
 *  (no ts), a stamped entry (ts/pid/origin — wicked-core with the crew#495 companion), and a torn line. */
const UNSTAMPED = JSON.stringify({
  type: 'wicked.crew.governance.conformance_recorded',
  domain: 'wicked-governance',
  subdomain: 'governance.evaluation',
  payload: { claim_id: 'c1', decision: 'allow' },
  deadletter_reason: 'no shared store (WICKED_ESTATE_DB unset)',
});
const STAMPED = JSON.stringify({
  type: 'wicked.crew.phase.transitioned',
  domain: 'wicked-crew',
  subdomain: 'crew.phase',
  payload: { run: 'r1', from: 'build', to: 'review' },
  deadletter_reason: 'open shared store failed: open estate store at "/nope/gov.db": unable to open database file',
  ts: 1_757_500_000_000,
  pid: 4242,
  origin: 'wicked-crew@0.7.27 serve pid=4242 port=7701 db=/state/core.db',
});
const STAMPED_LATER = JSON.stringify({
  type: 'wicked.estate.rule.ingested',
  domain: 'wicked-governance',
  subdomain: 'governance.rules',
  payload: { id: 'PAT-001' },
  deadletter_reason: 'no shared store (WICKED_ESTATE_DB unset)',
  ts: 1_757_500_060_000,
  pid: 4242,
});

let scratch: string | undefined;
afterEach(() => {
  if (scratch !== undefined) removeScratch(scratch);
  scratch = undefined;
});

function outboxWith(lines: string[]): string {
  scratch = mkdtempSync(join(tmpdir(), 'crew-gov-health-'));
  const path = join(scratch, 'emit-outbox.ndjson');
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
  return path;
}

describe('foldDeadletters', () => {
  it('a missing or empty outbox is an EMPTY fold — no dead letters is the good answer, never an error', async () => {
    scratch = mkdtempSync(join(tmpdir(), 'crew-gov-health-'));
    const missing = join(scratch, 'nope.ndjson');
    expect(await foldDeadletters(missing)).toEqual(emptyDeadletterFold(missing));
    const empty = join(scratch, 'empty.ndjson');
    writeFileSync(empty, '', 'utf8');
    expect((await foldDeadletters(empty)).count).toBe(0);
  });

  it('bucket keys are DATA: a spool `type` of __proto__ / constructor / toString gets its own bucket, never a prototype hit', async () => {
    const hostile = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'].map((t) =>
      JSON.stringify({ ...JSON.parse(UNSTAMPED), type: t, deadletter_reason: t }),
    );
    const path = outboxWith([...hostile, UNSTAMPED]);
    const fold = await foldDeadletters(path);
    expect(fold.count).toBe(5);
    expect(Object.keys(fold.byType).sort()).toEqual(['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'wicked.crew.governance.conformance_recorded'].sort());
    expect(fold.byType['constructor']).toBe(1);
    expect(fold.byType['toString']).toBe(1);
    expect(Object.getOwnPropertyDescriptor(fold.byType, '__proto__')?.value).toBe(1);
    expect(Object.getPrototypeOf(fold.byType)).toBe(Object.prototype); // a plain, JSON-safe object at the end
    expect(JSON.parse(JSON.stringify(fold.byReason))['constructor']).toBe(1);
  });

  it('a `ts` outside Date\'s range (or negative) is UNTIMESTAMPED — never a RangeError that turns /diagnostics into a 500', async () => {
    const huge = JSON.stringify({ ...JSON.parse(STAMPED), ts: 1e20 });
    const negative = JSON.stringify({ ...JSON.parse(STAMPED), ts: -5 });
    const asString = JSON.stringify({ ...JSON.parse(STAMPED), ts: '1757500000000' });
    const path = outboxWith([huge, negative, asString, STAMPED]);
    const fold = await foldDeadletters(path);
    expect(fold.count).toBe(4);
    expect(fold.timestamped).toBe(1);
    expect(fold.untimestamped).toBe(3);
    expect(fold.newestTs).toBe(1_757_500_000_000);
    expect(isEpochMs(1e20)).toBe(false);
    expect(isEpochMs(8.64e15)).toBe(true);
    expect(isEpochMs(8.64e15 + 1)).toBe(false);
    expect(isEpochMs(Number.NaN)).toBe(false);
    // The finding renders the newest timestamp without throwing.
    const location = resolveGovernanceStore({ coreDbPath: '/state/core.db' });
    expect(() =>
      governanceHealth({ location: { ...location, outboxPath: path }, records: { total: null, sinceBoot: null }, fold, legacyOutbox: null }),
    ).not.toThrow();
  });

  it('counts every entry, buckets by type and reason prefix, and reports the timestamp range ONLY over entries that carry one', async () => {
    const path = outboxWith([UNSTAMPED, STAMPED, 'not json at all', '', STAMPED_LATER]);
    const fold = await foldDeadletters(path);
    expect(fold.path).toBe(path);
    expect(fold.count).toBe(4); // the blank line is not an entry; the torn line IS
    expect(fold.byType).toEqual({
      'wicked.crew.governance.conformance_recorded': 1,
      'wicked.crew.phase.transitioned': 1,
      'wicked.estate.rule.ingested': 1,
    });
    // The reason's path/error tail varies per entry; only the prefix before `:` is a bucket.
    expect(fold.byReason).toEqual({
      'no shared store (WICKED_ESTATE_DB unset)': 2,
      'open shared store failed': 1,
    });
    expect(fold.timestamped).toBe(2);
    expect(fold.untimestamped).toBe(2); // the pre-stamp entry + the torn line — counted, never given a time
    expect(fold.oldestTs).toBe(1_757_500_000_000);
    expect(fold.newestTs).toBe(1_757_500_060_000);
    expect(fold.truncated).toBe(false);
    expect(reasonBucket('store write failed: database is locked')).toBe('store write failed');
    expect(reasonBucket('no shared store (WICKED_ESTATE_DB unset)')).toBe('no shared store (WICKED_ESTATE_DB unset)');
  });
});

describe('DeadletterFoldCache', () => {
  it('re-folds only when the outbox changes (size/mtime) and sees an appended entry on the next read', async () => {
    const path = outboxWith([UNSTAMPED]);
    const cache = new DeadletterFoldCache();
    expect((await cache.get(path)).count).toBe(1);
    const again = await cache.get(path);
    expect(again.count).toBe(1);
    appendFileSync(path, `${STAMPED}\n`, 'utf8');
    const after = await cache.get(path);
    expect(after.count).toBe(2);
    expect(after.newestTs).toBe(1_757_500_000_000);
  });
});

describe('GovernanceRecordCounter', () => {
  it('sinceBoot is total − the boot baseline; an engine that cannot count answers null for both, never 0', async () => {
    let n = 5;
    const counting = new GovernanceRecordCounter('/state/gov.db', async () => n, 0);
    await counting.ready();
    expect(await counting.records()).toEqual({ total: 5, sinceBoot: 0 });
    n = 9;
    expect(await counting.records()).toEqual({ total: 9, sinceBoot: 4 });
    const noBinding = new GovernanceRecordCounter('/state/gov.db', null, 0);
    expect(await noBinding.records()).toEqual({ total: null, sinceBoot: null });
    const noStore = new GovernanceRecordCounter(null, async () => 1, 0);
    expect(await noStore.records()).toEqual({ total: null, sinceBoot: null });
    const failing = new GovernanceRecordCounter('/state/gov.db', async () => { throw new Error('locked'); }, 0);
    expect(await failing.records()).toEqual({ total: null, sinceBoot: null });
  });
});

describe('governanceHealth (the findings)', () => {
  const location = resolveGovernanceStore({ coreDbPath: '/state/core.db' });

  it('crew#2155 probeQueue counts the emit queue, any file an interrupted drain left and the live outbox (never the archives, which duplicate it), and stamps the oldest record; a missing queue is empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-queue-'));
    try {
      const outbox = join(dir, 'emit-outbox.ndjson');
      expect(await probeQueue(outbox)).toEqual({ entries: 0, bytes: 0, oldestTs: null });
      writeFileSync(join(dir, 'emit-queue.ndjson'), '{"ts":2000,"type":"a"}\n{"ts":3000,"type":"b"}\n');
      writeFileSync(join(dir, 'emit-queue.ndjson.draining.abc'), '{"ts":1000,"type":"c"}');
      writeFileSync(join(dir, 'unrelated.ndjson'), '{"ts":1}\n');
      // The live outbox is the real buffer; an archive of an earlier replay duplicates lines that landed or went back onto it.
      writeFileSync(outbox, '{"ts":5000}\n');
      writeFileSync(join(dir, 'emit-outbox.ndjson.replayed-2026-12-13T00-00-00-000Z-1-abc'), '{"ts":4000}\n{"ts":4001}\n{"ts":4002}\n');
      const q = await probeQueue(outbox);
      expect(q.entries).toBe(4);
      expect(q.oldestTs).toBe(1000);
      expect(q.bytes).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('crew#2155 a queue that has waited past the stale limit is a governance.queued warning; a fresh or empty one is not', () => {
    const base = { location: null, records: { total: 1, sinceBoot: 1 }, fold: emptyDeadletterFold(null), legacyOutbox: null };
    const now = 10_000_000;
    const stale = governanceHealth({ ...base, now, queue: { entries: 4, bytes: 400, oldestTs: now - GOVERNANCE_QUEUE_STALE_MS - 1000 } });
    expect(stale.findings.find((f) => f.kind === 'governance.queued')).toMatchObject({ severity: 'warning' });
    expect(stale.findings.find((f) => f.kind === 'governance.queued')!.message).toMatch(/4 governance record/);
    for (const queue of [{ entries: 4, bytes: 400, oldestTs: now - 5_000 }, { entries: 0, bytes: 0, oldestTs: null }, null]) {
      expect(governanceHealth({ ...base, now, queue }).findings.map((f) => f.kind)).not.toContain('governance.queued');
    }
    // An unstamped record cannot be aged: it is reported (it is waiting).
    expect(governanceHealth({ ...base, now, queue: { entries: 1, bytes: 10, oldestTs: null } }).findings.map((f) => f.kind)).toContain('governance.queued');
    expect(governanceHealth({ ...base }).queue).toBeNull();
  });

  it('crew#2155 the team profile with its records on this machine is a governance.local-store warning (and only then)', () => {
    const base = { location: null, records: { total: 1, sinceBoot: 1 }, fold: emptyDeadletterFold(null), legacyOutbox: null };
    expect(governanceHealth({ ...base, teamProfileLocal: true }).findings.map((f) => f.kind)).toContain('governance.local-store');
    const f = governanceHealth({ ...base, teamProfileLocal: true }).findings.find((x) => x.kind === 'governance.local-store')!;
    expect(f.severity).toBe('warning');
    expect(governanceHealth({ ...base }).findings.map((x) => x.kind)).not.toContain('governance.local-store');
  });

  it('a resolved store with an empty outbox: store reported with its source, no findings', () => {
    const health = governanceHealth({
      location,
      records: { total: 0, sinceBoot: 0 },
      fold: emptyDeadletterFold(location.outboxPath),
      legacyOutbox: null,
    });
    expect(health.store).toEqual({ path: location.dbPath, source: 'core-db-sidecar' });
    expect(health.deadletters.count).toBe(0);
    expect(health.deadletters.path).toBe(location.outboxPath);
    expect(health.deadletters.legacyOutbox).toBeNull();
    expect(health.findings).toEqual([]);
  });

  it('dead letters in the outbox raise governance.deadletter (error) naming the count, the reasons and the replay command', async () => {
    const path = outboxWith([UNSTAMPED, STAMPED]);
    const health = governanceHealth({
      location: { ...location, outboxPath: path },
      records: { total: null, sinceBoot: null },
      fold: await foldDeadletters(path),
      legacyOutbox: null,
    });
    expect(health.findings.map((f) => [f.kind, f.severity])).toEqual([['governance.deadletter', 'error']]);
    const msg = health.findings[0]!.message;
    expect(msg).toContain('2 governance event(s) dead-lettered to');
    expect(msg).toContain('no shared store (WICKED_ESTATE_DB unset)');
    // The recipe names THIS daemon's target — the default sidecar through its core db — so following
    // it on a custom --db daemon never replays into a different store.
    expect(msg).toContain(`wicked-crew governance replay ${shellQuote(path)} --governance-db ${shellQuote(resolve('/state/core.db.governance/governance.db'))}`);
    expect(msg).toContain(new Date(1_757_500_000_000).toISOString());
  });

  it('replayCommand names an explicit DURABLE --governance-db (the flag outranks a shell-exported env rung; a :memory: daemon is pointed at its sidecar), shell-quoted per platform, bare when no store is known', () => {
    const sidecar = resolveGovernanceStore({ coreDbPath: '/state/core.db' });
    expect(replayCommand('/o.ndjson', sidecar)).toBe(`wicked-crew governance replay /o.ndjson --governance-db ${resolve('/state/core.db.governance/governance.db')}`);
    const explicit = resolveGovernanceStore({ coreDbPath: '/state/core.db', flagDb: '/opt/gov.db' });
    expect(replayCommand('/o.ndjson', explicit)).toBe(`wicked-crew governance replay /o.ndjson --governance-db ${resolve('/opt/gov.db')}`);
    const memory = resolveGovernanceStore({ coreDbPath: '/state/core.db', flagDb: ':memory:' });
    expect(replayCommand('/o.ndjson', memory)).toBe(`wicked-crew governance replay /o.ndjson --governance-db ${resolve('/state/core.db.governance/governance.db')}`);
    expect(replayCommand('/o.ndjson', null)).toBe('wicked-crew governance replay /o.ndjson');
    // `<` and `>` are redirections, never bare.
    expect(shellQuote('<outbox.ndjson>')).toBe(process.platform === 'win32' ? '"<outbox.ndjson>"' : "'<outbox.ndjson>'");
    // Quoting is the SHELL's, not JSON's: a path with a space is quoted for the platform's shell.
    const spaced = replayCommand('/tmp/my outbox.ndjson', null);
    expect(spaced).toBe(
      process.platform === 'win32'
        ? 'wicked-crew governance replay "/tmp/my outbox.ndjson"'
        : "wicked-crew governance replay '/tmp/my outbox.ndjson'",
    );
    expect(shellQuote('/plain/path.ndjson')).toBe('/plain/path.ndjson');
    if (process.platform !== 'win32') expect(shellQuote("it's.ndjson")).toBe("'it'\\''s.ndjson'");
  });

  it('no store resolved (a library boot) is governance.store (error) naming the ONE-LINE FIX — and no replay command (crew#829)', () => {
    const health = governanceHealth({
      location: null,
      records: { total: null, sinceBoot: null },
      fold: emptyDeadletterFold(null),
      legacyOutbox: null,
    });
    expect(health.store).toBeNull();
    expect(health.deadletters.path).toBeNull();
    expect(health.findings.map((f) => f.kind)).toEqual(['governance.store']);
    expect(health.findings[0]!.severity).toBe('error');
    const msg = health.findings[0]!.message;
    // The fix is named in one line: the serve flag, the env alternative, the engine variable it feeds, serve's default.
    expect(msg).toContain('fix (one line): restart with `wicked-crew serve --governance-db <durable path>`');
    expect(msg).toContain('WICKED_CREW_GOVERNANCE_DB=<path>');
    expect(msg).toContain('WICKED_ESTATE_DB');
    expect(msg).toContain('<core db>.governance/governance.db');
    // No replay command of any kind: there is nothing to replay into, and a bare `governance replay`
    // would target the DEFAULT state home's store (replayTarget's --db default), not this daemon's.
    expect(msg).not.toContain('wicked-crew governance replay');
    expect(msg).toContain('A replay is offered once the store exists');
  });

  it('dead letters with NO store: the deadletter finding names the fix and withholds the replay command (crew#829)', async () => {
    const path = outboxWith([UNSTAMPED, STAMPED]);
    const health = governanceHealth({
      location: null,
      records: { total: null, sinceBoot: null },
      fold: await foldDeadletters(path),
      legacyOutbox: null,
    });
    expect(health.findings.map((f) => [f.kind, f.severity])).toEqual([
      ['governance.store', 'error'],
      ['governance.deadletter', 'error'],
    ]);
    const msg = health.findings[1]!.message;
    expect(msg).toContain('2 governance event(s) dead-lettered to');
    expect(msg).toContain('no shared store (WICKED_ESTATE_DB unset)');
    expect(msg).toContain('fix (one line): restart with `wicked-crew serve --governance-db <durable path>`');
    expect(msg).toContain('the replay is offered once this daemon has a store');
    expect(msg).not.toContain('wicked-crew governance replay');
    // …while a daemon WITH a store keeps the replay recipe (the sibling test above).
  });

  it('a host-scope legacy outbox with NO store stays INFO with only the read-only inspect — no target store is named (crew#829)', () => {
    const health = governanceHealth({
      location: null,
      records: { total: null, sinceBoot: null },
      fold: emptyDeadletterFold(null),
      legacyOutbox: { path: '/homes/op/.something-wicked/wicked-apps/emit-outbox.ndjson', bytes: 1_477_998, scope: 'host' },
    });
    expect(health.findings.map((f) => [f.kind, f.severity])).toEqual([
      ['governance.store', 'error'],
      ['governance.legacy-outbox', 'info'],
    ]);
    const msg = health.findings[1]!.message;
    expect(msg).toContain('--dry-run');
    expect(msg).not.toContain('--governance-db');
    expect(msg).toContain('withheld');
  });

  it('a pre-fix outbox under HOME that is THIS daemon\'s own (scope own) is governance.legacy-outbox (warning) with the dry-run recipe', () => {
    const health = governanceHealth({
      location,
      records: { total: 3, sinceBoot: 1 },
      fold: emptyDeadletterFold(location.outboxPath),
      legacyOutbox: { path: '/homes/op/.something-wicked/wicked-apps/emit-outbox.ndjson', bytes: 3415, scope: 'own' },
    });
    expect(health.findings.map((f) => [f.kind, f.severity])).toEqual([['governance.legacy-outbox', 'warning']]);
    expect(health.findings[0]!.message).toContain('--dry-run');
    expect(health.findings[0]!.message).toContain(`--governance-db ${shellQuote(resolve('/state/core.db.governance/governance.db'))}`);
    // W10: a replay of that file appends its failed lines back onto it — the warning persists until repaired.
    expect(health.findings[0]!.message).toContain('persists until they are repaired');
    expect(health.deadletters.legacyOutbox).toEqual({ path: '/homes/op/.something-wicked/wicked-apps/emit-outbox.ndjson', bytes: 3415, scope: 'own' });
  });

  it('a HOME outbox that is NOT this daemon\'s (scope host — an isolated state home) is INFO, labelled shared, with NO replay command (F-2R2-006)', () => {
    const health = governanceHealth({
      location,
      records: { total: 3, sinceBoot: 1 },
      fold: emptyDeadletterFold(location.outboxPath),
      legacyOutbox: { path: '/homes/op/.something-wicked/wicked-apps/emit-outbox.ndjson', bytes: 1_477_998, scope: 'host' },
    });
    expect(health.findings.map((f) => [f.kind, f.severity])).toEqual([['governance.legacy-outbox', 'info']]);
    const msg = health.findings[0]!.message;
    // Says what is KNOWN — attribution is impossible, not "someone else's" (#533 review, F-3)…
    expect(msg).toContain('found under HOME — shared across daemons on this host; cannot be attributed to this daemon');
    expect(msg).not.toMatch(/not this daemon's/);
    // …names THIS daemon's state home and outbox so the reader can see they are elsewhere…
    expect(msg).toContain(resolve('/state'));
    expect(msg).toContain(location.outboxPath);
    // …keeps the READ-ONLY inspect recipe (a --dry-run writes nothing)…
    expect(msg).toContain(`wicked-crew governance replay ${shellQuote('/homes/op/.something-wicked/wicked-apps/emit-outbox.ndjson')} --dry-run`);
    // …and withholds the replay: no target store is ever named for this file.
    expect(msg).not.toContain('--governance-db');
    expect(msg).toContain('withheld');
    expect(health.deadletters.legacyOutbox?.scope).toBe('host');
  });
});

describe('GovernanceDiagnostics (the per-daemon assembly)', () => {
  it('folds the daemon\'s own outbox, probes only a legacy path that is NOT that outbox, and never stats a null one', async () => {
    const path = outboxWith([STAMPED]);
    const loc = { ...resolveGovernanceStore({ coreDbPath: join(scratch as string, 'core.db') }), outboxPath: path };
    // Legacy pointer == the daemon's own outbox → not reported as legacy.
    const own = new GovernanceDiagnostics(loc, null, path);
    await own.ready();
    const h1 = await own.health();
    expect(h1.deadletters.count).toBe(1);
    expect(h1.deadletters.legacyOutbox).toBeNull();
    expect(h1.records).toEqual({ total: null, sinceBoot: null });
    expect(h1.findings.map((f) => f.kind)).toEqual(['governance.deadletter']);
    // A separate legacy file → reported.
    const legacy = join(scratch as string, 'legacy-outbox.ndjson');
    writeFileSync(legacy, `${UNSTAMPED}\n`, 'utf8');
    const withLegacy = new GovernanceDiagnostics(loc, null, legacy);
    const h2 = await withLegacy.health();
    // The scratch core db is NOT the default state home of the home that file sits under → `host`:
    // reported at info, without a recipe (F-2R2-006).
    expect(h2.deadletters.legacyOutbox).toEqual({ path: legacy, bytes: UNSTAMPED.length + 1, scope: 'host' });
    expect(h2.findings.map((f) => [f.kind, f.severity])).toEqual([
      ['governance.deadletter', 'error'],
      ['governance.legacy-outbox', 'info'],
    ]);
    // `null` = report none (tests never stat the developer's real home).
    expect(await probeLegacyOutbox(null)).toBeNull();
    expect(await probeLegacyOutbox(join(scratch as string, 'absent.ndjson'))).toBeNull();
    // The probe attributes: a core db INSIDE `<that home>/.wicked-crew` owns the file.
    const home = join(scratch as string, 'home');
    const homeOutbox = join(home, '.something-wicked', 'wicked-apps', 'emit-outbox.ndjson');
    mkdirSync(dirname(homeOutbox), { recursive: true });
    writeFileSync(homeOutbox, `${UNSTAMPED}\n`, 'utf8');
    expect((await probeLegacyOutbox(homeOutbox, join(home, '.wicked-crew', 'core.db')))?.scope).toBe('own');
    expect((await probeLegacyOutbox(homeOutbox, join(scratch as string, 'isolated', 'core.db')))?.scope).toBe('host');
    expect((await probeLegacyOutbox(homeOutbox, null))?.scope).toBe('host');
  });
});
