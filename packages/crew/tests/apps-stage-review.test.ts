// c-weekly-review W-PR7: where policy requires it, a separate-seat review of the staged write must PASS before it is
// applied. A stand-in, a party to the app, a failed or missing review never satisfies it; the tracker's hit log shows nothing
// was sent. The reviewer here is a fake port (the run-based reviewer follows the review seam of crew#2304).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StageReviewResult, StageReviewer } from '../src/apps/actions/stages.js';
import { writeReviewRequirementFromEnv } from '../src/apps/actions/stages.js';
import type { AppAction, AppStageResponse, AppStageView } from '../src/core/types.js';
import { startWeeklyTracker } from './fixtures/weekly-review/tracker.mjs';
import { appsHarness, type Harness, specWith } from './support/apps-harness.js';

const LOOP = { allow: ['127.0.0.0/8'] };
type Fx = Awaited<ReturnType<typeof startWeeklyTracker>>;
const action: AppAction = { id: 'create_followup', kind: 'api', source: 'harbor', call: { kind: 'tool', tool: 'createTask' }, args: { title: { kind: 'param', name: 'title' }, owner: { kind: 'viewer', claim: 'email' } }, params: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } };

describe('the pre-write independent review', () => {
  let h: Harness;
  let fx: Fx;
  let requirement = 'independent';
  let answer: StageReviewResult | { unavailable: string } | Error = { verdict: 'pass', seat: 'codex', model: 'gpt-5.6-sol', modelSource: 'provider_report', contextKind: 'fresh', standIn: false, runId: 'rev-1' };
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
    h = await appsHarness({ stageReview: { requirement: async () => requirement, reviewer, authorsOf: () => ['claude'] } });
    await h.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
    await h.newApp('review');
    expect((await h.land('review', specWith([], [action]))).status).toBe(200);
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
  const pass: StageReviewResult = { verdict: 'pass', seat: 'codex', model: 'gpt-5.6-sol', modelSource: 'provider_report', contextKind: 'fresh', standIn: false, runId: 'rev-1' };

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

  it('never satisfies it: a stand-in pass, a party to the app, a failed verdict, an unavailable reviewer, a reviewer that throws', async () => {
    const cases: Array<[string, StageReviewResult | { unavailable: string } | Error, string, string]> = [
      ['stand-in', { ...pass, seat: 'claude~1', standIn: true }, 'not_independent', 'stand-in'],
      ['party', { ...pass, seat: 'claude' }, 'not_independent', 'built this app'],
      ['fail', { ...pass, verdict: 'fail', reason: 'the owner is wrong' }, 'failed', 'did not pass'],
      ['unavailable', { unavailable: 'no other helper is signed in' }, 'unavailable', 'no other helper'],
      ['throws', new Error('seat busy'), 'unavailable', 'could not run'],
    ];
    for (const [title, out, state, words] of cases) {
      answer = out;
      const s = await stage(`Case ${title}`);
      const before = fx.hits.length;
      expect((await review(s.id)).body).toMatchObject({ review: { state } });
      const r = await approve(s.id);
      expect(r.status, title).toBe(409);
      expect(r.body).toMatchObject({ code: 'independent_review_required' });
      expect(String(r.body['error']), title).toContain(words);
      expect(fx.hits.length, title).toBe(before);
    }
  });

  it('a review binds to the digest it judged: a stage that changed takes no verdict, and a new stage starts unreviewed', async () => {
    answer = pass;
    const s = await stage('Bound');
    await h.stages.locked((tx) => tx.update(tx.get(s.id)!, { review: { ...pass, state: 'passed', digest: 'f'.repeat(64), evidenceClass: 'E3', at: 1 } }));
    const r = await approve(s.id);
    expect(r.status).toBe(409);
    expect(String(r.body['error'])).toContain('does not cover this version');
    // A different stage of other params has no review of its own.
    expect(((await h.call('GET', `/apps/review/stages/${(await stage('Bound too')).id}`)).body as unknown as AppStageView).review).toBeUndefined();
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
});
