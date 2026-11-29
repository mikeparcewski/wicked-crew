// crew#2024 item 2: `runEvents` REJECTS when the engine cannot vouch for a run's history (wicked-core#2052,
// core-ts 0.18.0): the log writer did not drain within its bound, the log exists and cannot be read, or records
// were lost and the file does not mark them yet. A rejection means "cannot tell", never "nothing happened" and
// never a 500. Each reader answers its own "cannot tell" and keeps nothing derived from the failed read.
//
// The rejection is the binding's own: wicked-core src/event_log.rs `read_run_after` returns an io::Error with
// the reasons below, and the NAPI `runEvents` (crates/wicked-core-ts/src/lib.rs `run_events`) maps it with
// `err()` = `napi::Error::from_reason(e.to_string())`, a JS Error whose message is that text.

import Fastify from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerRoutes } from '../src/api/routes.js';
import { readWeek, WeekFoldCache } from '../src/api/system-snapshot.js';
import { RunHistoryUnreadable } from '../src/core/run-history.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { CoreAdapter } from '../src/core/adapter.js';
import type { AuditLog } from '../src/api/audit.js';
import type { RecordedEvent } from '../src/core/types.js';
import { registerProjectRoutes } from '../src/projects/routes.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import { ProjectSettingsStore } from '../src/projects/settings.js';
import { registerDefaultEvalRoutes } from '../src/evals/routes.js';
import { DefaultEvalStore } from '../src/evals/store.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import { removeScratch } from './setup/scratch.js';

/** wicked-core src/event_log.rs `read_run_after`: the barrier was not reached. */
const NOT_DRAINED = "the event log writer did not drain in time; the run's history may be incomplete";
/** wicked-core src/event_log.rs `read_run_after`: lost records the file does not mark yet. */
const LOST_UNMARKED = "2 record(s) of this run's event log were lost and are not yet marked in the log; its history is incomplete";

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

type Run = { session: Record<string, unknown>; units: Array<Record<string, unknown>> };

/** A route set over a fake adapter whose `runEvents` rejects the way the binding does, until `heal()`. */
function harness(opts: { status?: string; rows?: unknown[]; workflow?: string } = {}) {
  const run: Run = {
    session: { id: 'r', status: opts.status ?? 'awaiting_human', unit_ix: 0, clis: ['claude'], workflow_id: opts.workflow ?? 'bug', created_at: Math.floor(Date.now() / 1000) - 60 },
    units: [{ id: 'r:u4', ord: 4, phase_ref: 'build', status: 'pending', assigned_cli: 'claude' }],
  };
  let failure: string | null = NOT_DRAINED;
  const history: RecordedEvent[] = [
    { type: 'sessionStarted', session: 'r', ts: Date.now() - 60_000, seq: 1 } as unknown as RecordedEvent,
    { type: 'unitDispatched', session: 'r', ord: 4, attempt: 1, ts: Date.now() - 50_000, seq: 2 } as unknown as RecordedEvent,
    { type: 'unitOutputCaptured', session: 'r', ord: 4, attempt: 1, ts: Date.now() - 40_000, seq: 3 } as unknown as RecordedEvent,
  ];
  const adapter = {
    sessions: vi.fn(async () => ['r']),
    runView: vi.fn(async (id: string) => (id === 'r' ? structuredClone(run) : undefined)),
    sessionsDetail: vi.fn(async () => [structuredClone(run)]),
    runViewsSnapshot: vi.fn(async () => ({ views: [structuredClone(run)] })),
    listRepos: vi.fn(async () => []),
    listWorkflows: () => BUILTIN_WORKFLOWS,
    interactionRequests: vi.fn(async () => opts.rows ?? []),
    supportsPlanSendBack: () => true,
    confirmGate: vi.fn<(...args: unknown[]) => Promise<string>>(async () => 'executing'),
    workOutput: vi.fn(async () => 'the build output'),
    runEvents: vi.fn(async (): Promise<RecordedEvent[] | null> => {
      if (failure !== null) throw new Error(failure);
      return history;
    }),
  };
  const app = Fastify({ logger: false });
  apps.push(app);
  const registered = registerRoutes(app, adapter as unknown as CoreAdapter, new GateCache(), new ElicitationCache(), undefined, {
    audit: { record: vi.fn() } as unknown as AuditLog,
    authMode: 'off',
  });
  return {
    app,
    registered,
    adapter,
    run,
    fail: (why: string) => {
      failure = why;
    },
    heal: () => {
      failure = null;
    },
  };
}

