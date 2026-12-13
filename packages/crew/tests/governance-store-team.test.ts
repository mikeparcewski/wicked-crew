// The governance store in the team profile (crew#2155): the engine's emit seam writes to the team's
// Postgres store, so every teammate (and an auditor) sees the same governance records. These pin the
// pure resolution in `core/governance-store.ts`: the derived default, the explicit rungs, what is refused,
// and that no credential is echoed.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  applyGovernanceStoreEnv,
  deriveTeamGovernanceSpec,
  GovernanceStoreError,
  resolveGovernanceStore,
  teamGovernanceSchema,
} from '../src/core/governance-store.js';

const core = { coreDbPath: '/state/core.db' };
// The shape the E6 team profile uses: the daemon's own schema is `e6pg_store`.
const TEAM = 'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_store';
const team = { ...core, runtime: 'team', teamStoreUrl: TEAM, teamGovernanceSupported: true };

describe('team profile governance store', () => {
  it('derives <prefix>_governance from WICKED_STORE_URL; the credential stays in the engine spec and is redacted for display', () => {
    const loc = resolveGovernanceStore(team);
    expect(loc.source).toBe('team-store');
    expect(loc.dbPath).toBe('postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_governance');
    expect(loc.displayPath).toBe('postgres://***@db.internal:5432/wicked_e6?schema=e6pg_governance');
    expect(loc.displayPath).not.toContain('s3cretpw');
    // The outbox (the write buffer) still lives beside the core db, never in Postgres.
    expect(loc.outboxPath).toBe('/state/core.db.governance/emit-outbox.ndjson');
  });

  it('is the SQLite sidecar when the profile is not team, or there is no usable team store URL', () => {
    expect(resolveGovernanceStore({ ...core, teamStoreUrl: TEAM }).source).toBe('core-db-sidecar');
    expect(resolveGovernanceStore({ ...core, runtime: 'team' }).source).toBe('core-db-sidecar');
    expect(resolveGovernanceStore({ ...core, runtime: 'team', teamStoreUrl: 'not a url' }).source).toBe('core-db-sidecar');
    expect(resolveGovernanceStore({ ...core, runtime: 'local', teamStoreUrl: TEAM }).source).toBe('core-db-sidecar');
    // The profile is read as the daemon reads it: case-insensitive, trimmed.
    expect(resolveGovernanceStore({ ...team, runtime: ' TEAM ' }).source).toBe('team-store');
  });

  it('keeps the SQLite sidecar, and refuses an explicit Postgres spec, when the engine cannot write to Postgres (an old engine would dead-letter every event)', () => {
    const old = { ...team, teamGovernanceSupported: false };
    expect(resolveGovernanceStore(old).source).toBe('core-db-sidecar');
    expect(() => resolveGovernanceStore({ ...old, flagDb: 'postgres://u:pw@h:5432/d?schema=g_governance' })).toThrow(/upgrade wicked-core-ts/);
    expect(resolveGovernanceStore({ ...core, runtime: 'team', teamStoreUrl: TEAM }).source).toBe('core-db-sidecar'); // flag absent = unsupported
  });

  it('keeps sslmode and drops the daemon schema; a store with no schema gets wicked_governance', () => {
    expect(deriveTeamGovernanceSpec('postgres://u:p@h:5432/d?sslmode=require&schema=acme_store')).toBe('postgres://u:p@h:5432/d?sslmode=require&schema=acme_governance');
    expect(deriveTeamGovernanceSpec('postgres://u:p@h:5432/d')).toBe('postgres://u:p@h:5432/d?schema=wicked_governance');
    expect(teamGovernanceSchema('e6pg_store')).toBe('e6pg_governance');
    expect(teamGovernanceSchema('plain')).toBe('plain_governance');
    expect(deriveTeamGovernanceSpec('postgres://u:p@h:5432/d?foo=bar')).toBeNull();
  });

  it('honours an explicit postgres spec in the team profile at every explicit rung, ahead of the derived default', () => {
    const explicit = 'postgres://u:pw@h:5432/d?schema=audit_governance';
    expect(resolveGovernanceStore({ ...team, flagDb: explicit })).toMatchObject({ source: 'flag', dbPath: explicit });
    expect(resolveGovernanceStore({ ...team, envCrewDb: explicit })).toMatchObject({ source: 'env-crew', dbPath: explicit });
    expect(resolveGovernanceStore({ ...team, envEstateDb: explicit })).toMatchObject({ source: 'env-estate', dbPath: explicit });
  });

  it('REFUSES a spec that is not a team store URL, has no schema, or reuses the daemon\'s own store schema — and never echoes the password', () => {
    for (const bad of [
      'postgres://u:pw@h:5432/d', // no schema
      'postgres://u:pw@h:5432/d?schema=a&schema=b', // two schemas
      'postgres://u:pw@h:5432/d?schema=a&password=x', // an extra parameter
      'postgres://u:pw@h/d?schema=a', // no port
      'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_store', // the daemon's own schema
      'postgres://u:pw@h:5432/d?schema=estate_graph__x', // a repo graph's schema
    ]) {
      let thrown: unknown;
      try {
        resolveGovernanceStore({ ...team, flagDb: bad });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, bad).toBeInstanceOf(GovernanceStoreError);
      expect((thrown as Error).message).not.toMatch(/s3cretpw|:pw@/);
    }
  });

  it('exports the spec to the engine without creating a directory for it', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'crew-gov-team-'));
    try {
      const loc = resolveGovernanceStore({ ...team, coreDbPath: join(scratch, 'state', 'core.db') });
      const env: NodeJS.ProcessEnv = {};
      applyGovernanceStoreEnv(loc, env);
      expect(env['WICKED_ESTATE_DB']).toBe(loc.dbPath);
      expect(env['WICKED_APPS_EMIT_DEADLETTER']).toBe(loc.outboxPath);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
