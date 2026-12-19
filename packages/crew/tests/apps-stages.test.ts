// c-weekly-review W-PR3: the stage store. Real routes through the Apps harness; the REST source is the #2306 fixture,
// whose hit log proves that staging, declining and re-staging send NOTHING.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppStageStore } from '../src/apps/actions/stages.js';
import type { AppAction, AppStageResponse, AppStageView } from '../src/core/types.js';
import { startWeeklyTracker } from './fixtures/weekly-review/tracker.mjs';
import { appsHarness, type Harness, specWith } from './support/apps-harness.js';

const LOOP = { allow: ['127.0.0.0/8'] };
type Fx = Awaited<ReturnType<typeof startWeeklyTracker>>;
const params = { type: 'object' as const, properties: { title: { type: 'string' as const } }, required: ['title'] };
const action: AppAction = { id: 'create_followup', kind: 'api', source: 'harbor', call: { kind: 'tool', tool: 'createTask' }, args: { title: { kind: 'param', name: 'title' }, owner: { kind: 'viewer', claim: 'email' } }, params };
const writes = (fx: Fx) => fx.hits.filter((x: { method: string }) => x.method === 'POST').length;

describe('staged writes', () => {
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
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    await fx?.close();
  });
  const stage = async (title: string, extra: Record<string, unknown> = {}, as: 'priya' | 'sam' = 'priya') => h.call('POST', '/apps/review/actions/create_followup/stage', { version, params: { title }, conversation: 'chat-1', ...extra }, as);
  const view = (r: { body: unknown }) => (r.body as unknown as AppStageResponse).stage;

  it('staging sends nothing and answers a stable key; the same params again are the same stage', async () => {
    const before = fx.hits.length;
    const a = await stage('Chase vendor dates');
    const b = await stage('Chase vendor dates');
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body).toMatchObject({ created: true, stage: { state: 'staged', attempt: 1, conversation: 'chat-1', params: { title: 'Chase vendor dates' } } });
    expect(b.body).toMatchObject({ created: false });
    expect(view(b).id).toBe(view(a).id);
    expect(view(b).key).toBe(view(a).key);
    expect(view(a).key).toMatch(/^[0-9a-f]{32}$/);
    expect(fx.hits.length).toBe(before);
    // Different params or a different conversation = a different stage and key.
    const c = await stage('Another task');
    const d = await stage('Chase vendor dates', { conversation: 'chat-2' });
    expect(new Set([view(a).key, view(c).key, view(d).key]).size).toBe(3);
  });

  it('decline is terminal, sends nothing, and is answered again the same; the next stage is a new attempt with a new key', async () => {
    const before = fx.hits.length;
    const a = view(await stage('Decline me'));
    const d1 = await h.call('POST', `/apps/review/stages/${a.id}/decline`);
    const d2 = await h.call('POST', `/apps/review/stages/${a.id}/decline`);
    expect(d1.body).toMatchObject({ state: 'declined' });
    expect(d2.body).toMatchObject({ state: 'declined' });
    const again = await stage('Decline me');
    expect(again.body).toMatchObject({ created: true, stage: { attempt: 2, state: 'staged' } });
    expect(view(again).key).not.toBe(a.key);
    expect(fx.hits.length).toBe(before);
    await h.audit.flush();
    const declined = (await h.audit.read()).filter((e) => e.action === 'apps.stage.declined');
    expect(declined).toHaveLength(1);
    expect(JSON.stringify(declined)).not.toContain('Decline me');
  });

  it('a stage is its person\'s: another person reads, lists and declines nothing of it', async () => {
    const a = view(await stage('Mine'));
    expect((await h.call('GET', `/apps/review/stages/${a.id}`, undefined, 'sam')).status).toBe(404);
    expect((await h.call('POST', `/apps/review/stages/${a.id}/decline`, undefined, 'sam')).status).toBe(404);
    const mine = (await h.call('GET', '/apps/review/stages')).body as { stages: AppStageView[] };
    expect(mine.stages.some((s) => s.id === a.id)).toBe(true);
    expect(((await h.call('GET', '/apps/review/stages', undefined, 'sam')).body as { stages: AppStageView[] }).stages).toEqual([]);
  });

  it('an unknown action or an unaccepted version is refused and stages nothing', async () => {
    expect((await h.call('POST', '/apps/review/actions/nope/stage', { version, params: {} })).status).toBe(404);
    expect((await h.call('POST', '/apps/review/actions/create_followup/stage', { version: 99, params: { title: 'x' } })).status).toBeGreaterThanOrEqual(400);
    expect((await h.call('POST', '/apps/review/actions/create_followup/stage', { version, params: { title: 'x' }, extra: 1 })).status).toBe(400);
  });

  it('survives a restart; an `applying` stage of an older process becomes needs_reconcile and nothing is sent', async () => {
    const a = view(await stage('Survive'));
    const before = writes(fx);
    // A stage found `applying` by a later process (the daemon stopped between persisting it and the answer).
    await h.stages.locked((tx) => tx.update(tx.get(a.id)!, { state: 'applying' }));
    const reopened = new AppStageStore(h.stageFile);
    const s = reopened.get(a.id)!;
    expect(s).toMatchObject({ key: a.key, digest: a.digest, state: 'needs_reconcile' });
    expect(reopened.recoveredAtBoot.map((r) => r.id)).toContain(a.id);
    expect(writes(fx)).toBe(before);
    // Staged ones are intact across the reopen.
    const b = view(await stage('Survive too'));
    expect(new AppStageStore(h.stageFile).get(b.id)).toMatchObject({ state: 'staged', key: b.key });
  });

  it('a stage whose action changed while only staged is superseded and re-staged with a new key; a decline of an applied/applying stage is refused', async () => {
    const a = view(await stage('Spec moves'));
    await h.stages.locked((tx) => tx.update(tx.get(a.id)!, { digest: 'f'.repeat(64) }));
    const b = await stage('Spec moves');
    expect(b.body).toMatchObject({ created: true, stage: { attempt: 2 } });
    expect((await h.call('GET', `/apps/review/stages/${a.id}`)).body).toMatchObject({ state: 'superseded' });
    const c = view(await stage('Busy'));
    await h.stages.locked((tx) => tx.update(tx.get(c.id)!, { state: 'applying' }));
    expect((await h.call('POST', `/apps/review/stages/${c.id}/decline`)).status).toBe(409);
    expect((await stage('Busy')).body).toMatchObject({ created: false, stage: { id: c.id } });
  });
});
