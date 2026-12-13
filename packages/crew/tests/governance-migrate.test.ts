// `wicked-crew governance migrate --to-team` (crew#2155): move the local governance store's records to the
// team store. The engine binding is stubbed here (the published addon predates it); the engine side has its
// own Rust tests (wicked-apps-core `emit::copy_events`, idempotent, against a real Postgres in CI).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CoreAdapter, GovernanceReplayUnsupportedError } from '../src/core/adapter.js';
import { migrateGovernance, runGovernance, UsageError } from '../src/cli/governance.js';
import { governanceSidecarDb } from '../src/core/governance-store.js';

const TEAM_URL = 'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_store';
let scratch: string;
let coreDb: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'crew-gov-migrate-'));
  coreDb = join(scratch, 'core.db');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

const teamEnv = { WICKED_RUNTIME: 'team', WICKED_STORE_URL: TEAM_URL } as NodeJS.ProcessEnv;
const makeLocalStore = (): string => {
  const db = governanceSidecarDb(coreDb);
  mkdirSync(join(db, '..'), { recursive: true });
  writeFileSync(db, 'x');
  return db;
};

describe('governance migrate --to-team', () => {
  it('needs --to-team, and refuses when the daemon\'s governance store is not a team store', async () => {
    vi.spyOn(CoreAdapter, 'copyGovernanceEventsSupported').mockReturnValue(true);
    await expect(migrateGovernance(['--db', coreDb], teamEnv)).rejects.toBeInstanceOf(UsageError);
    await expect(migrateGovernance(['--to-team', '--db', coreDb], {} as NodeJS.ProcessEnv)).rejects.toThrow(/not a team store/);
  });

  it('says there is nothing to move when no local store exists (no engine call)', async () => {
    const spy = vi.spyOn(CoreAdapter, 'copyGovernanceEvents');
    vi.spyOn(CoreAdapter, 'copyGovernanceEventsSupported').mockReturnValue(true);
    const { outcome, exitCode } = await migrateGovernance(['--to-team', '--db', coreDb], teamEnv);
    expect(exitCode).toBe(0);
    expect(outcome).toMatchObject({ read: 0, copied: 0, note: expect.stringContaining('nothing to move') });
    expect(spy).not.toHaveBeenCalled();
  });

  it('copies from the sidecar to the derived team schema, passes --dry-run through, and never prints the credential', async () => {
    const local = makeLocalStore();
    vi.spyOn(CoreAdapter, 'copyGovernanceEventsSupported').mockReturnValue(true);
    const spy = vi.spyOn(CoreAdapter, 'copyGovernanceEvents').mockResolvedValue({
      read: 5, already_present: 2, copied: 3, renamed: 1, target_missing: true, dry_run: true, by_type: { 'wicked.crew.governance.conformance_recorded': [5, 3] }, failed: [],
    });
    const { outcome, exitCode } = await migrateGovernance(['--to-team', '--db', coreDb, '--dry-run'], teamEnv);
    expect(spy).toHaveBeenCalledWith(local, 'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_governance', true);
    expect(exitCode).toBe(0);
    expect(outcome).toMatchObject({ read: 5, alreadyPresent: 2, copied: 3, renamed: 1, targetMissing: true, failed: 0, dryRun: true });
    expect(outcome.note).toMatch(/no complete store yet/);
    expect(JSON.stringify(outcome)).not.toContain('s3cretpw');
    expect(outcome.to).toBe('postgres://***@db.internal:5432/wicked_e6?schema=e6pg_governance');
  });

  it('exits 1 naming the count when a record did not land; an engine without the binding is refused, nothing moved', async () => {
    makeLocalStore();
    vi.spyOn(CoreAdapter, 'copyGovernanceEventsSupported').mockReturnValue(true);
    vi.spyOn(CoreAdapter, 'copyGovernanceEvents').mockResolvedValue({
      read: 2, already_present: 0, copied: 1, dry_run: false, by_type: {}, failed: [['id-1', 'store write failed']],
    });
    const failed = await migrateGovernance(['--to-team', '--db', coreDb], teamEnv);
    expect(failed.exitCode).toBe(1);
    expect(failed.outcome.note).toMatch(/1 record\(s\) did not land/);

    vi.spyOn(CoreAdapter, 'copyGovernanceEventsSupported').mockReturnValue(false);
    await expect(migrateGovernance(['--to-team', '--db', coreDb], teamEnv)).rejects.toBeInstanceOf(GovernanceReplayUnsupportedError);
  });

  it('is reachable through runGovernance and shown in the usage', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runGovernance(['migrate', '--help'])).toBe(0);
    expect(err.mock.calls.flat().join('\n')).toContain('governance migrate --to-team');
    // Without --to-team it is a usage error (exit 2), not a silent no-op.
    expect(await runGovernance(['migrate'])).toBe(2);
  });
});
