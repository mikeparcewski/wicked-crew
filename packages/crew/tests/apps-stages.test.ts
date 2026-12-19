// c-weekly-review W-PR3: the stage store. Real routes through the Apps harness; the REST source is the #2306 fixture,
// whose hit log proves that staging, declining and re-staging send NOTHING.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppStageService, AppStageStore } from '../src/apps/actions/stages.js';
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

describe('stage keys outlive pruning, belong to the person, and a damaged file says why', () => {
  const actor = (id: string) => ({ id, kind: 'human' as const, trust: 'operator' as const });
  const basis = async () => ({ version: 2, tree: 'a'.repeat(40), actionHash: 'b'.repeat(64) });
  it('pruning a terminal stage never lets the same write get its old key again (a monotonic attempt)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stages-prune-'));
    try {
      let t = 1_000;
      const file = join(dir, 'daemon-apps-stages.json');
      const svc = (store: AppStageStore) => new AppStageService({ stages: store, basis, audit: { record: () => undefined } as never, now: () => t });
      let store = new AppStageStore(file, () => t);
      let service = svc(store);
      const first = (await service.stage('review', 'create_followup', { version: 2, params: { title: 'Same write' }, conversation: 'chat-1', actor: actor('priya') })).stage;
      await service.decline('review', first.id, actor('priya'));
      t += 31 * 24 * 60 * 60 * 1000; // past the 30 days terminal stages are kept
      // Any write prunes: stage something else.
      await service.stage('review', 'create_followup', { version: 2, params: { title: 'Another' }, conversation: 'chat-1', actor: actor('priya') });
      expect(store.get(first.id), 'the declined stage was pruned').toBeNull();
      // After a restart too: the high-water mark is on disk.
      store = new AppStageStore(file, () => t);
      service = svc(store);
      const again = (await service.stage('review', 'create_followup', { version: 2, params: { title: 'Same write' }, conversation: 'chat-1', actor: actor('priya') })).stage;
      expect(again.attempt).toBe(2);
      expect(again.key).not.toBe(first.key);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the key is the authenticated person\'s: another person staging the same params in the same conversation gets another stage and key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stages-person-'));
    try {
      const store = new AppStageStore(join(dir, 's.json'));
      const service = new AppStageService({ stages: store, basis, audit: { record: () => undefined } as never });
      const a = (await service.stage('review', 'create_followup', { version: 2, params: { title: 'x' }, conversation: 'chat-1', actor: actor('priya') })).stage;
      const b = (await service.stage('review', 'create_followup', { version: 2, params: { title: 'x' }, conversation: 'chat-1', actor: actor('sam') })).stage;
      expect(b.id).not.toBe(a.id);
      expect(b.key).not.toBe(a.key);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a damaged stage file throws a cause that names the file and the effect, never a silent empty store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stages-bad-'));
    try {
      const file = join(dir, 's.json');
      writeFileSync(file, '{not json');
      expect(() => new AppStageStore(file)).toThrow(/s\.json could not be read as a stage store.*staged writes are off/);
      writeFileSync(file, JSON.stringify({ version: 2, stages: {} }));
      expect(() => new AppStageStore(file)).toThrow(/not a stage store/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stage routes are human-only (an agent seat gets 403 on each)', () => {
  it('stage, list, read and decline', async () => {
    const fx = await startWeeklyTracker();
    const h = await appsHarness();
    try {
      await h.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
      await h.newApp('review');
      expect((await h.land('review', specWith([], [action]))).status).toBe(200);
      const mine = (await h.call('POST', '/apps/review/actions/create_followup/stage', { version: 2, params: { title: 'x' } })).body as unknown as AppStageResponse;
      expect((await h.call('POST', '/apps/review/actions/create_followup/stage', { version: 2, params: { title: 'y' } }, 'seat')).status).toBe(403);
      expect((await h.call('GET', '/apps/review/stages', undefined, 'seat')).status).toBe(403);
      expect((await h.call('GET', `/apps/review/stages/${mine.stage.id}`, undefined, 'seat')).status).toBe(403);
      expect((await h.call('POST', `/apps/review/stages/${mine.stage.id}/decline`, undefined, 'seat')).status).toBe(403);
      expect(((await h.call('GET', `/apps/review/stages/${mine.stage.id}`)).body as unknown as AppStageView).state).toBe('staged');
    } finally {
      await h.close();
      await fx.close();
    }
  });
});
