// crew#2206, end to end through the real daemon: POST /api/v1/projects/:id/interactive/api/docs at the front door,
// the pool starts a bridge (a stand-in that does what wicked-interactive's `service/project.js` does: read the
// project at WICKED_CREW_API, no Authorization, then attach), and the document is created. Auth required: it was a
// 502 (bridge read 401) before the per-spawn credential. Auth off: unchanged.

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { tokenHash } from '../src/api/auth.js';
import { createServer } from '../src/api/server.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import { LOCK_NAME } from '../src/interactive/bridge-pool.js';
import { removeScratch } from './setup/scratch.js';

const ADMIN = { id: 'op-1', kind: 'human', trust: 'admin' } as const;
const PROJECT = 'proj_2206';

let scratch: string;
let daemon: FastifyInstance;
let port: number;
let savedLogLevel: string | undefined;
const servers: Server[] = [];
let failAfterCrumb = false;
let docsRoot = '';
const bridgeSaw: string[] = [];
const spawnedEnvs: NodeJS.ProcessEnv[] = []; // the environment the pool handed each spawned bridge
let stopped = false; // the test ended: a stand-in bridge still mid-create stops calling the daemon
const received: string[] = []; // creates that reached the bridge, by delay header

/** The bridge, as wicked-interactive 0.17 does it: GET the project, then (if 200) attach, no headers. */
async function standInBridge(root: string, crewApi: string, spawnToken: string): Promise<void> {
  const server = createHttpServer((req, res) => {
    const json = (status: number, body: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/api/health') return json(200, { ok: true, root, pid: process.pid });
    // Express (wicked-interactive's router) matches case-insensitively, with or without a trailing slash, query ignored.
    const routed = (req.url ?? '').split(/[?#]/u)[0]!.toLowerCase().replace(/\/+$/u, '');
    if (req.method === 'POST' && routed === '/api/docs') {
      received.push(req.headers['x-test-delay'] as string);
      void (async () => {
        const base = crewApi.replace(/\/$/, '');
        if (req.headers['x-test-delay'] !== undefined) await new Promise((r) => setTimeout(r, Number(req.headers['x-test-delay'])));
    if (stopped) return;
    const read = await fetch(`${base}/api/v1/projects/${String(req.headers['x-test-project'] ?? PROJECT)}`);
        bridgeSaw.push(`read ${read.status}`);
        if (read.status !== 200) return json(502, { error: `crew daemon rejected the project read (${read.status}): ${((await read.json()) as { error?: string }).error}; was dialling ${base}` });
        const att = await fetch(`${base}/api/v1/projects/${PROJECT}/members`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'interactive.doc', ref: 'repro-doc', meta: {}, attachedBy: 'interactive' }),
        });
        bridgeSaw.push(`attach ${att.status}`);
        // what wicked-interactive's bindDocToProject writes next (service/project.js:121): the base it dialled
        mkdirSync(join(root, 'repro-doc'), { recursive: true });
        writeFileSync(join(root, 'repro-doc', 'project.json'), JSON.stringify({ project_id: PROJECT, crew_api: crewApi }));
        if (failAfterCrumb) return json(500, { error: 'the bridge failed after writing the breadcrumb' });
        return att.status === 200 || att.status === 201 ? json(200, { name: 'repro-doc' }) : json(502, { error: `refused ${att.status}` });
      })().catch(() => undefined); // a bridge still mid-create when the test ended must not fail the run
      return;
    }
    res.writeHead(404).end();
  });
  servers.push(server);
  docsRoot = root;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const p = (server.address() as AddressInfo).port;
  writeFileSync(join(root, LOCK_NAME), JSON.stringify({ port: p, host: '127.0.0.1', pid: process.pid, startedAt: new Date().toISOString(), spawnToken }));
}

