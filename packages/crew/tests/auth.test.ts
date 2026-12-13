// Unit surface of the identity/actor seam (task #88): mode resolution, the
// hashed-at-rest token file, the static verifier, the trust ladder, token
// extraction, and the audit trail's append/read discipline. The request-level
// 401/403/200 matrix (REST + WS) lives in tests/integration/auth-required.test.ts.

import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_ACTOR,
  createOidcVerifier,
  createStaticVerifier,
  extractToken,
  isProtectedPath,
  isUnitTokenRoute,
  loadTokenFile,
  parseTokenFile,
  requiredTrust,
  resolveAuthMode,
  selectWsProtocol,
  tokenHash,
  trustAtLeast,
} from '../src/api/auth.js';
import { AuditLog } from '../src/api/audit.js';
import type { Actor } from '../src/core/types.js';

const OPERATOR: Actor = { id: 'op-1', kind: 'human', trust: 'operator' };

describe('resolveAuthMode', () => {
  it('defaults to off (the local loopback deployment changes nothing)', () => {
    expect(resolveAuthMode({})).toBe('off');
    expect(resolveAuthMode({ WICKED_CREW_AUTH: '' })).toBe('off');
    expect(resolveAuthMode({ WICKED_CREW_AUTH: 'off' })).toBe('off');
  });

  it('WICKED_CREW_AUTH=required arms it', () => {
    expect(resolveAuthMode({ WICKED_CREW_AUTH: 'required' })).toBe('required');
    expect(resolveAuthMode({ WICKED_CREW_AUTH: ' Required ' })).toBe('required');
  });

  it('WICKED_RUNTIME=team forces required — deny-dominant over an explicit off', () => {
    expect(resolveAuthMode({ WICKED_RUNTIME: 'team' })).toBe('required');
    expect(resolveAuthMode({ WICKED_RUNTIME: 'team', WICKED_CREW_AUTH: 'off' })).toBe('required');
  });

  it('a typo fails LOUD instead of silently running unauthenticated', () => {
    expect(() => resolveAuthMode({ WICKED_CREW_AUTH: 'reqired' })).toThrow(/must be 'required' or 'off'/);
  });
});

describe('token file (hashed at rest)', () => {
  const entry = (over?: Record<string, unknown>) => ({
    version: 1,
    tokens: [
      {
        sha256: tokenHash('secret-1'),
        actor: { id: 'ci-runner', kind: 'agent', trust: 'operator' },
        label: 'ci',
        ...over,
      },
    ],
  });

  it('maps sha256(token) → actor; the raw token never appears in the file', async () => {
    const json = JSON.stringify(entry());
    expect(json).not.toContain('secret-1');
    const verifier = createStaticVerifier(parseTokenFile(json, 'test'));
    expect(await verifier.verify('secret-1')).toEqual({ id: 'ci-runner', kind: 'agent', trust: 'operator' });
    expect(await verifier.verify('secret-2')).toBeNull();
  });

  it("a 'system' actor kind parses and verifies — internal process actors use this kind", async () => {
    const json = JSON.stringify(entry({ actor: { id: 'bus-bridge', kind: 'system', trust: 'operator' } }));
    const verifier = createStaticVerifier(parseTokenFile(json, 'test'));
    expect(await verifier.verify('secret-1')).toEqual({ id: 'bus-bridge', kind: 'system', trust: 'operator' });
  });

  it.each([
    [{ sha256: 'abc' }, /sha256/],
    [{ actor: { id: '', kind: 'agent', trust: 'operator' } }, /actor\.id/],
    [{ actor: { id: 'x', kind: 'robot', trust: 'operator' } }, /actor\.kind/],
    [{ actor: { id: 'x', kind: 'agent', trust: 'root' } }, /actor\.trust/],
  ] as [Record<string, unknown>, RegExp][])(
    'a malformed entry fails the PARSE, closed and named: %j',
    (over, want) => {
      // Fail closed: a typo'd trust level silently skipping its entry would
      // lock someone out (or half-demote them) with nothing saying so.
      expect(() => parseTokenFile(JSON.stringify(entry(over)), 'test')).toThrow(want);
    },
  );

  it('a duplicate hash fails the parse (two actors behind one token is ambiguity, not config)', () => {
    const dup = entry();
    dup.tokens.push({ ...dup.tokens[0]!, actor: { id: 'other', kind: 'human', trust: 'admin' } });
    expect(() => parseTokenFile(JSON.stringify(dup), 'test')).toThrow(/duplicate/);
  });

  it('a MISSING file warns loudly and yields an empty set (fail-closed: everything 401s)', () => {
    const warnings: string[] = [];
    const map = loadTokenFile(join(tmpdir(), 'no-such-dir-xyz', 'tokens.json'), (m) => warnings.push(m));
    expect(map.size).toBe(0);
    expect(warnings.join('\n')).toMatch(/NO token file/);
  });

  it('a PRESENT-but-broken file fails the boot, not the request path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'auth-tokens-'));
    const path = join(dir, 'tokens.json');
    writeFileSync(path, '{ not json');
    expect(() => loadTokenFile(path, () => undefined)).toThrow(/not valid JSON/);
  });
});

