// A finished demo run's "Edit the cut" (POST /api/v1/runs/:id/demo/document) on an auth-required daemon.
// The document create it makes is a `POST /api/docs` that names a project, so the bridge calls back into the daemon
// (read the project, attach the document) with its per-spawn credential, which the daemon honours only while a create
// for that project is open (crew#2206/#2210). The route did not open one: 502 "no document create is in progress".
// Real daemon, real credential gate, a stand-in bridge that dials back exactly as wicked-interactive does.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { tokenHash } from '../src/api/auth.js';
import { demoRootDir } from '../src/api/recording.js';
import { createServer } from '../src/api/server.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { SessionView } from '../src/core/types.js';
import { LOCK_NAME } from '../src/interactive/bridge-pool.js';
import { neverReachedBridge } from '../src/interactive/bridge-credential.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { removeScratch } from './setup/scratch.js';

const ADMIN = { id: 'op-1', kind: 'human', trust: 'admin' } as const;
const PROJECT = 'proj_demo';
const RUN = 'run-0f3a9c2e-77aa-4c1b-9d2e-000000000001';

let scratch: string;
let daemon: FastifyInstance;
let port: number;
let prevHome: string;
let savedLogLevel: string | undefined;
const prevDemo = process.env['WICKED_DEMO_DIR'];
const servers: Server[] = [];
const bridgeSaw: string[] = [];
let docsRoot = '';
let dialledBase = '';
let readsProject = PROJECT; // the project the stand-in reads (a bridge asking about another project)
let stopped = false;
let checkPalette = false;

const view = (): SessionView =>
  ({
    session: { id: RUN, status: 'completed', unit_ix: 3, workflow_id: `${RUN}:plan-2`, problem: 'Make a demo', extra_write_roots: [], team_plan: { rev: 2, accepted_rev: 2, preset: 'demo' }, project_id: PROJECT },
    units: ['pa-scope', 'plan', 'record', 'review'].map((s, i) => ({ id: `${RUN}:${s}`, session_id: RUN, ord: i + 1, status: 'done', assigned_cli: null })),
  }) as unknown as SessionView;

/** POST /api/docs with a project reads it and attaches the doc. A render that follows Studio's
 *  appearance also reads the derived palette. Neither callback sends an Authorization header. */
async function standInBridge(root: string, crewApi: string, spawnToken: string): Promise<void> {
  const server = createHttpServer((req, res) => {
    const json = (status: number, body: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/api/health') return json(200, { ok: true, root, pid: process.pid });
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/docs') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name: string; project?: string };
        void (async () => {
          if (stopped) return;
          const base = crewApi.replace(/\/$/, '');
          dialledBase = base;
          const read = await fetch(`${base}/api/v1/projects/${readsProject}`);
          bridgeSaw.push(`read ${read.status}`);
          if (read.status !== 200) return json(502, { error: `crew daemon rejected the project read (${read.status}): ${((await read.json()) as { error?: string }).error}; was dialling ${base}` });
          const att = await fetch(`${base}/api/v1/projects/${body.project}/members`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: 'interactive.doc', ref: body.name, meta: {}, attachedBy: 'interactive' }),
          });
          bridgeSaw.push(`attach ${att.status}`);
          mkdirSync(join(root, body.name), { recursive: true });
          writeFileSync(join(root, body.name, 'project.json'), JSON.stringify({ project_id: body.project, crew_api: crewApi }));
          return json(200, { name: body.name, head: 0 });
        })().catch(() => undefined);
        return;
      }
      if (req.method === 'PUT' && /^\/d\/[^/]+\/api\/demo\/import\/[^/]+$/u.test(req.url ?? '')) return json(200, { staged: true });
      if (req.method === 'POST' && /^\/d\/[^/]+\/api\/demo\/import$/u.test(req.url ?? '')) {
        if (!checkPalette) return json(200, { rev: 1, version: 1 });
        void (async () => {
          const url = `${dialledBase}/api/v1/appearance/video-palette`;
          const read = await fetch(url);
          const appearance = await read.json() as { palette?: { canvas?: string } };
          bridgeSaw.push(`palette ${read.status} ${appearance.palette?.canvas}`);
          bridgeSaw.push(`again ${(await fetch(url)).status}`);
          json(200, { rev: 1, version: 1 });
        })().catch(() => json(502, { error: 'palette request failed' }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  servers.push(server);
  docsRoot = root;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const p = (server.address() as AddressInfo).port;
  writeFileSync(join(root, LOCK_NAME), JSON.stringify({ port: p, host: '127.0.0.1', pid: process.pid, startedAt: new Date().toISOString(), spawnToken }));
}

async function start(mode: 'required' | 'off'): Promise<void> {
  const tokens = join(scratch, 'tokens.json');
  writeFileSync(tokens, JSON.stringify({ tokens: [{ sha256: tokenHash('admin-token'), actor: ADMIN }] }));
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
    runView: async (id: string) => (id === RUN ? view() : undefined),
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
        void standInBridge(root, env['WICKED_CREW_API'] ?? '', env['WICKED_BRIDGE_SPAWN_TOKEN'] ?? '');
        return { pid: process.pid, on: () => undefined, unref: () => undefined, kill: () => true } as unknown as ChildProcess;
      },
    },
  });
  await daemon.listen({ host: '127.0.0.1', port: 0 });
  port = (daemon.server.address() as AddressInfo).port;
}

