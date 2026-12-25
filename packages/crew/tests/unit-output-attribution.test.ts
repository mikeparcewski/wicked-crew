import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { SessionView, UnitStatus, WorkUnit } from '../src/core/types.js';
import type { FastifyInstance } from 'fastify';
import { attributeStored, storedAttempt, type CapturedAttempt } from '../src/api/unit-output.js';
import { withRunViews } from './support/run-views.js';

// crew#848 follow-up (live c02 shape): the stored transcript is attempt 3's 390 bytes of worker-failure text while the
// log has ok 0 (2468 B), ok 1 (3384 B), failed 2 (1321 B), failed 3 (390 B). Synthetic text, same byte counts.

const RUN = 'run-unit-output-01';

// ── Fixtures ───────────────────────────────────────────────────────────────────

function unit(partial: { ord: number; id: string; status: UnitStatus; denial_reason?: string | null }): WorkUnit {
  return {
    id: partial.id,
    session_id: RUN,
    ord: partial.ord,
    description: `phase ${partial.ord}`,
    stage: 'build',
    assigned_cli: 'claude',
    assigned_invocation: null,
    council_task_ref: null,
    routing: null,
    denial_reason: partial.denial_reason ?? null,
    phase_ref: null,
    conformance_ref: null,
    phase_status: null,
    collection_scope: null,
    status: partial.status,
  };
}

/** A workflow run: units keyed `<run>:<phase_id>`, ord 3 rejected — the FINDING-006 shape. */
function workflowRun(): SessionView {
  return {
    session: {
      id: RUN,
      workflow_id: 'onboard',
      problem: 'onboard the repo',
      entity_mode: 'shared',
      collection_scope: null,
      clis: ['claude'],
      status: 'failed',
      human_confirm: 'none',
      unit_ix: 3,
      attempt: 1,
      workdir: null,
      repo_ref: null,
    extra_write_roots: [],
    archived_at: null,
    archive_note: null,
    },
    units: [
      unit({ ord: 6, id: `${RUN}:build`, status: 'rejected', denial_reason: 'Worker FAILED on unit 6 (triage: nonzero exit)' }),
    ],
  };
}


const text = (n: number, tag: string) => (tag + ' ').repeat(Math.ceil(n / (tag.length + 1))).slice(0, n);
const A0 = text(2468, 'zero'); const A1 = text(3384, 'one'); const A2 = text(1321, 'two'); const A3 = text(390, 'three');
const cap = (attempt: number, outputBytes: number, stepStatus: string) => ({ type: 'unitOutputCaptured', session: RUN, ord: 6, attempt, outputBytes, stepStatus, seq: attempt, ts: 0 });
const C02 = [cap(0, 2468, 'ok'), cap(1, 3384, 'ok'), cap(2, 1321, 'failed'), cap(3, 390, 'failed')];
const BY: Record<number, string> = { 0: A0, 1: A1, 2: A2, 3: A3 };
const apps: FastifyInstance[] = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); });

async function appWith(stored: string | null, events: unknown[], transcript?: (unit: string, attempt?: number) => unknown): Promise<FastifyInstance> {
  const adapter: Record<string, Mock> = {
    sessionsDetail: vi.fn().mockResolvedValue([workflowRun()]),
    workOutput: vi.fn().mockResolvedValue(stored),
    sessions: vi.fn().mockResolvedValue([RUN]),
    runEvents: vi.fn().mockResolvedValue(events),
  };
  if (transcript) adapter['unitTranscript'] = vi.fn().mockImplementation(async (u: string, a?: number) => transcript(u, a));
  const app = Fastify({ logger: false });
  registerRoutes(app, withRunViews(adapter as unknown as CoreAdapter), new GateCache(), new ElicitationCache());
  await app.ready();
  apps.push(app);
  return app;
}
const get = async (app: FastifyInstance, q = '') => {
  const res = await app.inject({ method: 'GET', url: `/api/v1/runs/${RUN}/units/build/output${q}` });
  return { code: res.statusCode, attempt: res.headers['x-wicked-unit-attempt'], body: res.json<Record<string, unknown>>() };
};
/** The engine's per-attempt records (core#791): attempt n's own bytes; the resolution (default) read is the stored text. */
const engine = (stored: string, storedAttemptNo: number) => (_u: string, attempt?: number) => {
  const n = attempt ?? storedAttemptNo;
  const output = attempt === undefined ? stored : BY[n];
  return output === undefined ? null : { unit_id: `${RUN}:build`, resolution: n === 3 ? 'rejected' : 'superseded', partial: n >= 2 || n !== storedAttemptNo, phase_status: n >= 2 ? 'failed' : 'ok', output, attempt: n, attempts: [0, 1, 2, 3] };
};

