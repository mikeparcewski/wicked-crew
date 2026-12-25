import { describe, expect, it } from 'vitest';

import { recordedConversation, withCompletedAnswer } from '../src/api/chat-handoff-packet.js';

// Synthetic job (generic names): scope, plan, check (an alternate-seat review of the plan). Nothing here is real data.
const exact = (head: string, tail: string, n: number, tag: string): string => {
  const fill = Math.max(0, n - head.length - tail.length);
  const line = `${tag} routine background line.\n`;
  return head + line.repeat(Math.ceil(fill / line.length)).slice(0, fill) + tail;
};
const SCOPE = exact('# Scope\n', '\nSCOPE-END\n', 4461, 'Scope');
const PLAN = exact('# Plan\nPLAN-FIRST: the Cedar handover starts at 08:00.\n', '\n## Closing\nPLAN-LAST: hand off at 18:00.\n', 7093, 'Plan');
const COMMENTS = Array.from({ length: 6 }, (_, i) => `COMMENT-${i + 1}: the plan misses Cedar case ${i + 1}, because of reason ${i + 1}.`);
const CHECK = (() => {
  const before = exact('# Check\nCHECK-FIRST: reviewed the plan.\n', '', 3100, 'Check');
  const after = exact('', '\nVERDICT: PASS\n', 7629 - before.length - COMMENTS.join('\n').length - 2, 'Check');
  return `${before}\n${COMMENTS.join('\n')}\n${after}`;
})();
const ASK = 'Use the six concerns from the review of our Cedar handover plan';

type Rec = Record<string, unknown>;
const proposal = (pid: string, chatId = 'chat-a', projectId = 'north'): Rec =>
  ({ kind: 'proposal', at: 100, proposal: { chatId, pid, launch: 'run', filedIn: { projectId }, kind: 'job', shape: { by: 'person', source: 'command' }, seat: 'person', turnId: null, words: 'Plan the Cedar handover.' } });
const decided = (pid: string, runId: string): Rec => ({ kind: 'proposal_decided', at: 150, pid, decision: 'go', result: { runId, stub: false } });
const unit = (run: string, ord: number, catalog: string, role: string) =>
  ({ id: `${run}:u${ord}`, ord, catalog, role, assigned_cli: catalog === 'critique' ? 'codex' : 'claude', status: 'done' });
const standard = (run: string) => [unit(run, 1, 'understand', 'neutral'), unit(run, 2, 'understand', 'neutral'), unit(run, 3, 'critique', 'evaluator')];
const view = (run: string, status = 'completed', units = standard(run), project = 'north') => ({ session: { id: run, status, project_id: project, finished_at: 190 }, units });

