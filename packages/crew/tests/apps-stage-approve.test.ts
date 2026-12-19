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
  reconcile: { query: 'by_key', param: 'key', field: 'key' },
};
// A reconcile that never filters by the key (it lists everything open): its rows carry no stage key.
const unfiltered: AppAction = { ...action, id: 'create_unfiltered', reconcile: { query: 'all_open', param: 'key', field: 'key' } };
const byKey: AppQuery = {
  id: 'by_key',
  source: 'harbor',
  kind: 'rest',
  params: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  rowPath: '$.data.items[*]',
  output: [{ name: 'id', type: 'string' }, { name: 'title', type: 'string' }, { name: 'key', type: 'string', nullable: true }],
};
const allOpen: AppQuery = { ...byKey, id: 'all_open', params: { type: 'object', properties: { key: { type: 'string', default: '' } } } };

describe('approve a staged write', () => {
  let h: Harness;
  let fx: Fx;
  let version = 2;
  // A moving clock: the suite makes more action calls than one minute's rate limit (20 runs per app and person) allows.
  let clock = Date.now();
  beforeAll(async () => {
    fx = await startWeeklyTracker();
    h = await appsHarness({ now: () => clock });
    await h.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
    await h.newApp('review');
    const r = await h.land('review', specWith([byKey, allOpen], [action, unfiltered]), { by_key: JSON.stringify({ tool: 'listTasks', args: { key: { kind: 'param', name: 'key' } } }), all_open: JSON.stringify({ tool: 'listTasks', args: { status: { kind: 'literal', value: 'open' } } }) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }, 60_000);
  afterEach(() => {
    clock += 61_000;
    fx.setMode({ failAfterCommit: false, failBeforeCommit: false, delayMs: 0, hideKeys: false });
  });
  afterAll(async () => {
    await h?.close();
    await fx?.close();
  });
  const posts = () => fx.hits.filter((x: { method: string }) => x.method === 'POST');
  const stageOf = async (actionId: string, title: string) => ((await h.call('POST', `/apps/review/actions/${actionId}/stage`, { version, params: { title }, conversation: 'chat-1' })).body as unknown as AppStageResponse).stage;
  const stage = (title: string) => stageOf('create_followup', title);
  const preview = async (id: string) => ((await h.call('POST', `/apps/review/stages/${id}/preview`)).body as unknown as AppStageView).preview!;
  /** What a person does: open the preview, read it, approve with its digest. */
  const approve = async (id: string, as: 'priya' | 'sam' | 'seat' = 'priya') => {
    if (as !== 'priya') return h.call('POST', `/apps/review/stages/${id}/approve`, undefined, as);
    const cur = (await h.call('GET', `/apps/review/stages/${id}`)).body as unknown as AppStageView;
    const pv = cur.state === 'staged' ? (await h.call('POST', `/apps/review/stages/${id}/preview`)).body : null;
    const digest = (pv as { preview?: { digest: string } } | null)?.preview?.digest;
    return h.call('POST', `/apps/review/stages/${id}/approve`, digest !== undefined ? { preview: digest } : undefined);
  };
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
    const svc = new AppStageService({ stages: new AppStageStore(h.stageFile), basis: (a1, a2, a3) => h.writePath.stageBasis(a1, a2, a3), headVersion: async (x) => (await h.store.detail(x)).head.version, audit: h.audit, apply: stageApplyOver({ writePath: h.writePath, actions: h.actions, store: h.store, executor: h.executor }) });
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

  it('a re-landed app supersedes a staged write: the stage is compared with the app as it is NOW, nothing is sent, and a new stage is a new key', async () => {
    const s = await stage('Stale after re-land');
    const pv = await preview(s.id);
    // The app is re-landed (a new version with a changed spec) after the person was shown the request.
    const relanded = await h.land('review', specWith([byKey, allOpen], [{ ...action, description: 'changed after staging' }, unfiltered], { description: 'v-next' }), { by_key: JSON.stringify({ tool: 'listTasks', args: { key: { kind: 'param', name: 'key' } } }), all_open: JSON.stringify({ tool: 'listTasks', args: { status: { kind: 'literal', value: 'open' } } }) });
    expect(relanded.status, JSON.stringify(relanded.body)).toBe(200);
    const before = fx.hits.length;
    const r = await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: pv.digest });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'stage_stale' });
    expect((await get(s.id)).state).toBe('superseded');
    expect(fx.hits.length).toBe(before);
    version = (await h.store.detail('review')).head.version;
    const fresh = await stageOf('create_followup', 'Stale after re-land');
    expect(fresh.id).not.toBe(s.id);
    expect(fresh.key).not.toBe(s.key);
  });

  it('approve needs the preview: none, a wrong digest or an expired one is refused and nothing is sent; approving runs the record that was shown', async () => {
    const s = await stage('Needs preview');
    const before = fx.hits.length;
    expect((await h.call('POST', `/apps/review/stages/${s.id}/approve`)).body).toMatchObject({ code: 'preview_required' });
    const pv = await preview(s.id);
    expect(pv.card).toMatchObject({ kind: 'api', operation: expect.stringContaining('POST /v1/tasks') });
    expect(JSON.stringify(pv.card)).toContain(s.key);
    expect((await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: 'f'.repeat(64) })).body).toMatchObject({ code: 'preview_required' });
    expect((await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: 'nope' })).status).toBe(400);
    expect(fx.hits.length).toBe(before);
    // An expired preview: its record ran out.
    await h.stages.locked((tx) => tx.update(tx.get(s.id)!, { preview: { ...pv, expiresAt: 1 } }));
    expect((await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: pv.digest })).body).toMatchObject({ code: 'preview_expired' });
    expect(fx.hits.length).toBe(before);
    const again = await preview(s.id);
    const ok = await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: again.digest });
    expect(ok.body).toMatchObject({ outcome: 'applied' });
    expect(posts().filter((x: { key: string | null }) => x.key === s.key)).toHaveLength(1);
  });

  it('a reconcile row counts only if it carries the stage key: a query that ignores the key never marks a stage applied', async () => {
    const s = await stageOf('create_unfiltered', 'Unfiltered reconcile');
    fx.setMode({ failAfterCommit: true });
    expect((await approve(s.id)).body).toMatchObject({ code: 'outcome_unknown' });
    fx.setMode({ failAfterCommit: false, hideKeys: true });
    // The task exists, but the declared query lists every open task and never filters by the key: its rows carry no key.
    const rec = await reconcile(s.id);
    expect(rec.status).toBe(409);
    expect(rec.body).toMatchObject({ code: 'outcome_unknown', outcome: 'unknown', stage: { state: 'needs_reconcile' } });
    expect(String(rec.body['reason'])).toContain('carry no idempotency key');
    fx.setMode({ hideKeys: false });
    // The person can still say what happened.
    expect((await reconcile(s.id, { person: 'applied' })).body).toMatchObject({ outcome: 'applied' });
  });

  it('the target answers an error: the stage is back to staged with the reason, nothing happened, and the next approve needs a new preview', async () => {
    const s = await stage('');
    const pv = (await h.call('POST', `/apps/review/stages/${s.id}/preview`)).body as unknown as AppStageView;
    const r = await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: pv.preview!.digest });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ outcome: 'failed', stage: { state: 'staged' } });
    expect(fx.commits).toBeGreaterThan(0);
    expect(((await get(s.id)) as unknown as { preview?: unknown }).preview).toBeUndefined();
    expect((await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: pv.preview!.digest })).body).toMatchObject({ code: 'preview_required' });
  });

  it('the person says it did not happen: back to staged, audited as theirs; a person statement needs an unknown stage', async () => {
    const s = await stage('Person says not applied');
    expect((await reconcile(s.id, { person: 'not_applied' })).status).toBe(409);
    fx.setMode({ failBeforeCommit: true });
    await approve(s.id);
    fx.setMode({ failBeforeCommit: false });
    const said = await reconcile(s.id, { person: 'not_applied' });
    expect(said.body).toMatchObject({ outcome: 'not_applied', stage: { state: 'staged' } });
    await h.audit.flush();
    const ev = (await h.audit.read()).filter((e) => e.action === 'apps.stage.reconciled');
    expect(ev.length).toBeGreaterThan(0);
    expect(JSON.stringify(ev)).not.toContain('Person says not applied');
  });

  it('preview, approve and reconcile are human only: an agent seat gets 403 on each', async () => {
    const s = await stage('Agent probes');
    for (const [url, body] of [[`/apps/review/stages/${s.id}/preview`, undefined], [`/apps/review/stages/${s.id}/approve`, undefined], [`/apps/review/stages/${s.id}/reconcile`, {}]] as const) {
      expect((await h.call('POST', url, body, 'seat')).status, url).toBe(403);
    }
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
    const svc = new AppStageService({ stages: reopened, basis: (a1, a2, a3) => h.writePath.stageBasis(a1, a2, a3), headVersion: async (x) => (await h.store.detail(x)).head.version, audit: h.audit, apply: stageApplyOver({ writePath: h.writePath, actions: h.actions, store: h.store, executor: h.executor }) });
    const actor = { id: 'priya', kind: 'human' as const, trust: 'operator' as const };
    expect(await svc.approve('review', s.id, actor)).toMatchObject({ outcome: 'unknown' });
    expect(posts().length - before).toBe(0);
    expect(await svc.reconcile('review', s.id, actor)).toMatchObject({ outcome: 'not_applied', stage: { state: 'staged' } });
    const shown = await svc.preview('review', s.id, actor);
    expect(await svc.approve('review', s.id, actor, shown.preview!.digest)).toMatchObject({ outcome: 'applied' });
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

  it('a previewed record cannot be run directly: the human-only run route refuses it, so the stage state machine (and any gate in approve) cannot be bypassed', async () => {
    const s = await stage('Direct run bypass');
    const pv = (await h.call('POST', `/apps/review/stages/${s.id}/preview`)).body as unknown as AppStageView;
    const before = fx.hits.length;
    const direct = await h.call('POST', '/apps/review/actions/create_followup/run', { record: pv.record! });
    expect(direct.status).toBe(409);
    expect(direct.body).toMatchObject({ code: 'staged_record' });
    expect(fx.hits.length).toBe(before);
    expect((await get(s.id)).state).toBe('staged');
    // The stage's own approve still runs that very record, once.
    expect((await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: pv.preview!.digest })).body).toMatchObject({ outcome: 'applied' });
    expect(posts().filter((x: { key: string | null }) => x.key === s.key)).toHaveLength(1);
    // An ordinary prepare + run (no stage) is unaffected.
    const grant = h.writePath.getGrant('review', 'create_followup');
    expect(grant).not.toBeNull();
    const p = await h.call('POST', '/apps/review/actions/create_followup/prepare', { version, params: { title: 'Plain prepare' } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect((await h.call('POST', '/apps/review/actions/create_followup/run', { record: (p.body as { record: string }).record })).status).toBe(200);
  });

  it('two racing previews leave NO record runnable on its own: every record a preview prepares is stage-owned from the moment it exists', async () => {
    const s = await stage('Racing previews');
    const [x, y] = await Promise.all([h.call('POST', `/apps/review/stages/${s.id}/preview`), h.call('POST', `/apps/review/stages/${s.id}/preview`)]);
    const records = new Set([(x.body as unknown as AppStageView).record, (y.body as unknown as AppStageView).record, ((await get(s.id)) as unknown as { record: string }).record]);
    expect(records.size).toBeGreaterThanOrEqual(1);
    const before = fx.hits.length;
    for (const rec of records) {
      const direct = await h.call('POST', '/apps/review/actions/create_followup/run', { record: rec! });
      expect(direct.status, rec).toBe(409);
    }
    expect(fx.hits.length).toBe(before);
    // The stage's own approve still applies it, once.
    const latest = (await h.call('GET', `/apps/review/stages/${s.id}`)).body as unknown as AppStageView;
    expect((await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: latest.preview!.digest })).body).toMatchObject({ outcome: 'applied' });
    expect(posts().filter((q: { key: string | null }) => q.key === s.key)).toHaveLength(1);
  });

  it('rows for OTHER keys are no proof of absence: a reconcile whose query ignores the key stays unknown even though the write never happened', async () => {
    const s = await stageOf('create_unfiltered', 'Other keys only');
    fx.setMode({ failBeforeCommit: true });
    expect((await approve(s.id)).body).toMatchObject({ code: 'outcome_unknown' });
    fx.setMode({ failBeforeCommit: false });
    const rec = await reconcile(s.id);
    expect(rec.status).toBe(409);
    expect(rec.body).toMatchObject({ code: 'outcome_unknown', stage: { state: 'needs_reconcile' } });
    expect(String(rec.body['reason'])).toMatch(/other keys|carry no idempotency key/);
    expect(fx.tasks.some((t: { title: string }) => t.title === 'Other keys only')).toBe(false);
  });

  it('a second preview ends the first record: only the shown (latest) request can run; the earlier record is no longer runnable', async () => {
    const s = await stage('Two previews');
    const first = (await h.call('POST', `/apps/review/stages/${s.id}/preview`)).body as unknown as AppStageView;
    const rec1 = first.record!;
    const second = (await h.call('POST', `/apps/review/stages/${s.id}/preview`)).body as unknown as AppStageView;
    expect(second.record).not.toBe(rec1);
    const before = fx.hits.length;
    const old = await h.call('POST', '/apps/review/actions/create_followup/run', { record: rec1 });
    expect(old.status).toBe(409);
    expect(fx.hits.length).toBe(before);
    expect((await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: second.preview!.digest })).body).toMatchObject({ outcome: 'applied' });
  });

  it('declining a previewed stage gives the preview back: its record stops being runnable and the grant it made is withdrawn', async () => {
    await h.call('DELETE', '/apps/review/actions/create_followup/grant');
    const s = await stage('Preview then decline');
    const pv = (await h.call('POST', `/apps/review/stages/${s.id}/preview`)).body as unknown as AppStageView;
    expect(h.writePath.getGrant('review', 'create_followup')).not.toBeNull();
    await h.call('POST', `/apps/review/stages/${s.id}/decline`);
    expect(h.writePath.getGrant('review', 'create_followup')).toBeNull();
    const before = fx.hits.length;
    expect((await h.call('POST', '/apps/review/actions/create_followup/run', { record: pv.record! })).status).toBe(409);
    expect(fx.hits.length).toBe(before);
  });

  it('both stores recover together after a stop in the middle of a call: the action record is unknown, the stage needs_reconcile, nothing is re-sent, reconcile finds the task by key', async () => {
    const s = await stage('Crash recovery');
    const before = posts().length;
    fx.setMode({ failAfterCommit: true });
    expect((await approve(s.id)).body).toMatchObject({ code: 'outcome_unknown' });
    fx.setMode({ failAfterCommit: false });
    const rec = ((await get(s.id)) as unknown as { record: string }).record;
    // The daemon stops with the call out: the record is `running` and the stage `applying` on disk under an old epoch.
    await h.actions.locked((tx) => tx.update(tx.record(rec)!, { state: 'running', epoch: 'old-epoch' }));
    await h.stages.locked((tx) => tx.update(tx.get(s.id)!, { state: 'applying', epoch: 'old-epoch' }));
    const { AppActionStore } = await import('../src/apps/actions/store.js');
    const actions2 = new AppActionStore(h.actions.stateFile);
    const stages2 = new AppStageStore(h.stageFile);
    expect(actions2.record(rec)?.state).toBe('unknown');
    expect(stages2.get(s.id)?.state).toBe('needs_reconcile');
    const svc = new AppStageService({ stages: stages2, basis: (a1, a2, a3) => h.writePath.stageBasis(a1, a2, a3), headVersion: async (x) => (await h.store.detail(x)).head.version, audit: h.audit, apply: stageApplyOver({ writePath: h.writePath, actions: actions2, store: h.store, executor: h.executor }) });
    const actor = { id: 'priya', kind: 'human' as const, trust: 'operator' as const };
    expect(await svc.approve('review', s.id, actor)).toMatchObject({ outcome: 'unknown' });
    expect(await svc.reconcile('review', s.id, actor)).toMatchObject({ outcome: 'applied', result: { title: 'Crash recovery' } });
    expect(posts().length - before).toBe(1);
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
