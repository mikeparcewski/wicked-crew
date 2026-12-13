// The governance store in the team profile (crew#2155): the engine's emit seam writes to the team's
// Postgres store, so every teammate (and an auditor) sees the same governance records. These pin the
// pure resolution in `core/governance-store.ts`: the derived default, the explicit rungs, what is refused,
// and that no credential is echoed.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { replayCommand } from '../src/api/governance-health.js';
import { replayOutbox, replayTarget } from '../src/cli/governance.js';
import { CoreAdapter } from '../src/core/adapter.js';
import {
  applyGovernanceStoreEnv,
  childEnvWithBootEstateDb,
  deriveTeamGovernanceSpec,
  redactStoreSpec,
  isValidPgSchema,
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
    expect(() => resolveGovernanceStore({ ...old, flagDb: 'postgres://u@h:5432/d?schema=g_governance' })).toThrow(/upgrade wicked-core-ts/);
    expect(resolveGovernanceStore({ ...core, runtime: 'team', teamStoreUrl: TEAM }).source).toBe('core-db-sidecar'); // flag absent = unsupported
  });

  it('keeps sslmode and drops the daemon schema; a store with no schema gets wicked_governance', () => {
    expect(deriveTeamGovernanceSpec('postgres://u:p@h:5432/d?sslmode=require&schema=acme_store')).toBe('postgres://u:p@h:5432/d?sslmode=require&schema=acme_governance');
    expect(deriveTeamGovernanceSpec('postgres://u:p@h:5432/d')).toBe('postgres://u:p@h:5432/d?schema=wicked_governance');
    expect(teamGovernanceSchema('e6pg_store')).toBe('e6pg_governance');
    expect(teamGovernanceSchema('plain')).toBe('plain_governance');
    // A 63-byte schema still gets a distinct governance schema that fits: the prefix is cut, never the suffix.
    const long = 'a'.repeat(63);
    expect(teamGovernanceSchema(long)).toBe(`${'a'.repeat(52)}_governance`);
    expect(teamGovernanceSchema(long)!.length).toBe(63);
    expect(teamGovernanceSchema(`${'b'.repeat(52)}_governance`)).toBeNull(); // it IS the daemon's own: nothing separate to derive
    expect(deriveTeamGovernanceSpec('postgres://u:p@h:5432/d?foo=bar')).toBeNull();
  });

  it('honours an explicit postgres spec in the team profile at every explicit rung, ahead of the derived default', () => {
    const explicit = 'postgres://u@h:5432/d?schema=audit_governance';
    expect(resolveGovernanceStore({ ...team, flagDb: explicit })).toMatchObject({ source: 'flag', dbPath: explicit });
    expect(resolveGovernanceStore({ ...team, envCrewDb: explicit })).toMatchObject({ source: 'env-crew', dbPath: explicit });
    expect(resolveGovernanceStore({ ...team, envEstateDb: explicit })).toMatchObject({ source: 'env-estate', dbPath: explicit });
  });

  it('REFUSES a spec that is not a team store URL, has no schema, or reuses the daemon\'s own store schema — and never echoes the password', () => {
    for (const bad of [
      'postgres://u@h:5432/d', // no schema
      'postgres://u@h:5432/d?schema=a&schema=b', // two schemas
      'postgres://u@h:5432/d?schema=a&password=x', // an extra parameter
      'postgres://u@h/d?schema=a', // no port
      'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_store', // the daemon's own schema
      'postgres://u@h:5432/d?schema=estate_graph__x', // a repo graph's schema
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

  it('compares the daemon\'s own schema by database and schema alone: another role or another sslmode does not slip past', () => {
    for (const sneaky of [
      'postgres://other_role:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_store',
      'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?sslmode=require&schema=e6pg_store',
      'postgresql://wicked_app@DB.internal:5432/wicked_e6?schema=e6pg_store',
    ]) {
      expect(() => resolveGovernanceStore({ ...team, flagDb: sneaky }), sneaky).toThrow(/own team store schema/);
    }
    // The same schema NAME on another database is a different store.
    expect(resolveGovernanceStore({ ...team, flagDb: 'postgres://u@db.internal:5432/other_db?schema=e6pg_store' }).source).toBe('flag');
  });

  it('refuses schema names Estate would refuse (a leading digit, pg_, over 63 bytes), so a spec that boots never dead-letters every event', () => {
    expect(isValidPgSchema('audit_governance')).toBe(true);
    for (const bad of ['1audit', 'pg_catalog', 'a'.repeat(64), 'Upper', '']) expect(isValidPgSchema(bad), bad).toBe(false);
    for (const bad of ['1audit', 'pg_catalog', 'a'.repeat(64)]) {
      expect(() => resolveGovernanceStore({ ...team, flagDb: `postgres://u@h:5432/d?schema=${bad}` }), bad).toThrow(/valid Postgres schema/);
    }
  });

  it('never falls back to this machine\'s disk silently: a team store from which no governance schema can be derived refuses boot', () => {
    const ownGovernance = `${'b'.repeat(52)}_governance`;
    expect(() => resolveGovernanceStore({ ...team, teamStoreUrl: `postgres://u:pw@h:5432/d?schema=${ownGovernance}` })).toThrow(/no usable schema/);
    const max = 'a'.repeat(63);
    expect(resolveGovernanceStore({ ...team, teamStoreUrl: `postgres://u:pw@h:5432/d?schema=${max}` }).source).toBe('team-store');
  });

  it('the advertised replay command never carries the redacted spec, and resolves back to the team store from the profile alone', () => {
    const loc = resolveGovernanceStore(team);
    const cmd = replayCommand('/state/core.db.governance/emit-outbox.ndjson', loc);
    expect(cmd).not.toMatch(/\*\*\*|--governance-db/);
    expect(cmd).toContain('--db /state/core.db');
    vi.spyOn(CoreAdapter, 'copyGovernanceEventsSupported').mockReturnValue(true);
    const resolved = replayTarget(['--db', '/state/core.db'], { WICKED_RUNTIME: 'team', WICKED_STORE_URL: TEAM } as NodeJS.ProcessEnv);
    expect(resolved).toMatchObject({ source: 'team-store', dbPath: loc.dbPath });
    vi.restoreAllMocks();
  });

  it('a recipe for an explicit spec points at the daemon\'s route, not at a shell that cannot reproduce it; a real replay from a team shell with no usable store is refused', async () => {
    const explicit = resolveGovernanceStore({ ...team, flagDb: 'postgres://u@h:5432/d?schema=audit_governance' });
    expect(replayCommand('/o', explicit)).toMatch(/POST \/api\/v1\/governance\/deadletters\/replay/);
    const spy = vi.spyOn(CoreAdapter, 'copyGovernanceEventsSupported').mockReturnValue(true);
    try {
      const dir = mkdtempSync(join(tmpdir(), 'crew-gov-replay-'));
      const outbox = join(dir, 'o.ndjson');
      writeFileSync(outbox, '{"type":"x"}\n');
      await expect(replayOutbox([outbox, '--db', join(dir, 'core.db')], { WICKED_RUNTIME: 'team' } as NodeJS.ProcessEnv)).rejects.toThrow(/refusing to replay the team's events into a local SQLite/);
      rmSync(dir, { recursive: true, force: true });
    } finally {
      spy.mockRestore();
    }
  });

  it('never prints a secret that is not plain userinfo: a password= parameter, an unencoded @ or / in the password', () => {
    const secrets = ['Zq8wPlainSecret', 'Tail4Secret', 'Slash5Secret'];
    for (const bad of [
      `postgres://u@h:5432/d?schema=a_governance&password=${secrets[0]}`,
      `postgres://u:p@${secrets[1]}@h:5432/d?schema=a_governance`,
      `postgres://u:pa/${secrets[2]}@h/d?schema=a_governance`,
    ]) {
      let thrown: unknown;
      try {
        resolveGovernanceStore({ ...team, flagDb: bad });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, bad).toBeInstanceOf(GovernanceStoreError);
      for (const secret of secrets) expect((thrown as Error).message, bad).not.toContain(secret);
    }
    expect(redactStoreSpec('postgres://u@h:5432/d?schema=a&password=hunter2xyz')).toBe('postgres://***@h:5432/d?schema=a&password=***');
    expect(redactStoreSpec('postgres://u:p@ss@h:5432/d')).toBe('postgres://***@h:5432/d');
    expect(redactStoreSpec('postgres://u:pa/ss@h/d')).toBe('postgres://***@h/d');
    expect(redactStoreSpec('postgres://h/d?schema=a')).toBe('postgres://h/d?schema=a');
    // A `?` (or `#`) inside the password leaves no tail (crew#2163 review A1).
    expect(redactStoreSpec('postgres://u:pa?ss@h:5432/d?schema=a')).toBe('postgres://***@h:5432/d?schema=a');
    expect(redactStoreSpec('postgres://u:Tail?9Secret#x@h:5432/d?schema=a&password=Zq')).toBe('postgres://***@h:5432/d?schema=a&password=***');
  });

  it('an explicit spec uses the daemon\'s own credential or none (a separate one would reach every child through the exported variable); public and information_schema are refused', () => {
    expect(() => resolveGovernanceStore({ ...team, flagDb: 'postgres://u:otherpw@h:5432/d?schema=g_governance' })).toThrow(/different credential/);
    expect(resolveGovernanceStore({ ...team, flagDb: 'postgres://u@h:5432/d?schema=g_governance' }).source).toBe('flag');
    expect(resolveGovernanceStore({ ...team, flagDb: 'postgres://u:s3cretpw@h:5432/d?schema=g_governance' }).source).toBe('flag');
    expect(isValidPgSchema('public')).toBe(false);
    expect(isValidPgSchema('information_schema')).toBe(false);
  });

  it('childEnvWithBootEstateDb never restores a URL spec (a credential) into a child, and still restores a path', () => {
    expect(childEnvWithBootEstateDb({ A: '1', WICKED_ESTATE_DB: 'postgres://u:pw@h/d' }, 'postgres://u:pw@h:5432/d?schema=x')['WICKED_ESTATE_DB']).toBeUndefined();
    expect(childEnvWithBootEstateDb({ A: '1' }, '/ops/store.db')['WICKED_ESTATE_DB']).toBe('/ops/store.db');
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

describe('qeTeamDbSpec (crew#2155: settled QE ledgers land on the team store)', () => {
  const env = { WICKED_RUNTIME: 'team', WICKED_STORE_URL: 'postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_store' } as NodeJS.ProcessEnv;
  it('is the <prefix>_qe schema in the team profile on an engine that can, and nothing otherwise', async () => {
    const { qeTeamDbSpec, childEnvWithBootEstateDb: child } = await import('../src/core/governance-store.js');
    expect(qeTeamDbSpec(env, true)).toBe('postgres://wicked_app:s3cretpw@db.internal:5432/wicked_e6?schema=e6pg_qe');
    expect(qeTeamDbSpec(env, false)).toBeNull();
    expect(qeTeamDbSpec({ ...env, WICKED_RUNTIME: 'local' }, true)).toBeNull();
    expect(qeTeamDbSpec({ WICKED_RUNTIME: 'team' } as NodeJS.ProcessEnv, true)).toBeNull();
    // Never handed to a child.
    expect(child({ WICKED_QE_TEAM_DB: 'postgres://u:pw@h/d?schema=x_qe' }, undefined)['WICKED_QE_TEAM_DB']).toBeUndefined();
  });
});