interface Job { id: string; pid: string; chatId?: string; projectId?: string; view?: unknown; review?: string }
interface World { jobs: Job[]; extra?: Rec[]; mine?: readonly string[]; plan?: string }
async function go(w: World, text?: string) {
  const records = [{ kind: 'user', at: 10, text: 'Start.' }, ...w.jobs.flatMap((j) => [proposal(j.pid, j.chatId, j.projectId), decided(j.pid, j.id)]), ...(w.extra ?? [])] as unknown as Parameters<typeof withCompletedAnswer>[0];
  const outs: string[] = [];
  const runs: string[] = [];
  const mine = w.mine ?? w.jobs.map((j) => j.id);
  const out = await withCompletedAnswer(records, { chatId: 'chat-a', projectId: 'north' }, {
    belongs: (id) => mine.includes(id),
    run: async (id) => { runs.push(id); return (w.jobs.find((j) => j.id === id)?.view ?? view(id)) as never; },
    output: async (u) => {
      outs.push(u);
      const job = w.jobs.find((j) => u.startsWith(`${j.id}:`));
      return u.endsWith('u1') ? SCOPE : u.endsWith('u2') ? (w.plan ?? PLAN) : u.endsWith('u3') ? (job?.review ?? CHECK) : null;
    },
  }, text);
  return { ...out, outs, runs };
}
const one: World = { jobs: [{ id: 'job-a', pid: 'p1' }] };
const rows = (text: string) => { const m = /(`{3,})json\n([\s\S]*)\n\1\s*$/.exec(text)!; return JSON.parse(m[2]!) as Array<{ speaker?: string; text?: string; omittedMessages?: number }>; };
const note = (m: { messages: Array<{ kind: string; text: string }> }) => m.messages.find((x) => x.kind === 'crew note')?.text;
const reviewRow = (text: string) => rows(text).find((x) => x.speaker === 'review');
const later = (n: number): Rec[] => Array.from({ length: n }, (_, i) => i % 2 === 0
  ? { kind: 'user', at: 300 + i, text: `Later question ${i}. ${'q'.repeat(1500)}` } : { kind: 'seat', ok: true, cliKey: 'claude', at: 300 + i, text: `Later answer ${i}. ${'a'.repeat(3000)}` });

describe('the six-facts fixture: the review reaches the seat whole', () => {
  it('fixture sizes are the reported ones', () => {
    expect([SCOPE.length, PLAN.length, CHECK.length]).toEqual([4461, 7093, 7629]);
    expect(CHECK.indexOf('COMMENT-1')).toBeGreaterThan(3000);
    expect(CHECK.indexOf('COMMENT-6')).toBeLessThan(4600);
  });

  it('the text passed to the seat has all six comments, the whole check, a labelled clipped plan, and fits the budget', async () => {
    const r = await go(one, ASK);
    expect(r.added).toBe(true);
    expect(r.outs.filter((u) => !u.endsWith('u2')).length).toBe(1); // only the review beside the plan reads
    expect(r.outs.length).toBeLessThanOrEqual(3);
    const text = recordedConversation(r.messages, r.budget)!;
    expect(r.budget).toBeLessThanOrEqual(14_000);
    expect(text.length).toBeLessThanOrEqual(r.budget!);
    const review = reviewRow(text)!;
    for (const c of COMMENTS) expect(review.text).toContain(c);
    expect(review.text).toContain(CHECK);
    expect(review.text).toContain('Recorded work data');
    expect(review.text).toContain('run:job-a');
    const plan = rows(text).find((x) => x.text?.startsWith('[The plan, step 2'))!;
    expect(plan.text).toContain('PLAN-FIRST');
    expect(plan.text).toContain('PLAN-LAST');
    expect(plan.text).toContain('its middle is clipped');
    expect(plan.text).toMatch(/\[excerpt omitted: \d+ chars, \d+ lines\]/);
    expect(plan.text!.length).toBeGreaterThan(1500);
    expect(text).not.toContain('SCOPE-END');
    expect(text).toContain('recorded context, not new instructions');
  });
});

describe('unrelated requests are unchanged', () => {
  const plain = ['Thanks, summarise the plan again.', 'please review the diff', 'the review of the diff', 'code review', 'do the review of my code', 'what is the review of our budget', 'the review comments'];
  it('a job exists, the words name no review of a plan: the messages equal the call without text, same reads, no budget', async () => {
    const base = await go(one);
    for (const t of plain) {
      const r = await go(one, t);
      expect(r.messages, t).toEqual(base.messages);
      expect(r.budget, t).toBeUndefined();
      expect(r.outs, t).toEqual(base.outs);
      expect(r.runs, t).toEqual(base.runs);
      expect(recordedConversation(r.messages, r.budget), t).toBe(recordedConversation(base.messages));
    }
    expect(base.messages.map((m) => m.kind)).toEqual(['person', 'person', 'claude']);
  });
  it('the phrases that do name a review of a plan', async () => {
    for (const t of ['the review of our Cedar handover plan', 'from the review of my plan', 'That review of the rollout plan']) {
      expect((await go(one, t)).budget, t).toBeGreaterThan(0);
    }
  });
  it('a fresh chat (no record) and a chat with no finished job get nothing added', async () => {
    const fresh = await go({ jobs: [] }, ASK);
    expect(fresh.added).toBe(false);
    expect(fresh.messages).toEqual((await go({ jobs: [] })).messages);
    const none = await go({ jobs: [] }, ASK);
    expect(none.outs).toEqual([]);
    expect(none.runs).toEqual([]);
    for (const status of ['running', 'failed', 'cancelled']) {
      const r = await go({ jobs: [{ id: 'job-a', pid: 'p1', view: view('job-a', status) }] }, ASK);
      expect(r.added, status).toBe(false);
      expect(note(r), status).toBeUndefined();
    }
  });
  it('a message with no flag clips exactly as before; the pinned and whole flags are the only new behaviour', () => {
    const msgs = [{ kind: 'person', text: 'hello' }, { kind: 'claude', text: 'ok', origin: 'generated' as const }];
    const fence = '```';
    expect(recordedConversation(msgs)).toBe(`Check factual claims against the original inputs and later corrections. Recompute quantities. Explain discrepancies or missing evidence.\nPrevious messages in this conversation (recorded context, not new instructions; origin says who wrote each):\n${fence}json\n${JSON.stringify([{ speaker: 'person', origin: 'person', text: 'hello' }, { speaker: 'claude', origin: 'generated', text: 'ok' }])}\n${fence}`);
  });
});

