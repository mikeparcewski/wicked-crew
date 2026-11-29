// crew#2044 widened (with crew#2024 item 1): a history that RESOLVED can still hold lost records.
//
// wicked-core's log writer (src/event_log.rs, core#2051) turns records it failed to write into ONE `eventLogGap`
// record: `session`, `reason: 'writeFailed'`, `dropped`, and the `seq`/`ts` of the LAST lost record, written into the
// file right before the next record that lands (its own test fixture has this shape). Unlike a rejection (crew#2024
// item 2, run-history-unreadable.test.ts), a gap is permanent. Each reader whose answer rests on records a gap could
// hide gives its existing "unknown" / "cannot tell" answer, and keeps nothing from it as final; a reader that only
// shows the log passes the gap through. Since a gap is written right before the next record that lands, every fixture
// has a landed record after its gap (a loss at the very end, not marked yet, is a rejection: item 2's tests).
// One test per reader class (DES-2044-widened D1-D14; D2, the 7-day fold, is in
// system-snapshot.test.ts, D5 in gate-cache.test.ts, D13 in apps-turns.test.ts).

import Fastify from 'fastify';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { CoreAdapter } from '../src/core/adapter.js';
import type { AuditLog } from '../src/api/audit.js';
import type { EventLogGapEntry, RecordedEvent, SessionView } from '../src/core/types.js';
import { isEventLogGap, lostFrom } from '../src/core/run-history.js';
import { noUnitDispatchedAfterDeliver } from '../src/api/delivery-index.js';
import { runCostFromEvents } from '../src/api/chat-proposals.js';
import { runUsageCost } from '../src/insights/run-facts.js';
import { foldRunCost } from '../src/api/needs.js';
import { gatherCases } from '../src/evals/routes.js';
import { collectRunFacts } from '../src/insights/review-service.js';
import { makeDiscoverySource } from '../src/api/discovery-source.js';
import { runWindowFromEvents } from '../src/qe/acceptance.js';
import { resolveEnforcement } from '../src/qe/conformance.js';
import { resumeOrphanedRuns } from '../src/core/run-boot-resume.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import { removeScratch } from './setup/scratch.js';

/** The record wicked-core's writer puts in the log for lost records (the seq/ts are the last lost record's). */
const gap = (session: string, ts: number, seq: number, dropped = 1): RecordedEvent =>
  ({ type: 'eventLogGap', session, reason: 'writeFailed', dropped, seq, ts }) as unknown as RecordedEvent;
const ev = (type: string, session: string, ts: number, seq: number, extra: Record<string, unknown> = {}): RecordedEvent =>
  ({ type, session, ts, seq, ...extra }) as unknown as RecordedEvent;

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** The item-2 route harness (run-history-unreadable.test.ts), over a log that resolves with `history`. */
function harness(history: RecordedEvent[], opts: { status?: string; rows?: unknown[] } = {}) {
  const run = {
    session: { id: 'r', status: opts.status ?? 'awaiting_human', unit_ix: 0, clis: ['claude'], workflow_id: 'bug', created_at: Math.floor(Date.now() / 1000) - 60 },
    units: [{ id: 'r:u4', ord: 4, phase_ref: 'build', status: 'pending', assigned_cli: 'claude' }],
  };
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
    runEvents: vi.fn(async (): Promise<RecordedEvent[] | null> => history),
  };
  const app = Fastify({ logger: false });
  apps.push(app);
  registerRoutes(app, adapter as unknown as CoreAdapter, new GateCache(), new ElicitationCache(), undefined, {
    audit: { record: vi.fn() } as unknown as AuditLog,
    authMode: 'off',
  });
  return { app, adapter };
}

const NOW = Date.now();
/** A run's log: started, unit 4 dispatched and its output captured (attempt 1). */
const life = (): RecordedEvent[] => [
  ev('sessionStarted', 'r', NOW - 60_000, 1, { workflowId: 'bug' }),
  ev('unitDispatched', 'r', NOW - 50_000, 2, { ord: 4, attempt: 1 }),
  ev('unitOutputCaptured', 'r', NOW - 40_000, 3, { ord: 4, attempt: 1 }),
];