async function start(mode: 'required' | 'off'): Promise<void> {
  const tokens = join(scratch, 'tokens.json');
  writeFileSync(tokens, JSON.stringify({ tokens: [{ sha256: tokenHash('admin-token'), actor: ADMIN }, { sha256: tokenHash('bob-token'), actor: { id: 'op-2', kind: 'human', trust: 'operator' } }] }));
  const adapter = {
    stub: true,
    projectsSupported: () => true,
    getSettings: async () => ({}),
    onLaunch: (): (() => void) => () => undefined,
    onEvent: () => () => {},
    projectGet: async (id: string) => ({ id, name: id, status: 'active' }),
    projectMemberAttach: async (id: string, kind: string, ref: string) => ({ member: { id: `${id}:${kind}:${ref}`, project_id: id, member_kind: kind, member_ref: ref }, created: true }),
    projectMembers: async () => [],
    listRepos: async () => [],
    sessions: async () => [],
  } as unknown as CoreAdapter;
  daemon = await createServer(adapter, {
    auth: { mode, tokensPath: tokens },
    auditPath: join(scratch, 'audit.log'),
    projectEvents: { disabled: true },
    interactiveWsRelay: { disabled: true },
    stallWatchdog: { enabled: false },
    studioRoot: join(scratch, 'no-studio'),
    interactiveBridge: {
      busDataDir: null,
      spawn: (root, env) => {
        spawnedEnvs.push(env);
        void standInBridge(root, env['WICKED_CREW_API'] ?? '', env['WICKED_BRIDGE_SPAWN_TOKEN'] ?? '');
        return { pid: process.pid, on: () => undefined, unref: () => undefined, kill: () => true } as unknown as ChildProcess;
      },
    },
  });
  await daemon.listen({ host: '127.0.0.1', port: 0 });
  port = (daemon.server.address() as AddressInfo).port;
}

const createDoc = (bearer: string | null, project = PROJECT, delayMs = 0): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}/api/v1/projects/${PROJECT}/interactive/api/docs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-project': project, 'x-test-delay': String(delayMs), ...(bearer !== null ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ name: 'repro-doc', title: 'repro', kind: 'doc' }),
  });

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'crew-2206-d-'));
  mkdirSync(join(scratch, 'state'), { recursive: true });
  savedLogLevel = process.env['LOG_LEVEL'];
  process.env['LOG_LEVEL'] = 'silent';
  bridgeSaw.length = 0;
  spawnedEnvs.length = 0;
  failAfterCrumb = false;
  stopped = false;
});
afterEach(async () => {
  stopped = true;
  // A client that dropped mid-create leaves the proxy's handler for that request pending on some hosts (Linux CI held
  // close() past the hook timeout); that is the existing proxy's close behaviour, not this test's subject, so do not wait on it.
  daemon.server.closeAllConnections();
  await Promise.race([daemon.close(), new Promise((r) => setTimeout(r, 5_000))]);
  for (const s of servers.splice(0)) s.close();
  if (savedLogLevel === undefined) delete process.env['LOG_LEVEL'];
  else process.env['LOG_LEVEL'] = savedLogLevel;
  removeScratch(scratch);
  rmSync(scratch, { recursive: true, force: true });
});

// A Postgres team daemon's environment, every spelling of its login (made-up test values).
const PG_ENV: Record<string, string> = {
  WICKED_STORE_URL: 'postgres://u:pw@db.example:5432/wicked', // ggignore: made-up test value
  WICKED_MEMORY_DB: 'postgres://u:pw@db.example:5432/mem', // ggignore: made-up test value
  WICKED_KNOWLEDGE_DB: 'postgres://u:pw@db.example:5432/know', // ggignore: made-up test value
  WICKED_XEDGE_DB: 'postgres://u:pw@db.example:5432/xedge', // ggignore: made-up test value
  WICKED_CREW_TOKENS: '/x/tokens.json',
  PGPASSWORD: 'pg-secret', PGUSER: 'u', PGHOST: 'db.example', DATABASE_URL: 'postgres://u:pw@db.example/x', // ggignore: made-up test value
  ANTHROPIC_API_KEY: 'sk-made-up', GITHUB_TOKEN: 'gh-made-up', WICKED_DAEMON_TOKEN: 'tok-made-up',
};