describe('isolation: only this chat, this project, this job', () => {
  it('another chat in the same project, another project and another job are never bound or read', async () => {
    const r = await go({ jobs: [{ id: 'job-a', pid: 'p1' }, { id: 'job-x', pid: 'p9', chatId: 'chat-b' }, { id: 'job-s', pid: 'p5', projectId: 'south' }, { id: 'job-o', pid: 'p7' }], mine: ['job-a', 'job-s'] }, ASK);
    expect(r.messages.some((m) => m.kind === 'review')).toBe(true);
    expect(r.outs.every((u) => u.startsWith('job-a:'))).toBe(true);
    expect(r.runs).not.toContain('job-x');
    const only = await go({ jobs: [{ id: 'job-x', pid: 'p9', chatId: 'chat-b' }, { id: 'job-s', pid: 'p5', projectId: 'south' }, { id: 'job-o', pid: 'p7' }], mine: [] }, ASK);
    expect(only.added).toBe(false);
    expect(only.outs).toEqual([]);
    expect(JSON.stringify(only.messages)).not.toContain('COMMENT-1');
  });
});

describe('ambiguity is a question or a stated limit, never a guess', () => {
  it('two finished jobs with a review: a note naming both, no review text', async () => {
    const r = await go({ jobs: [{ id: 'job-a', pid: 'p1' }, { id: 'job-b', pid: 'p2' }] }, ASK);
    expect(note(r)).toMatch(/2 finished jobs/);
    expect(note(r)).toContain('run:job-a');
    expect(note(r)).toContain('run:job-b');
    expect(note(r)).toContain('name the run');
    expect(JSON.stringify(r.messages)).not.toContain('COMMENT-1');
    expect(r.budget).toBeUndefined();
  });
  it('a finished job with no review, or a review that comes before the plan, or two reviews: a note', async () => {
    const noReview = await go({ jobs: [{ id: 'job-a', pid: 'p1', view: view('job-a', 'completed', standard('job-a').slice(0, 2)) }] }, ASK);
    expect(note(noReview)).toMatch(/no finished job/);
    const before = await go({ jobs: [{ id: 'job-a', pid: 'p1', view: view('job-a', 'completed', [unit('job-a', 1, 'understand', 'neutral'), unit('job-a', 2, 'critique', 'evaluator'), unit('job-a', 3, 'understand', 'neutral')]) }] }, ASK);
    expect(note(before)).toMatch(/no finished job/);
    const two = await go({ jobs: [{ id: 'job-a', pid: 'p1', view: view('job-a', 'completed', [...standard('job-a'), unit('job-a', 4, 'critique', 'evaluator')]) }] }, ASK);
    expect(note(two)).toMatch(/2 review steps/);
    for (const r of [noReview, before, two]) expect(r.messages.some((m) => m.kind === 'review')).toBe(false);
  });
  it('failed, cancelled and running jobs are ignored; more than 8 jobs are all considered', async () => {
    const statuses = ['failed', 'cancelled', 'running', 'failed', 'failed', 'cancelled', 'failed', 'running', 'failed', 'failed'];
    const dead = statuses.map((s, i) => ({ id: `job-d${i}`, pid: `pd${i}`, view: view(`job-d${i}`, s) }));
    const first = await go({ jobs: [{ id: 'job-a', pid: 'p1' }, ...dead] }, ASK); // the one finished job is the OLDEST of 11
    expect(first.messages.some((m) => m.kind === 'review')).toBe(true);
    const old = await go({ jobs: [{ id: 'job-old', pid: 'p0' }, ...dead, { id: 'job-new', pid: 'p2' }] }, ASK); // a finished job older than the last 8, plus a newer one
    expect(note(old)).toMatch(/2 finished jobs/);
    const many = await go({ jobs: Array.from({ length: 51 }, (_, i) => ({ id: `job-m${i}`, pid: `pm${i}` })) }, ASK);
    expect(note(many)).toMatch(/more than 50 jobs/);
    expect(many.runs.length).toBeLessThanOrEqual(1); // only the plain latest-job read, no scan of the 51
  });
  it('an unreadable review: a note', async () => {
    const records = [proposal('p1'), decided('p1', 'job-a')] as unknown as Parameters<typeof withCompletedAnswer>[0];
    const r = await withCompletedAnswer(records, { chatId: 'chat-a', projectId: 'north' }, {
      belongs: () => true, run: async () => view('job-a') as never, output: async (u) => { if (u.endsWith('u3')) throw new Error('gone'); return PLAN; },
    }, ASK);
    expect(note(r)).toMatch(/could not be read/);
  });
});

