// c-weekly-review W-PR7: where policy requires it, a separate-seat review of the staged write must PASS before it is
// applied. A stand-in, a party to the app, a failed or missing review never satisfies it; the tracker's hit log shows nothing
// was sent. The reviewer here is a fake port (the run-based reviewer follows the review seam of crew#2304).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StageReviewReceipt, StageReviewResult, StageReviewer } from '../src/apps/actions/stages.js';
import { actionFactsOf, writeReviewRequirementFromEnv } from '../src/apps/actions/stages.js';
import type { AppAction, AppStageResponse, AppStageView } from '../src/core/types.js';
import { startWeeklyTracker } from './fixtures/weekly-review/tracker.mjs';
import { appsHarness, type Harness, specWith } from './support/apps-harness.js';

const LOOP = { allow: ['127.0.0.0/8'] };
type Fx = Awaited<ReturnType<typeof startWeeklyTracker>>;
const uuidAction: AppAction = { id: 'create_followup_uuid', kind: 'api', source: 'harbor', call: { kind: 'tool', tool: 'createTask' }, args: { title: { kind: 'param', name: 'title' }, owner: { kind: 'viewer', claim: 'email' }, note: { kind: 'crew', value: 'uuid' } }, params: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } };
const action: AppAction = { id: 'create_followup', kind: 'api', source: 'harbor', call: { kind: 'tool', tool: 'createTask' }, args: { title: { kind: 'param', name: 'title' }, owner: { kind: 'viewer', claim: 'email' } }, params: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } };

