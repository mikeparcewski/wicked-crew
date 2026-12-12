// core#2202 PR2: a host sign-in's browser callback pasted back into studio and replayed to the CLI's own loopback
// listener on the daemon host (the browser that signed in may run on another machine than the daemon).
import Fastify, { type FastifyInstance } from 'fastify';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { GateCache } from '../src/api/gate-cache.js';
import { humanOnlyReason, registerAuthHooks } from '../src/api/auth.js';
import { refuseRequest } from '../src/api/origin-guard.js';
import type { RosterWithStanding } from '../src/api/roster-standing.js';
import { registerRoutes } from '../src/api/routes.js';
import { SeatContainerStatus, type ExecLike } from '../src/api/seat-container-login.js';
import { SeatHealthTracker } from '../src/api/seat-health.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { Actor, CoreEvent, RosterSeat } from '../src/core/types.js';

const deliver = vi.hoisted(() => vi.fn());
vi.mock('../src/api/seat-login-callback.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/api/seat-login-callback.js')>();
  return { ...real, deliverLoginCallback: deliver };
});
const real = await vi.importActual<typeof import('../src/api/seat-login-callback.js')>('../src/api/seat-login-callback.js');
const { HOST_LOGIN_CALLBACKS, parseLoginCallback, deliverLoginCallback } = real;

// The address a browser lands on after a vendor's sign-in, in the shape each CLI's redirect_uri gives it (codex 0.175
// "Starting local login server on http://localhost:1455", pi 1.1.0 openai-codex.js REDIRECT_URI and anthropic.js
// REDIRECT_URI, opencode 2.0.25 listen(1455|1457, "localhost")). The code and state are made up.
const CODE = 'ac_SECRETCODE0123456789';
const landed = (host: string, port: number, path: string): string =>
  `http://${host}:${port}${path}?code=${CODE}&scope=openid+profile+email+offline_access&state=st_0123456789abcdef`;

describe('the fixed callback table and the pasted address', () => {
  it('names exactly the listeners the host sign-ins use, and none for a login container', () => {
    expect(HOST_LOGIN_CALLBACKS).toEqual({
      codex: [{ port: 1455, path: '/auth/callback', then: '/success' }, { port: 1457, path: '/auth/callback', then: '/success' }],
      opencode: [{ port: 1455, path: '/auth/callback' }, { port: 1457, path: '/auth/callback' }],
      pi: [{ port: 1455, path: '/auth/callback' }, { port: 53692, path: '/callback' }],
    });
  });

  it('accepts each listed listener under every loopback spelling and keeps only its path and query', () => {
    for (const [cli, entries] of Object.entries(HOST_LOGIN_CALLBACKS)) {
      for (const { port, path, then } of entries) {
        for (const host of ['localhost', '127.0.0.1', '[::1]', 'LOCALHOST']) {
          const parsed = parseLoginCallback(cli, `${landed(host, port, path)}#frag`);
          expect(parsed).toEqual({ ok: true, port, target: `${path}?code=${CODE}&scope=openid+profile+email+offline_access&state=st_0123456789abcdef`, host: `${host.toLowerCase()}:${port}`, ...(then !== undefined ? { then } : {}) });
        }
      }
    }
  });

  it('refuses anything else, by a fixed reason that never repeats the address', () => {
    const refused: [string, unknown][] = [
      ['codex', landed('localhost', 1455, '/auth/callback').replace('http:', 'https:')],
      ['codex', landed('evil.example', 1455, '/auth/callback')],
      ['codex', landed('localhost.evil.example', 1455, '/auth/callback')],
      ['codex', landed('10.0.0.1', 1455, '/auth/callback')],
      ['codex', landed('127.0.0.2', 1455, '/auth/callback')],
      ['codex', landed('localhost.', 1455, '/auth/callback')],
      ['codex', `http://user:pw@localhost:1455/auth/callback?code=${CODE}`],
      ['codex', landed('localhost', 1456, '/auth/callback')],
      ['codex', landed('localhost', 1455, '/callback')],
      ['codex', landed('localhost', 1455, '/success')],
      ['codex', landed('localhost', 1455, '/auth/callback/x')],
      ['codex', landed('localhost', 1455, '/auth%2Fcallback')],
      ['codex', `http://localhost/auth/callback?code=${CODE}`],
      ['codex', 'http://localhost:1455/auth/callback'],
      ['codex', 'http://localhost:1455/auth/callback?'],
      ['codex', `not a url ${CODE}`],
      ['codex', `http://localhost:1455/auth/callback?code=${CODE}${'x'.repeat(5000)}`],
      ['codex', 42],
      ['codex', undefined],
      ['pi', landed('localhost', 1457, '/auth/callback')],
      ['pi', landed('localhost', 40123, '/callback')],
      ['claude', landed('localhost', 1455, '/auth/callback')],
      ['copilot', landed('localhost', 1455, '/auth/callback')],
    ];
    for (const [cli, url] of refused) {
      const parsed = parseLoginCallback(cli, url);
      expect(parsed.ok, `${cli} ${String(url).slice(0, 60)}`).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).not.toContain(CODE);
        expect(parsed.error).not.toContain('evil');
      }
    }
    // The reason names the forms the seat's sign-in accepts, so the person can see what to paste.
    const pi = parseLoginCallback('pi', landed('localhost', 40123, '/callback'));
    expect(pi.ok).toBe(false);
    if (!pi.ok) expect(pi.error).toContain('http://localhost:53692/callback');
  });
});

