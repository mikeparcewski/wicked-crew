// crew#2206: on an auth-required daemon the interactive bridge (it sends no Authorization) must still be able to read
// its project and attach a document, through the per-spawn credential in the path of its WICKED_CREW_API, and through
// nothing wider. Local single-person (auth off): the bridge gets the bare origin, as before.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
import { BridgeCredentials, bridgeRewriteUrl, scrubBridgeKey } from '../src/interactive/bridge-credential.js';
import { InteractiveBridgePool, LOCK_NAME, boundOrigin } from '../src/interactive/bridge-pool.js';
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

describe('the bridge on an auth-required daemon (crew#2206)', () => {
  it('without the credential the bridge is refused, as the report showed (bare origin, no Authorization)', async () => {
    const creds = new BridgeCredentials();
    await daemon('required', creds);
    for (let i = 0; i < 10; i++) creds.beginCreate('proj_a', USER); // creates that came through the authenticated front door
    const res = await bridgeCall(origin, '/api/v1/projects/proj_a');
    expect(res.status).toBe(401);
  });

  it('NEGATIVE: with no authenticated create in flight the key is refused (a local process dialling the bridge)', async () => {
    const creds = new BridgeCredentials();
    await daemon('required', creds);
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(403);
    const end = creds.beginCreate('proj_a', USER);
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(200);
    end();
    end(); // idempotent
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(403);
  });

  it('NEGATIVE: inside one create the key buys only what a create makes: one attach, then nothing more', async () => {
    const creds = new BridgeCredentials();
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
    const creds = new BridgeCredentials();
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
    const creds = new BridgeCredentials();
    await daemon('required', creds);
    for (let i = 0; i < 10; i++) creds.beginCreate('proj_a', USER); // creates that came through the authenticated front door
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
    const creds = new BridgeCredentials();
    await daemon('required', creds);
    for (let i = 0; i < 10; i++) creds.beginCreate('proj_a', USER); // creates that came through the authenticated front door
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
    const creds = new BridgeCredentials();
    await daemon('required', creds);
    for (let i = 0; i < 10; i++) creds.beginCreate('proj_a', USER); // creates that came through the authenticated front door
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
    const creds = new BridgeCredentials();
    await daemon('required', creds);
    for (let i = 0; i < 10; i++) creds.beginCreate('proj_a', USER); // creates that came through the authenticated front door
    const base = (await spawnEnv(rootOf['proj_a']!, creds))['WICKED_CREW_API']!;
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(200);
    alive = false;
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(401);
    alive = true;
    expect((await bridgeCall(base, '/api/v1/projects/proj_a')).status).toBe(401); // and it stays dead
  });

  it('the key is in no file and in no printed text', async () => {
    const creds = new BridgeCredentials();
    await daemon('required', creds);
    for (let i = 0; i < 10; i++) creds.beginCreate('proj_a', USER); // creates that came through the authenticated front door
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