describe('c02 shape without unitTranscript (older core): length attribution that never guesses', () => {
  it('the stored 390 B is attempt 3 only: default and ?attempt=3 serve it labelled 3, not superseded', async () => {
    const app = await appWith(A3, C02);
    const d = await get(app);
    expect(d.body).toMatchObject({ output: A3, attempt: 3, latestAttempt: 3 });
    expect(d.body['superseded']).toBeUndefined();
    expect(d.attempt).toBe('3');
    expect((await get(app, '?attempt=3')).body).toMatchObject({ output: A3, attempt: 3 });
  });
  it('?attempt=1 honestly answers unavailable instead of serving attempt 3 bytes', async () => {
    const r = await get(await appWith(A3, C02), '?attempt=1');
    expect(r.body['output']).toBeNull();
    expect(r.body['attempt']).toBe(1);
    expect(String(r.body['outputUnavailable'])).toContain('not retained');
  });
  it('equal lengths: a failed attempt that shares its length with a folded one, or with another failed one, is ambiguous and unlabelled', async () => {
    const same = text(390, 'x');
    for (const events of [
      [cap(0, 390, 'ok'), cap(1, 3384, 'ok'), cap(2, 390, 'failed')],
      [cap(0, 2468, 'ok'), cap(1, 390, 'failed'), cap(2, 390, 'failed')],
    ]) {
      const app = await appWith(same, events);
      const d = await get(app);
      expect(d.body['output']).toBe(same);
      expect(d.body['attempt']).toBeUndefined();
      expect(d.body['superseded']).toBeUndefined();
      expect(d.attempt).toBeUndefined();
      const a = await get(app, '?attempt=1');
      expect(a.body['output']).toBeNull();
      expect(String(a.body['outputUnavailable'])).toContain('cannot be attributed');
    }
  });
});

describe('c02 shape with unitTranscript: the engine labels and retains attempts', () => {
  it('default read is labelled by the engine and not superseded; the length is not consulted', async () => {
    const app = await appWith(A3, C02, engine(A3, 3));
    expect((await get(app)).body).toMatchObject({ output: A3, attempt: 3, latestAttempt: 3 });
    // equal lengths make no difference when the engine can say
    const same = text(390, 'x');
    const eq = await appWith(same, [cap(0, 390, 'ok'), cap(1, 390, 'failed')], (_u, a) => ({ unit_id: `${RUN}:build`, resolution: 'rejected', partial: true, output: same, attempt: a ?? 1 }));
    expect((await get(eq)).body).toMatchObject({ output: same, attempt: 1 });
  });
  it('?attempt=3 serves the retained partial of the failed attempt, flagged; ?attempt=1 serves attempt 1 own bytes', async () => {
    const app = await appWith(A3, C02, engine(A3, 3));
    expect((await get(app, '?attempt=3')).body).toMatchObject({ output: A3, attempt: 3, partial: true, stepStatus: 'failed' });
    const one = await get(app, '?attempt=1');
    expect(one.body).toMatchObject({ output: A1, attempt: 1 });
    expect(one.attempt).toBe('1');
    expect((await get(app, '?attempt=2')).body).toMatchObject({ output: A2, attempt: 2 });
  });
  it('an attempt the engine retained nothing for is unavailable, never another attempt bytes', async () => {
    const app = await appWith(A3, C02, (_u, a) => (a === 0 ? null : engine(A3, 3)(_u, a)));
    const r = await get(app, '?attempt=0');
    expect(r.body['output']).toBeNull();
    expect(r.body['attempt']).toBe(0);
  });
});

