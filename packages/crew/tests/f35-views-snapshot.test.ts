// F35 (crew daemon JS heap OOM on the rig): studio polls `GET /runs/:id/gate` for every parked run from
// every open tab, and each poll used to fold AND parse every run on the store, one to three times, one
// copy per caller. The views are now read through one shared snapshot per fold: a request about one
// run copies only that run, and concurrent callers share one parse. These tests fail on the old adapter.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CoreAdapter, VIEWS_SNAPSHOT_MAX_AGE_MS } from '../src/core/adapter.js';
import { registerAuthHooks } from '../src/api/auth.js';
import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import type { AuditLog } from '../src/api/audit.js';
import { removeScratch } from './setup/scratch.js';

let dir: string;
let adapter: CoreAdapter;
let app: FastifyInstance | null;
/** The engine's fold answers handed out, by identity, so a parse of one can be counted. */
let foldStrings: Set<string>;
let folds: number;
/** JSON.parse calls on a fold's answer: how many whole-store copies the daemon built. */
let fullParses: number;
let store: unknown[];
/** Set: each fold waits for the test to answer it (`held`), instead of answering on a later turn. */
let holdFolds: boolean;
let held: Array<() => void>;

/** A parked run with a few units, about the size of a real one's view. */
function parkedRun(id: string) {
  return {
    session: {
      id, workflow_id: 'feature', problem: `problem ${id} `.repeat(20), status: 'awaiting_human', team_plan: { rev: 1 },
      clis: ['claude', 'codex'], unit_ix: 2, attempt: 1, workdir: null, repo_ref: null, extra_write_roots: [], archived_at: null,
    },
    units: Array.from({ length: 6 }, (_, ord) => ({
      id: `${id}:${ord}`, session_id: id, ord, description: `step ${ord} `.repeat(30), status: ord < 2 ? 'done' : 'pending',
      assigned_cli: 'claude', note: '', instructions: 'do the thing '.repeat(40),
    })),
  };
}

/** One frame off the engine's subscription, as the binding delivers it. */
const frame = (event: Record<string, unknown>): void =>
  (adapter as unknown as { onEngineFrame: (e: Error | null, j: string) => void }).onEngineFrame(null, JSON.stringify(event));
const core = (): Record<string, unknown> => (adapter as unknown as { core: Record<string, unknown> }).core;
const tick = () => new Promise((r) => setImmediate(r));

function seed(n: number): void {
  store = Array.from({ length: n }, (_, i) => parkedRun(`run-${i}`));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'f35-views-snapshot-'));
  adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
  app = null;
  foldStrings = new Set();
  folds = 0;
  fullParses = 0;
  seed(150);
  holdFolds = false;
  held = [];
  // The engine's whole-store fold: the store as it is when the fold starts, answered on a later turn
  // like the actor's reply (or when the test says, under `holdFolds`).
  core()['sessionsDetail'] = () =>
    new Promise<string>((resolve) => {
      folds++;
      // A fresh string per fold (as the binding returns), so parses of it can be told apart.
      const json = JSON.stringify(store) + ' '.repeat(folds);
      foldStrings.add(json);
      if (holdFolds) held.push(() => resolve(json));
      else setImmediate(() => resolve(json));
    });
  // crew#1775: the engine's one-run read (core#1346), the store as it is when it starts.
  core()['sessionDetail'] = async (id: string) => JSON.stringify((store as Array<{ session: { id: string } }>).find((v) => v.session.id === id) ?? null);
  core()['interactionRequests'] = async (sessionId: string) =>
    JSON.stringify([{ id: `g-${sessionId}`, session_id: sessionId, kind: 'gate', ord: 2, prompt: 'Approve step 2?', status: 'open', created_at: 1_785_614_004_730 }]);
  core()['runEvents'] = async () => '[]';
  // The engine does not know these faked runs: its gate-actions read says there is none (an unreadable one is a 503, crew#1579).
  core()['gateActions'] = async () => 'null';
  const parse = JSON.parse.bind(JSON);
  vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    if (foldStrings.has(text)) fullParses++;
    return parse(text, reviver);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (app !== null) await app.close();
  adapter.close();
  removeScratch(dir);
});

