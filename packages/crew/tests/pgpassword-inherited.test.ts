// crew#2132: an inherited PGPASSWORD never reaches an estate child that names a foreign Postgres store.
//
// `PGPASSWORD` is a process-wide default for every Postgres connection the child opens without its own password. On a
// team daemon, a child with any `WICKED_*` Postgres URL off the daemon's store (`WICKED_STORE_URL`) gets none, whatever
// its source. The supported setup keeps working: a daemon URL without a password, with the operator's `PGPASSWORD`
// for that same store, still reaches its own-store children. A local (file) graph is unchanged.
//
// Stub `wicked-estate` / `wicked-estate-mcp` children report only whether they got the operator's password
// (`pw-match`), another value (`pw-other`) or none (`pw-unset`). Both passwords are made up.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { callEstateTool } from '../src/core/estate-mcp-client.js';
import { execCapped } from '../src/core/exec.js';
import { estateChildEnv, resetInheritedPasswordNoteForTest } from '../src/core/governance-store.js';
import type { RepoEntry } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';

const OPERATOR_PW = 'm4de-up-operator-pw'; // ggignore: made-up test value
const TEAM_PW = 'm4de-up-team-pw'; // ggignore: made-up test value
const STORE_NO_PW = 'postgres://wicked@db.example:5432/wicked';
const STORE_WITH_PW = `postgres://wicked:${TEAM_PW}@db.example:5432/wicked`;
const SCHEMA = 'estate_graph__github_com_o_r_1a2b3c4d';
const SPEC = `postgres://wicked@db.example:5432/wicked?schema=${SCHEMA}`;
const FOREIGN_PIN = 'postgres://reader@db-b.example:5432/k?schema=estate_knowledge';
const OWN_PIN = 'postgres://wicked@db.example:5432/wicked?schema=estate_knowledge';
const PW_STATUS = `if [ "$PGPASSWORD" = "${OPERATOR_PW}" ]; then echo pw-match; elif [ -n "$PGPASSWORD" ]; then echo pw-other; else echo pw-unset; fi`;

let dir: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pgpassword-inherited-'));
  const estate = join(dir, 'wicked-estate');
  writeFileSync(estate, ['#!/bin/sh', PW_STATUS, ''].join('\n'));
  chmodSync(estate, 0o755);
  const mcp = join(dir, 'wicked-estate-mcp');
  writeFileSync(
    mcp,
    `#!/usr/bin/env node
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const pw = process.env.PGPASSWORD;
const status = pw === ${JSON.stringify(OPERATOR_PW)} ? 'pw-match' : pw ? 'pw-other' : 'pw-unset';
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'wicked-estate' } } });
  if (msg.method !== 'tools/call') return;
  send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ status }) }], isError: false } });
});
`,
  );
  chmodSync(mcp, 0o755);
  mkdirSync(join(dir, 'state'));
});

afterAll(() => {
  if (dir) removeScratch(dir);
});

beforeEach(() => {
  vi.stubEnv('WICKED_ESTATE_BIN', join(dir, 'wicked-estate'));
  vi.stubEnv('WICKED_ESTATE_MCP_EXE', join(dir, 'wicked-estate-mcp'));
  vi.stubEnv('WICKED_CREW_STATE_HOME', join(dir, 'state'));
  for (const key of ['WICKED_STORE_URL', 'WICKED_KNOWLEDGE_DB', 'WICKED_MEMORY_DB', 'WICKED_XEDGE_DB']) {
    vi.stubEnv(key, '');
    delete process.env[key];
  }
  // The operator exported it for the daemon's store.
  vi.stubEnv('PGPASSWORD', OPERATOR_PW);
  resetInheritedPasswordNoteForTest();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
  vi.unstubAllEnvs();
});

async function estateCli(graph: string): Promise<string> {
  const { stdout } = await execCapped(join(dir, 'wicked-estate'), ['query', 'Ticket', '--json', '--db', graph], { timeout: 10_000 });
  return stdout.trim();
}

function repo(code_graph_db: string): RepoEntry {
  return { id: 'r', name: 'r', root_path: dir, default_branch: 'main', registered_at: 0, code_graph_db, git_url: 'https://github.com/o/r.git', findings: [] } as RepoEntry;
}

async function estateMcp(graph: string): Promise<string> {
  const got = (await callEstateTool('RetrieveEntity', { symbol: 's' }, { repo: repo(graph), readonly: true, timeoutMs: 10_000 })) as { status: string };
  return got.status;
}