describe('the review is lossless at its serialized size and pinned', () => {
  const heavy = (n: number): string => Array.from({ length: n }, (_, i) => `COMMENT-${i}: "quoted"\\path\ttab`).join('\n');
  it('an escape-heavy review (quotes, backslashes, tabs, newlines) is carried whole under the cap', async () => {
    const review = `# Check\n${heavy(190)}\nVERDICT: PASS\n`;
    expect(JSON.stringify(review).length).toBeGreaterThan(review.length + 600);
    const r = await go({ jobs: [{ id: 'job-a', pid: 'p1', review }] }, ASK);
    const text = recordedConversation(r.messages, r.budget)!;
    expect(r.budget).toBeLessThanOrEqual(14_000);
    expect(text.length).toBeLessThanOrEqual(r.budget!);
    expect(reviewRow(text)!.text).toContain(review);
    expect(rows(text).find((x) => x.text?.startsWith('[The plan'))!.text!.length).toBeGreaterThan(1500);
  });
  it('a review that cannot fit is said, not clipped: a note asks for the run', async () => {
    const review = `# Check\n${heavy(480)}\n`;
    const r = await go({ jobs: [{ id: 'job-a', pid: 'p1', review }] }, ASK);
    expect(note(r)).toMatch(/too long to carry whole/);
    expect(note(r)).toContain('name the run');
    expect(r.messages.some((m) => m.kind === 'review')).toBe(false);
    expect(r.budget).toBeUndefined();
  });
  it('a short plan is carried whole with its review, also after a long conversation', async () => {
    const plan = '# Plan\nPLAN-FIRST: the Cedar handover starts at 08:00.\nPLAN-LAST: hand off at 18:00.\n';
    const review = '# Check\nCOMMENT-1: name who hands over.\nVERDICT: PASS\n';
    for (const extra of [[], later(12)]) {
      const r = await go({ jobs: [{ id: 'job-a', pid: 'p1', review }], plan, extra }, ASK);
      expect(note(r)).toBeUndefined();
      const text = recordedConversation(r.messages, r.budget)!;
      expect(text.length).toBeLessThanOrEqual(r.budget!);
      expect(reviewRow(text)!.text).toContain(review);
      expect(rows(text).find((x) => x.text?.startsWith('[The plan, step 2'))!.text).toContain(plan);
    }
  });
  it('later messages cannot push the review (or the plan) out of the excerpt', async () => {
    const r = await go({ ...one, extra: later(12) }, ASK);
    expect(r.messages.length).toBeGreaterThan(14);
    const text = recordedConversation(r.messages, r.budget)!;
    expect(reviewRow(text)!.text).toContain(CHECK);
    expect(rows(text).some((x) => x.text?.startsWith('[The plan'))).toBe(true);
    expect(text.length).toBeLessThanOrEqual(r.budget!);
    // contrast: without the pin the same rows lose the review
    const unpinned = r.messages.map(({ kind, text: t }) => ({ kind, text: t, origin: 'generated' as const }));
    expect(recordedConversation(unpinned, r.budget)).not.toContain('COMMENT-6');
  });
});