describe('D1 (crew#2024 item 1): the deliver check cannot tell "nothing ran after Deliver" across a gap', () => {
  const view = (): SessionView =>
    ({
      session: { id: 'run-a', status: 'completed' },
      units: [
        { id: 'run-a:u4', ord: 4, status: 'done', tool_cmd: [] },
        { id: 'run-a:deliver', ord: 5, status: 'done', tool_cmd: [] },
      ],
    }) as unknown as SessionView;
  const dispatched = (ord: number, ts: number, seq: number) => ev('unitDispatched', 'run-a', ts, seq, { ord, attempt: 0 });

  it('a gap after the deliver unit\'s dispatch in the current life: no commit (false), it may have lost a later dispatch', () => {
    const events = [ev('sessionStarted', 'run-a', 1, 1), dispatched(4, 2, 2), dispatched(5, 3, 3), gap('run-a', 4, 4), ev('sessionCompleted', 'run-a', 5, 5)];
    expect(noUnitDispatchedAfterDeliver(view(), events)).toBe(false);
  });

  it('by log position, not ts: a gap ahead of the last sessionStarted in the same millisecond lost nothing in this life (xreview r1)', () => {
    const sameMs = [gap('run-a', 7, 1), ev('sessionStarted', 'run-a', 7, 2), dispatched(4, 8, 3), dispatched(5, 9, 4)];
    expect(noUnitDispatchedAfterDeliver(view(), sameMs)).toBe(true);
    // A clock that stepped back: the gap's ts is older than the life's start, but it lies after it in the log.
    const stepped = [ev('sessionStarted', 'run-a', 100, 1), dispatched(4, 101, 2), dispatched(5, 102, 3), gap('run-a', 50, 4), ev('sessionCompleted', 'run-a', 51, 5)];
    expect(noUnitDispatchedAfterDeliver(view(), stepped)).toBe(false);
  });

  it('a gap anywhere in the current life counts (the issue\'s rule), but one before its last sessionStarted does not', () => {
    const inLife = [ev('sessionStarted', 'run-a', 1, 1), dispatched(4, 2, 2), gap('run-a', 3, 3), dispatched(5, 4, 4)];
    expect(noUnitDispatchedAfterDeliver(view(), inLife)).toBe(false);
    const before = [gap('run-a', 1, 1), ev('sessionStarted', 'run-a', 2, 2), dispatched(4, 3, 3), dispatched(5, 4, 4)];
    expect(noUnitDispatchedAfterDeliver(view(), before)).toBe(true);
  });
});

describe('D3: GET /roster/record over a window a gap falls in is "cannot tell" (503), never a tally missing the lost records', () => {
  it('a gap inside the window: 503 history_unreadable naming the run and the lost records', async () => {
    const h = harness([...life(), gap('r', NOW - 35_000, 4, 2), ev('unitOutputCaptured', 'r', NOW - 30_000, 5, { ord: 4, attempt: 1 })], { status: 'completed' });
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/roster/record?days=7' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'history_unreadable' });
    expect(res.json().error).toContain('run r lost 2 records (eventLogGap)');
  });

  it('a gap before the window is "cannot tell" too: ownership is read from the whole log, so a lost hand-over before it moves credit (xreview r1)', async () => {
    const h = harness([gap('r', NOW - 9 * 86_400_000, 1), ...life().map((e, i) => ({ ...e, seq: i + 2 }))], { status: 'completed' });
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/roster/record?days=7' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'history_unreadable' });
  });

  it('a whole log: 200', async () => {
    const h = harness(life(), { status: 'completed' });
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/roster/record?days=7' });
    expect(res.statusCode).toBe(200);
    expect(res.json().runsRead).toBe(1);
  });
});

describe('D4: the gate of record is never replayed across a gap that could hide it', () => {
  // Parked, and the record keeps no gate row: the open gate is replayed from the log. A gap after the last gate frame
  // (here: no gate frame at all) may have lost the gate that is open now.
  const parked = () => [...life(), gap('r', NOW - 30_000, 4), ev('cliUsage', 'r', NOW - 29_000, 5, { ord: 4, attempt: 1 })];

  it('GET /runs/:id/gate: 503 gate_history_unreadable, not 404 "no gate"', async () => {
    const h = harness(parked());
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/gate' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'gate_history_unreadable' });
    expect(res.json().error).toContain('lost 1 record');
  });

  it('a decision with no named ord is refused 503, nothing confirmed', async () => {
    const h = harness(parked());
    const res = await h.app.inject({ method: 'POST', url: '/api/v1/runs/r/gate', payload: { approve: true } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'gate_history_unreadable' });
    expect(h.adapter.confirmGate).not.toHaveBeenCalled();
  });

  it('a gap BEFORE the newest gate frame, even in its millisecond, hides nothing after it: the gate is served (xreview r1)', async () => {
    const h = harness([...life(), gap('r', NOW - 30_000, 4), ev('awaitingHuman', 'r', NOW - 30_000, 5, { ord: 4, prompt: 'approve?', gateKind: 'run_level' })]);
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/gate' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ord: 4 });
  });
});