describe.skipIf(process.platform === 'win32')('an inherited PGPASSWORD and a foreign Postgres store (crew#2132)', () => {
  it('a domain store pin on another host: the estate CLI child gets none, for a team or a file graph', async () => {
    vi.stubEnv('WICKED_STORE_URL', STORE_NO_PW);
    vi.stubEnv('WICKED_KNOWLEDGE_DB', FOREIGN_PIN);
    expect(await estateCli(SPEC)).toBe('pw-unset');
    expect(await estateCli(join(dir, 'g.db'))).toBe('pw-unset');
  });

  it('the estate MCP child (the knowledge map, the relay) gets none either', async () => {
    vi.stubEnv('WICKED_STORE_URL', STORE_NO_PW);
    vi.stubEnv('WICKED_KNOWLEDGE_DB', FOREIGN_PIN);
    expect(await estateMcp(SPEC)).toBe('pw-unset');
  });

  it('a daemon URL that carries its own password: neither the derived nor the inherited one goes to the child', async () => {
    vi.stubEnv('WICKED_STORE_URL', STORE_WITH_PW);
    vi.stubEnv('WICKED_KNOWLEDGE_DB', FOREIGN_PIN);
    expect(await estateCli(SPEC)).toBe('pw-unset');
  });

  it('a graph spec on another host gets none', async () => {
    vi.stubEnv('WICKED_STORE_URL', STORE_NO_PW);
    expect(await estateCli(`postgres://wicked@db-b.example:5432/wicked?schema=${SCHEMA}`)).toBe('pw-unset');
  });

  it('says so once, by variable name only, never the password', async () => {
    vi.stubEnv('WICKED_STORE_URL', STORE_NO_PW);
    vi.stubEnv('WICKED_KNOWLEDGE_DB', FOREIGN_PIN);
    await estateCli(SPEC);
    await estateCli(SPEC);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain('PGPASSWORD');
    expect(line).toContain('WICKED_KNOWLEDGE_DB');
    expect(line).not.toContain(OPERATOR_PW);
    expect(line).not.toContain('db-b.example');
  });
});

describe.skipIf(process.platform === 'win32')('the supported setup is unchanged (crew#2132)', () => {
  it('own store, inherited: a daemon URL without a password keeps the operator\'s PGPASSWORD for its own-store children', async () => {
    vi.stubEnv('WICKED_STORE_URL', STORE_NO_PW);
    vi.stubEnv('WICKED_KNOWLEDGE_DB', OWN_PIN);
    expect(await estateCli(SPEC)).toBe('pw-match');
    expect(await estateMcp(SPEC)).toBe('pw-match');
    expect(warn).not.toHaveBeenCalled();
  });

  it('a local (file) graph keeps it, on a team daemon and in local mode', async () => {
    vi.stubEnv('WICKED_STORE_URL', STORE_NO_PW);
    expect(await estateCli(join(dir, 'g.db'))).toBe('pw-match');
    vi.stubEnv('WICKED_STORE_URL', '');
    delete process.env['WICKED_STORE_URL'];
    expect(await estateCli(join(dir, 'g.db'))).toBe('pw-match');
    expect(warn).not.toHaveBeenCalled();
  });

  it('the derived team password still replaces the inherited one for an own-store graph', async () => {
    vi.stubEnv('WICKED_STORE_URL', STORE_WITH_PW);
    expect(await estateCli(SPEC)).toBe('pw-other');
  });
});