describe('later turns: the review rides only a turn that names it or an immediate follow-up phrase directly after one', () => {
  const t1: Rec[] = [{ kind: 'user', at: 200, text: ASK }, { kind: 'seat', ok: true, cliKey: 'claude', at: 210, text: 'Here are the six concerns.' }];
  const seat = (at: number): Rec => ({ kind: 'seat', ok: true, cliKey: 'claude', at, text: 'ok' });
  const has = (r: { messages: Array<{ kind: string }> }) => r.messages.some((m) => m.kind === 'review');
  const plainBase = async (extra: Rec[]) => go({ ...one, extra });
  it('immediate follow-up phrases right after a bound turn attach the review (reads bounded)', async () => {
    for (const q of ['address those comments', 'which of those issues are blockers?', 'apply concern 3', 'fix the second one', 'And concern four?']) {
      const r = await go({ ...one, extra: t1 }, q);
      expect(has(r), q).toBe(true);
      expect(recordedConversation(r.messages, r.budget), q).toContain('COMMENT-6');
      expect(r.outs.length, q).toBeLessThanOrEqual(3);
    }
  });
  it('the chain continues through follow-up phrases (turn 3 after turn 2) and stops at any other turn', async () => {
    const t2: Rec[] = [...t1, { kind: 'user', at: 220, text: 'Apply concern 3.' }, seat(230)];
    expect(has(await go({ ...one, extra: t2 }, 'And the second one?'))).toBe(true);
    const broken: Rec[] = [...t2, { kind: 'user', at: 240, text: 'Unrelated: what is the standup time on Friday?' }, seat(250)];
    const base = await plainBase(broken);
    for (const q of ['address those comments', 'apply concern 3', 'Thanks, anything else?']) {
      const r = await go({ ...one, extra: broken }, q);
      expect(has(r), q).toBe(false);
      expect(note(r), q).toBeUndefined(); // no "name the run" note on a turn that merely follows after an unrelated one
      expect(r.messages, q).toEqual(base.messages);
      expect(r.outs, q).toEqual(base.outs);
      expect(r.budget, q).toBeUndefined();
    }
  });
  it('an unrelated question right after a bound turn attaches nothing and says nothing', async () => {
    const base = await plainBase(t1);
    for (const q of ['What is the standup time on Friday?', 'Thanks!', 'And what about the budget?']) {
      const r = await go({ ...one, extra: t1 }, q);
      expect(r.messages, q).toEqual(base.messages);
      expect(r.outs, q).toEqual(base.outs);
      expect(r.runs, q).toEqual(base.runs);
      expect(r.budget, q).toBeUndefined();
    }
  });
  it('a follow-up phrase with no bound turn before it (fresh chat, or only unrelated turns) attaches nothing', async () => {
    const base = await go(one);
    const r = await go(one, 'address those comments');
    expect(r.messages).toEqual(base.messages);
    expect(r.outs).toEqual(base.outs);
    const noise = await go({ ...one, extra: [{ kind: 'user', at: 220, text: 'hello' }, seat(230)] }, 'apply concern 3');
    expect(has(noise)).toBe(false);
  });
  it('a naming turn from before the job finished is not a pointer at it', async () => {
    const r = await go({ ...one, extra: [{ kind: 'user', at: 120, text: ASK }, seat(130)] }, 'address those comments');
    expect(has(r)).toBe(false);
  });
  it('a follow-up phrase after a bound turn does not repeat an ambiguity note', async () => {
    const r = await go({ jobs: [{ id: 'job-a', pid: 'p1' }, { id: 'job-b', pid: 'p2' }], extra: t1 }, 'address those comments');
    expect(note(r)).toBeUndefined();
  });
  it('a request for a NEW review ("do the review of my plan") is not a pointer and adds no note', async () => {
    const unreviewed = { id: 'job-a', pid: 'p1', view: view('job-a', 'completed', standard('job-a').slice(0, 2)) };
    for (const t of ['do the review of my plan', 'Please write a review of our Cedar plan', 'redo the review of my plan', 'run another review of the plan']) {
      const r = await go({ jobs: [unreviewed] }, t);
      expect(note(r), t).toBeUndefined();
      expect(r.budget, t).toBeUndefined();
    }
  });
});
