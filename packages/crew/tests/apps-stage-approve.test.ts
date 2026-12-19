// c-weekly-review W-PR4: approve a staged write EXACTLY ONCE, restart-safe, with reconcile and no blind retry.
// Invariant (coord 2026-12-19): the SAME confirmation after a restart returns the prior result or an explicit
// "unknown"; it NEVER creates a second task. Real routes, a REST source from the #2306 fixture (its hit log and
// commit count are the evidence), reopened stores for the restarts.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AppStageService, AppStageStore, stageApplyOver } from '../src/apps/actions/stages.js';
import type { AppAction, AppQuery, AppStageOutcomeResponse, AppStageResponse, AppStageView } from '../src/core/types.js';
import { startWeeklyTracker } from './fixtures/weekly-review/tracker.mjs';
import { appsHarness, type Harness, specWith } from './support/apps-harness.js';

const LOOP = { allow: ['127.0.0.0/8'] };
type Fx = Awaited<ReturnType<typeof startWeeklyTracker>>;
const params = { type: 'object' as const, properties: { title: { type: 'string' as const } }, required: ['title'] };
const action: AppAction = {
  id: 'create_followup',
  kind: 'api',
  source: 'harbor',
  call: { kind: 'tool', tool: 'createTask' },
  args: { title: { kind: 'param', name: 'title' }, owner: { kind: 'viewer', claim: 'email' } },
  params,
  reconcile: { query: 'by_key', param: 'key' },
};
const byKey: AppQuery = {
  id: 'by_key',
  source: 'harbor',
  kind: 'rest',
  params: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  rowPath: '$.data.items[*]',
  output: [{ name: 'id', type: 'string' }, { name: 'title', type: 'string' }],
};

