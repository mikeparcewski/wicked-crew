// crew#2225, end to end through the real daemon boot: a finished run whose end learnings were never filed (a learnings
// dir with no filed.json, and a working-document record) makes the boot recovery read the run's context document through
// the interactive bridge. That read used to happen BEFORE `listen`, so the bridge was spawned with no WICKED_CREW_API and
// every project-bound write answered 502 until someone killed it. Now nothing asks for a bridge before the bind, and the
// bridge that is started has the daemon's origin. Same on an auth-required daemon.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { tokenHash } from '../src/api/auth.js';
import { startServer, type StartedServer } from '../src/api/server.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import { LOCK_NAME } from '../src/interactive/bridge-pool.js';
import { crewStateHome } from '../src/projects/state-home.js';
import { WorkingDocStore, WORKING_DOCS_FILENAME } from '../src/working-doc/store.js';
import { removeScratch } from './setup/scratch.js';

const ADMIN = { id: 'op-1', kind: 'human', trust: 'admin' } as const;
const PROJECT = 'proj_2225';
const RUN = 'run-2225';

let scratch: string;
let started: StartedServer | null = null;
let savedEnv: Record<string, string | undefined> = {};
const servers: Server[] = [];
/** One row per spawned bridge: its env, and whether the daemon's server was bound at that moment. */
const spawned: Array<{ env: NodeJS.ProcessEnv; listening: boolean }> = [];

/** A bridge as wicked-interactive does it: a project-bound create answers 502 when it was given no crew API. */
async function standInBridge(root: string, crewApi: string | undefined, spawnToken: string): Promise<void> {
  const server = createHttpServer((req, res) => {
    const json = (status: number, body: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/api/health') return json(200, { ok: true, root, pid: process.pid });
    if (req.method === 'POST' && (req.url ?? '').split(/[?#]/u)[0]!.replace(/\/+$/u, '') === '/api/docs') {
      if (crewApi === undefined || crewApi === '') return json(502, { error: 'no crew API configured (set WICKED_CREW_API)' });
      return json(200, { name: 'doc-2225' });
    }
    res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const p = (server.address() as AddressInfo).port;
  writeFileSync(join(root, LOCK_NAME), JSON.stringify({ port: p, host: '127.0.0.1', pid: process.pid, startedAt: new Date().toISOString(), spawnToken }));
}

let recoveryBegan = false;

async function boot(mode: 'required' | 'off'): Promise<number> {
  const tokens = join(scratch, 'tokens.json');
  writeFileSync(tokens, JSON.stringify({ tokens: [{ sha256: tokenHash('admin-token'), actor: ADMIN }] }));
  // The finished run's two records, as the product writes them: the working-document record through the store's own writer
  // (`WorkingDocStore.put`), and the learnings dir the end sweep makes (`sweepOnce` mkdirs it) with no `filed.json` in it.
  new WorkingDocStore({ stateHome: crewStateHome() }).put({ runId: RUN, projectId: PROJECT, docId: 'ctx-2225', createdAt: 1, trail: [], steers: [] });
  mkdirSync(join(scratch, 'learnings', RUN), { recursive: true });
  const view = { session: { id: RUN, workflow_id: 'bug', status: 'completed' }, steps: [] };
  const adapter = {
    stub: true,
    projectsSupported: () => true,
    getSettings: async () => ({}),
    onLaunch: (): (() => void) => () => undefined,
    onEvent: () => () => {},
    projectGet: async (id: string) => ({ id, name: id, status: 'active' }),
    projectMembers: async () => [],
    listRepos: async () => [],
    // The recovery starts inside createServer; `startServer` lists sessions AFTER it returns and before it binds, so once the
    // recovery has begun this answers late: the window in which the old code asked for the bridge, made wide and certain.
    sessions: async () => { if (recoveryBegan) await new Promise((r) => setTimeout(r, 1_500)); return [RUN]; },
    sessionsDetail: async () => { recoveryBegan = true; return [view]; },
    runView: async () => view,
    runEvents: async () => [],
    seatsForWorkflow: async () => [],
  } as unknown as CoreAdapter;
  started = await startServer(adapter, 0, '127.0.0.1', {
    auth: { mode, tokensPath: tokens },
    auditPath: join(scratch, 'audit.log'),
    projectEvents: { disabled: true },
    interactiveWsRelay: { disabled: true },
    stallWatchdog: { enabled: false },
    studioRoot: join(scratch, 'no-studio'),
    interactiveBridge: {
      busDataDir: null,
      spawn: (root, env) => {
        spawned.push({ env, listening: started?.app.server.listening ?? false });
        void standInBridge(root, env['WICKED_CREW_API'], env['WICKED_BRIDGE_SPAWN_TOKEN'] ?? '');
        return { pid: process.pid, on: () => undefined, unref: () => undefined, kill: () => true } as unknown as CoreAdapter as unknown as ChildProcess;
      },
    },
  });
  return started.port;
}

async function waitFor(cond: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'crew-2225-'));
  savedEnv = {};
  for (const [k, v] of Object.entries({
    LOG_LEVEL: 'silent',
    WICKED_CREW_LEARNINGS_DIR: join(scratch, 'learnings'),
    WICKED_CREW_RUN_LEARNINGS: 'extract',
    WICKED_WORKING_DOC_CATCHUP_MS: '600000', // the delayed catch-up is not this test's subject
  })) { savedEnv[k] = process.env[k]; process.env[k] = v; }
  spawned.length = 0;
  recoveryBegan = false;
});
afterEach(async () => {
  if (started !== null) {
    started.app.server.closeAllConnections();
    await Promise.race([started.app.close(), new Promise((r) => setTimeout(r, 5_000))]);
    started = null;
  }
  for (const s of servers.splice(0)) s.close();
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(join(crewStateHome(), WORKING_DOCS_FILENAME), { force: true });
  removeScratch(scratch);
  rmSync(scratch, { recursive: true, force: true });
});

describe('boot recovery of an unfiled finished run does not start the bridge before the bind (crew#2225)', () => {
  for (const mode of ['off', 'required'] as const) {
    it(`${mode}: the bridge it starts is started AFTER listen, has WICKED_CREW_API, and a project-bound create answers 200`, async () => {
      const port = await boot(mode);
      await waitFor(() => spawned.length > 0); // the recovery runs from the listen hook and reads the document through the bridge
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.listening).toBe(true);
      const api = spawned[0]!.env['WICKED_CREW_API'];
      expect(api, 'WICKED_CREW_API').toBeDefined();
      expect(api!.startsWith(`http://127.0.0.1:${port}`)).toBe(true);
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/projects/${PROJECT}/interactive/api/docs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(mode === 'required' ? { authorization: 'Bearer admin-token' } : {}) },
        body: JSON.stringify({ name: 'doc-2225', title: 't', kind: 'doc' }),
      });
      expect(await res.text()).toContain('doc-2225');
      expect(res.status).toBe(200);
      expect(spawned).toHaveLength(1); // the create reused the bridge the recovery started
    }, 40_000);
  }
});