async function routes(gates = new GateCache(), requests = new ElicitationCache()): Promise<FastifyInstance> {
  app = Fastify({ logger: false });
  registerRoutes(app, adapter, gates, requests, undefined, {
    audit: { record: vi.fn(() => Date.now()) } as unknown as AuditLog,
    authMode: 'off',
  });
  await app.ready();
  return app;
}

/** One run out of the run list's snapshot (what a caller of `sessionsDetail` sees of it). */
async function viewOf(id: string): Promise<{ session: { status: string } } | undefined> {
  return (await adapter.sessionsDetail()).find((v) => v.session.id === id);
}

/** M concurrent gate polls over the N runs; the folds and full parses they cost. */
async function pollGates(m: number): Promise<{ folds: number; fullParses: number }> {
  const server = await routes();
  const before = { folds, fullParses };
  const answers = await Promise.all(
    Array.from({ length: m }, (_, i) => server.inject({ method: 'GET', url: `/api/v1/runs/run-${i % store.length}/gate` })),
  );
  for (const a of answers) expect(a.statusCode, a.body).toBe(200);
  expect(answers[0]!.json()).toMatchObject({ runId: 'run-0', ord: 2, prompt: 'Approve step 2?' });
  return { folds: folds - before.folds, fullParses: fullParses - before.fullParses };
}

