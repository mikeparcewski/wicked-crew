// The token API (settings slice C3): every row of the PR's failure-mode table, plus admin-only on every verb,
// and the local-default rule (a fresh local home never reads or writes tokens.json).

process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreAdapter } from '../../src/core/adapter.js';
import { createServer } from '../../src/api/server.js';
import { requiredTrust, tokenHash } from '../../src/api/auth.js';
import { MAX_TOKENS, MINTS_PER_MINUTE, TokenError, TokenStore } from '../../src/api/auth-tokens.js';
import { runToken } from '../../src/cli/token.js';
import { removeScratch } from '../setup/scratch.js';
import { withRunViews } from '../support/run-views.js';

const T = { observer: 'obs-1', operator: 'op-1', agent: 'agent-1', system: 'sys-1', plugin: 'plug-1', admin: 'admin-1' } as const;
const entry = (tok: string, id: string, kind: string, trust: string) => ({ sha256: tokenHash(tok), actor: { id, kind, trust } });

let dir: string;
let adapter: CoreAdapter;
let app: Awaited<ReturnType<typeof createServer>>;
let base: string;
let file: string;

const boot = async (tokensPath: string, mode: 'required' | 'off', audit = 'audit.log') => {
  const a = await createServer(withRunViews(adapter), { auth: { mode, tokensPath }, auditPath: join(dir, audit), projectEvents: { disabled: true } });
  await a.listen({ port: 0, host: '127.0.0.1' });
  const addr = a.server.address();
  return { a, url: `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}` };
};

function call(method: string, path: string, token?: string, body?: unknown, url = base): Promise<Response> {
  return fetch(`${url}${path}`, {
    method,
    headers: { ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const seed = (): void =>
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      tokens: [
        entry(T.observer, 'watcher', 'human', 'observer'),
        entry(T.operator, 'maria', 'human', 'operator'),
        entry(T.agent, 'ci', 'agent', 'operator'),
        entry(T.system, 'automation', 'system', 'operator'),
        entry(T.plugin, 'plugin:test@1.0.0', 'plugin', 'observer'),
        entry(T.admin, 'root-op', 'human', 'admin'),
      ],
    }),
    { mode: 0o600 },
  );

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'auth-tokens-'));
  file = join(dir, 'tokens.json');
  seed();
  adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
  ({ a: app, url: base } = await boot(file, 'required'));
});

afterAll(async () => {
  await app.close();
  adapter.close();
  removeScratch(dir);
});

