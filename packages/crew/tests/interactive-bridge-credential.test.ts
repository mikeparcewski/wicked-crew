// crew#2206: on an auth-required daemon the interactive bridge (it sends no Authorization) must still be able to read
// its project and attach a document, through the per-spawn credential in the path of its WICKED_CREW_API, and through
// nothing wider. Local single-person (auth off): the bridge gets the bare origin, as before.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerAuthHooks } from '../src/api/auth.js';
import { redactLogLine } from '../src/api/log-redact.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { Actor } from '../src/core/types.js';
import type { Project } from '../src/core/types.js';
import { BridgeCredentials, bridgeRewriteUrl, judgeBridgeCall, scrubBridgeKey, scrubRecentBreadcrumbs, sweepStaleKeys } from '../src/interactive/bridge-credential.js';
import { InteractiveBridgePool, LOCK_NAME, boundOrigin } from '../src/interactive/bridge-pool.js';
import { isNonCanonicalWrite } from '../src/interactive/proxy-routes.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import { registerProjectRoutes } from '../src/projects/routes.js';
import { ProjectSettingsStore } from '../src/projects/settings.js';
import { removeScratch } from './setup/scratch.js';

const USER: Actor = { id: 'alice', kind: 'human', trust: 'operator' };
const audited: Array<{ user: Actor; detail: Record<string, unknown> }> = [];
const SECRET = 'the-operators-bearer';
const rootOf: Record<string, string> = {};

let work: string;
let app: FastifyInstance;
let origin: string;
let alive = true; // the pool's answer for "is that bridge process still running"
const attached: Array<{ id: string; kind: string; ref: string }> = [];

async function daemon(mode: 'required' | 'off', credentials?: BridgeCredentials): Promise<void> {
  const adapter = {
    projectGet: vi.fn(async (id: string) => ({ id, name: id, status: 'active' }) as unknown as Project),
    projectMemberAttach: vi.fn(async (id: string, kind: string, ref: string) => {
      attached.push({ id, kind, ref });
      return { member: { id: `${id}:${kind}:${ref}`, project_id: id, member_kind: kind, member_ref: ref }, created: true };
    }),
    projectMembers: vi.fn(async () => []),
    projectList: vi.fn(async () => []),
    sessions: vi.fn(async () => []),
  } as unknown as CoreAdapter;
  // As server.ts builds it: the rewrite only exists when the daemon requires auth.
  app = Fastify({ logger: false, rewriteUrl: (req) => (credentials === undefined ? (req.url ?? '/') : bridgeRewriteUrl(req)) });
  registerAuthHooks(
    app,
    { mode, verifiers: [{ name: 'test', verify: async (t) => (t === SECRET ? { id: 'op', kind: 'human', trust: 'admin' } : null) }], allowedOrigins: null },
    undefined,
    credentials === undefined ? undefined : { credentials, audit: (user, detail) => audited.push({ user, detail }), isLive: () => alive, rootFor: async (p) => rootOf[p] ?? null },
  );
  registerProjectRoutes(app, adapter, { bus: null, index: new MembershipIndex(), log: () => {}, settings: new ProjectSettingsStore(join(work, 'settings.json')) });
  app.get('/api/v1/runs', async () => ({ runs: ['leak'] }));
  app.get('/api/v1/appearance/video-palette', async (req) => ({ trust: req.actor.trust }));
  app.post('/api/v1/appearance/video-palette', async () => ({ changed: true }));
  await app.listen({ host: '127.0.0.1', port: 0 });
  origin = boundOrigin(app.server.address() as AddressInfo) as string;
}

/** What `wicked-interactive` does (`service/project.js`): `${base.replace(/\/$/, '')}${path}`, no headers. */
const bridgeCall = (base: string, path: string, init: RequestInit = {}): Promise<Response> => fetch(`${base.replace(/\/$/, '')}${path}`, init);

const servers: Server[] = [];

/** A stand-in for the live bridge a spawn produces: answers `/api/health` and writes the lockfile (with the echo). */
async function fakeBridge(root: string, spawnToken: string | undefined): Promise<void> {
  const server = createHttpServer((req, res) => {
    if (req.url === '/api/health') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, root, pid: process.pid }));
    else res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  writeFileSync(join(root, LOCK_NAME), JSON.stringify({ port, host: '127.0.0.1', pid: process.pid, startedAt: new Date().toISOString(), ...(spawnToken !== undefined ? { spawnToken } : {}) }));
}