describe('unchanged behaviour (equivalences)', () => {
  const at = (...rows: Array<[number, number | null, string | null]>): CapturedAttempt[] => rows.map(([attempt, outputBytes, stepStatus]) => ({ attempt, outputBytes, stepStatus }));
  it('a unique folded exact match, latest folded among equal folded, and the last-folded fallback are as before', () => {
    expect(storedAttempt(at([0, 3, 'ok'], [1, 9, 'ok']), 'abc')).toBe(0);
    expect(storedAttempt(at([0, 3, 'ok'], [1, 3, 'ok']), 'abc')).toBe(1);
    expect(storedAttempt(at([0, 9, 'ok'], [1, 5897, 'timed_out']), 'abc')).toBeNull();
    expect(storedAttempt(at([0, null, 'ok'], [1, 5897, 'timed_out']), 'abc')).toBe(0);
    expect(storedAttempt(at([0, 9, 'timed_out']), 'abc')).toBeNull();
    expect(storedAttempt(at([0, null, 'ok'], [1, null, 'ok']), 'abc')).toBe(1);
    expect(storedAttempt(at([0, 3, 'ok'], [1, 3, null]), 'abc')).toBe(0);
    expect(storedAttempt(at([0, 3, null], [1, 3, null]), 'abc')).toBe(1);
  });
  it('a zero-byte stored text never claims a failed attempt; an unmatched failed attempt changes nothing', () => {
    expect(attributeStored(at([0, 5, 'ok'], [1, 0, 'failed']), '')).toEqual({ attempt: null, ambiguous: false });
    expect(attributeStored(at([0, 0, 'ok'], [1, 0, 'failed']), '')).toEqual({ attempt: 0, ambiguous: false });
    expect(attributeStored(at([0, 3, 'ok'], [1, 3, 'failed']), 'abc')).toEqual({ attempt: null, ambiguous: true });
    expect(attributeStored(at([0, 3, 'ok'], [1, 9, 'failed']), 'abc')).toEqual({ attempt: 0, ambiguous: false });
  });
  it('the existing crew#848 shape (stored attempt 0, attempt 1 timed out with a different length) is served exactly as before', async () => {
    const app = await appWith(A0, [cap(0, 2468, 'ok'), cap(1, 5897, 'timed_out')]);
    const d = await get(app);
    expect(d.body).toMatchObject({ output: A0, attempt: 0, latestAttempt: 1, superseded: true });
    expect(String(d.body['latestUnavailable'])).toContain('Attempt 1 of unit 6 ended timed_out after 5897 bytes');
    const a1 = await get(app, '?attempt=1');
    expect(a1.body['output']).toBeNull();
    expect(String(a1.body['outputUnavailable'])).toContain('?attempt=0');
  });
});