describe('the pre-write independent review', () => {
  let h: Harness;
  let fx: Fx;
  let requirement = 'independent';
  let answer: StageReviewResult | { unavailable: string } | Error = { verdict: 'pass', runId: 'rev-1' };
  // The engine's receipts of the review runs: who actually ran them (never read from the reviewer's own answer).
  const receipts = new Map<string, StageReviewReceipt>([['rev-1', { seat: 'codex', model: 'gpt-5.6-sol', modelSource: 'provider_report', contextKind: 'fresh', standIn: false }]]);
  let authors: string[] | null = ['claude'];
  const asked: Array<{ digest: string; exclude: string[] }> = [];
  const reviewer: StageReviewer = {
    review: async (i) => {
      asked.push({ digest: i.digest, exclude: i.exclude });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  const version = 2;
  beforeAll(async () => {
    fx = await startWeeklyTracker();
    h = await appsHarness({ stageReview: { requirement: async () => requirement, reviewer, receiptOf: async (id) => receipts.get(id) ?? null, authorsOf: () => authors, originOf: async (_app, _v, id) => ({ request: 'Add a follow-up task', actionFacts: actionFactsOf([action, uuidAction].find((x) => x.id === id)!) }) } });
    await h.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
    await h.newApp('review');
    expect((await h.land('review', specWith([], [action, uuidAction]))).status).toBe(200);
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    await fx?.close();
  });
  const posts = () => fx.hits.filter((x: { method: string }) => x.method === 'POST').length;
  const stage = async (title: string) => ((await h.call('POST', '/apps/review/actions/create_followup/stage', { version, params: { title } })).body as unknown as AppStageResponse).stage;
  /** What a person does: open the preview, read it, approve with its digest. */
  const approve = async (id: string) => {
    const cur = (await h.call('GET', `/apps/review/stages/${id}`)).body as unknown as AppStageView;
    const pv = cur.state === 'staged' ? ((await h.call('POST', `/apps/review/stages/${id}/preview`)).body as { preview?: { digest: string } }) : null;
    return h.call('POST', `/apps/review/stages/${id}/approve`, pv?.preview !== undefined ? { preview: pv.preview.digest } : undefined);
  };
  const review = (id: string, as: 'priya' | 'seat' = 'priya') => h.call('POST', `/apps/review/stages/${id}/review`, undefined, as);
  const pass: StageReviewResult = { verdict: 'pass', runId: 'rev-1' };

  it('required and not reviewed: approve is refused with the way out and nothing is sent', async () => {
    const s = await stage('Unreviewed');
    const before = fx.hits.length;
    const r = await approve(s.id);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'independent_review_required' });
    expect(String(r.body['error'])).toContain('Ask for the review');
    expect(fx.hits.length).toBe(before);
  });

  it('a pass from another seat lets it through exactly once, and the stage carries what ran: seat, model, context, provenance, class', async () => {
    answer = pass;
    const s = await stage('Reviewed');
    const rv = await review(s.id);
    expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    expect(rv.body).toMatchObject({ review: { state: 'passed', seat: 'codex', model: 'gpt-5.6-sol', modelSource: 'provider_report', contextKind: 'fresh', evidenceClass: 'E3', standIn: false, runId: 'rev-1', digest: s.digest } });
    expect(asked.at(-1)).toEqual({ digest: s.digest, exclude: ['claude'] });
    const before = posts();
    expect((await approve(s.id)).body).toMatchObject({ outcome: 'applied' });
    expect((await approve(s.id)).body).toMatchObject({ outcome: 'already_applied' });
    expect(posts() - before).toBe(1);
    expect(((await h.call('GET', `/apps/review/stages/${s.id}`)).body as unknown as AppStageView).review).toMatchObject({ evidenceClass: 'E3', seat: 'codex' });
  });

  it('never satisfies it: a stand-in pass, a party (any spelling, any instance), a failed verdict, an unavailable reviewer, a reviewer that throws, no engine receipt, unknown builders', async () => {
    receipts.set('r-standin', { seat: 'claude~1', model: 'claude-haiku-5-5', modelSource: 'explicit_pin', contextKind: 'fresh', standIn: true });
    receipts.set('r-party', { seat: 'Claude ', model: null, modelSource: 'unknown', contextKind: 'fresh', standIn: false });
    receipts.set('r-instance', { seat: 'claude#2', model: null, modelSource: 'unknown', contextKind: 'fresh', standIn: false });
    receipts.set('r-blank', { seat: '  ', model: null, modelSource: 'unknown', contextKind: 'fresh', standIn: false });
    const cases: Array<[string, StageReviewResult | { unavailable: string } | Error, string, string, (string[] | null)?]> = [
      ['stand-in', { verdict: 'pass', runId: 'r-standin' }, 'not_independent', 'stand-in'],
      ['party spelt otherwise', { verdict: 'pass', runId: 'r-party' }, 'not_independent', 'built this app'],
      ['another instance of the builder', { verdict: 'pass', runId: 'r-instance' }, 'not_independent', 'same helper'],
      ['fail', { verdict: 'fail', runId: 'rev-1', reason: 'the owner is wrong' }, 'failed', 'did not pass'],
      ['unavailable', { unavailable: 'no other helper is signed in' }, 'unavailable', 'no other helper'],
      ['throws', new Error('seat busy'), 'unavailable', 'could not run'],
      ['no receipt', { verdict: 'pass', runId: 'nope' }, 'unavailable', 'no receipt'],
      ['blank seat in the receipt', { verdict: 'pass', runId: 'r-blank' }, 'unavailable', 'no receipt'],
      ['unknown builders', pass, 'unavailable', 'not recorded', null],
    ];
    for (const [title, out, state, words, who] of cases) {
      answer = out;
      authors = who === undefined ? ['claude'] : who;
      const s = await stage(`Case ${title}`);
      const before = fx.hits.length;
      expect((await review(s.id)).body, title).toMatchObject({ review: { state } });
      const r = await approve(s.id);
      expect(r.status, title).toBe(409);
      expect(r.body).toMatchObject({ code: 'independent_review_required' });
      expect(String(r.body['error']), title).toContain(words);
      expect(fx.hits.length, title).toBe(before);
    }
    authors = ['claude'];
  });

  it('a recorded pass is final for its digest: a later failing review neither repeats nor overwrites it, even racing', async () => {
    answer = pass;
    const s = await stage('Pass is final');
    expect((await review(s.id)).body).toMatchObject({ review: { state: 'passed' } });
    const asks = asked.length;
    answer = { verdict: 'fail', runId: 'rev-1', reason: 'changed my mind' };
    expect((await review(s.id)).body).toMatchObject({ review: { state: 'passed' } });
    expect(asked.length).toBe(asks); // not even asked again
    // Racing two reviews that answer pass then fail: whatever the order, the pass stands.
    answer = pass;
    const t = await stage('Pass is final, racing');
    let n = 0;
    const flip: StageReviewer['review'] = async () => (n++ === 0 ? pass : { verdict: 'fail', runId: 'rev-1' });
    (reviewer as { review: StageReviewer['review'] }).review = flip;
    await Promise.all([review(t.id), review(t.id)]);
    expect(((await h.call('GET', `/apps/review/stages/${t.id}`)).body as unknown as AppStageView).review?.state).toBe('passed');
    (reviewer as { review: StageReviewer['review'] }).review = async (i) => {
      asked.push({ digest: i.digest, exclude: i.exclude });
      if (answer instanceof Error) throw answer;
      return answer;
    };
  });

  it('the review gate is checked INSIDE the lock, atomic with the move to applying: a review that stops being a pass while approve runs refuses it, nothing sent', async () => {
    answer = pass;
    const s = await stage('Atomic gate');
    await review(s.id);
    const before = fx.hits.length;
    // The requirement is read just before the lock; flip the stored review there. A snapshot taken earlier would still say "passed".
    requirement = 'independent';
    const flipOnRead = async () => {
      await h.stages.locked((tx) => tx.update(tx.get(s.id)!, { review: { ...tx.get(s.id)!.review!, state: 'failed' } }));
      return 'independent';
    };
    const realReview = h.stageService as unknown as { deps: { review: { requirement: () => Promise<string> } } };
    const keep = realReview.deps.review.requirement;
    realReview.deps.review.requirement = flipOnRead;
    try {
      const pv = (await h.call('POST', `/apps/review/stages/${s.id}/preview`)).body as unknown as AppStageView;
      const r = await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: pv.preview!.digest });
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'independent_review_required' });
    } finally {
      realReview.deps.review.requirement = keep;
    }
    expect(fx.hits.length).toBe(before);
  });

  it('the review attests the PREVIEW (the resolved request): the packet carries it, and a resolved argument that changes after the review (the viewer\'s email) makes approve refuse with review_stale, nothing sent; a fresh review covers the new one', async () => {
    answer = pass;
    const packets: Array<unknown> = [];
    const keepReview = reviewer.review;
    reviewer.review = async (i) => {
      packets.push(i.resolved);
      return keepReview(i);
    };
    try {
      const s = await stage('Resolved basis');
      const rv = await review(s.id);
      expect(rv.status, JSON.stringify(rv.body)).toBe(200);
      // The reviewer was handed what the preview resolves to: the title from the param, the owner from the viewer, the crew key.
      expect(packets.at(-1)).toMatchObject({ idempotencyKey: 'crew-generated', args: expect.arrayContaining([{ name: 'title', from: 'param', value: 'Resolved basis' }, { name: 'owner', from: 'viewer', value: "(the approving viewer's email)" }]) });
      const view = (await h.call('GET', `/apps/review/stages/${s.id}`)).body as unknown as AppStageView & { review: { basisDigest?: string } };
      expect(view.review.basisDigest).toBe(view.preview!.digest);
      expect(view.staleReview).toBe(false);
      // The viewer's email changes after the review: the next preview resolves differently.
      h.viewers['priya'] = { id: 'priya', email: 'someone.else@example.com', name: 'priya', groups: null };
      const before = fx.hits.length;
      const r = await approve(s.id);
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'review_stale' });
      expect(fx.hits.length).toBe(before);
      const stale = (await h.call('GET', `/apps/review/stages/${s.id}`)).body as unknown as AppStageView;
      expect(stale.staleReview).toBe(true);
      // Ask again: the review covers the new preview and the write goes through once.
      expect((await review(s.id)).body).toMatchObject({ review: { state: 'passed' } });
      expect((await approve(s.id)).body).toMatchObject({ outcome: 'applied' });
    } finally {
      reviewer.review = keepReview;
      delete h.viewers['priya'];
    }
  });

  it('the preview digest is stable across previews of the same stage even with a generated uuid in the card; a changed viewer or argument changes it', async () => {
    const st = async (title: string) => ((await h.call('POST', '/apps/review/actions/create_followup_uuid/stage', { version, params: { title } })).body as unknown as AppStageResponse).stage;
    const prev = async (id: string) => ((await h.call('POST', `/apps/review/stages/${id}/preview`)).body as unknown as AppStageView).preview!;
    const s = await st('Stable digest');
    const a = await prev(s.id);
    const b = await prev(s.id);
    // The cards really do differ per preview (a fresh uuid), the digest does not.
    expect(JSON.stringify(a.card)).not.toBe(JSON.stringify(b.card));
    expect(a.digest).toBe(b.digest);
    h.viewers['priya'] = { id: 'priya', email: 'changed@example.com', name: 'priya', groups: null };
    try {
      expect((await prev(s.id)).digest).not.toBe(a.digest);
    } finally {
      delete h.viewers['priya'];
    }
    expect((await prev(s.id)).digest).toBe(a.digest);
    const other = await st('A different argument');
    expect((await prev(other.id)).digest).not.toBe(a.digest);
  });

  it('approve re-checks the record and the echoed digest INSIDE the lock: a preview made between the read and the lock refuses the approve, nothing sent', async () => {
    answer = pass;
    const s = await stage('Racing preview');
    await review(s.id);
    const first = ((await h.call('POST', `/apps/review/stages/${s.id}/preview`)).body as unknown as AppStageView).preview!;
    const before = fx.hits.length;
    const svc = h.stageService as unknown as { deps: { review: { requirement: () => Promise<string> } } };
    const keep = svc.deps.review.requirement;
    // The requirement is read after the record and echo were read and before the lock: a second preview lands exactly there.
    svc.deps.review.requirement = async () => {
      await h.stageService.preview('review', s.id, { id: 'priya', kind: 'human', trust: 'operator' } as never);
      return 'independent';
    };
    try {
      const r = await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: first.digest });
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'preview_required' });
    } finally {
      svc.deps.review.requirement = keep;
    }
    expect(fx.hits.length).toBe(before);
  });

  it('a review binds to the digest it judged: a stage that changed takes no verdict, and a new stage starts unreviewed', async () => {
    answer = pass;
    const s = await stage('Bound');
    await h.stages.locked((tx) => tx.update(tx.get(s.id)!, { review: { state: 'passed', digest: 'f'.repeat(64), seat: 'codex', model: null, modelSource: 'unknown', contextKind: 'fresh', standIn: false, runId: 'x', evidenceClass: 'E3', at: 1 } }));
    const r = await approve(s.id);
    expect(r.status).toBe(409);
    expect(String(r.body['error'])).toContain('does not cover this version');
    // A different stage of other params has no review of its own.
    expect(((await h.call('GET', `/apps/review/stages/${(await stage('Bound too')).id}`)).body as unknown as AppStageView).review).toBeUndefined();
  });

  it('the gate cannot be walked around: gate on, no review, preview, then a DIRECT run of the previewed record is refused and nothing is sent', async () => {
    requirement = 'independent';
    const s = await stage('Direct run, gate on');
    const pv = (await h.call('POST', `/apps/review/stages/${s.id}/preview`)).body as unknown as AppStageView;
    const before = fx.hits.length;
    const direct = await h.call('POST', '/apps/review/actions/create_followup/run', { record: pv.record! });
    expect(direct.status).toBe(409);
    expect(direct.body).toMatchObject({ code: 'staged_record' });
    expect(fx.hits.length).toBe(before);
    expect((await h.call('POST', `/apps/review/stages/${s.id}/approve`, { preview: pv.preview!.digest })).body).toMatchObject({ code: 'independent_review_required' });
    expect(fx.hits.length).toBe(before);
  });

  it('human only; an agent cannot ask for it', async () => {
    const s = await stage('Agent');
    expect((await review(s.id, 'seat')).status).toBe(403);
  });

  it('no requirement configured: the write is applied as before; an unreadable requirement requires the review; the env reads closed', async () => {
    requirement = 'none';
    const s = await stage('Not required');
    expect((await approve(s.id)).body).toMatchObject({ outcome: 'applied' });
    requirement = 'garbage';
    const t = await stage('Misspelt');
    expect((await approve(t.id)).body).toMatchObject({ code: 'independent_review_required' });
    expect(writeReviewRequirementFromEnv({})).toBe('none');
    expect(writeReviewRequirementFromEnv({ WICKED_APPS_WRITE_REVIEW: 'none' })).toBe('none');
    for (const v of ['', 'independent', 'None', 'off', 'false']) expect(writeReviewRequirementFromEnv({ WICKED_APPS_WRITE_REVIEW: v })).toBe('independent');
  });

  it('no reviewer wired: the request records an actionable unavailable, never a pass', async () => {
    const plain = await appsHarness({ stageReview: { requirement: async () => 'independent', authorsOf: () => [] } });
    try {
      await plain.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
      await plain.newApp('review');
      expect((await plain.land('review', specWith([], [action]))).status).toBe(200);
      const s = ((await plain.call('POST', '/apps/review/actions/create_followup/stage', { version, params: { title: 'x' } })).body as unknown as AppStageResponse).stage;
      const rv = await plain.call('POST', `/apps/review/stages/${s.id}/review`);
      expect(rv.body).toMatchObject({ review: { state: 'unavailable', evidenceClass: 'none' } });
      expect(String((rv.body as { review: { reason: string } }).review.reason)).toContain('sign in a second helper');
    } finally {
      await plain.close();
    }
  });

  it('the stage view says the requirement in force, from the SAME policy approve enforces: none, independent, and independent when it cannot be read', async () => {
    const reqOf = async (id: string) => ((await h.call('GET', `/apps/review/stages/${id}`)).body as unknown as AppStageView).reviewRequirement;
    const s = await stage('Requirement shown');
    for (const [setting, shown, enforced] of [['none', 'none', 'applied'], ['independent', 'independent', 'refused'], ['garbage', 'independent', 'refused']] as const) {
      requirement = setting;
      const t = await stage(`Requirement ${setting}`);
      expect(await reqOf(t.id), setting).toBe(shown);
      const r = await approve(t.id);
      if (enforced === 'applied') expect(r.body, setting).toMatchObject({ outcome: 'applied' });
      else expect(r.body, setting).toMatchObject({ code: 'independent_review_required' });
    }
    // Every stage response carries it: stage, list, preview, review and the approve outcome.
    requirement = 'independent';
    expect(((await h.call('POST', '/apps/review/actions/create_followup/stage', { version: 2, params: { title: 'Requirement shown' } })).body as unknown as AppStageResponse).stage.reviewRequirement).toBe('independent');
    expect(((await h.call('GET', '/apps/review/stages')).body as unknown as { stages: AppStageView[] }).stages.every((x) => x.reviewRequirement === 'independent')).toBe(true);
    expect(((await h.call('POST', `/apps/review/stages/${s.id}/preview`)).body as unknown as AppStageView).reviewRequirement).toBe('independent');
    answer = pass;
    expect(((await h.call('POST', `/apps/review/stages/${s.id}/review`)).body as unknown as AppStageView).reviewRequirement).toBe('independent');
    // The daemon's own reading: only an explicit none is none.
    expect(writeReviewRequirementFromEnv({ WICKED_APPS_WRITE_REVIEW: 'none' })).toBe('none');
    expect(writeReviewRequirementFromEnv({ WICKED_APPS_WRITE_REVIEW: 'nope' })).toBe('independent');
  });
});