describe('the replay to the loopback listener', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
  });
  const listen = async (handler: (req: IncomingMessage, res: import('node:http').ServerResponse) => void, host = '127.0.0.1'): Promise<{ port: number; seen: IncomingMessage[] }> => {
    const seen: IncomingMessage[] = [];
    const server = createServer((req, res) => { seen.push(req); handler(req, res); });
    // A bind that fails (no usable ::1) rejects, so a caller can skip (codex r1).
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, host, () => { server.off('error', reject); resolve(); });
    });
    servers.push(server);
    return { port: (server.address() as AddressInfo).port, seen };
  };

  it('sends one GET with the exact path, query and loopback Host, and answers only the status', async () => {
    const { port, seen } = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>Signed in. You may close this window.</p>'); });
    const result = await deliverLoginCallback(port, `/auth/callback?code=${CODE}&state=s1`, `localhost:${port}`);
    expect(result).toEqual({ delivered: true, status: 200 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe('GET');
    expect(seen[0]!.url).toBe(`/auth/callback?code=${CODE}&state=s1`);
    expect(seen[0]!.headers.host).toBe(`localhost:${port}`);
  });

  it('never follows a redirect', async () => {
    const { port, seen } = await listen((req, res) => {
      if (req.url?.startsWith('/auth/callback')) { res.writeHead(302, { location: `http://127.0.0.1:${(req.socket.localPort)}/success` }); res.end(); return; }
      res.writeHead(200); res.end('followed');
    });
    expect(await deliverLoginCallback(port, '/auth/callback?code=c&state=s', `localhost:${port}`)).toEqual({ delivered: true, status: 302 });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.map((r) => r.url)).toEqual(['/auth/callback?code=c&state=s']);
  });

  // codex 0.175 (login/src/server.rs): the callback answers 302 to its own /success, and the login finishes only when
  // that page is read.
  it('follows the one redirect to the seat\'s own success page on the same listener, and no other', async () => {
    const handshake = (location: (port: number) => string) => async () => listen((req, res) => {
      const port = req.socket.localPort!;
      if (req.url?.startsWith('/auth/callback')) { res.writeHead(302, { location: location(port) }); res.end(); return; }
      if (req.url?.startsWith('/success')) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>Signed in to Codex</p>'); return; }
      res.writeHead(200); res.end('elsewhere');
    });
    const own = await handshake((port) => `http://localhost:${port}/success?needs_setup=false&org_id=org-FAKE`)();
    expect(await deliverLoginCallback(own.port, '/auth/callback?code=c&state=s', `localhost:${own.port}`, { then: '/success' })).toEqual({ delivered: true, status: 200 });
    expect(own.seen.map((r) => r.url)).toEqual(['/auth/callback?code=c&state=s', '/success?needs_setup=false&org_id=org-FAKE']);
    // Relative Location too.
    const relative = await handshake(() => '/success?x=1')();
    expect(await deliverLoginCallback(relative.port, '/auth/callback?code=c&state=s', `localhost:${relative.port}`, { then: '/success' })).toEqual({ delivered: true, status: 200 });
    expect(relative.seen.map((r) => r.url)).toEqual(['/auth/callback?code=c&state=s', '/success?x=1']);
    // Another path, another port, another host: answered as the redirect, never followed.
    for (const elsewhere of [(port: number) => `http://localhost:${port}/elsewhere`, (port: number) => `http://localhost:${port + 1}/success`, () => 'http://evil.example/success', (port: number) => `https://localhost:${port}/success`]) {
      const other = await handshake(elsewhere)();
      expect(await deliverLoginCallback(other.port, '/auth/callback?code=c&state=s', `localhost:${other.port}`, { then: '/success' })).toEqual({ delivered: true, status: 302 });
      expect(other.seen.map((r) => r.url)).toEqual(['/auth/callback?code=c&state=s']);
    }
  });

  it('gives up at its bound when the listener never answers', async () => {
    const { port } = await listen(() => { /* holds the request */ });
    const started = Date.now();
    const result = await deliverLoginCallback(port, '/auth/callback?code=c&state=s', `localhost:${port}`, { timeoutMs: 200 });
    expect(result.delivered).toBe(false);
    if (!result.delivered) expect(result.reason).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('says nothing is listening when the port is closed, on both loopback addresses', async () => {
    const { port } = await listen(() => undefined);
    await new Promise((r) => { servers[0]!.close(r); servers.length = 0; });
    const result = await deliverLoginCallback(port, '/auth/callback?code=c&state=s', `localhost:${port}`);
    expect(result).toMatchObject({ delivered: false, reason: 'refused' });
  });

  it('reaches a listener bound to ::1 only (a CLI that listens on "localhost" may get the IPv6 address)', async (ctx) => {
    let v6: { port: number; seen: IncomingMessage[] };
    try { v6 = await listen((_req, res) => { res.writeHead(200); res.end(); }, '::1'); } catch { ctx.skip(); return; }
    expect(await deliverLoginCallback(v6.port, '/auth/callback?code=c&state=s', `localhost:${v6.port}`)).toEqual({ delivered: true, status: 200 });
    expect(v6.seen).toHaveLength(1);
  });
});

// The route, with the replay stubbed: who may paste, when, and what is logged.
const ARGV = ['/fixture/env', '-i', 'sh', '-c', 'exec "$@"', 'wicked-login', '/fixture/codex', 'login'];
const ROSTER = [{ key: 'codex', display_name: 'Codex' }, { key: 'pi', display_name: 'Pi' }, { key: 'claude', display_name: 'Claude Code' }] as RosterSeat[];
const apps: FastifyInstance[] = [];

beforeEach(() => {
  vi.stubEnv('WICKED_SEAT_FLOOR', 'container');
  vi.stubEnv('WICKED_CORE_EXE', '/fixture/wicked-core');
  deliver.mockReset();
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.unstubAllEnvs();
});

function build(auth = false) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const emit = (id: string) => { for (const listener of [...listeners]) listener({ type: 'terminalExited', id } as CoreEvent); };
  const exec = vi.fn<ExecLike>(async (_file, args) => ({
    stdout: args[1] === 'argv' ? JSON.stringify(ARGV) : JSON.stringify({ cli: args[2], files: ['auth.json'], expires_at: 12345 }),
    stderr: '',
  }));
  const containerStatus = new SeatContainerStatus({ exec, gatewayDir: '/fixture/gateway' });
  const roster = Object.assign(() => ROSTER, { reprobe: vi.fn(), containerStatus }) as RosterWithStanding;
  const adapter = {
    dbPath: '/fixture/state/core.db',
    openTerminal: vi.fn(async () => 'term-1'),
    closeTerminal: vi.fn(async (id: string) => { emit(id); }),
    onEvent: (listener: (event: CoreEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  } as unknown as CoreAdapter;
  const logs: string[] = [];
  const app = Fastify({ logger: { level: 'trace', stream: { write: (line: string) => { logs.push(line); } } } });
  if (auth) registerAuthHooks(app, { mode: 'required', verifiers: [{ name: 'test', verify: async (t) => ACTORS[t] ?? null }], allowedOrigins: null });
  registerRoutes(app, adapter, new GateCache(), new ElicitationCache(), undefined, undefined, {
    seatHealth: new SeatHealthTracker(), signedIn: () => null, rosterWithStanding: roster, seatLoginExec: exec,
  });
  apps.push(app);
  return { app, emit, logs };
}

const ACTORS: Record<string, Actor> = {
  human: { id: 'priya', kind: 'human', trust: 'operator' },
  agent: { id: 'seat-codex', kind: 'agent', trust: 'admin' },
  plugin: { id: 'plugin:x@1.0.0', kind: 'plugin', trust: 'admin' },
  system: { id: 'ci', kind: 'system', trust: 'admin' },
};

const paste = (app: FastifyInstance, cli: string, url: unknown) =>
  app.inject({ method: 'POST', url: `/api/v1/seats/${cli}/login-callback`, payload: { url } });

describe('POST /seats/:cli/login-callback', () => {
  it('replays a listed address to the open host sign-in and logs neither the address nor its code', async () => {
    const { app, logs } = build();
    expect((await app.inject({ method: 'POST', url: '/api/v1/seats/codex/container-login' })).statusCode).toBe(201);
    deliver.mockResolvedValueOnce({ delivered: true, status: 302 });
    const res = await paste(app, 'codex', landed('localhost', 1455, '/auth/callback'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ delivered: true, status: 302 });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(1455, `/auth/callback?code=${CODE}&scope=openid+profile+email+offline_access&state=st_0123456789abcdef`, 'localhost:1455', { then: '/success' });
    expect(logs.join('\n')).not.toContain(CODE);
    expect(logs.join('\n')).not.toContain('st_0123456789abcdef');
    expect(logs.join('\n')).toContain('pasted sign-in address');
  });

  it('refuses a bad address with 400 before anything is sent, and never echoes it', async () => {
    const { app, logs } = build();
    await app.inject({ method: 'POST', url: '/api/v1/seats/codex/container-login' });
    for (const url of [landed('evil.example', 1455, '/auth/callback'), landed('localhost', 8080, '/auth/callback'), 'x', 7]) {
      const res = await paste(app, 'codex', url);
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain(CODE);
    }
    const junk = await app.inject({ method: 'POST', url: '/api/v1/seats/codex/login-callback', headers: { 'content-type': 'application/json' }, payload: `{"url":"${CODE}` });
    expect(junk.statusCode).toBe(400);
    expect(junk.body).not.toContain(CODE);
    expect(deliver).not.toHaveBeenCalled();
    expect(logs.join('\n')).not.toContain(CODE);
  });

  it('is 409 unless that seat\'s host sign-in terminal is open, and 404 for a login-container seat or with the mode off', async () => {
    const { app, emit } = build();
    expect((await paste(app, 'codex', landed('localhost', 1455, '/auth/callback'))).statusCode).toBe(409);
    expect((await paste(app, 'claude', landed('localhost', 1455, '/auth/callback'))).statusCode).toBe(404);
    expect((await paste(app, 'nope', landed('localhost', 1455, '/auth/callback'))).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/v1/seats/codex/container-login' })).statusCode).toBe(201);
    // pi's sign-in is not open just because codex's is.
    expect((await paste(app, 'pi', landed('localhost', 53692, '/callback'))).statusCode).toBe(409);
    emit('term-1');
    await vi.waitFor(async () => expect((await app.inject({ method: 'GET', url: '/api/v1/seats/codex/container-login' })).statusCode).toBe(200));
    expect((await paste(app, 'codex', landed('localhost', 1455, '/auth/callback'))).statusCode).toBe(409);
    expect(deliver).not.toHaveBeenCalled();
    vi.stubEnv('WICKED_SEAT_FLOOR', 'host');
    expect((await paste(app, 'codex', landed('localhost', 1455, '/auth/callback'))).statusCode).toBe(404);
  });

  it('is 502 with a named reason when the listener is gone or silent', async () => {
    const { app, logs } = build();
    await app.inject({ method: 'POST', url: '/api/v1/seats/codex/container-login' });
    deliver.mockResolvedValueOnce({ delivered: false, reason: 'refused' });
    const gone = await paste(app, 'codex', landed('127.0.0.1', 1455, '/auth/callback'));
    expect(gone.statusCode).toBe(502);
    expect(gone.json().error).toMatch(/Nothing is listening on port 1455/);
    deliver.mockResolvedValueOnce({ delivered: false, reason: 'timeout' });
    const silent = await paste(app, 'codex', landed('127.0.0.1', 1455, '/auth/callback'));
    expect(silent.statusCode).toBe(502);
    expect(silent.json().error).toMatch(/did not answer within 10 s/);
    expect(logs.join('\n')).not.toContain(CODE);
  });

  // codex r1: an agent that saw the authorize URL could sign the seat in to its own account (terminal bytes reached /ws
  // until crew#2144; the route stays human-only either way).
  it('is a human actor\'s only', () => {
    expect(humanOnlyReason('/api/v1/seats/:cli/login-callback', '/api/v1/seats/codex/login-callback')).toMatch(/human operator's only/);
    expect(humanOnlyReason(undefined, '/api/v1/seats/codex/login-callback')).toMatch(/human operator's only/);
    expect(humanOnlyReason('/api/v1/seats/:cli/container-login', '/api/v1/seats/codex/container-login')).toBeNull();
  });

  // codex r2: through the real auth hook, an agent, plugin or system bearer is refused before anything is sent; a person
  // reaches the replay.
  it('answers 403 human_only to a non-human bearer through the auth hook, and replays for a person', async () => {
    const { app } = build(true);
    const as = (who: string) => ({ authorization: `Bearer ${who}` });
    expect((await app.inject({ method: 'POST', url: '/api/v1/seats/codex/container-login', headers: as('human') })).statusCode).toBe(201);
    for (const who of ['agent', 'plugin', 'system']) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/seats/codex/login-callback', headers: as(who), payload: { url: landed('localhost', 1455, '/auth/callback') } });
      expect([res.statusCode, res.json().code], who).toEqual([403, 'human_only']);
      expect(res.body).not.toContain(CODE);
    }
    expect(deliver).not.toHaveBeenCalled();
    deliver.mockResolvedValueOnce({ delivered: true, status: 200 });
    const ok = await app.inject({ method: 'POST', url: '/api/v1/seats/codex/login-callback', headers: as('human'), payload: { url: landed('localhost', 1455, '/auth/callback') } });
    expect([ok.statusCode, ok.json()]).toEqual([200, { delivered: true, status: 200 }]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('sits behind the daemon origin guard: a foreign page cannot paste into a sign-in', () => {
    const LOCAL = { mode: 'off' as const, allowedOrigins: null };
    const base = { method: 'POST', path: '/api/v1/seats/codex/login-callback', host: '127.0.0.1:7701', origin: undefined, secFetchSite: undefined, upgrade: undefined };
    expect(refuseRequest({ ...base, origin: 'https://evil.example' }, LOCAL)).not.toBeNull();
    expect(refuseRequest({ ...base, secFetchSite: 'cross-site' }, LOCAL)).not.toBeNull();
    expect(refuseRequest({ ...base, host: 'evil.example:7701', origin: 'http://evil.example:7701' }, LOCAL)).not.toBeNull();
    expect(refuseRequest({ ...base, origin: 'http://127.0.0.1:7701', secFetchSite: 'same-origin' }, LOCAL)).toBeNull();
  });
});