/** Start a bridge through the pool (a stub spawn that comes up) and return the env it was handed. */
async function spawnEnv(root: string, credentials?: BridgeCredentials): Promise<NodeJS.ProcessEnv> {
  let seen: NodeJS.ProcessEnv = {};
  rmSync(join(root, LOCK_NAME), { force: true });
  const pool = new InteractiveBridgePool({
    studioOrigin: () => origin,
    ...(credentials !== undefined ? { credentials } : {}),
    spawn: (_r, env) => {
      seen = env;
      void fakeBridge(root, env['WICKED_BRIDGE_SPAWN_TOKEN']);
      return { pid: process.pid, on: () => undefined, unref: () => undefined, kill: () => true } as unknown as ChildProcess;
    },
    startTimeoutMs: 3_000,
    healthTimeoutMs: 500,
  });
  await pool.ensure(root);
  return seen;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'crew-2206-'));
  rootOf['proj_a'] = join(work, 'docs-a');
  rootOf['proj_b'] = join(work, 'docs-b');
  for (const r of Object.values(rootOf)) mkdirSync(r, { recursive: true });
  attached.length = 0;
  audited.length = 0;
  alive = true;
});
afterEach(async () => {
  await app.close();
  for (const sv of servers.splice(0)) sv.close();
  removeScratch(work);
});

