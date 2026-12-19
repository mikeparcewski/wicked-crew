// c-weekly-review W-PR1: the fixture's own contract. The journey's exactly-once proofs rest on these behaviours.
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM fixture
import { HARBOR_NOTES, HARBOR_TASKS, startWeeklyTracker } from './fixtures/weekly-review/tracker.mjs';

type Fx = Awaited<ReturnType<typeof startWeeklyTracker>>;
let fx: Fx | undefined;
afterEach(async () => {
  await fx?.close();
  fx = undefined;
});
const post = (o: string, key: string | null, body: unknown) =>
  fetch(`${o}/v1/tasks`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key !== null ? { 'idempotency-key': key } : {}) }, body: JSON.stringify(body) });

describe('weekly-review tracker fixture', () => {
  it('is synthetic and bound to loopback', async () => {
    fx = await startWeeklyTracker();
    expect(fx.origin.startsWith('http://127.0.0.1:')).toBe(true);
    expect(HARBOR_TASKS).toHaveLength(12);
    expect(HARBOR_NOTES.length).toBeGreaterThanOrEqual(6);
  });

  it('create twice with one key = one task; the repeat returns the original and says so', async () => {
    fx = await startWeeklyTracker();
    const a = await post(fx.origin, 'k1', { title: 'Follow up' });
    const b = await post(fx.origin, 'k1', { title: 'Follow up' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.headers.get('idempotency-replayed')).toBe('true');
    expect(await b.json()).toEqual(await a.json());
    expect(fx.commits).toBe(1);
    expect(fx.hits.filter((h: { method: string }) => h.method === 'POST')).toHaveLength(2);
  });

  it('a seen key with a different body is 422 and creates nothing; a missing key is 400', async () => {
    fx = await startWeeklyTracker();
    await post(fx.origin, 'k1', { title: 'A' });
    expect((await post(fx.origin, 'k1', { title: 'B' })).status).toBe(422);
    expect((await post(fx.origin, null, { title: 'C' })).status).toBe(400);
    expect(fx.commits).toBe(1);
  });

  it('failAfterCommit: the task exists, the caller got no answer, and lookup by key finds it', async () => {
    fx = await startWeeklyTracker({ failAfterCommit: true });
    await expect(post(fx.origin, 'k2', { title: 'Ambiguous' })).rejects.toThrow();
    expect(fx.commits).toBe(1);
    const found = (await (await fetch(`${fx.origin}/v1/tasks?key=k2`)).json()) as { data: { items: Array<{ title: string }> } };
    expect(found.data.items.map((t) => t.title)).toEqual(['Ambiguous']);
  });

  it('failBeforeCommit: nothing is created and lookup by key is empty', async () => {
    fx = await startWeeklyTracker({ failBeforeCommit: true });
    await expect(post(fx.origin, 'k3', { title: 'Lost' })).rejects.toThrow();
    expect(fx.commits).toBe(0);
    const found = (await (await fetch(`${fx.origin}/v1/tasks?key=k3`)).json()) as { data: { items: unknown[] } };
    expect(found.data.items).toEqual([]);
  });

  it('serves an OpenAPI document that maps the key as a header parameter', async () => {
    fx = await startWeeklyTracker();
    const doc = (await (await fetch(`${fx.origin}/openapi.json`)).json()) as { paths: Record<string, { post: { parameters: Array<{ name: string; in: string }> } }> };
    expect(doc.paths['/tasks']!.post.parameters).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header' }));
  });
});
