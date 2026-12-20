// c-weekly-review (turn preview): a read PINNED TO A CANDIDATE. The executor takes the candidate's checked files instead of an
// accepted version's; the plan, the lock and contract checks and the read-only source access are the same. The weekly tracker
// fixture's hit log shows only reads, and that the head's own files are not what answered.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppQuery } from '../src/core/types.js';
import { startWeeklyTracker } from './fixtures/weekly-review/tracker.mjs';
import { appsHarness, type Harness, PRIYA, specWith } from './support/apps-harness.js';

const LOOP = { allow: ['127.0.0.0/8'] };
const open: AppQuery = { id: 'open_items', source: 'harbor', kind: 'rest', rowPath: '$.data.items[*]', output: [{ name: 'id', type: 'string' }, { name: 'title', type: 'string' }] };
const text = JSON.stringify({ tool: 'listTasks', args: { status: { kind: 'literal', value: 'open' } } });

describe('a query read against a candidate, not the head', () => {
  let h: Harness;
  let fx: Awaited<ReturnType<typeof startWeeklyTracker>>;
  beforeAll(async () => {
    fx = await startWeeklyTracker();
    h = await appsHarness();
    await h.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
    await h.newApp('weekly');
    expect((await h.land('weekly', specWith([open], []), { open_items: text })).status).toBe(200);
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    await fx?.close();
  });

  it('answers from the candidate files even after the head moved to a spec that no longer has the query; reads only', async () => {
    const candidate = await h.store.acceptedFiles('weekly', 2); // stands for a checked candidate: its files, its lock
    expect((await h.land('weekly', specWith([], []), {})).status).toBe(200); // the head now has no query at all
    await expect(h.executor.runQuery({ app: 'weekly', version: 3, query: 'open_items', actor: PRIYA })).rejects.toMatchObject({ code: 'unknown_query' });
    const before = fx.hits.length;
    const r = await h.executor.runQuery({ app: 'weekly', version: 3, query: 'open_items', actor: PRIYA, candidate: { files: candidate.files, tree: candidate.tree } });
    expect(r.rows.length).toBe(12);
    const sent = fx.hits.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((x: { method: string }) => x.method === 'GET')).toBe(true);
    expect(fx.commits).toBe(0);
  });

  it('an unknown query of the candidate is 404 and sends nothing', async () => {
    const candidate = await h.store.acceptedFiles('weekly', 2);
    const before = fx.hits.length;
    await expect(h.executor.runQuery({ app: 'weekly', version: 3, query: 'nope', actor: PRIYA, candidate: { files: candidate.files, tree: candidate.tree } })).rejects.toMatchObject({ code: 'unknown_query' });
    expect(fx.hits.length).toBe(before);
  });
});
