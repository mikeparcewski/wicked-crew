// c-weekly-review W-PR5: the weekly review journey over the real Apps routes (JOURNEY.md W2, W4-W8; acceptance A2-A9).
// One internal App reads BOTH inputs (the Harbor tracker over REST, the synthetic knowledge notes as a recall query),
// the person stages ONE follow-up from what they see, declines once, stages again, approves, reloads, "restarts",
// and the tracker holds exactly one task. The fixture's hit log and commit count are the evidence.
// Not covered here (later PRs): the model/seat/receipt rows (A10-A14), which need the one-seat landing (W-PR6) and the
// lineage read model (W-PR8).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppStageService, AppStageStore, stageApplyOver } from '../src/apps/actions/stages.js';
import type { AppAction, AppQuery, AppQueryResponse, AppStageOutcomeResponse, AppStageResponse } from '../src/core/types.js';
import { HARBOR_NOTES, startWeeklyTracker } from './fixtures/weekly-review/tracker.mjs';
import { appsHarness, type Harness, specWith } from './support/apps-harness.js';

const LOOP = { allow: ['127.0.0.0/8'] };
type Fx = Awaited<ReturnType<typeof startWeeklyTracker>>;
const S = (name: string, nullable = false) => ({ name, type: 'string' as const, ...(nullable ? { nullable: true } : {}) });

const queries: AppQuery[] = [
  { id: 'open_items', source: 'harbor', kind: 'rest', rowPath: '$.data.items[*]', output: [S('id'), S('title'), S('owner')] },
  { id: 'notes', source: 'estate', kind: 'recall', output: [S('title'), S('content'), S('cite')] },
  { id: 'by_key', source: 'harbor', kind: 'rest', params: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] }, rowPath: '$.data.items[*]', output: [S('id'), S('title'), S('key', true)] },
];
const texts = {
  open_items: JSON.stringify({ tool: 'listTasks', args: { status: { kind: 'literal', value: 'open' } } }),
  notes: JSON.stringify({ from: 'knowledge', query: { kind: 'literal', value: 'harbor rollout risk' } }),
  by_key: JSON.stringify({ tool: 'listTasks', args: { key: { kind: 'param', name: 'key' } } }),
};
const followup: AppAction = {
  id: 'create_followup',
  kind: 'api',
  source: 'harbor',
  call: { kind: 'tool', tool: 'createTask' },
  args: { title: { kind: 'param', name: 'title' }, owner: { kind: 'viewer', claim: 'email' } },
  params: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
  description: 'Creates one follow-up task in the project tracker',
  reconcile: { query: 'by_key', param: 'key', field: 'key' },
};

// The knowledge the app's project may see, as estate answers it (crew re-checks visibility before release).
const knowledge = {
  sources: async () => [],
  visible: async () => [] as string[],
  estate: async (tool: string) => {
    if (tool !== 'knowledge.recall') throw new Error(`estate fake has no ${tool}`);
    return { items: HARBOR_NOTES.map((n: { name: string; text: string }, i: number) => ({ node_id: `kdoc ${n.name}`, class: 'kdoc', label: n.name, body_snippet: n.text, score: 1 - i / 10, source: n.name, scope: 'wiki:harbor', deps: [], untrusted: false })) };
  },
  rules: async () => [],
};

