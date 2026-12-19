// c-weekly-review W-PR2: a staged write keeps ONE Idempotency-Key across prepares. Before this, the key was the
// record id, which changes on every prepare, so a re-prepare after expiry or an `unknown` outcome would have asked the
// tracker for a second task. Real route shapes: the Apps harness, the grant/prepare/run routes, a REST source whose
// OpenAPI document maps the key as a header (tests/fixtures/weekly-review/tracker.mjs).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppAction, AppActionPrepareResponse } from '../src/core/types.js';
import { startWeeklyTracker } from './fixtures/weekly-review/tracker.mjs';
import { appsHarness, type Harness, specWith } from './support/apps-harness.js';

const LOOP = { allow: ['127.0.0.0/8'] };
type Fx = Awaited<ReturnType<typeof startWeeklyTracker>>;

const params = { type: 'object' as const, properties: { title: { type: 'string' as const }, note: { type: 'string' as const } }, required: ['title'] };
const action: AppAction = { id: 'create_followup', kind: 'api', source: 'harbor', call: { kind: 'tool', tool: 'createTask' }, args: { title: { kind: 'param', name: 'title' }, owner: { kind: 'viewer', claim: 'email' } }, params, description: 'Creates one follow-up task' };
const KEY = 'stage0123456789abcdef0123456789ab';

describe('a staged API write keeps one Idempotency-Key', () => {
  let h: Harness;
  let fx: Fx;
  const version = 2;
  beforeAll(async () => {
    fx = await startWeeklyTracker();
    h = await appsHarness();
    await h.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
    await h.newApp('review');
    const r = await h.land('review', specWith([], [action]));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await h.call('POST', '/apps/review/actions/create_followup/grant', { version })).status).toBe(200);
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    await fx?.close();
  });
  const prepare = async (body: Record<string, unknown>) => h.call('POST', '/apps/review/actions/create_followup/prepare', { version, params: { title: 'Chase vendor dates' }, ...body });

  it('today (no key given) each prepare sends its own record id as the key', async () => {
    const a = (await prepare({})).body as unknown as AppActionPrepareResponse;
    const b = (await prepare({})).body as unknown as AppActionPrepareResponse;
    expect(a.record).not.toBe(b.record);
    const keyOf = (p: AppActionPrepareResponse) => (p.card.kind === 'api' ? p.card.args.find((x) => x.name === 'Idempotency-Key')?.value : undefined);
    expect(keyOf(a)).toBe(a.record);
    expect(keyOf(b)).toBe(b.record);
  });

  it('two prepares with one key show and send that key; running both creates ONE task (the target returns the original)', async () => {
    const before = fx.commits;
    const a = await prepare({ idempotencyKey: KEY });
    const b = await prepare({ idempotencyKey: KEY });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const pa = a.body as unknown as AppActionPrepareResponse;
    const pb = b.body as unknown as AppActionPrepareResponse;
    expect(pa.record).not.toBe(pb.record);
    for (const p of [pa, pb]) expect(p.card.kind === 'api' && p.card.args).toContainEqual({ name: 'Idempotency-Key', value: KEY, from: 'crew', label: expect.stringContaining('key') });
    const ra = await h.call('POST', '/apps/review/actions/create_followup/run', { record: pa.record });
    const rb = await h.call('POST', '/apps/review/actions/create_followup/run', { record: pb.record });
    expect(ra.body).toMatchObject({ state: 'succeeded' });
    expect(rb.body).toMatchObject({ state: 'succeeded' });
    expect(fx.commits - before).toBe(1);
    const posts = fx.hits.filter((x: { method: string; key: string | null }) => x.method === 'POST' && x.key === KEY);
    expect(posts).toHaveLength(2);
    expect((rb.body as { result?: { id?: string } }).result).toEqual((ra.body as { result?: unknown }).result);
  });

  it('a malformed key is refused before any card and sends nothing', async () => {
    const r = await prepare({ idempotencyKey: 'short' });
    expect(r.status).toBe(400);
    const before = fx.hits.length;
    expect((await prepare({ idempotencyKey: 'has spaces and is long enough' })).status).toBe(400);
    expect(fx.hits.length).toBe(before);
  });
});