describe('the video palette on a signed-in bridge', () => {
  const palette = '/api/v1/appearance/video-palette';
  const cut = '/d/demo-1/api/demo/cut';
  const setup = async (credentials = new BridgeCredentials()) => {
    await daemon('required', credentials);
    const root = rootOf['proj_a']!;
    const key = credentials.mint(root);
    const base = origin + '/_bridge/' + key;
    const pool = new InteractiveBridgePool({ credentials });
    const open = (method = 'GET', target = cut, user = USER) => pool.openVideoPalette(root, 'proj_a', user, method, target);
    return { credentials, root, key, base, open };
  };

  it('delegates one observer read to the live project during a cut and audits the grant owner', async () => {
    const { credentials, base, key, open } = await setup();
    expect((await bridgeCall(origin, palette)).status).toBe(401);
    expect((await bridgeCall(base, palette)).status).toBe(403);
    const done = open('GET', cut + '?version=2');
    expect((await bridgeCall(base, '/api/v1/runs')).status).toBe(403);
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(403);
    expect((await bridgeCall(base, '/api/v1/projects/proj_a/members', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'interactive.doc', ref: 'demo-1' }),
    })).status).toBe(403);
    expect((await bridgeCall(base, palette, { method: 'POST' })).status).toBe(403);
    expect((await bridgeCall(base, palette, { method: 'HEAD' })).status).toBe(403);
    const read = await bridgeCall(base, palette);
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ trust: 'observer' });
    expect((await bridgeCall(base, palette)).status).toBe(403);
    done?.();
    expect(audited).toEqual([{ user: USER, detail: {
      via: 'bridge', bridge: 'interactive-bridge', spawn: credentials.spawnIdOf(key), call: 'GET ' + palette, projectId: 'proj_a',
    } }]);
    expect(JSON.stringify(audited)).not.toContain(key);
  });

  it('separates video reads from document creation, other projects and non-loopback requests', async () => {
    const { credentials, base, key, open } = await setup();
    const endCreate = credentials.beginCreate('proj_a', USER);
    expect((await bridgeCall(base, palette)).status).toBe(403);
    const endVideo = open();
    const other = origin + '/_bridge/' + credentials.mint(rootOf['proj_b']!);
    expect((await bridgeCall(other, palette)).status).toBe(403);
    expect((await judgeBridgeCall({ credentials, isLive: () => true, rootFor: async (id) => rootOf[id] ?? null },
      { key, route: palette, method: 'GET', peer: '192.0.2.1', projectId: '' })).ok).toBe(false);
    expect((await bridgeCall(base, palette)).status).toBe(200);
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(200);
    endVideo?.();
    endCreate?.();
  });

  it('rechecks the project root and closes grants on completion, expiry, crash and key replacement', async () => {
    let clock = 0;
    const { credentials, root, base, open } = await setup(new BridgeCredentials(() => clock, 50));
    const finish = open('PUT', '/d/demo-1/api/demo/style');
    finish?.();
    expect((await bridgeCall(base, palette)).status).toBe(403);
    const stale = open();
    clock = 50;
    expect((await bridgeCall(base, palette)).status).toBe(403);
    stale?.();
    const changed = open();
    rootOf['proj_a'] = rootOf['proj_b']!;
    expect((await bridgeCall(base, palette)).status).toBe(403);
    changed?.();
    rootOf['proj_a'] = root;
    open();
    const replacement = origin + '/_bridge/' + credentials.mint(root);
    expect((await bridgeCall(base, palette)).status).toBe(401);
    expect((await bridgeCall(replacement, palette)).status).toBe(403);
    open();
    alive = false;
    expect((await bridgeCall(replacement, palette)).status).toBe(401);
    expect(audited).toHaveLength(0);
  });

  it('cannot use a later request if the originating one finishes while resolving the project', async () => {
    const { credentials, root, key, open, base } = await setup();
    const close = open();
    const call = { key, route: palette, method: 'GET', peer: '127.0.0.1', projectId: '' };
    const bad = await judgeBridgeCall({ credentials, isLive: () => true, rootFor: async () => { throw new Error('Unavailable'); } }, call);
    expect(bad.ok).toBe(false);
    const stale = await judgeBridgeCall({ credentials, isLive: () => true, rootFor: async () => {
      close?.();
      open();
      return root;
    } }, call);
    expect(stale.ok).toBe(false);
    expect((await bridgeCall(base, palette)).status).toBe(200);
    expect((await bridgeCall(base, palette)).status).toBe(403);
  });

  it('admits only the canonical cut and render routes with the correct method', async () => {
    const { open, base } = await setup();
    for (const [method, tail] of [['GET', 'cut'], ['PUT', 'style'], ['POST', 'takes'], ['POST', 'recut'], ['POST', 'restore'], ['POST', 'import']] as const) {
      const done = open(method, '/d/demo-1/api/demo/' + tail);
      expect((await bridgeCall(base, palette)).status).toBe(200);
      done?.();
    }
    for (const [method, target] of [['PUT', cut], ['POST', '/api/docs'], ['GET', '/d/../api/demo/cut'], ['GET', '/d/demo/api/demo/cut/'],
      ['GET', '/d/demo/api/demo/recording/take.mp4'], ['GET', '/d/demo/api/demo/%63ut'], ['PUT', '/d/demo/api/demo/import/chapter']] as const) {
      expect(open(method, target)).toBeUndefined();
      expect((await bridgeCall(base, palette)).status).toBe(403);
    }
  });

  it('does not attribute a callback to the wrong person during overlapping work', async () => {
    const { base, open } = await setup();
    const first = open();
    const second = open('GET', cut, { ...USER, id: 'bob' });
    expect((await bridgeCall(base, palette)).status).toBe(403);
    first?.();
    expect((await bridgeCall(base, palette)).status).toBe(200);
    second?.();
    expect(audited.map((x) => x.user.id)).toEqual(['bob']);
    const a = open();
    const b = open();
    const attempts = await Promise.all([bridgeCall(base, palette), bridgeCall(base, palette), bridgeCall(base, palette)]);
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 200, 403]);
    a?.();
    b?.();
  });
});