describe('v2: header only when serving, fail closed on foreign records, explicit mismatch, unreadable log', () => {
  const res = async (app: FastifyInstance, q = '') => app.inject({ method: 'GET', url: `/api/v1/runs/${RUN}/units/build/output${q}` });
  it('an unavailable answer never carries X-Wicked-Unit-Attempt (engine and length paths)', async () => {
    const viaEngine = await appWith(A3, C02, (_u, a) => (a === 1 ? null : engine(A3, 3)(_u, a)));
    const r1 = await res(viaEngine, '?attempt=1');
    expect(r1.json<Record<string, unknown>>()['output']).toBeNull();
    expect(r1.headers['x-wicked-unit-attempt']).toBeUndefined();
    const viaLength = await res(await appWith(A3, C02), '?attempt=1');
    expect(viaLength.json<Record<string, unknown>>()['output']).toBeNull();
    expect(viaLength.headers['x-wicked-unit-attempt']).toBeUndefined();
    expect((await res(viaEngine, '?attempt=3')).headers['x-wicked-unit-attempt']).toBe('3');
  });
  it('a record for another unit is "no record": nothing foreign is served and nothing is labelled', async () => {
    const foreign = (u: string, a?: number) => ({ ...(engine(A3, 3)(u, a) as object), unit_id: 'other-run:build', output: 'foreign transcript' });
    const app = await appWith(A3, C02, foreign);
    const named = await res(app, '?attempt=3');
    expect(named.body).not.toContain('foreign transcript');
    expect(named.json<Record<string, unknown>>()['output']).toBeNull();
    expect(named.headers['x-wicked-unit-attempt']).toBeUndefined();
    const head = await res(app);
    expect(head.json<Record<string, unknown>>()['attempt']).toBeUndefined();
    expect(head.headers['x-wicked-unit-attempt']).toBeUndefined();
    expect(head.body).not.toContain('foreign transcript');
    // matching unit, a different attempt number: also refused
    const wrongAttempt = await appWith(A3, C02, (u, a) => ({ ...(engine(A3, 3)(u, a) as object), attempt: 9, output: 'other attempt text' }));
    expect((await res(wrongAttempt, '?attempt=1')).body).not.toContain('other attempt text');
  });
  it('an explicit byte mismatch is not attributed to the last folded attempt', async () => {
    const app = await appWith('some stored text of another length', [cap(0, 2468, 'ok'), cap(1, 3384, 'ok')]);
    const d = await res(app);
    expect(d.json<Record<string, unknown>>()['attempt']).toBeUndefined();
    expect(d.json<Record<string, unknown>>()['superseded']).toBeUndefined();
    expect(d.headers['x-wicked-unit-attempt']).toBeUndefined();
  });
  it('an unreadable log keeps its semantics: a named attempt is 503; the output is served without attempt metadata, engine or not', async () => {
    const adapter: Record<string, Mock> = {
      sessionsDetail: vi.fn().mockResolvedValue([workflowRun()]), workOutput: vi.fn().mockResolvedValue(A3), sessions: vi.fn().mockResolvedValue([RUN]),
      runEvents: vi.fn().mockRejectedValue(new Error('offline log')), unitTranscript: vi.fn().mockImplementation(async (u: string, a?: number) => engine(A3, 3)(u, a)),
    };
    const app = Fastify({ logger: false });
    registerRoutes(app, withRunViews(adapter as unknown as CoreAdapter), new GateCache(), new ElicitationCache());
    await app.ready(); apps.push(app);
    expect((await res(app, '?attempt=1')).statusCode).toBe(503);
    const d = await res(app);
    expect(d.statusCode).toBe(200);
    expect(d.json<Record<string, unknown>>()).toMatchObject({ output: A3 });
    expect(d.json<Record<string, unknown>>()['attempt']).toBeUndefined();
    expect(d.json<Record<string, unknown>>()['attempts']).toBeUndefined();
    expect(d.headers['x-wicked-unit-attempt']).toBeUndefined();
    expect(adapter['unitTranscript']).not.toHaveBeenCalled();
  });
  it('an engine record with blank output is not described as "one transcript per unit, not retained"', async () => {
    const app = await appWith(A3, C02, (u, a) => (a === 2 ? { unit_id: `${RUN}:build`, resolution: 'unresolved', partial: true, phase_status: 'failed', attempt: 2, attempts: [0, 1, 2, 3] } : engine(A3, 3)(u, a)));
    const r = await res(app, '?attempt=2');
    const b = r.json<Record<string, unknown>>();
    expect(b['output']).toBeNull();
    expect(String(b['outputUnavailable'])).toContain('output text is empty');
    expect(String(b['outputUnavailable'])).not.toContain('not retained');
    expect(String(b['outputUnavailable'])).not.toContain('one transcript per unit');
    expect(r.headers['x-wicked-unit-attempt']).toBeUndefined();
    const none = (await res(await appWith(A3, C02, (u, a) => (a === 1 ? null : engine(A3, 3)(u, a))), '?attempt=1')).json<Record<string, unknown>>();
    expect(String(none['outputUnavailable'])).toContain('returned no record');
    expect(String(none['outputUnavailable'])).not.toContain('one transcript per unit');
  });
  it('a failed engine read of an attempt fails closed (no fall back to length for a named attempt)', async () => {
    const app = await appWith(A3, C02, () => { throw new Error('transient'); });
    const r = await res(app, '?attempt=3');
    expect(r.statusCode).toBe(503);
    expect(r.json<Record<string, unknown>>()).toMatchObject({ code: 'transcript_unreadable' });
    expect(r.body).not.toContain('returned no record');
    expect(r.headers['x-wicked-unit-attempt']).toBeUndefined();
    // the default read stays 200, unlabelled
    const d = await res(app);
    expect(d.statusCode).toBe(200);
    expect(d.json<Record<string, unknown>>()['attempt']).toBeUndefined();
    expect(d.headers['x-wicked-unit-attempt']).toBeUndefined();
  });
  it('v2.1 W3: an engine attempt number the log does not know is no label (no header, no attempt field)', async () => {
    const app = await appWith(A3, C02, (u, a) => ({ ...(engine(A3, 3)(u, a) as object), attempt: a ?? 7 }));
    const d = await res(app);
    expect(d.json<Record<string, unknown>>()['attempt']).toBeUndefined();
    expect(d.json<Record<string, unknown>>()['output']).toBe(A3);
    expect(d.headers['x-wicked-unit-attempt']).toBeUndefined();
    expect(d.json<Record<string, unknown>>()['superseded']).toBeUndefined();
  });
  it('v2.1 W5: the default read of a rejected head says partial; a resolved head and the other paths add nothing', async () => {
    const rejected = await res(await appWith(A3, C02, engine(A3, 3)));
    expect(rejected.json<Record<string, unknown>>()).toMatchObject({ output: A3, attempt: 3, partial: true });
    const resolved = await res(await appWith(A1, [cap(0, 2468, 'ok'), cap(1, 3384, 'ok')], (u, a) => ({ unit_id: `${RUN}:build`, resolution: 'resolved', partial: false, output: A1, attempt: a ?? 1, attempts: [0, 1] })));
    expect(resolved.json<Record<string, unknown>>()['partial']).toBeUndefined();
    expect(resolved.json<Record<string, unknown>>()).toMatchObject({ output: A1, attempt: 1 });
    const noEngine = await res(await appWith(A3, C02));
    expect(noEngine.json<Record<string, unknown>>()['partial']).toBeUndefined();
  });
});
