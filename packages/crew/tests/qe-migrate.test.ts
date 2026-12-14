// `wicked-crew qe migrate --to-team` (crew#2155): the QE ledgers a machine holds move to the team database. The
// engine binding is stubbed (the published addon predates it); the engine side has its own Rust tests (idempotent,
// read-only, link-safe, against a real Postgres in CI).

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CoreAdapter } from '../src/core/adapter.js';
import { migrateQe, qeLedgerRoots, runQe } from '../src/cli/qe-migrate.js';

const TEAM_URL = 'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_store';
const env = { WICKED_RUNTIME: 'team', WICKED_STORE_URL: TEAM_URL } as NodeJS.ProcessEnv;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'crew-qe-migrate-'));
  vi.spyOn(CoreAdapter, 'ingestTeamRecordsSupported').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const ledger = (run: string): string => {
  const dir = join(root, run, '.wicked-qe');
  mkdirSync(join(dir, 'verdicts'), { recursive: true });
  writeFileSync(join(dir, 'verdicts', 'v.json'), '{"id":"v"}');
  return dir;
};

describe('qe migrate --to-team', () => {
  it('finds the run ledgers: plain .wicked-qe directories under plain run ids, never through a link', () => {
    const a = ledger('run-a');
    mkdirSync(join(root, 'run-no-ledger'));
    mkdirSync(join(root, '.hidden', '.wicked-qe'), { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), 'crew-qe-outside-'));
    try {
      mkdirSync(join(outside, '.wicked-qe'));
      symlinkSync(outside, join(root, 'run-link'));
      symlinkSync(join(outside, '.wicked-qe'), join(root, 'run-x'));
      mkdirSync(join(root, 'run-y'));
      symlinkSync(join(outside, '.wicked-qe'), join(root, 'run-y', '.wicked-qe'));
      expect(qeLedgerRoots(root)).toEqual([{ runId: 'run-a', dir: a }]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('an unreadable run directory fails the whole run (exit 2), never "no ledger" with exit 0', async () => {
    ledger('run-a');
    const locked = join(root, 'run-locked');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      if (process.getuid?.() === 0) return; // root reads anything: nothing to prove
      expect(() => qeLedgerRoots(root)).toThrow(/cannot read the QE ledger of run run-locked/);
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      process.env['WICKED_RUNTIME'] = 'team';
      process.env['WICKED_STORE_URL'] = TEAM_URL;
      try {
        expect(await runQe(['migrate', '--to-team', '--root', root])).toBe(2);
        expect(err.mock.calls.flat().join('\n')).toMatch(/nothing was moved/);
      } finally {
        delete process.env['WICKED_RUNTIME'];
        delete process.env['WICKED_STORE_URL'];
      }
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it('ingests each run into the derived <prefix>_qe schema with the run as scope, passes --dry-run, and never prints the credential', async () => {
    const a = ledger('run-a');
    const b = ledger('run-b');
    const spy = vi.spyOn(CoreAdapter, 'ingestTeamRecords').mockResolvedValue({
      files: 3, already_present: 1, ingested: 2, dry_run: true, skipped_links: 0, by_source: {}, failed: [], truncated: false, target_missing: true,
    });
    const { outcome, exitCode } = await migrateQe(['--to-team', '--dry-run', '--root', root], env);
    expect(spy.mock.calls.map((c) => [c[0], c[1], c[2], c[3], c[4]])).toEqual([
      [a, 'qe-ledger', 'run-a', 'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_qe', true],
      [b, 'qe-ledger', 'run-b', 'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_qe', true],
    ]);
    expect(exitCode).toBe(0);
    expect(outcome).toMatchObject({ runs: 2, files: 6, ingested: 4, alreadyPresent: 2, failed: 0, dryRun: true, targetMissing: true });
    expect(outcome.note).toMatch(/no QE schema yet/);
    expect(JSON.stringify(outcome)).not.toContain('s3cretpw');
    expect(outcome.to).toBe('postgres://***@db.internal:5432/wicked_e6?schema=e6pg_qe');
  });

  it('exits 1 naming the count when a file did not land; refuses outside the team profile, without a team store, or on an older engine', async () => {
    ledger('run-a');
    vi.spyOn(CoreAdapter, 'ingestTeamRecords').mockResolvedValue({
      files: 2, already_present: 0, ingested: 1, dry_run: false, skipped_links: 0, by_source: {}, failed: [['verdicts/v.json', 'store write failed']], truncated: false,
    });
    const r = await migrateQe(['--to-team', '--root', root], env);
    expect(r.exitCode).toBe(1);
    expect(r.outcome.note).toMatch(/1 file\(s\) did not land/);
    await expect(migrateQe(['--to-team', '--root', root], {} as NodeJS.ProcessEnv)).rejects.toThrow(/team profile/);
    await expect(migrateQe(['--to-team', '--root', root], { WICKED_RUNTIME: 'team' } as NodeJS.ProcessEnv)).rejects.toThrow(/no team store/);
    await expect(migrateQe(['--root', root], env)).rejects.toThrow(/needs --to-team/);
    vi.spyOn(CoreAdapter, 'ingestTeamRecordsSupported').mockReturnValue(false);
    await expect(migrateQe(['--to-team', '--root', root], env)).rejects.toThrow(/Ingesting the QE ledger/);
  });

  it('a capped walk (truncated) is surfaced and exits 1; unknown flags and "=" forms are refused, not ignored', async () => {
    ledger('run-a');
    const spy = vi.spyOn(CoreAdapter, 'ingestTeamRecords').mockResolvedValue({
      files: 2, already_present: 0, ingested: 2, dry_run: false, skipped_links: 0, by_source: {}, failed: [], truncated: true,
    });
    const r = await migrateQe(['--to-team', '--root', root], env);
    expect(r.exitCode).toBe(1);
    expect(r.outcome.truncated).toBe(true);
    expect(r.outcome.note).toMatch(/NOT every file was looked at/);
    spy.mockClear();
    for (const bad of [['--dry-run=true'], ['--root=' + root], ['--force']]) {
      await expect(migrateQe(['--to-team', ...bad], env)).rejects.toThrow(/unknown argument/);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('says there is nothing to move for a missing walkthrough directory and for runs with no ledger (no engine call)', async () => {
    const spy = vi.spyOn(CoreAdapter, 'ingestTeamRecords');
    const missing = await migrateQe(['--to-team', '--root', join(root, 'nope')], env);
    expect(missing.outcome.note).toMatch(/nothing to move/);
    mkdirSync(join(root, 'run-a'));
    const empty = await migrateQe(['--to-team', '--root', root], env);
    expect(empty.outcome).toMatchObject({ runs: 0, note: expect.stringContaining('no run has a QE ledger') });
    expect(spy).not.toHaveBeenCalled();
  });

  it('is reachable through runQe: usage on --help (0) and on a missing subcommand (2)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runQe(['migrate', '--help'])).toBe(0);
    expect(err.mock.calls.flat().join('\n')).toContain('qe migrate --to-team');
    expect(await runQe([])).toBe(2);
    expect(await runQe(['migrate'])).toBe(2);
  });
});