describe('the bridge on an auth-required daemon (crew#2206)', () => {
  it('without the credential the bridge is refused, as the report showed (bare origin, no Authorization)', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    creds.beginCreate('proj_a', USER); // the one create that came through the authenticated front door
    const res = await bridgeCall(origin, '/api/v1/projects/proj_a');
    expect(res.status).toBe(401);
  });

  it('NEGATIVE: with no authenticated create in flight the key is refused (a local process dialling the bridge)', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(403);
    const end = creds.beginCreate('proj_a', USER);
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(200);
    end!();
    end!(); // idempotent
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(403);
  });

  it('NEGATIVE: inside one create the key buys only what a create makes: one attach, then nothing more', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    creds.beginCreate('proj_a', USER);
    const attach = (ref: string): Promise<Response> =>
      bridgeCall(base, '/api/v1/projects/proj_a/members', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'interactive.doc', ref }) });
    expect((await attach('mine')).status).toBe(201);
    expect((await attach('someone-elses')).status).toBe(403);
    expect(attached.map((a) => a.ref)).toEqual(['mine']);
  });

  it('NEGATIVE: an expired grant is refused', async () => {
    let t = 1_000_000;
    const creds = new BridgeCredentials(() => t, 60_000);
    await daemon('required', creds);
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    creds.beginCreate('proj_a', USER);
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(200);
    t += 60_001;
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(403);
  });

  it('audit names the user and the bridge acting for them as separate parties', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    creds.beginCreate('proj_a', USER);
    await bridgeCall(base, '/api/v1/projects/proj_a');
    expect(audited).toHaveLength(1);
    expect(audited[0]!.user).toEqual(USER); // actor = the user
    expect(audited[0]!.detail).toMatchObject({ via: 'bridge', bridge: 'interactive-bridge', projectId: 'proj_a' });
    expect(String(audited[0]!.detail['spawn'])).toMatch(/^[a-f0-9]{12}$/);
    expect(JSON.stringify(audited)).not.toContain(base.split('/_bridge/')[1]!);
  });

  it('creates a document: project read, then the interactive.doc attach, under the spawn credential', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    creds.beginCreate('proj_a', USER); // the one create that came through the authenticated front door
    const env = await spawnEnv(rootOf['proj_a']!, creds);
    const base = env['WICKED_CREW_API']!;
    expect(base.startsWith(`${origin}/_bridge/`)).toBe(true);

    const read = await bridgeCall(base, '/api/v1/projects/proj_a');
    expect(read.status).toBe(200);
    expect(((await read.json()) as { project: { status: string } }).project.status).toBe('active');
    const attach = await bridgeCall(base, '/api/v1/projects/proj_a/members', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'interactive.doc', ref: 'repro-doc', meta: {}, attachedBy: 'interactive' }),
    });
    expect(attach.status).toBe(201);
    expect(attached).toEqual([{ id: 'proj_a', kind: 'interactive.doc', ref: 'repro-doc' }]);
  });

  it('NEGATIVE: a wrong key, no key, another project, another route or another member kind is refused', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    creds.beginCreate('proj_a', USER); // the one create that came through the authenticated front door
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;

    expect((await bridgeCall(`${origin}/_bridge/${'0'.repeat(48)}`, '/api/v1/projects/proj_a')).status).toBe(401);
    expect((await bridgeCall(`${origin}/_bridge/nonsense`, '/api/v1/projects/proj_a')).status).toBe(401);
    expect((await bridgeCall(origin, '/api/v1/projects/proj_a')).status).toBe(401);
    // the key belongs to proj_a's docs root: proj_b is not its project
    expect((await bridgeCall(base, '/api/v1/projects/proj_b')).status).toBe(403);
    expect((await bridgeCall(base, '/api/v1/projects/nope')).status).toBe(403);
    // not a route the bridge uses
    expect((await bridgeCall(base, '/api/v1/runs')).status).toBe(403);
    expect((await bridgeCall(base, '/api/v1/projects/proj_a/members')).status).toBe(403);
    const repo = await bridgeCall(base, '/api/v1/projects/proj_a/members', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'crew.repo', ref: 'r1' }),
    });
    expect(repo.status).toBe(403);
    expect(attached).toEqual([]);
    // the daemon's own routes still need a bearer, and the bearer still works
    expect((await bridgeCall(origin, '/api/v1/runs')).status).toBe(401);
    expect((await bridgeCall(origin, '/api/v1/runs', { headers: { authorization: `Bearer ${SECRET}` } })).status).toBe(200);
  });

  it('expires with the spawn: a recycled bridge\'s old key is dead, and a replaced spawn gets a new one', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    creds.beginCreate('proj_a', USER); // the one create that came through the authenticated front door
    const first = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    expect((await bridgeCall(first, '/api/v1/projects/proj_a')).status).toBe(200);
    const second = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    expect(second).not.toBe(first);
    expect((await bridgeCall(first, '/api/v1/projects/proj_a')).status).toBe(401);
    expect((await bridgeCall(second, '/api/v1/projects/proj_a')).status).toBe(200);
    creds.revoke(rootOf['proj_a']!);
    expect((await bridgeCall(second, '/api/v1/projects/proj_a')).status).toBe(401);
  });

  it('a crashed bridge\'s key is refused at once, without waiting for the pool to notice', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    creds.beginCreate('proj_a', USER); // the one create that came through the authenticated front door
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(200);
    alive = false;
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(401);
    alive = true;
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(401); // and it stays dead
  });

  it('the key is in no file and in no printed text', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    creds.beginCreate('proj_a', USER); // the one create that came through the authenticated front door
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    const key = base.split('/_bridge/')[1]!;
    for (const f of readdirSync(rootOf['proj_a']!)) expect(readFileSync(join(rootOf['proj_a']!, f), 'utf8')).not.toContain(key);
    const side = JSON.parse(readFileSync(join(rootOf['proj_a']!, '.wi-serve.crew.json'), 'utf8')) as { env: Record<string, string> };
    expect(side.env['WICKED_CREW_API']).toBe(origin); // the origin only; the sidecar names the credential by a short hash
    expect(side.env['credId']).toBe(creds.idFor(rootOf['proj_a']!));
    const quoted = `project proj_x not found on the crew daemon at ${base}`;
    expect(scrubBridgeKey(quoted)).not.toContain(key);
    expect(redactLogLine(`{"url":"/_bridge/${key}/api/v1/projects/p"}`)).not.toContain(key);
  });
});