describe('admin-only on every verb', () => {
  it('requiredTrust ranks every verb of /auth/tokens as admin, a GET included', () => {
    for (const m of ['GET', 'POST', 'DELETE']) expect(requiredTrust(m, '/api/v1/auth/tokens', {})).toBe('admin');
    expect(requiredTrust('DELETE', '/api/v1/auth/tokens/abc', {})).toBe('admin');
  });

  it('no token: 401; observer, operator, agent, system and plugin: 403 on POST, GET and DELETE; nothing is minted', async () => {
    const before = readFileSync(file, 'utf8');
    for (const who of [undefined, T.observer, T.operator, T.agent, T.system, T.plugin]) {
      const want = who === undefined ? 401 : 403;
      expect((await call('GET', '/api/v1/auth/tokens', who)).status, `GET ${who}`).toBe(want);
      expect((await call('POST', '/api/v1/auth/tokens', who, { label: 'x', trust: 'admin' })).status, `POST ${who}`).toBe(want);
      expect((await call('DELETE', '/api/v1/auth/tokens/0123456789abcdef', who)).status, `DELETE ${who}`).toBe(want);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('a non-human is told human_only even at admin trust (the handler checks too)', async () => {
    const own = join(dir, 'agent-admin.json');
    writeFileSync(own, JSON.stringify({ version: 1, tokens: [entry('aa-1', 'robot', 'agent', 'admin')] }), { mode: 0o600 });
    const { a, url } = await boot(own, 'required', 'audit-aa.log');
    try {
      const res = await call('GET', '/api/v1/auth/tokens', 'aa-1', undefined, url);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe('human_only');
    } finally {
      await a.close();
    }
  });
});

describe('mint, list, revoke (no restart)', () => {
  let minted = '';
  let id = '';

  it('mints once: the bearer is returned, works at once, and only its hash is on disk, in the list and in the audit', async () => {
    const res = await call('POST', '/api/v1/auth/tokens', T.admin, { label: "maria's laptop", trust: 'operator' });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { token: string; entry: { id: string; actor: { id: string; kind: string; trust: string } } };
    minted = body.token;
    id = body.entry.id;
    expect(minted).toMatch(/^wck_[A-Za-z0-9_-]{43}$/);
    expect(body.entry.actor).toEqual({ id: 'maria-s-laptop', kind: 'human', trust: 'operator' });
    // hot reload: the new bearer authenticates with no restart
    const who = await call('GET', '/api/v1/whoami', minted);
    expect(who.status).toBe(200);
    // never stored, listed or audited in plain
    const disk = readFileSync(file, 'utf8');
    expect(disk).not.toContain(minted);
    expect(disk).toContain(tokenHash(minted));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const list = await (await call('GET', '/api/v1/auth/tokens', T.admin)).text();
    expect(list).not.toContain(minted);
    expect(list).not.toContain(tokenHash(minted));
    await app.close(); // flushes the audit trail
    ({ a: app, url: base } = await boot(file, 'required')); // and the new token survives a restart
    expect((await call('GET', '/api/v1/whoami', minted)).status).toBe(200);
    expect(readFileSync(join(dir, 'audit.log'), 'utf8')).not.toContain(minted);
    expect(readFileSync(join(dir, 'audit.log'), 'utf8')).toContain('auth.token.mint');
  });

  it('lists label, actor, created and last used; marks hand-written entries and the requester', async () => {
    const res = await call('GET', '/api/v1/auth/tokens', minted); // the new token is operator: refused
    expect(res.status).toBe(403);
    await call('GET', '/api/v1/whoami', minted); // use it, so lastUsed is set
    const list = (await (await call('GET', '/api/v1/auth/tokens', T.admin)).json()) as {
      tokens: Array<{ id: string; label: string; created: string | null; lastUsed: string | null; managedOutside: boolean; current: boolean; actor: { id: string } }>;
    };
    const mine = list.tokens.find((t) => t.id === id)!;
    expect(mine.label).toBe("maria's laptop");
    expect(mine.created).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(mine.lastUsed).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(mine.managedOutside).toBe(false);
    expect(list.tokens.find((t) => t.actor.id === 'root-op')).toMatchObject({ managedOutside: true, current: true });
  });

  it('revokes: the bearer is refused at once and the file no longer holds it', async () => {
    const res = await call('DELETE', `/api/v1/auth/tokens/${id}`, T.admin);
    expect(res.status).toBe(200);
    expect((await call('GET', '/api/v1/whoami', minted)).status).toBe(401);
    expect(readFileSync(file, 'utf8')).not.toContain(tokenHash(minted));
    expect((await call('DELETE', `/api/v1/auth/tokens/${id}`, T.admin)).status).toBe(404);
  });

  it('a hand-written entry keeps its extra fields when the API rewrites the file', async () => {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { tokens: Array<Record<string, unknown>> };
    raw.tokens[0]!['note'] = 'keep me';
    writeFileSync(file, JSON.stringify(raw), { mode: 0o600 });
    expect((await call('POST', '/api/v1/auth/tokens', T.admin, { label: 'x' })).status).toBe(201);
    expect(readFileSync(file, 'utf8')).toContain('keep me');
  });
});

describe('failure modes', () => {
  it('refuses to revoke the last admin token (409 last_admin), allows it once another admin exists', async () => {
    const own = join(dir, 'one-admin.json');
    writeFileSync(own, JSON.stringify({ version: 1, tokens: [entry('only-admin', 'boss', 'human', 'admin'), entry('op', 'op', 'human', 'operator')] }), { mode: 0o600 });
    const { a, url } = await boot(own, 'required', 'audit-la.log');
    try {
      const id = tokenHash('only-admin').slice(0, 16);
      const refused = await call('DELETE', `/api/v1/auth/tokens/${id}`, 'only-admin', undefined, url);
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { code: string }).code).toBe('last_admin');
      expect(readFileSync(own, 'utf8')).toContain(tokenHash('only-admin'));
      const second = (await (await call('POST', '/api/v1/auth/tokens', 'only-admin', { label: 'second', trust: 'admin' }, url)).json()) as { token: string };
      expect((await call('DELETE', `/api/v1/auth/tokens/${id}`, second.token, undefined, url)).status).toBe(200);
      expect((await call('DELETE', `/api/v1/auth/tokens/${tokenHash(second.token).slice(0, 16)}`, second.token, undefined, url)).status).toBe(409);
    } finally {
      await a.close();
    }
  });

  it('serialises two concurrent mints: both land, distinct, none lost', async () => {
    const before = (JSON.parse(readFileSync(file, 'utf8')) as { tokens: unknown[] }).tokens.length;
    const rs = await Promise.all([1, 2, 3, 4].map((n) => call('POST', '/api/v1/auth/tokens', T.admin, { label: `c${n}` })));
    expect(rs.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    const toks = (await Promise.all(rs.map((r) => r.json()))) as Array<{ token: string }>;
    expect(new Set(toks.map((t) => t.token)).size).toBe(4);
    const after = (JSON.parse(readFileSync(file, 'utf8')) as { tokens: unknown[] }).tokens.length;
    expect(after).toBe(before + 4);
    for (const t of toks) expect((await call('GET', '/api/v1/whoami', t.token)).status).toBe(200);
  });

  it('a crash between the temp write and the rename leaves the old file complete, no temp, the old set in force', async () => {
    const own = join(dir, 'crash.json');
    writeFileSync(own, JSON.stringify({ version: 1, tokens: [entry('c-admin', 'boss', 'human', 'admin')] }), { mode: 0o600 });
    const before = readFileSync(own, 'utf8');
    const store = new TokenStore(own, () => undefined, {
      beforeRename: () => {
        throw new Error('killed');
      },
    });
    store.refresh();
    await expect(store.mint({ label: 'lost' })).rejects.toMatchObject({ code: 'write_failed' });
    expect(readFileSync(own, 'utf8')).toBe(before);
    expect(readdirSync(dir).filter((f) => f.startsWith('crash.json.'))).toEqual([]);
    expect(store.list().tokens).toHaveLength(1); // memory did not move either
    const fresh = new TokenStore(own, () => undefined);
    fresh.loadAtBoot(); // a boot loads the old, complete set
    expect(fresh.verify('c-admin')?.id).toBe('boss');
  });

  it('an unreadable or malformed file on reload keeps the previous set, answers 500 to a change, and never fails open', async () => {
    const own = join(dir, 'reload.json');
    writeFileSync(own, JSON.stringify({ version: 1, tokens: [entry('r-admin', 'boss', 'human', 'admin')] }), { mode: 0o600 });
    const { a, url } = await boot(own, 'required', 'audit-rl.log');
    const logged: string[] = [];
    try {
      expect((await call('GET', '/api/v1/whoami', 'r-admin', undefined, url)).status).toBe(200);
      writeFileSync(own, '{ not json', { mode: 0o600 });
      expect((await call('GET', '/api/v1/whoami', 'r-admin', undefined, url)).status).toBe(200); // previous set kept
      expect((await call('GET', '/api/v1/whoami', 'stranger', undefined, url)).status).toBe(401); // never open
      const res = await call('POST', '/api/v1/auth/tokens', 'r-admin', { label: 'x' }, url);
      expect(res.status).toBe(500);
      expect(((await res.json()) as { code: string }).code).toBe('tokens_unreadable');
      expect(readFileSync(own, 'utf8')).toBe('{ not json'); // the hand edit is not overwritten
      void logged;
    } finally {
      await a.close();
    }
  });

  it('a malformed file at boot still fails the boot (unchanged), and a hot-reload failure is logged by name only', () => {
    const own = join(dir, 'boot-bad.json');
    writeFileSync(own, '{ nope', { mode: 0o600 });
    expect(() => new TokenStore(own, () => undefined).loadAtBoot()).toThrow(/not valid JSON/);
    const ok = join(dir, 'warn.json');
    writeFileSync(ok, JSON.stringify({ version: 1, tokens: [entry('w', 'a', 'human', 'admin')] }), { mode: 0o600 });
    const warns: string[] = [];
    const s = new TokenStore(ok, (m) => warns.push(m));
    s.loadAtBoot();
    writeFileSync(ok, JSON.stringify({ version: 1, tokens: [{ sha256: 'zz', actor: {} }] }));
    expect(s.verify('w')?.id).toBe('a');
    expect(warns.join('\n')).toMatch(/reload failed/);
    expect(warns.join('\n')).not.toContain('"w"');
  });

  it('required mode with no file: every request 401s; the CLI mints the first token and the running daemon accepts it with no restart', async () => {
    const own = join(dir, 'fresh', 'tokens.json');
    const { a, url } = await boot(own, 'required', 'audit-fresh.log');
    try {
      expect((await call('GET', '/api/v1/runs', undefined, undefined, url)).status).toBe(401);
      expect((await call('GET', '/api/v1/auth/tokens', undefined, undefined, url)).status).toBe(401);
      const out: string[] = [];
      const err: string[] = [];
      const rc = await runToken(['create', '--file', own], { env: {}, out: (l) => out.push(l), err: (l) => err.push(l) });
      expect(rc).toBe(0);
      expect(out).toHaveLength(1); // the bearer, alone on stdout
      expect(out[0]).toMatch(/^wck_/);
      expect(err.join('\n')).not.toContain(out[0]!);
      expect(statSync(own).mode & 0o777).toBe(0o600);
      expect((await call('GET', '/api/v1/auth/tokens', out[0], undefined, url)).status).toBe(200); // admin, human
    } finally {
      await a.close();
    }
  });
});

describe('limits and input', () => {
  it('rejects a bad label, a bad actor, an agent admin and an oversized body', async () => {
    for (const body of [{}, { label: '' }, { label: 'x'.repeat(65) }, { label: 'a\nb' }, { label: 'x', trust: 'root' }, { label: 'x', kind: 'system' }, { label: 'x', actor: 'local' }, { label: 'x', actor: 'plugin:a@1.0.0' }, { label: 'x', kind: 'agent', trust: 'admin' }]) {
      const res = await call('POST', '/api/v1/auth/tokens', T.admin, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await call('POST', '/api/v1/auth/tokens', T.admin, { label: 'x', pad: 'y'.repeat(5000) })).status).toBe(413);
  });

  it('caps mints per minute (429) and the number of tokens (409)', async () => {
    const own = join(dir, 'limits.json');
    let t = 1_000_000;
    const s = new TokenStore(own, () => undefined, { now: () => t });
    for (let i = 0; i < MINTS_PER_MINUTE; i++) await s.mint({ label: `m${i}` });
    await expect(s.mint({ label: 'one too many' })).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
    for (let i = MINTS_PER_MINUTE; i < MAX_TOKENS; i++) {
      t += 61_000;
      await s.mint({ label: `m${i}` });
    }
    t += 61_000;
    await expect(s.mint({ label: 'full' })).rejects.toBeInstanceOf(TokenError);
    await expect(s.mint({ label: 'full' })).rejects.toMatchObject({ code: 'token_limit' });
  }, 60_000);

  it('the CLI refuses a bad option with exit 1 and prints no token', async () => {
    const out: string[] = [];
    const rc = await runToken(['create', '--file', join(dir, 'cli-bad.json'), '--trust', 'root'], { env: {}, out: (l) => out.push(l), err: () => undefined });
    expect(rc).toBe(1);
    expect(out).toEqual([]);
    expect(existsSync(join(dir, 'cli-bad.json'))).toBe(false);
    expect(await runToken([], { env: {}, out: () => undefined, err: () => undefined })).toBe(2);
  });
});

describe('local default: zero new setup', () => {
  it('a fresh local home starts, serves the API with no bearer, and never writes tokens.json', async () => {
    const home = join(dir, 'local-home', '.config', 'wicked-crew');
    const own = join(home, 'tokens.json');
    const { a, url } = await boot(own, 'off', 'audit-local.log');
    try {
      expect((await call('GET', '/api/v1/runs', undefined, undefined, url)).status).toBe(200);
      expect((await call('GET', '/api/v1/whoami', undefined, undefined, url)).status).toBe(200);
      expect(await (await call('GET', '/api/v1/auth/tokens', undefined, undefined, url)).json()).toMatchObject({ tokens: [], authMode: 'off' });
      expect(existsSync(own)).toBe(false);
      expect(existsSync(home)).toBe(false); // not even the directory
      expect(chmodSync).toBeDefined();
    } finally {
      await a.close();
    }
    expect(existsSync(own)).toBe(false);
  });
});