describe('the adapter passes the rejection through (no null, no [])', () => {
  it('CoreAdapter.runEvents rejects with the binding\'s reason', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-2024-adapter-'));
    const adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
    try {
      (adapter as unknown as { core: Record<string, unknown> })['core']['runEvents'] = async () => {
        throw new Error(NOT_DRAINED);
      };
      await expect(adapter.runEvents('r')).rejects.toThrow(NOT_DRAINED);
    } finally {
      adapter.close();
      removeScratch(dir);
    }
  });
});

describe('a route that reads a run log answers "cannot tell", never 500', () => {
  it('GET /runs/:id/events: 503 history_unreadable with the engine\'s reason, then 200 once the log reads', async () => {
    const h = harness();
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/events' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'history_unreadable' });
    expect(res.json().error).toContain(NOT_DRAINED);
    expect(res.json().error).toMatch(/says nothing about what the run did/);
    h.heal();
    const ok = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/events' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().total).toBe(3);
  });

  it('GET /roster/record: 503 naming the run; the failed read is not kept, the next GET reads again', async () => {
    const h = harness({ status: 'completed' });
    h.fail(LOST_UNMARKED);
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/roster/record?days=7' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'history_unreadable' });
    expect(res.json().error).toContain('run r');
    expect(res.json().error).toContain(LOST_UNMARKED);
    h.heal();
    const ok = await h.app.inject({ method: 'GET', url: '/api/v1/roster/record?days=7' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().runsRead).toBe(1);
  });

  it('GET /runs/:id/gate on a parked run the record keeps no row for: 503 gate_history_unreadable, nothing adopted', async () => {
    const h = harness();
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/gate' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'gate_history_unreadable' });
    expect(res.json().error).toContain(NOT_DRAINED);
    // Nothing was cached from the failed read: a readable log that holds no open gate answers 404.
    h.heal();
    const after = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/gate' });
    expect(after.statusCode).toBe(404);
  });

  it('GET /runs/:id/units/:key/output?attempt=N: 503, not "no attempt N on record"', async () => {
    const h = harness({ status: 'executing' });
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/units/u4/output?attempt=1' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'history_unreadable' });
    // Without a named attempt the output is still served, its attempts absent (unknown, not empty).
    const plain = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/units/u4/output' });
    expect(plain.statusCode).toBe(200);
    expect(plain.json()).toMatchObject({ output: 'the build output' });
    expect(plain.json()).not.toHaveProperty('attempts');
    h.heal();
    const ok = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/units/u4/output?attempt=1' });
    expect(ok.statusCode).toBe(200);
  });
});

describe('a gate decision never acts on a guess when the gate read fails', () => {
  for (const path of ['resume', 'gate']) {
    it(`POST /runs/:id/${path} with no ord: refused 503 gate_history_unreadable, nothing confirmed`, async () => {
      const h = harness();
      const res = await h.app.inject({ method: 'POST', url: `/api/v1/runs/r/${path}`, payload: path === 'gate' ? { approve: true } : {} });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'gate_history_unreadable' });
      expect(h.adapter.confirmGate).not.toHaveBeenCalled();
    });
  }
});

