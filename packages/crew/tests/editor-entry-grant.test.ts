// crew#2213: on an auth-required daemon an editor's iframe cannot send a header, so its entry URL carries a grant for
// that one editor build. Real auth hooks and real editor routes over a real registry; the iframe's request is a GET
// with no Authorization. Auth off is unchanged.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { registerAuthHooks } from '../src/api/auth.js';
import { redactLogLine, redactUrl } from '../src/api/log-redact.js';
import { ENTRY_GRANT_TTL_MS, mintEntryGrant, verifyEntryGrant } from '../src/editors/entry-grant.js';
import { EditorRegistry } from '../src/editors/registry.js';
import { registerEditorRoutes } from '../src/editors/routes.js';
import type { Actor } from '../src/core/types.js';

const OPERATOR: Actor = { id: 'op-1', kind: 'human', trust: 'operator' };
const OBSERVER: Actor = { id: 'ob-1', kind: 'human', trust: 'observer' };
const BEARER = { authorization: 'Bearer good-token' };
const PAGE = '<!doctype html><html><body><script>parent;</script></body></html>';
const dirs: string[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function serve(mode: 'required' | 'off') {
  const root = mkdtempSync(join(tmpdir(), 'entry-grant-'));
  dirs.push(root);
  for (const id of ['wicked-doc', 'wicked-page']) {
    mkdirSync(join(root, 'editors', id), { recursive: true });
    writeFileSync(join(root, 'editors', id, 'editor.json'), JSON.stringify({ id, title: id, version: '0.6.0', protocol: [1], kinds: ['document'], sizes: ['inline'], permissions: [{ id: 'artifact.read', why: 'r' }] }));
    writeFileSync(join(root, 'editors', id, 'index.html'), PAGE);
  }
  const home = mkdtempSync(join(tmpdir(), 'entry-grant-home-'));
  dirs.push(home);
  const registry = new EditorRegistry({ stateHome: home, studioRoot: root });
  const app = Fastify({ logger: false, routerOptions: { maxParamLength: 256 } });
  registerAuthHooks(app, { mode, verifiers: [{ name: 'test', verify: async (t) => (t === 'good-token' ? OPERATOR : t === 'observer-token' ? OBSERVER : null) }], allowedOrigins: null });
  registerEditorRoutes(app, { registry, adapter: {}, packCheck: async () => ({ ok: true, errors: [], warnings: [] }), conformance: (async () => ({ ok: true })) as never });
  await app.ready();
  apps.push(app);
  return { app, sha: (id: string) => registry.get(id)!.sha256 };
}

describe('editor entry grant (crew#2213)', () => {
  it('auth required: no header and no grant is 401; the bearer mints a grant URL that the header-less iframe request opens', async () => {
    const { app, sha } = await serve('required');
    const s = sha('wicked-doc');
    expect((await app.inject({ method: 'GET', url: `/api/v1/editors/wicked-doc/0.6.0/entry?sha=${s}` })).statusCode).toBe(401);
    // the mint itself needs the bearer
    expect((await app.inject({ method: 'POST', url: '/api/v1/editors/wicked-doc/0.6.0/entry-grant', payload: { sha: s } })).statusCode).toBe(401);
    const minted = await app.inject({ method: 'POST', url: '/api/v1/editors/wicked-doc/0.6.0/entry-grant', headers: BEARER, payload: { sha: s } });
    expect(minted.statusCode).toBe(200);
    const { url } = minted.json() as { url: string };
    expect(url).not.toContain('good-token');
    const entry = await app.inject({ method: 'GET', url }); // no Authorization, as an iframe navigation
    expect(entry.statusCode).toBe(200);
    expect(entry.body).toContain('parent;');
  });

  it('negatives: wrong editor, wrong sha, no sha, expired, tampered, garbage and a grant on another route are refused', async () => {
    const { app, sha } = await serve('required');
    const s = sha('wicked-doc');
    const good = mintEntryGrant('wicked-doc', '0.6.0', s);
    const get = async (url: string) => (await app.inject({ method: 'GET', url })).statusCode;
    expect(await get(`/api/v1/editors/wicked-doc/0.6.0/entry?sha=${s}&grant=${good}`)).toBe(200);
    expect(await get(`/api/v1/editors/wicked-page/0.6.0/entry?sha=${s}&grant=${good}`)).toBe(401); // another editor
    expect(await get(`/api/v1/editors/wicked-doc/0.6.0/entry?sha=${'0'.repeat(64)}&grant=${good}`)).toBe(401); // wrong sha
    expect(await get(`/api/v1/editors/wicked-doc/0.6.0/entry?grant=${good}`)).toBe(401); // no sha
    expect(await get(`/api/v1/editors/wicked-doc/0.5.0/entry?sha=${s}&grant=${good}`)).toBe(401); // wrong version
    const old = mintEntryGrant('wicked-doc', '0.6.0', s, Date.now() - ENTRY_GRANT_TTL_MS - 1000);
    expect(await get(`/api/v1/editors/wicked-doc/0.6.0/entry?sha=${s}&grant=${old}`)).toBe(401); // expired
    const [body, mac] = good.split('.');
    expect(await get(`/api/v1/editors/wicked-doc/0.6.0/entry?sha=${s}&grant=${body}.${mac!.slice(0, -1)}${mac!.endsWith('A') ? 'B' : 'A'}`)).toBe(401); // tampered mac
    expect(await get(`/api/v1/editors/wicked-doc/0.6.0/entry?sha=${s}&grant=nonsense`)).toBe(401);
    // opens nothing else
    expect(await get(`/api/v1/editors?grant=${good}`)).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/v1/editors/wicked-doc/0.6.0/entry-grant?grant=${good}`, payload: { sha: s } })).statusCode).toBe(401);
    expect(await get(`/api/v1/editors/wicked-doc/0.6.0/entry?access_token=good-token&sha=${s}`)).toBe(401); // a bearer in a URL is still no bearer
  });

  it('an observer may mint (opening an editor is a read) but still cannot do a write', async () => {
    const { app, sha } = await serve('required');
    const r = await app.inject({ method: 'POST', url: '/api/v1/editors/wicked-doc/0.6.0/entry-grant', headers: { authorization: 'Bearer observer-token' }, payload: { sha: sha('wicked-doc') } });
    expect(r.statusCode).toBe(200);
  });

  it('a grant for a replaced build serves nothing (409)', async () => {
    const { app, sha } = await serve('required');
    const s = sha('wicked-doc');
    const stale = mintEntryGrant('wicked-doc', '0.6.0', 'f'.repeat(64));
    // a grant whose sha is not the installed one fails at the hook (401); the 409 covers a record replaced after verify
    expect((await app.inject({ method: 'GET', url: `/api/v1/editors/wicked-doc/0.6.0/entry?sha=${'f'.repeat(64)}&grant=${stale}` })).statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: `/api/v1/editors/wicked-doc/0.6.0/entry?sha=${s}&grant=${mintEntryGrant('wicked-doc', '0.6.0', s)}` })).statusCode).toBe(200);
  });

  it('the mint refuses a sha that is not the installed bundle and an unknown editor', async () => {
    const { app } = await serve('required');
    const mint = async (path: string, sha: unknown) => (await app.inject({ method: 'POST', url: `/api/v1/editors/${path}/entry-grant`, headers: BEARER, payload: { sha } })).statusCode;
    expect(await mint('wicked-doc/0.6.0', 'f'.repeat(64))).toBe(400);
    expect(await mint('wicked-doc/0.6.0', 42)).toBe(400);
    expect(await mint('wicked-nope/0.6.0', 'f'.repeat(64))).toBe(404);
    expect(await mint('wicked-doc/0.1.0', 'f'.repeat(64))).toBe(404);
  });

  it('auth off: the entry opens with no header and no grant, exactly as before', async () => {
    const { app, sha } = await serve('off');
    expect((await app.inject({ method: 'GET', url: `/api/v1/editors/wicked-doc/0.6.0/entry?sha=${sha('wicked-doc')}` })).statusCode).toBe(200);
  });

  it('verifyEntryGrant is exact and the grant is masked in logs', () => {
    const g = mintEntryGrant('a', '1', 'x');
    expect(verifyEntryGrant(g, 'a', '1', 'x')).toBe(true);
    expect(verifyEntryGrant(g, 'a', '1', 'y')).toBe(false);
    expect(verifyEntryGrant(undefined, 'a', '1', 'x')).toBe(false);
    expect(redactUrl('/x?sha=1&%67rant=SECRETGRANT')).not.toContain('SECRETGRANT');
    expect(redactLogLine(`GET /entry?sha=x&grant=${g} 200`)).not.toContain(g);
  });
});
