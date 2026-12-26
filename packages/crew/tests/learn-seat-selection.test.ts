// Background Learn seat selection: the distil of a finished run and the scheduled Learn refresh draw from the seats new work may
// use (newWorkSeats, the default opt-in rule, the person's exclusions, standing and health), never from the raw roster; the distil
// seat is never a builder of the run it reads; unreadable settings and an empty pool park or refuse the work, never launch.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionView } from 'wicked-crew-api-types';
import { AuditLog } from '../src/api/audit.js';
import { RunTimingIndex } from '../src/api/run-timing-index.js';
import { backgroundSeatPool, seatExclusion } from '../src/core/background-seats.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { LaunchRunInput } from '../src/core/types.js';
import { DISTILL_FILE, FILED_FILE, HANDOFF_FILE, RunLearningsService } from '../src/learnings/service.js';
import { LearnScheduleStore } from '../src/learn/schedule-store.js';
import { LearnScheduler } from '../src/learn/scheduler.js';
import { removeScratch } from './setup/scratch.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) removeScratch(d); });
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'learn-seat-')); dirs.push(d); return d; };
const settle = () => new Promise((r) => setTimeout(r, 30));

const seat = (key: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ key, council_eligible: true, work_eligible: true, health: { status: 'active' }, ...over });
const keys = (pool: { seats: Array<Record<string, unknown>> }): string[] => pool.seats.map((s) => String(s['key']));
const ROSTER = [seat('claude'), seat('codex'), seat('opencode')];
const picks = (v: readonly string[] | null) => async () => v;

describe('backgroundSeatPool: each rule alone and combined', () => {
  it('no setting: the default launch rule (OpenCode, an opt-in seat, is left out while another seat can work); order kept', async () => {
    expect(keys(await backgroundSeatPool(ROSTER))).toEqual(['claude', 'codex']);
    expect(keys(await backgroundSeatPool(ROSTER, picks(null)))).toEqual(['claude', 'codex']);
  });
  it('an opt-in seat stays only when it is the only seat that can work (the product-wide default rule)', async () => {
    const out = { council_eligible: false, work_eligible: false };
    const only = [seat('claude', out), seat('codex', out), seat('opencode')];
    expect(keys(await backgroundSeatPool(only))).toEqual(['opencode']);
  });
  it('newWorkSeats picks exactly those seats, in roster order; naming OpenCode is the opt-in', async () => {
    expect(keys(await backgroundSeatPool(ROSTER, picks(['codex'])))).toEqual(['codex']);
    expect(keys(await backgroundSeatPool(ROSTER, picks(['opencode', 'claude'])))).toEqual(['claude', 'opencode']);
  });
  it('a pick never widens: a picked seat that is excluded or unavailable stays out, and an empty pick means none', async () => {
    const r = [seat('claude'), seat('codex', { work_eligible: false }), seat('opencode')];
    expect((await backgroundSeatPool(r, picks(['codex']))).seats).toEqual([]);
    const empty = await backgroundSeatPool(ROSTER, picks([]));
    expect(empty.seats).toEqual([]); expect(empty.why).toMatch(/turned off for every seat/);
    const unknown = await backgroundSeatPool(ROSTER, picks(['nope']));
    expect(unknown.seats).toEqual([]); expect(unknown.why).toMatch(/nope/);
  });
  it('a picked seat that may work but not vote is used; the right to vote decides only when the right to work is not given (crew#2369)', async () => {
    const workOnly = seat('agy', { council_eligible: false, council_ineligible_reason: 'not enabled for council' });
    expect(keys(await backgroundSeatPool([seat('claude'), workOnly], picks(['agy'])))).toEqual(['agy']);
    expect(seatExclusion({ key: 'agy', council_eligible: false, council_ineligible_reason: 'signed out' })).toBe('signed out');
  });
  it('a seat that may not work is left out with its own reason, also when it may vote (crew#2369)', async () => {
    const voter = seat('codex', { work_eligible: false, work_ineligible_reason: 'not eligible for work (a reviewer-only seat)' });
    const pool = await backgroundSeatPool([voter], picks(['codex']));
    expect(pool.seats).toEqual([]); expect(pool.why).toContain('codex: not eligible for work (a reviewer-only seat)');
    const out = { council_eligible: false, council_ineligible_reason: 'signed out', work_eligible: false, work_ineligible_reason: 'signed out' };
    expect(seatExclusion(seat('claude', out))).toBe('signed out');
  });
  it('exclusions and standing: no role, work_eligible false, health not active, no key', async () => {
    for (const [name, over] of [['no role', { council_eligible: false, work_eligible: false }], ['work', { work_eligible: false }], ['health', { health: { status: 'down' } }]] as const) {
      expect(keys(await backgroundSeatPool([seat('claude', over), seat('codex')])), name).toEqual(['codex']);
    }
    expect(seatExclusion({ council_eligible: true })).toBe('no seat key');
    expect(seatExclusion(seat('claude'))).toBeNull();
    expect(keys(await backgroundSeatPool([{ council_eligible: true }, seat('codex')]))).toEqual(['codex']);
  });
  it('FAIL CLOSED: an unreadable setting leaves no seat and says why', async () => {
    const pool = await backgroundSeatPool(ROSTER, async () => { throw new Error('settings file is not JSON'); });
    expect(pool.seats).toEqual([]); expect(pool.why).toMatch(/cannot read which seats new work may use.*not JSON/);
  });
  it('combined: pick + exclusion + default rule in order, and an empty result carries a reason naming each seat', async () => {
    const r = [seat('claude', { work_eligible: false }), seat('codex', { health: { status: 'degraded' } }), seat('opencode')];
    const pool = await backgroundSeatPool(r, picks(['claude', 'codex']));
    expect(pool.seats).toEqual([]); expect(pool.why).toMatch(/claude: not eligible for work/); expect(pool.why).toMatch(/codex: health degraded/);
  });
});