describe('reads that fold many runs fail whole and keep nothing', () => {
  it('GET /projects/:id/activity: 503 history_unreadable, no partial page (a cursor must not page past a run it never saw)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-2024-activity-'));
    try {
      let failure: string | null = NOT_DRAINED;
      const adapter = {
        projectGet: vi.fn(async (id: string) => (id === 'p1' ? { id: 'p1', name: 'P1' } : null)),
        projectMembers: vi.fn(async () => [
          { member_kind: 'crew.run', member_ref: 'r-ok' },
          { member_kind: 'crew.run', member_ref: 'r-bad' },
        ]),
        runEvents: vi.fn(async (id: string): Promise<RecordedEvent[] | null> => {
          if (id === 'r-bad' && failure !== null) throw new Error(failure);
          return [{ type: 'sessionStarted', session: id, ts: 10, seq: 1 } as unknown as RecordedEvent];
        }),
      };
      const app = Fastify({ logger: false });
      apps.push(app);
      registerProjectRoutes(app, adapter as unknown as CoreAdapter, {
        bus: null,
        index: new MembershipIndex(),
        log: () => undefined,
        settings: new ProjectSettingsStore(join(dir, 'settings.json')),
      });
      const res = await app.inject({ method: 'GET', url: '/api/v1/projects/p1/activity' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'history_unreadable' });
      expect(res.json().error).toContain('run r-bad');
      failure = null;
      const ok = await app.inject({ method: 'GET', url: '/api/v1/projects/p1/activity' });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().entries).toHaveLength(2);
    } finally {
      removeScratch(dir);
    }
  });

  it('POST /testing/default-evals/run: 503 history_unreadable and no report recorded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-2024-evals-'));
    try {
      const store = new DefaultEvalStore(dir);
      let failure: string | null = LOST_UNMARKED;
      const app = Fastify({ logger: false });
      apps.push(app);
      registerDefaultEvalRoutes(app, {
        store,
        runs: async () => [{ session: { id: 'r1', repo_ref: 'repo-crew' }, units: [] }],
        events: async () => {
          if (failure !== null) throw new Error(failure);
          return [];
        },
        decisions: () => [],
        replay: { adapters: {}, missing: {} },
        now: () => new Date('2026-11-29T00:00:00Z'),
        newId: () => 'eval-1',
      });
      const res = await app.inject({ method: 'POST', url: '/api/v1/testing/default-evals/run', payload: { suites: ['floor-class'] } });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'history_unreadable' });
      expect(res.json().error).toContain('run r1');
      expect(await store.list()).toEqual([]);
      failure = null;
      const ok = await app.inject({ method: 'POST', url: '/api/v1/testing/default-evals/run', payload: { suites: ['floor-class'] } });
      expect(ok.statusCode).toBe(200);
      expect(await store.list()).toHaveLength(1);
    } finally {
      removeScratch(dir);
    }
  });
});

describe('the readers of the gate of record pass "cannot tell" on (xreview r1)', () => {
  it('GET /governance/steering/author/:runId/draft: 503 gate_history_unreadable, never `ready: false`', async () => {
    const h = harness({ workflow: 'steering-author' });
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/governance/steering/author/r/draft' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'gate_history_unreadable' });
    h.heal();
    const ok = await h.app.inject({ method: 'GET', url: '/api/v1/governance/steering/author/r/draft' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ready: false });
  });

  it('a chat job\'s held plan is neither "held" nor "running" and a reshape is refused 503, not "after work"', async () => {
    const h = harness();
    const deps = (h.registered.chatProposals as unknown as {
      deps: {
        heldPlan: (runId: string) => Promise<unknown>;
        reshapeReject: (runId: string, actor: unknown, pid: string) => Promise<{ code: number; body: Record<string, unknown> } | null>;
      };
    }).deps;
    await expect(deps.heldPlan('r')).rejects.toThrow(NOT_DRAINED);
    const refused = await deps.reshapeReject('r', { id: 'human-1', kind: 'human', trust: 'operator' }, 'p1');
    expect(refused).toMatchObject({ code: 503, body: { code: 'gate_history_unreadable' } });
    h.heal();
    await expect(deps.heldPlan('r')).resolves.toEqual({ state: 'running' });
  });
});

describe('the system snapshot\'s 7-day fold (xreview r1)', () => {
  const view = (id: string) => ({ session: { id, status: 'completed', created_at: Math.floor(Date.now() / 1000) - 3600 }, units: [] }) as never;
  it('fails whole on a log the engine cannot vouch for, and the cache keeps nothing', async () => {
    let failure: string | null = NOT_DRAINED;
    const read = async (id: string): Promise<RecordedEvent[]> => {
      if (id === 'bad' && failure !== null) throw new Error(failure);
      return [];
    };
    const compute = () => readWeek([view('ok'), view('bad')], read, { days: 7, now: Date.now() });
    await expect(compute()).rejects.toBeInstanceOf(RunHistoryUnreadable);
    const cache = new WeekFoldCache();
    await expect(cache.get(compute)).rejects.toThrow(/run bad/);
    failure = null;
    const fold = await cache.get(compute);
    expect(fold).toMatchObject({ runsRead: 2, truncated: false });
  });
});