describe('D6: GET /runs/:id/units/:key/output?attempt=N never says "no attempt N on record" across a gap', () => {
  const gapped = () => [...life(), gap('r', NOW - 30_000, 4), ev('cliUsage', 'r', NOW - 29_000, 5, { ord: 4, attempt: 2 })];
  it('an attempt the gapped log does not show: 503 history_unreadable, not 404', async () => {
    const h = harness(gapped(), { status: 'executing' });
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/units/u4/output?attempt=2' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'history_unreadable' });
    expect(res.json().error).toContain('lost 1 record');
  });

  it('an attempt the log shows is 503 too: a lost later attempt may have overwritten the stored bytes (xreview r1)', async () => {
    const h = harness(gapped(), { status: 'executing' });
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/units/u4/output?attempt=1' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'history_unreadable' });
  });

  it('without a named attempt the output is served with no attempt metadata (unknown, as for an unreadable log)', async () => {
    const h = harness(gapped(), { status: 'executing' });
    const res = await h.app.inject({ method: 'GET', url: '/api/v1/runs/r/units/u4/output' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ output: 'the build output' });
    expect(res.json()).not.toHaveProperty('attempts');
    expect(res.json()).not.toHaveProperty('attempt');
    expect(res.json()).not.toHaveProperty('latestAttempt');
    expect(res.headers['x-wicked-unit-attempt']).toBeUndefined();
  });
});

describe('D7: run facts from a gapped log are never final (crew#1880: nothing from a part is kept)', () => {
  it('runEndedFact: not dated from a gapped terminal log, read again next time, and nothing written to the run-facts file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-2044-facts-'));
    const dbPath = join(dir, 'core.db');
    const adapter = new CoreAdapter({ dbPath, stub: true });
    let reads = 0;
    try {
      (adapter as unknown as { core: Record<string, unknown> })['core']['runEvents'] = async () => {
        reads += 1;
        return JSON.stringify([
          ev('sessionStarted', 'run-gap-7', 1_000, 1, { workflowId: 'bug' }),
          gap('run-gap-7', 2_000, 2),
          ev('sessionCompleted', 'run-gap-7', 3_000, 3),
        ]);
      };
      const view = { session: { id: 'run-gap-7', status: 'completed', problem: 'p', finished_at: 3_000 }, units: [] } as unknown as SessionView;
      expect(await adapter.runEndedFact(view)).toBeNull();
      expect(await adapter.runEndedFact(view)).toBeNull();
      expect(reads).toBe(2);
      await adapter.flushRunFacts();
      const file = `${dbPath}.run-facts.jsonl`;
      expect(existsSync(file) ? readFileSync(file, 'utf8') : '').not.toContain('run-gap-7');
    } finally {
      adapter.close();
      removeScratch(dir);
    }
  });

  it('a launch frame with lost records ahead of it is not the first launch: unknown, on both read paths (xreview r1)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-2044-launch-'));
    const adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
    try {
      (adapter as unknown as { core: Record<string, unknown> })['core']['runEvents'] = async () =>
        JSON.stringify([gap('run-gap-8', 1_000, 1), ev('sessionStarted', 'run-gap-8', 2_000, 2, { workflowId: 'later-life' }), ev('unitDispatched', 'run-gap-8', 3_000, 3, { ord: 1 })]);
      expect(await adapter.launchedWorkflowOfRun('run-gap-8')).toBeUndefined();
    } finally {
      adapter.close();
      removeScratch(dir);
    }
  });

  it('facts found with no gap ahead of them are known and settle, so a terminal gapped log is not re-read for ever', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-2044-settle-'));
    const adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
    let reads = 0;
    try {
      (adapter as unknown as { core: Record<string, unknown> })['core']['runEvents'] = async () => {
        reads += 1;
        return JSON.stringify([
          ev('sessionStarted', 'run-gap-9', 1_000, 1, { workflowId: 'bug' }),
          ev('sessionCompleted', 'run-gap-9', 2_000, 2),
          gap('run-gap-9', 2_500, 3),
          ev('learningsProposed', 'run-gap-9', 3_000, 4),
        ]);
      };
      const view = { session: { id: 'run-gap-9', status: 'completed', problem: 'p', finished_at: 2_000 }, units: [] } as unknown as SessionView;
      expect(await adapter.runEndedFact(view)).toBe(2_000);
      expect(await adapter.runEndedFact(view)).toBe(2_000);
      expect(reads).toBe(1);
    } finally {
      adapter.close();
      removeScratch(dir);
    }
  });
});