describe('approve a staged write', () => {
  let h: Harness;
  let fx: Fx;
  const version = 2;
  beforeAll(async () => {
    fx = await startWeeklyTracker();
    h = await appsHarness();
    await h.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
    await h.newApp('review');
    const r = await h.land('review', specWith([byKey], [action]), { by_key: JSON.stringify({ tool: 'listTasks', args: { key: { kind: 'param', name: 'key' } } }) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }, 60_000);
  afterEach(() => fx.setMode({ failAfterCommit: false, failBeforeCommit: false, delayMs: 0 }));
  afterAll(async () => {
    await h?.close();
    await fx?.close();
  });
  const posts = () => fx.hits.filter((x: { method: string }) => x.method === 'POST');
  const stage = async (title: string) => ((await h.call('POST', '/apps/review/actions/create_followup/stage', { version, params: { title }, conversation: 'chat-1' })).body as unknown as AppStageResponse).stage;
  const approve = (id: string, as: 'priya' | 'sam' | 'seat' = 'priya') => h.call('POST', `/apps/review/stages/${id}/approve`, undefined, as);
  const reconcile = (id: string, body?: unknown) => h.call('POST', `/apps/review/stages/${id}/reconcile`, body ?? {});
  const get = async (id: string) => (await h.call('GET', `/apps/review/stages/${id}`)).body as unknown as AppStageView;

  it('approve creates ONE task with the stage key; the same approval again (and after a restart) answers the prior result', async () => {
    const s = await stage('Chase vendor dates');
    const before = posts().length;
    const a = await approve(s.id);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body).toMatchObject({ outcome: 'applied', stage: { state: 'applied', key: s.key } });
    expect(posts().length - before).toBe(1);
    expect(posts().at(-1)).toMatchObject({ key: s.key });
    const result = (a.body as unknown as AppStageOutcomeResponse).result;
    // The same confirmation again.
    const b = await approve(s.id);
    expect(b.body).toMatchObject({ outcome: 'already_applied', result });
    // A restart: a new store and service over the same files.
    const svc = new AppStageService({ stages: new AppStageStore(h.stageFile), basis: (a1, a2, a3) => h.writePath.stageBasis(a1, a2, a3), audit: h.audit, apply: stageApplyOver({ writePath: h.writePath, actions: h.actions, store: h.store, executor: h.executor }) });
    const c = await svc.approve('review', s.id, { id: 'priya', kind: 'human', trust: 'operator' });
    expect(c).toMatchObject({ outcome: 'already_applied', result });
    expect(posts().length - before).toBe(1);
    expect(fx.tasks.filter((t: { title: string }) => t.title === 'Chase vendor dates')).toHaveLength(1);
  });

  it('three concurrent approvals make one call; the others are in_flight or the prior result', async () => {
    const s = await stage('Concurrent');
    const before = posts().length;
    fx.setMode({ delayMs: 80 });
    const rs = await Promise.all([approve(s.id), approve(s.id), approve(s.id)]);
    const codes = rs.map((r) => (r.status === 200 ? (r.body as { outcome?: string }).outcome : r.body.code));
    expect(codes.filter((c) => c === 'applied')).toHaveLength(1);
    expect(codes.filter((c) => c === 'applied' || c === 'in_flight' || c === 'already_applied')).toHaveLength(3);
    expect(posts().length - before).toBe(1);
  });

  it('a declined stage cannot be approved; an agent cannot approve; a stage of another person is 404; nothing is sent', async () => {
    const s = await stage('Declined');
    const before = fx.hits.length;
    await h.call('POST', `/apps/review/stages/${s.id}/decline`);
    expect((await approve(s.id)).body).toMatchObject({ code: 'stage_declined' });
    const t = await stage('Agent');
    expect((await approve(t.id, 'seat')).status).toBe(403);
    expect((await approve(t.id, 'sam')).status).toBe(404);
    expect(fx.hits.length).toBe(before);
  });

  it('a stage whose basis changed is superseded at approve: 409 stage_stale, nothing sent', async () => {
    const s = await stage('Stale');
    await h.stages.locked((tx) => tx.update(tx.get(s.id)!, { digest: '0'.repeat(64) }));
    const before = fx.hits.length;
    const r = await approve(s.id);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'stage_stale' });
    expect((await get(s.id)).state).toBe('superseded');
    expect(fx.hits.length).toBe(before);
  });

  it('commit then no answer: explicit unknown, the same approval stays unknown without a resend, reconcile finds the task by key', async () => {
    const s = await stage('Ambiguous');
    const before = posts().length;
    fx.setMode({ failAfterCommit: true });
    const a = await approve(s.id);
    expect(a.status).toBe(409);
    expect(a.body).toMatchObject({ code: 'outcome_unknown', outcome: 'unknown', stage: { state: 'needs_reconcile' } });
    expect(fx.commits).toBeGreaterThan(0);
    fx.setMode({ failAfterCommit: false });
    const again = await approve(s.id);
    expect(again.body).toMatchObject({ code: 'outcome_unknown' });
    expect(posts().length - before).toBe(1);
    const rec = await reconcile(s.id);
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
    expect(rec.body).toMatchObject({ outcome: 'applied', stage: { state: 'applied' }, result: { title: 'Ambiguous' } });
    expect(posts().length - before).toBe(1);
    expect(fx.tasks.filter((t: { title: string }) => t.title === 'Ambiguous')).toHaveLength(1);
    expect((await approve(s.id)).body).toMatchObject({ outcome: 'already_applied' });
  });

  it('a daemon that stopped during the call: the stage is needs_reconcile after the restart, never re-sent; reconcile reads, finds nothing, back to staged; approving again sends once with the SAME key', async () => {
    const s = await stage('Killed mid-call');
    const before = posts().length;
    await h.stages.locked((tx) => tx.update(tx.get(s.id)!, { state: 'applying' }));
    const reopened = new AppStageStore(h.stageFile);
    expect(reopened.get(s.id)?.state).toBe('needs_reconcile');
    expect((await get(s.id)).state).toBe('applying'); // the running daemon's own view; a new daemon would read the reopened store
    // The restarted daemon's service:
    const svc = new AppStageService({ stages: reopened, basis: (a1, a2, a3) => h.writePath.stageBasis(a1, a2, a3), audit: h.audit, apply: stageApplyOver({ writePath: h.writePath, actions: h.actions, store: h.store, executor: h.executor }) });
    const actor = { id: 'priya', kind: 'human' as const, trust: 'operator' as const };
    expect(await svc.approve('review', s.id, actor)).toMatchObject({ outcome: 'unknown' });
    expect(posts().length - before).toBe(0);
    expect(await svc.reconcile('review', s.id, actor)).toMatchObject({ outcome: 'not_applied', stage: { state: 'staged' } });
    expect(await svc.approve('review', s.id, actor)).toMatchObject({ outcome: 'applied' });
    expect(posts().length - before).toBe(1);
    expect(posts().at(-1)).toMatchObject({ key: s.key });
  });

  it('the call is dropped before the target committed: unknown, reconcile says not applied, the second approval commits once under the same key', async () => {
    const s = await stage('Dropped');
    fx.setMode({ failBeforeCommit: true });
    const a = await approve(s.id);
    expect(a.body).toMatchObject({ code: 'outcome_unknown' });
    const c0 = fx.commits;
    expect((await reconcile(s.id)).body).toMatchObject({ outcome: 'not_applied', stage: { state: 'staged' } });
    fx.setMode({ failBeforeCommit: false });
    expect((await approve(s.id)).body).toMatchObject({ outcome: 'applied' });
    expect(fx.commits - c0).toBe(1);
    expect(fx.hits.filter((x: { key: string | null }) => x.key === s.key)).toHaveLength(2);
  });

  it('a reconcile whose read fails stays unknown; the person can say what happened (audited, no value in the audit)', async () => {
    const s = await stage('Person says');
    fx.setMode({ failAfterCommit: true });
    await approve(s.id);
    fx.setMode({ failAfterCommit: false });
    await fx.close();
    const down = await reconcile(s.id);
    expect(down.status).toBe(409);
    expect(down.body).toMatchObject({ code: 'outcome_unknown', outcome: 'unknown', stage: { state: 'needs_reconcile' } });
    // (The tracker is closed for this last case only; the rest of the suite is over.)
    const said = await reconcile(s.id, { person: 'applied' });
    expect(said.body).toMatchObject({ outcome: 'applied', stage: { state: 'applied' }, result: { attestedBy: 'priya' } });
    await h.audit.flush();
    const events = (await h.audit.read()).filter((e) => String(e.action).startsWith('apps.stage.'));
    expect(JSON.stringify(events)).not.toContain('Person says');
  });
});
