// crew#2216: on an auth-required daemon the studio's document-version iframe cannot send an Authorization header, so its
// URL carries a one-minute grant for that one path (same family as the editor entry grant, crew#2213). Real auth hooks
// and the real interactive proxy over a stub bridge; the frame's request is a GET with no header. Auth off is unchanged.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttpServer, type Server } from 'node:http';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerAuthHooks } from '../src/api/auth.js';
import { redactLogLine } from '../src/api/log-redact.js';
import type { Actor } from '../src/core/types.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { InteractiveBridgePool, LiveBridge } from '../src/interactive/bridge-pool.js';
import { FRAME_GRANT_TTL_MS, mintFrameGrant, verifyFrameGrant, withoutGrant } from '../src/interactive/frame-grant.js';
import { registerInteractiveProxy } from '../src/interactive/proxy-routes.js';
import type { ProjectSettingsStore } from '../src/projects/settings.js';

const OPERATOR: Actor = { id: 'op-1', kind: 'human', trust: 'operator' };
const OBSERVER: Actor = { id: 'ob-1', kind: 'human', trust: 'observer' };
const BEARER = { authorization: 'Bearer good-token' };
const P = '/api/v1/projects/default/interactive';

let dir: string;
let upstream: Server;
let upstreamPort = 0;
let seen: string[] = [];
const apps: FastifyInstance[] = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'crew-frame-grant-'));
  seen = [];
  upstream = createHttpServer((req, res) => { seen.push(req.url ?? ''); res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>doc</p>'); });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = (upstream.address() as { port: number }).port;
});
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  await new Promise<void>((r) => upstream.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

async function serve(mode: 'required' | 'off'): Promise<FastifyInstance> {
  const pool = { ensure: async (): Promise<LiveBridge> => ({ host: '127.0.0.1', port: upstreamPort, pid: 0 }) } as unknown as InteractiveBridgePool;
  const settings = { get: () => ({}) } as unknown as ProjectSettingsStore;
  const app = Fastify({ logger: false });
  registerAuthHooks(app, { mode, verifiers: [{ name: 'test', verify: async (t) => (t === 'good-token' ? OPERATOR : t === 'observer-token' ? OBSERVER : null) }], allowedOrigins: null });
  registerInteractiveProxy(app, {} as unknown as CoreAdapter, { pool, settings, stateHome: dir });
  await app.ready();
  apps.push(app);
  return app;
}
const mint = (app: FastifyInstance, doc: string, version: string, headers: Record<string, string> = BEARER) =>
  app.inject({ method: 'POST', url: `${P.replace('interactive', 'interactive-frames')}/${doc}/${version}/grant`, headers });

describe('document frame grant (crew#2216)', () => {
  it('auth required: header-less is 401; the bearer mints a URL the header-less frame request opens, and the bridge never sees the grant', async () => {
    const app = await serve('required');
    expect((await app.inject({ method: 'GET', url: `${P}/d/memo/doc/2` })).statusCode).toBe(401);
    expect((await mint(app, 'memo', '2', {})).statusCode).toBe(401); // minting needs the bearer
    const m = await mint(app, 'memo', '2');
    expect(m.statusCode).toBe(200);
    const { url, expires_in } = m.json() as { url: string; expires_in: number };
    expect(expires_in).toBe(FRAME_GRANT_TTL_MS / 1000);
    expect(url).not.toContain('good-token');
    expect(url.startsWith(`${P}/d/memo/doc/2?grant=`)).toBe(true);
    const frame = await app.inject({ method: 'GET', url }); // no Authorization, as an iframe navigation
    expect(frame.statusCode).toBe(200);
    expect(frame.body).toBe('<p>doc</p>');
    expect(seen).toEqual(['/d/memo/doc/2']);
  });

  it('negatives: another version, document or project; expired; tampered; garbage; another route; HEAD; a bearer in the URL; no grant', async () => {
    const app = await serve('required');
    const g = mintFrameGrant(`${P}/d/memo/doc/2`);
    const get = async (url: string, method: 'GET' | 'HEAD' | 'POST' = 'GET') => (await app.inject({ method, url })).statusCode;
    expect(await get(`${P}/d/memo/doc/2?grant=${g}`)).toBe(200);
    expect(await get(`${P}/d/memo/doc/3?grant=${g}`)).toBe(401); // another version
    expect(await get(`${P}/d/other/doc/2?grant=${g}`)).toBe(401); // another document
    expect(await get(`/api/v1/projects/p2/interactive/d/memo/doc/2?grant=${g}`)).toBe(401); // another project
    expect(await get(`${P}/d/memo/api/export?grant=${g}`)).toBe(401); // another route of the same document
    expect(await get(`${P}/d/memo/api/export/file/memo_v2.pdf?grant=${g}`)).toBe(401); // an export file
    expect(await get(`${P}/d/memo/doc/2/extra?grant=${g}`)).toBe(401);
    expect(await get(`${P}/d/memo/doc/2?grant=${g}`, 'HEAD')).toBe(401); // only a GET
    expect(await get(`${P}/d/memo/doc/2?grant=${g}`, 'POST')).toBe(401);
    expect(await get(`/api/v1/runs?grant=${g}`)).toBe(401); // opens nothing else
    expect(await get(`/api/v1/editors/wicked-doc/0.6.0/entry?sha=x&grant=${g}`)).toBe(401);
    const old = mintFrameGrant(`${P}/d/memo/doc/2`, Date.now() - FRAME_GRANT_TTL_MS - 1000);
    expect(await get(`${P}/d/memo/doc/2?grant=${old}`)).toBe(401); // expired
    const [exp, mac] = g.split('.');
    expect(await get(`${P}/d/memo/doc/2?grant=${Number(exp) + 60000}.${mac}`)).toBe(401); // lifetime stretched
    expect(await get(`${P}/d/memo/doc/2?grant=${exp}.${mac!.slice(0, -1)}${mac!.endsWith('A') ? 'B' : 'A'}`)).toBe(401); // tampered
    expect(await get(`${P}/d/memo/doc/2?grant=nonsense`)).toBe(401);
    expect(await get(`${P}/d/memo/doc/2?access_token=good-token`)).toBe(401); // a bearer in a URL is still no bearer
    expect(await get(`${P}/d/memo/doc/2`)).toBe(401);
    expect(seen).toEqual(['/d/memo/doc/2']); // only the one good request reached the bridge
  });

  it('a grant minted for the entry route or by another process key opens nothing here; an entry grant is not a frame grant', async () => {
    const app = await serve('required');
    const { mintEntryGrant } = await import('../src/editors/entry-grant.js');
    expect((await app.inject({ method: 'GET', url: `${P}/d/memo/doc/2?grant=${mintEntryGrant('memo', '2', 'x')}` })).statusCode).toBe(401);
  });

  it('an observer may mint (opening a document is a read); the mint refuses a bad name or version', async () => {
    const app = await serve('required');
    expect((await mint(app, 'memo', '2', { authorization: 'Bearer observer-token' })).statusCode).toBe(200);
    expect((await mint(app, 'Memo', '2')).statusCode).toBe(404);
    expect((await mint(app, 'memo', '0')).statusCode).toBe(404);
    expect((await mint(app, 'memo', '2x')).statusCode).toBe(404);
    expect((await mint(app, '..', '2')).statusCode).toBe(404);
  });

  it('auth off: the frame opens with no header and no grant, exactly as before; a stray grant parameter is not sent on', async () => {
    const app = await serve('off');
    expect((await app.inject({ method: 'GET', url: `${P}/d/memo/doc/2` })).statusCode).toBe(200);
    expect(seen).toEqual(['/d/memo/doc/2']);
    expect((await app.inject({ method: 'GET', url: `${P}/d/memo/doc/2?grant=stray&x=1` })).statusCode).toBe(200);
    expect(seen[1]).toBe('/d/memo/doc/2?x=1'); // a stray grant is not sent on, whoever asks
  });

  it('the bridge never sees a grant: not an encoded name, not on a request that also carries a bearer', async () => {
    const app = await serve('required');
    const g = mintFrameGrant(`${P}/d/memo/doc/2`);
    expect((await app.inject({ method: 'GET', url: `${P}/d/memo/doc/2?%67rant=${g}` })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `${P}/d/memo/doc/2?grant=${g}`, headers: BEARER })).statusCode).toBe(200);
    expect(seen).toEqual(['/d/memo/doc/2', '/d/memo/doc/2']);
    expect(withoutGrant('/d/a/doc/1?%47RANT=abc&y=%20')).toBe('/d/a/doc/1?y=%20');
  });

  it('a grant made by another process (its own key) opens nothing here', async () => {
    const app = await serve('required');
    vi.resetModules();
    const other = await import('../src/interactive/frame-grant.js'); // a second instance: its own random key
    const foreign = other.mintFrameGrant(`${P}/d/memo/doc/2`);
    expect(other.verifyFrameGrant(foreign, `${P}/d/memo/doc/2`)).toBe(true);
    expect((await app.inject({ method: 'GET', url: `${P}/d/memo/doc/2?grant=${foreign}` })).statusCode).toBe(401);
  });

  it('verify is exact, the grant is masked in logs, withoutGrant keeps other parameters', () => {
    const path = `${P}/d/memo/doc/2`;
    const g = mintFrameGrant(path);
    expect(verifyFrameGrant(g, path)).toBe(true);
    expect(verifyFrameGrant(g, `${P}/d/memo/doc/3`)).toBe(false);
    expect(verifyFrameGrant(undefined, path)).toBe(false);
    expect(() => mintFrameGrant(`${P}/d/memo/api/export`)).toThrow();
    expect(redactLogLine(`GET ${path}?grant=${g} 200`)).not.toContain(g);
    expect(withoutGrant('/d/a/doc/1?grant=abc')).toBe('/d/a/doc/1');
    expect(withoutGrant('/d/a/doc/1?x=1&grant=abc&y=2')).toBe('/d/a/doc/1?x=1&y=2');
    expect(withoutGrant('/d/a/doc/1')).toBe('/d/a/doc/1');
  });
});