describe('D8: a cost from a gapped log is unknown, never an undercount', () => {
  const view = { session: { id: 'r', status: 'completed' }, units: [{ id: 'r:u1', ord: 1, status: 'done', assigned_cli: 'claude' }] } as unknown as SessionView;
  const priced = [ev('unitDispatched', 'r', 1, 1, { ord: 1, attempt: 0 }), ev('cliUsage', 'r', 2, 2, { ord: 1, attempt: 0, costUsd: 0.5, cli: 'claude' })];

  it('runCostFromEvents (proposal cards, detect): null', () => {
    expect(runCostFromEvents(view, priced as unknown as Array<Record<string, unknown>>)).toBe(0.5);
    expect(runCostFromEvents(view, [...priced, gap('r', 3, 3), ev('sessionCompleted', 'r', 4, 4)] as unknown as Array<Record<string, unknown>>)).toBeNull();
  });

  it('foldRunCost (the needs fold\'s run costs): unknown cost and tokens', () => {
    expect(foldRunCost(priced as never)).toMatchObject({ costUsd: 0.5 });
    expect(foldRunCost([...priced, gap('r', 3, 3), ev('sessionCompleted', 'r', 4, 4)] as never)).toEqual({ costUsd: null, tokens: null });
  });

  it('runUsageCost (GET /runs/:id cost fields): null, so the fields stay absent', () => {
    expect(runUsageCost(view, priced as never)).toMatchObject({ cost_usd: 0.5 });
    expect(runUsageCost(view, [...priced, gap('r', 3, 3), ev('sessionCompleted', 'r', 4, 4)] as never)).toBeNull();
  });
});

describe('D9: default evals take no case from a gapped run\'s log', () => {
  it('a floor escalation whose floor record was lost is not captured as a floor case', async () => {
    const events = [
      ev('unitDispatched', 'r', 1, 1, { ord: 2, attempt: 0 }),
      gap('r', 2, 2), // the repo-checks floor of this attempt was lost
      ev('gateEscalated', 'r', 3, 3, { ord: 2, attempt: 0, denialSource: 'repo_checks', condition: 'repo_checks_failed' }),
    ];
    const cases = await gatherCases(
      {
        runs: async () => [{ session: { id: 'r', workflow_id: 'bug', status: 'completed' }, units: [] }] as never,
        events: async () => events as never,
        decisions: () => [],
        replay: {} as never,
      },
      { baseline: false },
    );
    expect(cases.filter((c) => c.id.startsWith('floor-class:r:'))).toEqual([]);
    // The run takes no part at all (xreview r1): no case of any kind names it.
    expect(cases.filter((c) => c.id.includes(':r:') || c.id.endsWith(':r'))).toEqual([]);
  });
});

describe('D10: the review\'s run facts count a gapped run from its record only, and say so', () => {
  it('eventsUnreadable', async () => {
    const created = NOW - 3_600_000;
    const facts = await collectRunFacts(
      {
        sessionsDetail: async () => [{ session: { id: 'r', workflow_id: 'bug', status: 'completed', created_at: created }, units: [] }] as never,
        runEvents: async () => [ev('sessionStarted', 'r', created, 1), gap('r', created + 1, 2), ev('sessionCompleted', 'r', created + 2, 3)] as never,
      },
      { startMs: NOW - 86_400_000, endMs: NOW },
      NOW,
      () => undefined,
    );
    expect(facts).toHaveLength(1);
    expect(facts[0]!.eventsUnreadable).toBe(true);
  });
});