describe('the bridge env is an allowlist (crew#2213 follow-up)', () => {
  for (const mode of ['off', 'required'] as const) {
    it(`${mode}: with a Postgres team env on the daemon, no WICKED_*_DB / *_URL / PG* / *TOKEN* / key reaches the bridge, and it still starts and creates a document`, async () => {
      const saved = Object.fromEntries(Object.keys(PG_ENV).map((k) => [k, process.env[k]]));
      Object.assign(process.env, PG_ENV);
      try {
        await start(mode);
        const res = await createDoc(mode === 'required' ? 'admin-token' : null);
        expect(res.status).toBe(200);
        expect(spawnedEnvs).toHaveLength(1);
        const names = Object.keys(spawnedEnvs[0]!);
        const leaked = names.filter((k) => /(_DB$|_URL$|^PG|TOKEN|SECRET|PASSWORD|API_KEY|DATABASE)/i.test(k) && k !== 'WICKED_BRIDGE_SPAWN_TOKEN');
        expect(leaked).toEqual([]);
        for (const k of Object.keys(PG_ENV)) expect(spawnedEnvs[0]![k], k).toBeUndefined();
        expect(JSON.stringify(spawnedEnvs[0])).not.toContain('pw@db.example');
        expect(spawnedEnvs[0]!['PATH']).toBe(process.env['PATH']); // the plumbing it needs is still there
        expect(spawnedEnvs[0]!['WICKED_BRIDGE_SPAWN_TOKEN']).toBeTruthy();
        expect(spawnedEnvs[0]!['WICKED_CREW_API']).toContain('http://127.0.0.1:');
      } finally {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      }
    });
  }
});

type AuditRow = { action: string; actor: { id: string }; detail?: { via?: string } };
/** The audit log is appended behind the HTTP answer (AuditLog.record is fire-and-forget), so the file may not exist yet:
 *  poll with ENOENT tolerance until `ready` holds, up to 10 s, then return what is there for the assertions to judge. */