describe('F35: run views are read through one shared snapshot', () => {
  it('40 concurrent gate polls over 150 runs fold no store and parse no copy of it (crew#1775: one run each)', async () => {
    const cost = await pollGates(40);
    expect(cost.folds).toBe(0);
    expect(cost.fullParses).toBe(0);
  });

  it('the cost does not grow with the number of runs or of polls', async () => {
    seed(15);
    const small = await pollGates(10);
    await app!.close();
    app = null;
    seed(150);
    core()['launchRun'] = async () => '{}'; // any engine write moves the version
    await (core()['launchRun'] as () => Promise<string>)();
    const large = await pollGates(80);
    expect(large).toEqual(small);
  });

  it('lists decorated runs from a frozen snapshot without cloning the whole store or sharing edits', async () => {
    const run = parkedRun('work');
    store = [{
      ...run,
      units: run.units.map((u) => ({
        ...u, assigned_cli: u.ord === 2 ? 'codex' : 'claude', stage: u.ord === 2 ? 'review' : 'build',
      })),
    }];
    const server = await routes();
    const snapshot = await adapter.runViewsSnapshot();
    const copies = vi.spyOn(globalThis, 'structuredClone');
    const [a, b] = await Promise.all([server.inject('/api/v1/runs'), server.inject('/api/v1/runs?limit=1')]);
    expect(a.statusCode).toBe(200);
    expect(b.body).toBe(a.body);
    const served = a.json().runs[0];
    expect(served.session).toMatchObject({ title: expect.any(String), team_plan: { rev: 1 } });
    expect(served.units[2]).toMatchObject({ instructions: run.units[2]!.instructions, reassign_refused: ['claude'] });
    expect(snapshot.views[0]!.session).not.toHaveProperty('title');
    expect(snapshot.views[0]!.units[2]).not.toHaveProperty('reassign_refused');
    expect(folds).toBe(1);
    expect(copies.mock.calls.some(([value]) => value === snapshot.views)).toBe(false);
  });

  it('reconciles even unserved runs and observes decisions on the next fold', async () => {
    const active = parkedRun('live');
    const old = parkedRun('old');
    const archived = { ...old, session: { ...old.session, status: 'completed', archived_at: 1 } };
    store = [archived, active];
    const gates = new GateCache();
    const requests = new ElicitationCache();
    const server = await routes(gates, requests);
    for (const id of ['old', 'live']) {
      gates.adopt(id, { ord: 2, prompt: 'Review?', lifecycle: 'open', receivedAt: '2026-01-01T00:00:00Z' });
      requests.create({ runId: id, elicitationId: id, message: 'Continue?', options: null });
    }
    const taken = requests.take('old')!;
    expect((await server.inject('/api/v1/runs?limit=0')).json()).toEqual({ runs: [] });
    expect(gates.get('live')).toBeDefined();
    expect(gates.get('old')).toBeUndefined();
    expect(requests.get('live')).toBeDefined();
    expect(requests.restoreIfUnchanged('old', taken.entry, taken.gen)).toBe(false);
    const first = await server.inject('/api/v1/runs?include=archived&limit=1');
    expect(first.json().runs[0].session.id).toBe('live');
    expect((await server.inject('/api/v1/runs?limit=01')).statusCode).toBe(400);
    store = [archived, { ...active, session: { ...active.session, status: 'completed' } }];
    frame({ type: 'sessionCompleted', session: 'live' });
    const updated = await server.inject('/api/v1/runs');
    expect(updated.json().runs).toMatchObject([{ session: { id: 'live', status: 'completed' } }]);
    expect(gates.get('live')).toBeUndefined();
    expect(requests.get('live')).toBeUndefined();
    expect((await server.inject('/api/v1/runs?include=archived')).json().runs).toHaveLength(2);
  });

  it('checks permission on every read, including a hot snapshot after the bearer is revoked', async () => {
    app = Fastify({ logger: false });
    let allowed = true;
    registerAuthHooks(app, {
      mode: 'required', allowedOrigins: null,
      verifiers: [{ name: 'qa', verify: async (token) => allowed && token === 'reader'
        ? { id: 'reader', kind: 'human', trust: 'observer' } : null }],
    });
    registerRoutes(app, adapter, new GateCache(), new ElicitationCache(), undefined, {
      audit: { record: vi.fn(() => Date.now()) } as unknown as AuditLog,
      authMode: 'required',
    });
    const headers = { authorization: 'Bearer reader' };
    const url = '/api/v1/runs';
    expect((await app.inject(url)).statusCode).toBe(401);
    expect((await app.inject({ url, headers })).statusCode).toBe(200);
    const decision = await app.inject({
      method: 'POST', url: '/api/v1/runs/run-0/gate', headers, payload: { decision: 'approve' },
    });
    expect(decision.statusCode).toBe(403);
    allowed = false;
    const denied = await app.inject({ url, headers });
    expect(denied.statusCode).toBe(401);
    expect(denied.body).not.toContain('run-0');
    expect(folds).toBe(1);
  });

  it('sessionsDetail hands each caller its own copy, so a caller decorating it leaves the snapshot and other callers untouched', async () => {
    const [a, b] = await Promise.all([adapter.sessionsDetail(), adapter.sessionsDetail()]);
    expect(folds).toBe(1);
    a[3]!.session.status = 'failed';
    expect(b[3]!.session.status).toBe('awaiting_human');
    expect((await viewOf('run-3'))!.session.status).toBe('awaiting_human');
    expect(Object.isFrozen((await adapter.runViewsSnapshot()).views[3]!.session)).toBe(true);
    expect(await viewOf('no-such-run')).toBeUndefined();
  });

  it('a snapshot serves until an engine frame, an engine write, or its age says the store may have changed', async () => {
    await viewOf('run-0');
    await adapter.sessionsDetail();
    expect(folds).toBe(1);
    // The live streams and the actor's liveness answer change no view.
    for (const type of ['heartbeat', 'cliOutputDelta', 'unitOutputDelta', 'toolActivity', 'chatDelta', 'terminalOutput']) {
      frame({ type, session: 'run-0' });
    }
    await viewOf('run-0');
    expect(folds).toBe(1);
    // Any other frame may follow a change.
    store = [parkedRun('run-0'), { ...(parkedRun('run-1') as object), session: { id: 'run-1', status: 'completed', team_plan: { rev: 1 } } }];
    frame({ type: 'sessionCompleted', session: 'run-1' });
    expect((await viewOf('run-1'))!.session.status).toBe('completed');
    expect(folds).toBe(2);
    // An engine call that may write (here a cancel) moves the version too: read-your-writes.
    core()['cancelRun'] = async () => JSON.stringify('cancelled');
    store = [{ ...(parkedRun('run-0') as object), session: { id: 'run-0', status: 'cancelled', team_plan: { rev: 1 } } }];
    await adapter.cancelRun('run-0');
    expect((await viewOf('run-0'))!.session.status).toBe('cancelled');
    expect(folds).toBe(3);
    // A known read does not.
    await adapter.sessions().catch(() => undefined);
    await viewOf('run-0');
    expect(folds).toBe(3);
    // Age, on the monotonic clock, bounds a change no frame reported.
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + VIEWS_SNAPSHOT_MAX_AGE_MS + 1);
    await viewOf('run-0');
    expect(folds).toBe(4);
  });

  it('the shared snapshot cannot be changed through what runViewsSnapshot hands out', async () => {
    const snap = await adapter.runViewsSnapshot();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.views)).toBe(true);
    expect(Object.keys(snap)).toEqual(['views']);
    expect(await adapter.runViewsSnapshot()).toBe(snap);
  });

  it('a running fold older than the bound is not joined; the caller takes the queued one', async () => {
    holdFolds = true;
    const first = viewOf('run-0');
    await tick();
    expect(folds).toBe(1);
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + VIEWS_SNAPSHOT_MAX_AGE_MS + 1);
    const late = viewOf('run-0');
    await tick();
    expect(folds).toBe(1);
    held.shift()!();
    await first;
    await tick();
    expect(folds).toBe(2);
    held.shift()!();
    await late;
  });

  it('a gate the record shows open is served even when the snapshot predates the pause', async () => {
    store = store.map((v) => ({ ...(v as object), session: { ...(v as { session: object }).session, status: 'executing' } }));
    await viewOf('run-0'); // the snapshot is read while the run executes
    seed(150); // the engine parks it and writes the gate row; its frame has not landed
    const server = await routes();
    const res = await server.inject({ method: 'GET', url: '/api/v1/runs/run-0/gate' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ runId: 'run-0', ord: 2 });
  });

  it('a gate the record shows open is served even when the snapshot predates the run', async () => {
    seed(0);
    expect(await viewOf('run-0')).toBeUndefined(); // the snapshot is read before the run exists
    seed(150); // the engine launches and parks it; no frame has landed
    const server = await routes();
    const res = await server.inject({ method: 'GET', url: '/api/v1/runs/run-0/gate' });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('a fold taken while a write is in flight is not served once the write settles', async () => {
    let commit!: () => void;
    core()['cancelRun'] = () => new Promise<string>((resolve) => (commit = () => resolve('"cancelled"')));
    const write = adapter.cancelRun('run-0');
    expect((await viewOf('run-0'))!.session.status).toBe('awaiting_human'); // folded before the commit
    expect(folds).toBe(1);
    store = [{ ...(parkedRun('run-0') as object), session: { id: 'run-0', status: 'cancelled', team_plan: { rev: 1 } } }];
    commit(); // the write commits and settles; no frame is delivered
    await write;
    expect((await viewOf('run-0'))!.session.status).toBe('cancelled');
    expect(folds).toBe(2);
  });

  it('a caller never takes a fold that started before a change it saw; at most one fold runs and one is queued', async () => {
    holdFolds = true;
    const first = viewOf('run-0');
    await tick();
    core()['cancelRun'] = async () => JSON.stringify('cancelled');
    await adapter.cancelRun('run-0'); // moves the version while the first fold runs
    const later = Array.from({ length: 20 }, () => viewOf('run-0'));
    await tick();
    expect(folds).toBe(1); // the 20 wait for the queued fold; they do not start their own
    held.shift()!();
    await first;
    await tick();
    expect(folds).toBe(2);
    held.shift()!();
    await Promise.all(later);
    expect(folds).toBe(2);
    expect(fullParses).toBe(2);
  });

  it('20 concurrent /roster/record reads fold the run logs once', async () => {
    let logReads = 0;
    core()['runEvents'] = async () => {
      logReads++;
      return '[]';
    };
    const server = await routes();
    const answers = await Promise.all(Array.from({ length: 20 }, () => server.inject({ method: 'GET', url: '/api/v1/roster/record?days=7' })));
    for (const a of answers) expect(a.statusCode, a.body).toBe(200);
    expect(folds).toBe(1);
    // An undated run counts as in the window, so one fold of the record reads each run's log once.
    expect(answers[0]!.json()).toMatchObject({ days: 7, runsRead: 150 });
    expect(logReads).toBe(150);
    // A read while the snapshot holds is served from that fold.
    await server.inject({ method: 'GET', url: '/api/v1/roster/record?days=7' });
    expect(logReads).toBe(150);
    // Another query is its own read, not the first one's answer.
    const other = await server.inject({ method: 'GET', url: '/api/v1/roster/record?days=8' });
    expect(other.json()).toMatchObject({ days: 8, runsRead: 150 });
    expect(logReads).toBe(300);
    const scoped = await server.inject({ method: 'GET', url: '/api/v1/roster/record?days=7&project=nope' });
    expect(scoped.json()).toMatchObject({ days: 7, project: 'nope', runsRead: 0 });
    // Once the store may have changed, the record is read again.
    frame({ type: 'unitDone', session: 'run-0', ord: 1 });
    await server.inject({ method: 'GET', url: '/api/v1/roster/record?days=7' });
    expect(logReads).toBe(450);
  });

  it('a /roster/record read in flight stays shared however many other queries come and go', async () => {
    seed(3);
    let blocking = false;
    const blocked: Array<() => void> = [];
    core()['runEvents'] = () =>
      new Promise<string>((resolve) => {
        if (blocking) blocked.push(() => resolve('[]'));
        else resolve('[]');
      });
    const server = await routes();
    blocking = true;
    const first = server.inject({ method: 'GET', url: '/api/v1/roster/record?days=1' });
    await vi.waitFor(() => expect(blocked).toHaveLength(1));
    blocking = false;
    for (let days = 2; days <= 20; days++) {
      expect((await server.inject({ method: 'GET', url: `/api/v1/roster/record?days=${days}` })).statusCode).toBe(200);
    }
    blocking = true;
    const again = server.inject({ method: 'GET', url: '/api/v1/roster/record?days=1' });
    for (let i = 0; i < 5; i++) await tick();
    expect(blocked).toHaveLength(1); // joined the read in flight, did not start another
    blocking = false;
    while (blocked.length > 0) blocked.shift()!();
    expect((await first).statusCode).toBe(200);
    expect((await again).statusCode).toBe(200);
  });

  it('/roster/record keeps at most 16 answers, even when more queries were in flight at once', async () => {
    seed(1);
    let logReads = 0;
    let blocking = true;
    const blocked: Array<() => void> = [];
    core()['runEvents'] = () =>
      new Promise<string>((resolve) => {
        logReads++;
        if (blocking) blocked.push(() => resolve('[]'));
        else resolve('[]');
      });
    const server = await routes();
    const reads = Array.from({ length: 20 }, (_, i) => server.inject({ method: 'GET', url: `/api/v1/roster/record?days=${i + 1}` }));
    await vi.waitFor(() => expect(blocked).toHaveLength(20)); // 20 distinct queries in flight together
    blocking = false;
    while (blocked.length > 0) blocked.shift()!();
    for (const r of await Promise.all(reads)) expect(r.statusCode).toBe(200);
    expect(logReads).toBe(20);
    await server.inject({ method: 'GET', url: '/api/v1/roster/record?days=20' });
    expect(logReads).toBe(20); // kept
    await server.inject({ method: 'GET', url: '/api/v1/roster/record?days=1' });
    expect(logReads).toBe(21); // one of the 4 oldest answers dropped as the reads settled: read again
  });
});