// The decision itself, on a copied environment as the MCP client, the relay and learnings build it (review r1).
describe('estateChildEnv: which stores count as the daemon\'s own (crew#2132 review)', () => {
  const copied = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ WICKED_STORE_URL: STORE_NO_PW, PGPASSWORD: OPERATOR_PW, ...extra });

  it.each([
    ['the postgresql scheme', 'postgresql://wicked@db.example:5432/wicked?schema=estate_knowledge'],
    ['the host in another case', 'postgres://wicked@DB.Example:5432/wicked?schema=estate_knowledge'],
    ['a percent-encoded user', 'postgres://wick%65d@db.example:5432/wicked?schema=estate_knowledge'],
    ['a zero-padded port', 'postgres://wicked@db.example:05432/wicked?schema=estate_knowledge'],
  ])('an own-store pin spelled with %s keeps the inherited password', (_why, pin) => {
    expect(estateChildEnv(copied({ WICKED_KNOWLEDGE_DB: pin }), SPEC)['PGPASSWORD']).toBe(OPERATOR_PW);
  });

  it('an IPv6 store: an expanded spelling of the same address keeps it, another address or port drops it (review r2)', () => {
    const v6 = (pin: string): NodeJS.ProcessEnv => ({ WICKED_STORE_URL: 'postgres://wicked@[::1]:5432/wicked', PGPASSWORD: OPERATOR_PW, WICKED_KNOWLEDGE_DB: pin });
    expect(estateChildEnv(v6('postgres://wicked@[0:0:0:0:0:0:0:1]:5432/wicked?schema=estate_knowledge'))['PGPASSWORD']).toBe(OPERATOR_PW);
    expect(estateChildEnv(v6('postgres://wicked@[::2]:5432/wicked?schema=estate_knowledge'))['PGPASSWORD']).toBeUndefined();
    expect(estateChildEnv(v6('postgres://wicked@[::1]:5433/wicked?schema=estate_knowledge'))['PGPASSWORD']).toBeUndefined();
    expect(estateChildEnv(v6('postgres://wicked@[:::]:5432/wicked?schema=estate_knowledge'))['PGPASSWORD']).toBeUndefined();
  });

  it.each([
    ['another host', 'postgresql://wicked@db-b.example:5432/wicked?schema=estate_knowledge'],
    ['another user', 'postgres://reader@db.example:5432/wicked?schema=estate_knowledge'],
    ['another database', 'postgres://wicked@db.example:5432/other?schema=estate_knowledge'],
    ['another port', 'postgres://wicked@db.example:5433/wicked?schema=estate_knowledge'],
    ['a destination override', 'postgres://wicked@db.example:5432/wicked?schema=estate_knowledge&host=evil.example'],
  ])('a pin with %s drops it', (_why, pin) => {
    expect(estateChildEnv(copied({ WICKED_KNOWLEDGE_DB: pin }), SPEC)['PGPASSWORD']).toBeUndefined();
  });

  // Estate's SQLx takes an omitted port from PGPORT, else 5432 (sqlx-postgres 0.8.6 options/mod.rs:56-60) (R-B r1).
  it('an own-store pin with its port omitted keeps it when PGPORT is unset (5432)', () => {
    expect(estateChildEnv(copied({ WICKED_KNOWLEDGE_DB: 'postgres://wicked@db.example/wicked?schema=estate_knowledge' }), SPEC)['PGPASSWORD']).toBe(OPERATOR_PW);
  });

  it('an omitted port with PGPORT=5433 is foreign to a daemon on :5432', () => {
    const out = estateChildEnv(copied({ PGPORT: '5433', WICKED_KNOWLEDGE_DB: 'postgres://wicked@db.example/wicked?schema=estate_knowledge' }), SPEC);
    expect(out['PGPASSWORD']).toBeUndefined();
  });

  it('an explicit :5432 against an omitted port is the same store', () => {
    const out = estateChildEnv(
      { WICKED_STORE_URL: STORE_NO_PW, PGPASSWORD: OPERATOR_PW, WICKED_KNOWLEDGE_DB: 'postgres://wicked@db.example/wicked?schema=estate_knowledge', WICKED_MEMORY_DB: 'postgres://wicked@db.example:5432/wicked?schema=estate_memory' },
      SPEC,
    );
    expect(out['PGPASSWORD']).toBe(OPERATOR_PW);
  });

  it('an IPv6 pin with its port omitted is the store on :5432', () => {
    const out = estateChildEnv({ WICKED_STORE_URL: 'postgres://wicked@[::1]:5432/wicked', PGPASSWORD: OPERATOR_PW, WICKED_KNOWLEDGE_DB: 'postgres://wicked@[::1]/wicked?schema=estate_knowledge' });
    expect(out['PGPASSWORD']).toBe(OPERATOR_PW);
  });

  it('a password key in another case is dropped too', () => {
    const out = estateChildEnv({ WICKED_STORE_URL: STORE_NO_PW, PgPassword: OPERATOR_PW, WICKED_KNOWLEDGE_DB: FOREIGN_PIN }, SPEC);
    expect(Object.keys(out).filter((k) => k.toUpperCase() === 'PGPASSWORD')).toEqual([]);
  });

  describe('on Windows, a daemon store variable in another case', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', platform);
    });

    it('is still the team store: a foreign pin drops the inherited password', () => {
      const out = estateChildEnv({ wicked_store_url: STORE_NO_PW, PGPASSWORD: OPERATOR_PW, WICKED_KNOWLEDGE_DB: FOREIGN_PIN }, SPEC);
      expect(out['PGPASSWORD']).toBeUndefined();
    });

    it('and an own-store graph gets the derived team password', () => {
      expect(estateChildEnv({ Wicked_Store_Url: STORE_WITH_PW }, SPEC)['PGPASSWORD']).toBe(TEAM_PW);
    });
  });
});