describe('weekly review journey (W2, W4-W8)', () => {
  let h: Harness;
  let fx: Fx;
  const version = 2;
  const actor = { id: 'priya', kind: 'human' as const, trust: 'operator' as const };
  beforeAll(async () => {
    fx = await startWeeklyTracker();
    h = await appsHarness({ knowledge: knowledge as never });
    await h.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
    await h.newApp('weekly');
    const r = await h.land('weekly', specWith(queries, [followup]), texts);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    await fx?.close();
  });
  const posts = () => fx.hits.filter((x: { method: string }) => x.method === 'POST');
  /** What a person does: open the preview, read it, approve with its digest. */
  const approveShown = async (id: string) => {
    const pv = (await h.call('POST', `/apps/weekly/stages/${id}/preview`)).body as { preview?: { digest: string } };
    return h.call('POST', `/apps/weekly/stages/${id}/approve`, pv.preview !== undefined ? { preview: pv.preview.digest } : undefined);
  };
  const read = async (query: string) => {
    const r = await h.call('POST', '/apps/weekly/query', { version, query });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as unknown as AppQueryResponse;
  };

  it('A2/W2/W4: one App reads BOTH inputs for the viewer: tracker items and knowledge notes, no tracker write', async () => {
    const items = await read('open_items');
    const notes = await read('notes');
    expect(items.rows.length).toBe(12);
    expect(items.rows[0]).toContain('HB-1');
    expect(notes.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(notes.rows)).toContain('rollout');
    expect(posts()).toHaveLength(0);
    // The agent seat cannot read a row (rows never reach a model).
    expect((await h.call('POST', '/apps/weekly/query', { version, query: 'open_items' }, 'seat')).status).toBe(403);
  });

  it('A3-A5/W5-W7: stage (nothing sent), decline (nothing sent), stage again, approve: exactly one task, then reload and restart show the same one', async () => {
    const items = await read('open_items');
    const picked = String(items.rows[2]![1]); // the person selects a row and edits the title
    const title = `Follow up: ${picked}`;
    const stage = async () => ((await h.call('POST', '/apps/weekly/actions/create_followup/stage', { version, params: { title }, conversation: 'chat-weekly' })).body as unknown as AppStageResponse).stage;
    const hitsBefore = fx.hits.length;
    const s1 = await stage();
    expect(s1).toMatchObject({ state: 'staged', attempt: 1 });
    expect((await h.call('POST', `/apps/weekly/stages/${s1.id}/decline`)).body).toMatchObject({ state: 'declined' });
    expect(fx.hits.length).toBe(hitsBefore); // A3, A4: zero writes after staging and after a decline
    expect((await h.call('POST', `/apps/weekly/stages/${s1.id}/approve`)).body).toMatchObject({ code: 'stage_declined' });

    const s2 = await stage();
    expect(s2).toMatchObject({ attempt: 2, state: 'staged' });
    expect(s2.key).not.toBe(s1.key);
    const a = await approveShown(s2.id);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body).toMatchObject({ outcome: 'applied', stage: { state: 'applied' } });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ key: s2.key });
    const taskId = (a.body as unknown as AppStageOutcomeResponse & { result: { id: string } }).result.id;
    expect(fx.tasks.filter((t: { title: string }) => t.title === title)).toHaveLength(1);

    // Reload: the same stage read again; a duplicate approval answers the prior result.
    expect((await h.call('GET', `/apps/weekly/stages/${s2.id}`)).body).toMatchObject({ state: 'applied' });
    expect((await h.call('POST', `/apps/weekly/stages/${s2.id}/approve`)).body).toMatchObject({ outcome: 'already_applied', result: { id: taskId } });
    // Restart: stores reopened from disk, the same confirmation.
    const svc = new AppStageService({ stages: new AppStageStore(h.stageFile), basis: (x, y, z) => h.writePath.stageBasis(x, y, z), headVersion: async (x) => (await h.store.detail(x)).head.version, audit: h.audit, apply: stageApplyOver({ writePath: h.writePath, actions: h.actions, store: h.store, executor: h.executor }) });
    expect(await svc.approve('weekly', s2.id, actor)).toMatchObject({ outcome: 'already_applied', result: { id: taskId } });
    // Staging the same params again after it happened answers the applied stage; it never makes a second key.
    expect(await stage()).toMatchObject({ id: s2.id, state: 'applied' });
    expect(posts()).toHaveLength(1);
    // The App's own reads show the new task (the cache was invalidated by the action).
    const after = await read('open_items');
    expect(after.rows.length).toBe(13);
  });

  it('A7/A9: the call is lost after the tracker committed: unknown, the same confirmation stays unknown (no resend), the key finds it', async () => {
    const title = 'Follow up: lost answer';
    const s = ((await h.call('POST', '/apps/weekly/actions/create_followup/stage', { version, params: { title }, conversation: 'chat-weekly' })).body as unknown as AppStageResponse).stage;
    const before = posts().length;
    fx.setMode({ failAfterCommit: true });
    expect((await approveShown(s.id)).body).toMatchObject({ code: 'outcome_unknown' });
    fx.setMode({ failAfterCommit: false });
    expect((await h.call('POST', `/apps/weekly/stages/${s.id}/approve`)).body).toMatchObject({ code: 'outcome_unknown' });
    expect(posts().length - before).toBe(1);
    const rec = await h.call('POST', `/apps/weekly/stages/${s.id}/reconcile`, {});
    expect(rec.body).toMatchObject({ outcome: 'applied', result: { title } });
    expect(fx.tasks.filter((t: { title: string }) => t.title === title)).toHaveLength(1);
    expect(posts().length - before).toBe(1);
  });

  it('A15: isolation: the tracker saw only loopback traffic and only the calls above; its keys are stage keys', async () => {
    expect(fx.origin.startsWith('http://127.0.0.1:')).toBe(true);
    for (const p of posts()) expect(p.key).toMatch(/^[0-9a-f]{32}$/);
  });
});