describe('the OIDC verifier', () => {
  it('createOidcVerifier returns a verifier named "oidc"', () => {
    const v = createOidcVerifier({ issuer: 'https://idp.example.com', audience: 'wicked-crew' });
    expect(v.name).toBe('oidc');
    expect(typeof v.verify).toBe('function');
  });

  it('returns null for a non-JWT token', async () => {
    const v = createOidcVerifier({ issuer: 'https://idp.example.com', audience: 'wicked-crew' });
    expect(await v.verify('not-a-jwt')).toBeNull();
    expect(await v.verify('')).toBeNull();
  });

  it('returns null when the JWT header/payload cannot be parsed', async () => {
    const v = createOidcVerifier({ issuer: 'https://idp.example.com', audience: 'wicked-crew' });
    // Two dots but garbage segments.
    expect(await v.verify('a.b.c')).toBeNull();
  });

  it('returns null for a syntactically valid JWT with guaranteed-unreachable issuer', async () => {
    // Use 127.0.0.1:1 (no listener) so the JWKS fetch fails immediately without
    // an external DNS or network dependency — avoids 10s timeout flakiness in CI.
    const v = createOidcVerifier({ issuer: 'https://127.0.0.1:1', audience: 'wicked-crew' });
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({
      iss: 'https://127.0.0.1:1',
      aud: 'wicked-crew',
      sub: 'u1',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })).toString('base64url');
    expect(await v.verify(`${header}.${payload}.fakesig`)).toBeNull();
  }, 3000);

  it('throws at creation when issuer is not an https:// URL', () => {
    expect(() => createOidcVerifier({ issuer: 'not-a-url', audience: 'wicked-crew' })).toThrow(/issuer/);
    expect(() => createOidcVerifier({ issuer: '', audience: 'wicked-crew' })).toThrow(/issuer/);
    expect(() => createOidcVerifier({ issuer: 'http://idp.example.com', audience: 'wicked-crew' })).toThrow(/issuer/);
  });

  it('throws at creation when audience is empty', () => {
    expect(() => createOidcVerifier({ issuer: 'https://idp.example.com', audience: '' })).toThrow(/audience/);
  });

  it('throws at creation when defaultTrust is not a valid trust level', () => {
    expect(() => createOidcVerifier({
      issuer: 'https://idp.example.com', audience: 'wicked-crew',
      defaultTrust: 'superadmin' as never,
    })).toThrow(/defaultTrust/);
  });

  it('accepts valid defaultTrust without throwing', () => {
    const v = createOidcVerifier({
      issuer: 'https://idp.example.com',
      audience: 'wicked-crew',
      defaultTrust: 'operator',
    });
    expect(v.name).toBe('oidc');
  });
});