describe('one create per project, and a key left on disk never lasts (crew#2206 round 2)', () => {
  it('exactly one grant is live per project: a second create is refused until the first ends', () => {
    let t = 1_000;
    const creds = new BridgeCredentials(() => t, 60_000);
    const end = creds.beginCreate('proj_a', USER);
    expect(end).not.toBeNull();
    expect(creds.beginCreate('proj_a', { ...USER, id: 'bob' })).toBeNull(); // not a second party's grant
    expect(creds.beginCreate('proj_b', { ...USER, id: 'bob' })).not.toBeNull(); // another project is independent
    expect(creds.spend('proj_a', 'reads')).toEqual(USER); // attribution stays single-party
    end!();
    expect(creds.spend('proj_a', 'reads')).toBeNull(); // the key opens nothing once the create ends
    expect(creds.beginCreate('proj_a', { ...USER, id: 'bob' })).not.toBeNull();
    t += 61_000; // a stuck create's grant expires and is replaceable
    expect(creds.beginCreate('proj_a', USER)).not.toBeNull();
  });

  it('adversarial paths and methods under a valid key never reach anything else', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    const key = base.split('/_bridge/')[1]!;
    creds.beginCreate('proj_a', USER);
    const refused = [401, 403, 404];
    const paths = [
      '/api/v1/projects%2Fproj_a',
      '/api/v1/projects/proj_a%2Fmembers',
      '/api/v1/projects/proj_a%2F..%2F..%2Fruns',
      '//api/v1/projects/proj_a',
      '/api/v1//projects/proj_a',
      '/api/v1/projects/proj_a/extra',
      '/api/v1/projects/proj_a/members/extra',
      '/api/v1/projects/../runs',
      '/%2e%2e/api/v1/runs',
      '/api/v1/runs',
    ];
    for (const p of paths) expect(refused, p).toContain((await bridgeCall(base, p)).status);
    for (const u of [`${origin}/_bridge/${key}`, `${origin}/_bridge/${key}/`, `${origin}/_bridge/${key}%2Fapi%2Fv1%2Fruns`, `${origin}/_bridge/${key}/../api/v1/runs`, `${origin}/_bridge//${key}/api/v1/projects/proj_a`, `${origin}/_bridge/`, `${origin}/_bridge`]) {
      const res = await fetch(u);
      expect(refused, u.replace(key, '<key>')).toContain(res.status);
      expect(await res.text()).not.toContain('"runs"');
    }
    for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
      for (const p of ['/api/v1/projects/proj_a', '/api/v1/projects/proj_a/members', '/api/v1/projects/proj_a/members/pm_1']) {
        expect(refused, `${method} ${p}`).toContain((await bridgeCall(base, p, { method })).status);
      }
    }
    expect(attached).toEqual([]);
    // and the allowed call still works afterwards: nothing above spent or broke the grant
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(200);
  });

  it('who the peer is comes from the socket, never from X-Forwarded-For', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    creds.beginCreate('proj_a', USER);
    // a loopback socket that CLAIMS to be elsewhere is still the loopback socket (the decision ignores the header)...
    expect((await bridgeCall(base, '/api/v1/projects/proj_a', { headers: { 'x-forwarded-for': '203.0.113.9' } })).status).toBe(200);
    // ...and a peer that is not loopback is refused whatever it sends.
    const gate = { credentials: creds, isLive: () => true, rootFor: async (p: string) => rootOf[p] ?? null };
    const key = base.split('/_bridge/')[1]!;
    for (const peer of ['203.0.113.9', '10.0.0.5', '::ffff:10.0.0.5', '']) {
      const v = await judgeBridgeCall(gate, { key, method: 'GET', route: '/api/v1/projects/x', projectId: 'proj_a', peer });
      expect(v.ok, peer).toBe(false);
    }
  });

  it('a key left in a project.json is swept: at bridge start, at boot, and a failed write is reported for retry', async () => {
    const creds = new BridgeCredentials(Date.now, 120_000, 50);
    await daemon('required', creds);
    const stale = JSON.stringify({ project_id: 'proj_a', crew_api: `http://127.0.0.1:1/_bridge/${'f'.repeat(48)}` });
    const doc = join(rootOf['proj_a']!, 'old-doc');
    mkdirSync(doc, { recursive: true });
    writeFileSync(join(doc, 'project.json'), stale);
    await spawnEnv(rootOf['proj_a']!, creds); // starting a bridge sweeps its root first
    expect(readFileSync(join(doc, 'project.json'), 'utf8')).not.toContain('_bridge');

    const defaultRoot = join(work, 'state-docs');
    const partition = join(defaultRoot, 'projects', 'proj_z', 'doc-z');
    mkdirSync(partition, { recursive: true });
    writeFileSync(join(partition, 'project.json'), stale);
    sweepStaleKeys(defaultRoot); // what the daemon does at boot
    expect(readFileSync(join(partition, 'project.json'), 'utf8')).not.toContain('_bridge');

    writeFileSync(join(partition, 'project.json'), 'null'); // a breadcrumb that is JSON null must not stop a sweep
    expect(() => sweepStaleKeys(defaultRoot)).not.toThrow();
    writeFileSync(join(partition, 'project.json'), stale);
    chmodSync(join(partition, 'project.json'), 0o444);
    expect(scrubRecentBreadcrumbs(join(defaultRoot, 'projects', 'proj_z'), 0)).toBe(1); // the write failed: still there, and said so
    chmodSync(join(partition, 'project.json'), 0o644);
    expect(scrubRecentBreadcrumbs(join(defaultRoot, 'projects', 'proj_z'), 0)).toBe(0); // the retry cleans it
    expect(readFileSync(join(partition, 'project.json'), 'utf8')).not.toContain('_bridge');
  });
});