async function waitForAuditRows(ready: (rows: AuditRow[]) => boolean): Promise<AuditRow[]> {
  const read = (): AuditRow[] => {
    try {
      return readFileSync(join(scratch, 'audit.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AuditRow);
    } catch {
      return []; // not created yet, or a line still being appended
    }
  };
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !ready(read())) await new Promise((r) => setTimeout(r, 50));
  return read();
}

describe('creating a document on an auth-required daemon (crew#2206)', () => {
  it('works: the bridge reads the project and attaches under its spawn credential', async () => {
    await start('required');
    const res = await createDoc('admin-token');
    expect(await res.text()).toContain('repro-doc');
    expect(res.status).toBe(200);
    expect(bridgeSaw).toEqual(['read 200', 'attach 201']);
    // the audit trail records the signed-in user, with the bridge as the party acting for them
    const rows = await waitForAuditRows((r) => r.filter((x) => x.action === 'delegation.used').length >= 2); // the audit log writes behind
    const used = rows.filter((r) => r.action === 'delegation.used');
    expect(used).toHaveLength(2);
    expect(used.every((r) => r.actor.id === ADMIN.id && r.detail?.via === 'bridge')).toBe(true);
    // the document's breadcrumb must not keep the key the bridge wrote into it
    const crumb = JSON.parse(readFileSync(join(docsRoot, 'repro-doc', 'project.json'), 'utf8')) as { crew_api: string };
    expect(crumb.crew_api).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('a create that fails after the bridge wrote its breadcrumb still leaves no key on disk', async () => {
    await start('required');
    failAfterCrumb = true;
    const res = await createDoc('admin-token');
    expect(res.status).toBeGreaterThanOrEqual(500);
    const crumb = JSON.parse(readFileSync(join(docsRoot, 'repro-doc', 'project.json'), 'utf8')) as { crew_api: string };
    expect(crumb.crew_api).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('two creates at once in one project: the second is a clear 409, and the audit names only the first user', async () => {
    await start('required');
    const first = createDoc('admin-token', PROJECT, 700);
    await new Promise((r) => setTimeout(r, 250)); // the first is now in the bridge, holding the project's one grant
    const second = await createDoc('bob-token');
    expect(second.status).toBe(409);
    expect(((await second.json()) as { code: string }).code).toBe('create_in_progress');
    expect((await first).status).toBe(200);
    const rows = await waitForAuditRows((r) => r.some((x) => x.action === 'delegation.used')); // the audit log writes behind
    const who = rows.filter((r) => r.action === 'delegation.used').map((r) => r.actor.id);
    expect(who.length).toBeGreaterThan(0);
    expect(new Set(who)).toEqual(new Set([ADMIN.id]));
    expect((await createDoc('bob-token')).status).toBeLessThan(500); // once the first ended, the project takes another (here: the name is taken or made)
  });

  it('every other spelling of the create route, from a second user during the first user\'s grant, is refused and never reaches the bridge\'s create handler', async () => {
    await start('required');
    expect((await createDoc('admin-token')).status).toBe(200); // warm: the bridge is up
    received.length = 0;
    const first = createDoc('admin-token', PROJECT, 1200); // holds the project's one grant
    for (let i = 0; i < 100 && received.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(received).toHaveLength(1);
    // sent byte for byte (fetch would normalize %2e and ".." away before they left)
    const as = (bearer: string, tail: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> =>
      new Promise((resolve, reject) => {
        const body = JSON.stringify({ name: 'second-doc', title: 'x', kind: 'doc' });
        const r = httpRequest(
          { host: '127.0.0.1', port, method: 'POST', path: `/api/v1/projects/${PROJECT}/interactive${tail}`, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), authorization: `Bearer ${bearer}` }, timeout: 10_000 },
          (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
          },
        );
        r.on('error', reject);
        r.end(body);
      });
    // not the canonical spelling: refused outright (404), whatever the grant, and never forwarded
    for (const spelling of ['/api/docs/', '/API/docs', '/api/DOCS', '/Api/Docs/', '//api/docs', '/api//docs', '/%61pi/docs', '/api/%64ocs', '/api/docs%2f', '/api/%2e/docs', '/api/x/../docs', '/api/docs/?a=1', '/api/docs;x', '/api/docs#x', '/api/docs?a=1#frag', '/api/docs%23x']) {
      const res = await as('bob-token', spelling);
      expect(res.status, spelling).toBe(404);
    }
    // the canonical spelling, with a query: the same route, so the same one-create lock
    const query = await as('bob-token', '/api/docs?x=1');
    expect(query.status).toBe(409);
    expect(String(query.headers['retry-after'])).toMatch(/^\d+$/);
    expect(received).toHaveLength(1); // only the first user's create ever reached the create handler
    expect((await first).status).toBe(200);
  });

  it('a create the client drops while the bridge is still acting keeps its grant: the next user cannot inherit it', async () => {
    await start('required');
    expect((await createDoc('admin-token')).status).toBe(200); // warm: the bridge is up before the timed part
    received.length = 0;
    const ctl = new AbortController();
    const dropped = fetch(`http://127.0.0.1:${port}/api/v1/projects/${PROJECT}/interactive/api/docs`, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer admin-token', 'x-test-delay': '1500' },
      body: JSON.stringify({ name: 'repro-doc', title: 'repro', kind: 'doc' }),
    }).catch(() => null);
    for (let i = 0; i < 100 && received.length === 0; i++) await new Promise((r) => setTimeout(r, 50)); // the bridge has the create
    expect(received).toEqual(['1500']);
    ctl.abort(); // the browser goes away; the bridge is still mid-create
    await dropped;
    await new Promise((r) => setTimeout(r, 200));
    const next = await fetch(`http://127.0.0.1:${port}/api/v1/projects/${PROJECT}/interactive/api/docs`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer bob-token' },
      body: JSON.stringify({ name: 'repro-doc-2', title: 'repro', kind: 'doc' }),
    });
    expect(next.status).toBe(409); // the dropped create's grant is still its own
  }, 20_000);

  it('NEGATIVE: the front door still needs a bearer', async () => {
    await start('required');
    expect((await createDoc(null)).status).toBe(401);
    expect(bridgeSaw).toEqual([]); // nothing reached the bridge
  });

  it('NEGATIVE: a bridge asking about another project is refused, and the refusal it relays never carries its credential', async () => {
    await start('required');
    const res = await createDoc('admin-token', 'proj_other'); // the stand-in reads proj_other with PROJECT's bridge key
    const text = await res.text();
    expect(bridgeSaw).toEqual(['read 403']);
    expect(res.status).toBe(502);
    expect(text).not.toMatch(/_bridge\/[a-f0-9]{8}/);
  });

  it('a local single-person daemon (auth off) behaves as before: the bridge dials the bare origin', async () => {
    await start('off');
    const res = await createDoc(null);
    expect(res.status).toBe(200);
    expect(bridgeSaw).toEqual(['read 200', 'attach 201']);
  });
});