const editTheCut = (bearer: string | null): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}/api/v1/runs/${RUN}/demo/document`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(bearer !== null ? { authorization: `Bearer ${bearer}` } : {}) },
    body: '{}',
  });

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'crew-demo-doc-cred-'));
  mkdirSync(join(scratch, 'state'), { recursive: true });
  prevHome = crewStateHome();
  setCrewStateHome(join(scratch, 'home'));
  process.env['WICKED_DEMO_DIR'] = join(scratch, 'demos');
  const root = demoRootDir(RUN);
  mkdirSync(join(root, 'demo-video', 'segments', '01-open'), { recursive: true });
  writeFileSync(join(root, 'BRIEF.md'), '# Demo brief\n\n- **App:** http://127.0.0.1:5173/\n');
  writeFileSync(join(root, 'chapters.json'), JSON.stringify([{ key: '01-open', title: 'Open it' }]));
  writeFileSync(join(root, 'demo-video', 'segments', '01-open', 'segment.mp4'), Buffer.alloc(10, 1));
  savedLogLevel = process.env['LOG_LEVEL'];
  process.env['LOG_LEVEL'] = 'silent';
  bridgeSaw.length = 0;
  readsProject = PROJECT;
  dialledBase = '';
  stopped = false;
  checkPalette = false;
});
afterEach(async () => {
  stopped = true;
  daemon.server.closeAllConnections();
  await Promise.race([daemon.close(), new Promise((r) => setTimeout(r, 5_000))]);
  for (const s of servers.splice(0)) s.close();
  setCrewStateHome(prevHome);
  if (prevDemo === undefined) delete process.env['WICKED_DEMO_DIR'];
  else process.env['WICKED_DEMO_DIR'] = prevDemo;
  if (savedLogLevel === undefined) delete process.env['LOG_LEVEL'];
  else process.env['LOG_LEVEL'] = savedLogLevel;
  removeScratch(scratch);
  rmSync(scratch, { recursive: true, force: true });
});

type AuditRow = { action: string; actor: { id: string }; detail?: { via?: string } };
async function waitForAuditRows(ready: (rows: AuditRow[]) => boolean): Promise<AuditRow[]> {
  const read = (): AuditRow[] => {
    try {
      return readFileSync(join(scratch, 'audit.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AuditRow);
    } catch {
      return [];
    }
  };
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !ready(read())) await new Promise((r) => setTimeout(r, 50));
  return read();
}

describe('Edit the cut on an auth-required daemon (the demo document create opens its grant)', () => {
  it('makes the document: the bridge reads the project and attaches under the signed-in user\'s create, audited as the user via the bridge', async () => {
    await start('required');
    const res = await editTheCut('admin-token');
    const text = await res.text();
    expect(text).not.toContain('no document create is in progress');
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ projectId: PROJECT, created: true });
    expect(bridgeSaw).toEqual(['read 200', 'attach 201']);
    const rows = await waitForAuditRows((r) => r.filter((x) => x.action === 'delegation.used').length >= 2);
    const used = rows.filter((r) => r.action === 'delegation.used');
    expect(used).toHaveLength(2);
    expect(used.every((r) => r.actor.id === ADMIN.id && r.detail?.via === 'bridge')).toBe(true);
    const crumb = JSON.parse(readFileSync(join(docsRoot, JSON.parse(text).docId, 'project.json'), 'utf8')) as { crew_api: string };
    expect(crumb.crew_api).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/); // no bridge key left in the document's breadcrumb
  });

  it('gives the subsequent native import its own single palette read under the initiating actor', async () => {
    checkPalette = true;
    await start('required');
    expect((await editTheCut('admin-token')).status).toBe(200);
    expect(bridgeSaw).toEqual(['read 200', 'attach 201', 'palette 200 #e8edf1', 'again 403']);
    expect((await fetch(`${dialledBase}/api/v1/appearance/video-palette`)).status).toBe(403);
    const rows = await waitForAuditRows((r) => r.filter((x) => x.action === 'delegation.used').length >= 3);
    const used = rows.filter((r) => r.action === 'delegation.used');
    expect(used).toHaveLength(3);
    expect(used.every((r) => r.actor.id === ADMIN.id && r.detail?.via === 'bridge')).toBe(true);
  });

  it('NEGATIVE: the grant ends with the create: a later bridge callback for that project is still 403', async () => {
    await start('required');
    expect((await editTheCut('admin-token')).status).toBe(200);
    const late = await fetch(`${dialledBase}/api/v1/projects/${PROJECT}`);
    expect(late.status).toBe(403);
    expect(((await late.json()) as { error: string }).error).toContain('no document create is in progress');
  });

  it('NEGATIVE: a bridge asking about another project is refused (403), and the 502 the user sees carries no bridge key', async () => {
    await start('required');
    readsProject = 'proj_other';
    const res = await editTheCut('admin-token');
    const text = await res.text();
    expect(bridgeSaw).toEqual(['read 403']);
    expect(res.status).toBe(502);
    expect(text).not.toMatch(/_bridge\/[a-f0-9]{8}/);
  });

  it('NEGATIVE: the route still needs a bearer, and nothing reaches the bridge without one', async () => {
    await start('required');
    expect((await editTheCut(null)).status).toBe(401);
    expect(bridgeSaw).toEqual([]);
  });

  it('auth off (a local install): the same route works with no setup, the bridge dials the bare origin', async () => {
    await start('off');
    const res = await editTheCut(null);
    expect(res.status).toBe(200);
    expect(bridgeSaw).toEqual(['read 200', 'attach 201']);
    expect(dialledBase).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });
});

describe('which failed calls keep the create grant (it runs out on its own) and which release it', () => {
  it('a refused connection (nothing dispatched) releases; a timeout or reset (may still be acting) holds', async () => {
    const closed = createHttpServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const dead = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    const refused = await fetch(`http://127.0.0.1:${dead}/api/docs`, { method: 'POST' }).catch((e: unknown) => e); // a real fetch refusal
    expect(neverReachedBridge(refused)).toBe(true);
    expect(neverReachedBridge(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe(false);
    expect(neverReachedBridge(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))).toBe(false);
    expect(neverReachedBridge(null)).toBe(false);
  });
});