describe('canonical spelling of a write (crew#2206 round 3)', () => {
  it('refuses every other spelling of the create route and of a path, and leaves real routes alone', () => {
    for (const t of ['/api/docs/', '/API/docs', '/Api/Docs/', '//api/docs', '/api//docs', '/%61pi/docs', '/api/%64ocs', '/api/docs%2f', '/api/%2e/docs', '/api/x/../docs', '/api/docs/?a=1', '/api/docs;x', '/d/x/%2e%2e/api/docs', '/api/docs/%5c', '/api/docs#x', '/api/docs?a=1#frag', '/api/docs#/x', '/api/docs\\', '/api/docs ', '/api/docs\t']) {
      expect(isNonCanonicalWrite('POST', t), t).toBe(true);
    }
    for (const t of ['/api/docs', '/api/docs?x=1', '/api/docs/my-doc/versions', '/api/events', '/api/events/', '/d/my-doc/api/export', '/api/export?v=1']) {
      expect(isNonCanonicalWrite('POST', t), t).toBe(false);
    }
    expect(isNonCanonicalWrite('GET', '/API/docs/')).toBe(false); // reads are untouched
    for (const m of ['PUT', 'PATCH', 'DELETE']) expect(isNonCanonicalWrite(m, '/api/docs/')).toBe(true);
  });
});

describe('a local single-person daemon (auth off) is unchanged', () => {
  it('the bridge gets the bare origin and needs nothing; the prefix is not a route', async () => {
    await daemon('off');
    const env = await spawnEnv(rootOf['proj_a']!);
    expect(env['WICKED_CREW_API']).toBe(origin);
    expect(Object.keys(env).filter((k) => k.toLowerCase().includes('cred'))).toEqual([]);
    expect((await bridgeCall(env['WICKED_CREW_API']!, '/api/v1/projects/proj_a')).status).toBe(200);
    expect((await bridgeCall(`${origin}/_bridge/${'a'.repeat(48)}`, '/api/v1/projects/proj_a')).status).toBe(404);
  });
});