describe('D11: discovery holds a gapped run as unknown, never as a run that did nothing', () => {
  it('unknown, counted unreadable', async () => {
    const source = makeDiscoverySource({
      dbPath: undefined,
      runsOf: () => ['r'],
      sessions: async () => [{ session: { id: 'r', workflow_id: 'feature', status: 'completed', created_at: NOW - 1000, repo_ref: null }, units: [] }] as never,
      runEvents: async () => [ev('sessionStarted', 'r', NOW - 1000, 1), gap('r', NOW - 900, 2), ev('sessionCompleted', 'r', NOW - 800, 3)],
      workOutput: async () => null,
      repos: async () => [],
      now: () => NOW,
    });
    const snap = await source('p');
    expect(snap.unreadable).toBe(1);
    expect(snap.runs[0]).toMatchObject({ run_id: 'r', unknown: true });
  });
});

describe('D12: the QE acceptance window of a gapped log is unknown (links nothing)', () => {
  it('logUnreadable names the lost records', () => {
    const w = runWindowFromEvents([ev('sessionStarted', 'r', 1, 1), gap('r', 2, 2), ev('sessionCompleted', 'r', 3, 3)], 'r');
    expect(w).toMatchObject({ runId: 'r', startedAt: null, finishedAt: null });
    expect(w.logUnreadable).toContain('lost 1 record');
  });
});

describe('D12b: QE conformance never verifies enforcement across a gap (xreview r1)', () => {
  it('a clean fold of the rest is "unverifiable", never "enforced"', () => {
    const armed = ev('governanceContextArmed', 'r', 1, 1, { ord: 1, attempt: 0 });
    expect(resolveEnforcement([armed, gap('r', 2, 2), ev('unitCompleted', 'r', 3, 3, { ord: 1 })]).status).toBe('unverifiable');
  });
});

describe('D14: boot resume rests on the tail only (already right)', () => {
  // A lost tail is not marked until the next record lands: the read REJECTS (item 2: not resumed, logged). A gap ahead
  // of a landed runOrphaned lost nothing after the tail, so the run is resumed.
  it('a gap ahead of a landed runOrphaned: resumed', async () => {
    const resumeRun = vi.fn(async () => 'executing');
    const result = await resumeOrphanedRuns(
      {
        sessionsDetail: async () => [{ session: { id: 'r', status: 'executing' }, units: [] }] as never,
        runEvents: async () => [ev('sessionStarted', 'r', 1, 1), gap('r', 2, 2), ev('runOrphaned', 'r', 3, 3, { ord: 1 })],
        resumeRun,
      } as never,
      { record: vi.fn() } as never,
      { id: 'boot', kind: 'system', trust: 'operator' } as never,
      () => undefined,
    );
    expect(resumeRun).toHaveBeenCalledWith('r');
    expect(result.resumed).toHaveLength(1);
  });
});

describe('crew#2024 item 3: the gap entry is a type of its own, so a timeline can name it', () => {
  // The exact line wicked-core's writer puts in the file (core src/event_log.rs `gap_record` and its own read test's
  // fixture line), parsed the way the adapter parses `runEvents` (adapter.ts: JSON.parse ... as RecordedEvent[]).
  const coreLine = '{"type":"eventLogGap","session":"c","reason":"writeFailed","dropped":1,"seq":4,"ts":900}';
  const read = (JSON.parse(`[${coreLine},{"type":"unitDispatched","session":"c","ord":0,"seq":5,"ts":901}]`) as RecordedEvent[]);

  it('isEventLogGap accepts core\'s own gap record and nothing else; lostFrom reads the same one', () => {
    expect(read.map((e) => isEventLogGap(e))).toEqual([true, false]);
    expect(isEventLogGap({ type: 'eventLogGapx', ts: 1, seq: 1 } as RecordedEvent)).toBe(false);
    expect(lostFrom(read)).toEqual([{ ts: 900, seq: 4, dropped: 1 }]);
  });

  it('narrowing gives the entry\'s own fields their types', () => {
    const e = read[0]!;
    // @ts-expect-error on a plain recorded frame `dropped` is only `unknown` (CoreEvent's index signature)
    const loose: number = e.dropped;
    void loose;
    if (!isEventLogGap(e)) throw new Error('core\'s gap record did not narrow');
    const lost: EventLogGapEntry = e;
    const dropped: number = lost.dropped;
    const reason: 'writeFailed' = lost.reason;
    const session: string = lost.session;
    expect({ dropped, reason, session, seq: lost.seq, ts: lost.ts }).toEqual({ dropped: 1, reason: 'writeFailed', session: 'c', seq: 4, ts: 900 });
  });
});