function view(builder: string | string[] = 'claude'): SessionView {
  const builders = Array.isArray(builder) ? builder : [builder];
  return {
    session: { id: 'run-1', status: 'completed', workflow_id: 'bug', problem: 'Fix the login bug', title: 'Fix the login bug', repo_ref: 'acme', project_id: 'proj-a', team: { primary: { cli: builders[0] } } },
    units: builders.map((b, i) => ({ ord: i, role: 'creator', assigned_cli: b, status: 'done' })),
  } as unknown as SessionView;
}
const EVENTS = [{ type: 'workerMessageQueued', ord: 0, message: 'Operator steering: always run the linter before pushing the change' }];

function distillRig(roster: unknown[], opts: { newWorkSeats?: () => Promise<readonly string[] | null>; builder?: string | string[] } = {}) {
  const dir = scratch();
  const launches: LaunchRunInput[] = [];
  const logs: string[] = [];
  const v = view(opts.builder ?? 'claude');
  const svc = new RunLearningsService({
    adapter: {
      sessionsDetail: async () => [v], runView: async (id: string) => (id === 'run-1' ? v : undefined), runEvents: async () => EVENTS,
      seatsForWorkflow: async () => roster,
      launchRun: async (input) => { launches.push(input); return input.sessionId; }, cancelRun: async () => 'cancelled',
    },
    submit: async () => 'p1', listProposals: async () => [], listMemoryContents: async () => [],
    learningsDir: dir, mode: 'distill', log: (m) => logs.push(m), newRunId: () => 'distill-1',
    ...(opts.newWorkSeats !== undefined ? { newWorkSeats: opts.newWorkSeats } : {}),
  });
  return { svc, dir, launches, logs };
}
const seatOf = (l: LaunchRunInput): string[] => (JSON.parse(l.clisJson) as Array<{ key: string }>).map((s) => s.key);
const end = async (h: ReturnType<typeof distillRig>) => { h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' }); await settle(); };
const parkedOf = (h: ReturnType<typeof distillRig>): { parked?: string; distillRunId: unknown } => JSON.parse(readFileSync(join(h.dir, 'run-1', DISTILL_FILE), 'utf8'));

describe('distil seat selection (learnings/service.ts)', () => {
  it('the c02 case: roster [claude, codex, opencode], builder claude -> codex, not opencode', async () => {
    const h = distillRig(ROSTER); await end(h);
    expect(h.launches).toHaveLength(1); expect(seatOf(h.launches[0]!)).toEqual(['codex']);
    expect(existsSync(join(h.dir, 'run-1', HANDOFF_FILE))).toBe(true);
  });
  it('c02 as reported: claude and codex both built the run (writer and checker), OpenCode is the only other seat -> PARKED, never OpenCode', async () => {
    const h = distillRig(ROSTER, { builder: ['claude', 'codex'] }); await end(h);
    expect(h.launches).toHaveLength(0); expect(parkedOf(h).parked).toMatch(/built this run/);
    // the person may still choose OpenCode explicitly: that is their preference, and it is a non-builder
    const picked = distillRig(ROSTER, { builder: ['claude', 'codex'], newWorkSeats: picks(['opencode']) }); await end(picked);
    expect(seatOf(picked.launches[0]!)).toEqual(['opencode']);
  });
  it('positive control: with no setting the ordinary roster behaves as before (first non-builder)', async () => {
    const h = distillRig([seat('claude'), seat('codex')]); await end(h);
    expect(seatOf(h.launches[0]!)).toEqual(['codex']);
    const h2 = distillRig([seat('codex'), seat('claude')], { builder: 'codex' }); await end(h2);
    expect(seatOf(h2.launches[0]!)).toEqual(['claude']);
  });
  it('newWorkSeats is honoured: picking codex, or picking OpenCode explicitly, launches that seat', async () => {
    const a = distillRig(ROSTER, { newWorkSeats: picks(['codex']) }); await end(a); expect(seatOf(a.launches[0]!)).toEqual(['codex']);
    const b = distillRig(ROSTER, { newWorkSeats: picks(['opencode']) }); await end(b); expect(seatOf(b.launches[0]!)).toEqual(['opencode']);
  });
  it('only a builder remains (pick = the builder): PARKED with a reason, nothing launched, retried at recovery', async () => {
    const h = distillRig(ROSTER, { newWorkSeats: picks(['claude']) }); await end(h);
    expect(h.launches).toHaveLength(0);
    const rec = parkedOf(h); expect(rec.distillRunId).toBeNull(); expect(rec.parked).toMatch(/built this run/);
    expect(h.logs.join('\n')).toMatch(/distil parked, .*built this run/);
    expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(false);
  });
  it('only an opt-in seat besides the builder: the default rule leaves it out, so the distil is parked, never launched on it', async () => {
    const h = distillRig([seat('claude'), seat('opencode')]); await end(h);
    expect(h.launches).toHaveLength(0); expect(parkedOf(h).parked).toMatch(/built this run/);
  });
  it('exclusions: a seat the person turned off for work or that is unhealthy is never launched', async () => {
    for (const over of [{ work_eligible: false }, { council_eligible: false, work_eligible: false }, { health: { status: 'down' } }]) {
      const h = distillRig([seat('claude'), seat('codex', over), seat('opencode')]); await end(h);
      expect(h.launches, JSON.stringify(over)).toHaveLength(0); expect(parkedOf(h).parked).toBeTruthy();
    }
  });
  it('a picked seat that may work but not vote collects the learnings (crew#2369)', async () => {
    const h = distillRig([seat('claude'), seat('agy', { council_eligible: false })], { newWorkSeats: picks(['agy']) }); await end(h);
    expect(seatOf(h.launches[0]!)).toEqual(['agy']);
  });
  it('unreadable settings fail closed: parked with the reason, nothing launched', async () => {
    const h = distillRig(ROSTER, { newWorkSeats: async () => { throw new Error('settings file unreadable'); } }); await end(h);
    expect(h.launches).toHaveLength(0); expect(parkedOf(h).parked).toMatch(/cannot read which seats new work may use.*unreadable/);
  });
  it('a parked distil is tried again at the next recovery and launches once a seat is allowed', async () => {
    let pick: readonly string[] | null = ['claude'];
    const h = distillRig(ROSTER, { newWorkSeats: async () => pick }); await end(h);
    expect(h.launches).toHaveLength(0);
    pick = ['codex']; await h.svc.recover(); await settle();
    expect(h.launches).toHaveLength(1); expect(seatOf(h.launches[0]!)).toEqual(['codex']);
  });
});

const T0 = new Date('2026-10-11T00:00:00Z');
const H = 3_600_000;
function learnRig(roster: unknown[], newWorkSeats?: () => Promise<readonly string[] | null>) {
  const dir = scratch();
  const store = new LearnScheduleStore(join(dir, 'learn-schedules.json'));
  store.put({ repoRef: 'r1', slug: 'a', topic: 'topic a', everyHours: 24 }, T0);
  const launches: Record<string, unknown>[] = [];
  let clock = new Date(T0.getTime() + 25 * H);
  const audit = new AuditLog(join(dir, 'audit.log'), () => undefined);
  const scheduler = new LearnScheduler({
    store,
    adapter: {
      listRepos: async () => [{ id: 'r1', name: 'demo', root_path: '/repos/demo', default_branch: 'main', registered_at: 0 }],
      sessionsDetail: async () => [], seatsForWorkflow: async () => roster,
      launchRun: async (input: Record<string, unknown>) => { launches.push(input); return `run-${launches.length}`; },
    } as unknown as Pick<CoreAdapter, 'listRepos' | 'sessionsDetail' | 'seatsForWorkflow' | 'launchRun'>,
    audit, runTimingIndex: new RunTimingIndex(), fileRun: () => undefined, broadcast: () => undefined, log: () => undefined, now: () => clock,
    exec: async () => ({ code: 128, stdout: '', stderr: 'no path' }), env: { PATH: '/bin' }, gardenRoot: () => '/live',
    ...(newWorkSeats !== undefined ? { newWorkSeats } : {}),
  });
  return { store, launches, scheduler, audit, advance: (ms: number) => (clock = new Date(clock.getTime() + ms)) };
}
const clisOf = (l: Record<string, unknown>): string[] => (JSON.parse(String(l['clisJson'])) as Array<{ key: string }>).map((s) => s.key);

describe('scheduled Learn seat selection (learn/scheduler.ts)', () => {
  it('positive control and default rule: the refresh is handed claude and codex, not OpenCode', async () => {
    const r = learnRig(ROSTER); await r.scheduler.sweep();
    expect(r.launches).toHaveLength(1); expect(clisOf(r.launches[0]!)).toEqual(['claude', 'codex']);
  });
  it('newWorkSeats narrows the refresh to the picked seats', async () => {
    const r = learnRig(ROSTER, picks(['codex'])); await r.scheduler.sweep();
    expect(clisOf(r.launches[0]!)).toEqual(['codex']);
  });
  it('an excluded seat is never handed to the engine', async () => {
    const r = learnRig([seat('claude', { work_eligible: false }), seat('codex'), seat('opencode')]); await r.scheduler.sweep();
    expect(clisOf(r.launches[0]!)).toEqual(['codex']);
  });
  it('a picked seat that may work but not vote takes the refresh (crew#2369)', async () => {
    const r = learnRig([seat('claude'), seat('agy', { council_eligible: false })], picks(['agy'])); await r.scheduler.sweep();
    expect(clisOf(r.launches[0]!)).toEqual(['agy']);
  });
  it('unreadable settings, or no allowed seat: REFUSED with the reason (row, backoff, activity trail), nothing launched', async () => {
    for (const mk of [() => learnRig(ROSTER, async () => { throw new Error('settings file unreadable'); }), () => learnRig([seat('claude', { council_eligible: false, work_eligible: false }), seat('codex', { work_eligible: false })])] as const) {
      const r = mk(); await r.scheduler.sweep();
      expect(r.launches).toHaveLength(0);
      const row = r.store.get('r1:a')!;
      expect([row.lastOutcome, row.failures]).toEqual(['refused', 1]); expect(row.lastError).toMatch(/no seat may run this refresh/);
      const told = await r.audit.read({ action: 'schedule.launch_refused' }); expect(told.length).toBe(1);
    }
  });
});