describe('unit-token routes (crew#714)', () => {
  it('exempts the broker and ask unit-token routes — method and path both exact', () => {
    expect(isUnitTokenRoute('POST', '/api/v1/mcp/call')).toBe(true);
    expect(isUnitTokenRoute('POST', '/api/v1/mcp/tools')).toBe(true);
    for (const method of ['POST', 'GET', 'DELETE']) expect(isUnitTokenRoute(method, '/api/v1/mcp/ask')).toBe(true);
    expect(isUnitTokenRoute('post', '/api/v1/mcp/call')).toBe(true); // method case-insensitive
    // Both are still inside the protected scope — the exemption is the hooks' decision, not the path's.
    expect(isProtectedPath('/api/v1/mcp/call')).toBe(true);
    expect(isProtectedPath('/api/v1/mcp/tools')).toBe(true);
  });

  it('exempts the deliver script\'s text request, whose credential is its nonce (crew#1885), and nothing beside it', () => {
    expect(isUnitTokenRoute('POST', '/api/v1/deliver/text')).toBe(true);
    for (const [method, path] of [
      ['GET', '/api/v1/deliver/text'],
      ['POST', '/api/v1/deliver/text/x'],
      ['POST', '/api/v1/deliver'],
      ['GET', '/api/v1/runs/x/deliver-text'],
      ['POST', '/api/v1/runs/x/deliver'],
    ] as const) {
      expect(isUnitTokenRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it('never widens to a prefix, another method, or a neighbouring MCP route', () => {
    for (const [method, path] of [
      ['GET', '/api/v1/mcp/call'],
      ['GET', '/api/v1/mcp/tools'],
      ['PUT', '/api/v1/mcp/ask'],
      ['POST', '/api/v1/mcp/ask/x'],
      ['GET', '/api/v1/mcp/ask/'],
      ['DELETE', '/api/v1/mcp/ask/x'],
      ['PUT', '/api/v1/mcp/call'],
      ['POST', '/api/v1/mcp/call/'],
      ['POST', '/api/v1/mcp/call/x'],
      ['POST', '/api/v1/mcp/calls'],
      ['POST', '/api/v1/mcp/tools/x'],
      ['PATCH', '/api/v1/mcp/tools/mcp:fx/read'],
      ['POST', '/api/v1/mcp/servers'],
      ['POST', '/api/v1/mcp/servers/preview'],
      ['POST', '/api/v1/mcp/approvals'],
      ['GET', '/api/v1/mcp/servers'],
      ['GET', '/api/v1/mcp/usage'],
      ['POST', '/api/v1/runs'],
      ['POST', '/mcp/call'],
      ['POST', '/api/v2/mcp/call'],
    ] as const) {
      expect(isUnitTokenRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });
});

describe('trust ladder', () => {
  it('admin > operator > observer, and local means full trust (one shape)', () => {
    expect(LOCAL_ACTOR).toEqual({ id: 'local', kind: 'human', trust: 'admin' });
    expect(trustAtLeast(LOCAL_ACTOR, 'admin')).toBe(true);
    expect(trustAtLeast(OPERATOR, 'observer')).toBe(true);
    expect(trustAtLeast(OPERATOR, 'operator')).toBe(true);
    expect(trustAtLeast(OPERATOR, 'admin')).toBe(false);
  });

  it('reads need observer; mutations need operator; governance/settings/archive need admin', () => {
    expect(requiredTrust('GET', '/api/v1/runs', undefined)).toBe('observer');
    expect(requiredTrust('GET', '/ws', undefined)).toBe('observer');
    expect(requiredTrust('GET', '/api/v1/governance/policies', undefined)).toBe('observer');
    expect(requiredTrust('POST', '/api/v1/runs', {})).toBe('operator');
    expect(requiredTrust('POST', '/api/v1/runs/r1/gate', { approve: true })).toBe('operator');
    expect(requiredTrust('POST', '/api/v1/terminals', {})).toBe('operator');
    expect(requiredTrust('POST', '/api/v1/governance/policies', {})).toBe('admin');
    expect(requiredTrust('DELETE', '/api/v1/governance/rules/r-1', undefined)).toBe('admin');
    expect(requiredTrust('PUT', '/api/v1/settings', {})).toBe('admin');
  });

  it('/ws/terminals/:id requires operator (WS upgrade is GET but socket is stdin-write)', () => {
    expect(requiredTrust('GET', '/ws/terminals/abc123', undefined)).toBe('operator');
  });

  it('/ws/terminals sub-paths require operator', () => {
    expect(requiredTrust('GET', '/ws/terminals/abc123/stdin', undefined)).toBe('operator');
  });

  it('/ws/terminals exact path (no trailing slash) requires operator', () => {
    expect(requiredTrust('GET', '/ws/terminals', undefined)).toBe('operator');
  });

  it('/ws and /ws/events (read-only CoreEvent fan-out) remain observer', () => {
    expect(requiredTrust('GET', '/ws', undefined)).toBe('observer');
    expect(requiredTrust('GET', '/ws/events', undefined)).toBe('observer');
  });

  it('project PATCH: rename is operator work; touching status (archive/restore) is admin', () => {
    expect(requiredTrust('PATCH', '/api/v1/projects/p1', { name: 'renamed' })).toBe('operator');
    expect(requiredTrust('PATCH', '/api/v1/projects/p1', { status: 'archived' })).toBe('admin');
    expect(requiredTrust('PATCH', '/api/v1/projects/p1', { status: 'active' })).toBe('admin');
  });
});

describe('extractToken', () => {
  const req = (headers: Record<string, string>, query?: Record<string, string>) =>
    ({ headers, query }) as unknown as Parameters<typeof extractToken>[0];

  it('reads Authorization: Bearer everywhere', () => {
    expect(extractToken(req({ authorization: 'Bearer tok-1' }), '/api/v1/runs')).toBe('tok-1');
    expect(extractToken(req({ authorization: 'bearer tok-1' }), '/api/v1/runs')).toBe('tok-1');
    expect(extractToken(req({}), '/api/v1/runs')).toBeNull();
    expect(extractToken(req({ authorization: 'Basic dXNlcg==' }), '/api/v1/runs')).toBeNull();
  });

  it('accepts ?access_token= on the WS upgrade paths ONLY (browsers cannot set WS headers)', () => {
    expect(extractToken(req({}, { access_token: 'tok-2' }), '/ws')).toBe('tok-2');
    expect(extractToken(req({}, { access_token: 'tok-2' }), '/ws/terminals/t1')).toBe('tok-2');
    expect(extractToken(req({}, { access_token: 'tok-2' }), '/api/v1/runs')).toBeNull();
    // The header wins when both are present.
    expect(extractToken(req({ authorization: 'Bearer tok-1' }, { access_token: 'tok-2' }), '/ws')).toBe('tok-1');
  });
});

describe('extractToken: the WebSocket subprotocol (a header, so the token is in no URL)', () => {
  const req = (headers: Record<string, string | string[]>, query?: Record<string, string>) =>
    ({ headers, query }) as unknown as Parameters<typeof extractToken>[0];
  const carrier = (t: string) => `wicked.token.${Buffer.from(t).toString('base64url')}`;

  it('reads the token from Sec-WebSocket-Protocol on the WS paths only', () => {
    const h = { 'sec-websocket-protocol': `wicked.bearer, ${carrier('tok+/=9')}` };
    expect(extractToken(req(h), '/ws')).toBe('tok+/=9');
    expect(extractToken(req(h), '/ws/terminals/t1')).toBe('tok+/=9');
    expect(extractToken(req(h), '/api/v1/runs')).toBeNull();
  });
  it('needs both entries, and a clean carrier; anything else is no token', () => {
    expect(extractToken(req({ 'sec-websocket-protocol': carrier('t') }), '/ws')).toBeNull();
    expect(extractToken(req({ 'sec-websocket-protocol': 'wicked.bearer' }), '/ws')).toBeNull();
    expect(extractToken(req({ 'sec-websocket-protocol': 'wicked.bearer, wicked.token.@@@' }), '/ws')).toBeNull();
    expect(extractToken(req({ 'sec-websocket-protocol': 'wicked.bearer, wicked.token.' }), '/ws')).toBeNull();
  });
  it('the Authorization header wins, then the subprotocol, then the query', () => {
    const sub = { 'sec-websocket-protocol': `wicked.bearer, ${carrier('from-protocol')}` };
    expect(extractToken(req({ authorization: 'Bearer from-header', ...sub }), '/ws')).toBe('from-header');
    expect(extractToken(req(sub, { access_token: 'from-query' }), '/ws')).toBe('from-protocol');
    expect(extractToken(req({}, { access_token: 'from-query' }), '/ws')).toBe('from-query');
  });
  it('the server agrees to wicked.bearer alone and never echoes the token carrier', () => {
    expect(selectWsProtocol(new Set(['wicked.bearer', carrier('t')]))).toBe('wicked.bearer');
    expect(selectWsProtocol(new Set([carrier('t')]))).toBe(false);
    expect(selectWsProtocol(new Set(['graphql-ws']))).toBe(false);
  });
});

describe('AuditLog', () => {
  it('appends one JSON line per action and reads newest-first with filters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-'));
    const log = new AuditLog(join(dir, 'nested', 'audit.log')); // parent dir is created on demand
    log.record('run.launched', OPERATOR, { runId: 'r1' });
    log.record('gate.decided', OPERATOR, { runId: 'r1', detail: { approve: true } });
    log.record('run.launched', LOCAL_ACTOR, { runId: 'r2' });
    await log.flush();

    const all = await log.read();
    expect(all.map((e) => e.action)).toEqual(['run.launched', 'gate.decided', 'run.launched']);
    expect(all[0]?.runId).toBe('r2'); // newest first

    const gates = await log.read({ runId: 'r1', action: 'gate.decided' });
    expect(gates).toHaveLength(1);
    expect(gates[0]?.actor.id).toBe('op-1');
    expect(gates[0]?.detail).toEqual({ approve: true });

    expect(await log.read({ runId: 'no-such-run' })).toEqual([]);
  });

  it('an empty trail answers [], and a torn line is skipped rather than poisoning the read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-'));
    const path = join(dir, 'audit.log');
    expect(await new AuditLog(path).read()).toEqual([]);
    writeFileSync(path, `${JSON.stringify({ ts: 1, action: 'run.launched', actor: OPERATOR })}\n{"torn`);
    const entries = await new AuditLog(path).read();
    expect(entries).toHaveLength(1);
  });

  it('noop() records nothing and reads empty — the directly-driven default never touches the real trail', async () => {
    const log = AuditLog.noop();
    log.record('run.launched', OPERATOR, { runId: 'r1' });
    await log.flush();
    expect(await log.read()).toEqual([]);
  });

  it('an unwritable path is LOUD but never fails the action (flush still resolves)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-'));
    const warnings: string[] = [];
    // A directory at the file's path makes every append fail.
    const log = new AuditLog(dir, (m) => warnings.push(m));
    log.record('run.launched', OPERATOR, { runId: 'r1' });
    await expect(log.flush()).resolves.toBeUndefined();
    expect(warnings.join('\n')).toMatch(/FAILED to record run.launched/);
  });
});
