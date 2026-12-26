import { describe, expect, it } from 'vitest';

import { TAIL_MAX, recordedConversation, withCompletedAnswer } from '../src/api/chat-handoff-packet.js';

// Evidence on how the review budget counts size. Every length in the handoff budget is a JavaScript string length, i.e. UTF-16
// CODE UNITS (not code points, not bytes). JSON.stringify keeps accents, CJK and emoji as they are (no \u escapes, except lone
// surrogates) and escapes quotes, backslashes, newlines and tabs, so the serialized length is code units after escaping.
// There is NO byte rule on this path (v3.2): the only size rule is the coded 14000 code-unit cap (TAIL_MAX, a cap in the code, not
// a measured limit of any instruction path). UTF-8 byte counts below are reported as measurements only. Synthetic text only.
const PLAN_MIN = 1500;
const plainPlan = (n: number): string => {
  const line = 'Plan routine background line.\n';
  return `# Plan\nPLAN-FIRST\n${line.repeat(Math.ceil(n / line.length))}`.slice(0, n - 20) + '\nPLAN-LAST\n';
};
const ASK = 'use the six concerns from the review of our Cedar handover plan';
const records = [
  { kind: 'user', at: 10, text: 'Start.' },
  { kind: 'proposal', at: 100, proposal: { chatId: 'chat-a', pid: 'p1', launch: 'run', filedIn: { projectId: 'north' }, kind: 'job', shape: { by: 'person', source: 'command' }, seat: 'person', turnId: null, words: 'Plan the Cedar handover.' } },
  { kind: 'proposal_decided', at: 150, pid: 'p1', decision: 'go', result: { runId: 'job-a', stub: false } },
] as unknown as Parameters<typeof withCompletedAnswer>[0];
const unit = (ord: number, catalog: string, role: string) => ({ id: `job-a:u${ord}`, ord, catalog, role, assigned_cli: catalog === 'critique' ? 'codex' : 'claude', status: 'done' });
const view = { session: { id: 'job-a', status: 'completed', project_id: 'north', finished_at: 190 }, units: [unit(1, 'understand', 'neutral'), unit(2, 'understand', 'neutral'), unit(3, 'critique', 'evaluator')] };

async function measure(review: string, plan: string) {
  const out = await withCompletedAnswer(records, { chatId: 'chat-a', projectId: 'north' }, {
    belongs: () => true, run: async () => view as never, output: async (u) => (u.endsWith('u2') ? plan : u.endsWith('u3') ? review : 'scope'),
  }, ASK);
  const row = out.messages.find((m) => m.kind === 'review');
  const bound = row !== undefined;
  const text = bound ? recordedConversation(out.messages, out.budget)! : null;
  const planRow = bound ? out.messages.find((m) => m.text.startsWith('[The plan, step 2')) : undefined;
  let planShown = 0;
  if (text !== null) {
    const m = /(`{3,})json\n([\s\S]*)\n\1\s*$/.exec(text)!;
    planShown = (JSON.parse(m[2]!) as Array<{ text?: string }>).find((r) => r.text?.startsWith('[The plan, step 2'))!.text!.length;
  }
  return {
    bound, reviewUnits: review.length, reviewCodePoints: [...review].length, reviewUtf8Bytes: Buffer.byteLength(review, 'utf8'),
    rowSerializedUnits: row ? JSON.stringify(row.text).length : null, budget: out.budget ?? null,
    total: text?.length ?? null, totalUtf8Bytes: text ? Buffer.byteLength(text, 'utf8') : null,
    planInputUnits: planRow ? planRow.text.length : null, planShownUnits: bound ? planShown : null, cap: TAIL_MAX, planMin: PLAN_MIN,
    note: out.messages.find((m) => m.kind === 'crew note')?.text.match(/is too long to carry whole here/) ? 'limitation' : null,
  };
}
const show = (name: string, v: unknown) => console.log(`EVIDENCE ${name} ${JSON.stringify(v)}`);

const asciiReview = (n: number): string => {
  const lines = Array.from({ length: 6 }, (_, i) => `COMMENT-${i + 1}: the plan misses Cedar case ${i + 1}.`).join('\n');
  const filler = 'Check routine background line.\n';
  return `# Check\n${lines}\n${filler.repeat(Math.ceil(n / filler.length))}`.slice(0, n);
};
const mixedLine = (i: number): string => `COMMENT-${i}: Café déjà vu 検討項目 \u{1F642} "quoted" back\\slash\ttab`;
const mixedReview = (n: number): string => `# Check\n${Array.from({ length: Math.ceil(n / 40) }, (_, i) => mixedLine(i)).join('\n')}`.slice(0, n);
const CJK_LINE = '\u3053\u306e\u8a08\u753b\u306f\u8a08\u753b\u3092\u78ba\u8a8d\u3057\u307e\u3059\u3002\n';
const cjkReview = (n: number): string => `# \u691c\u8a0e\n${CJK_LINE.repeat(Math.ceil(n / CJK_LINE.length))}`.slice(0, n);

/** Largest n for which review(n) is carried whole (binary search; carrying is monotone in n). */
async function threshold(make: (n: number) => string, plan: string, lo: number, hi: number): Promise<number> {
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if ((await measure(make(mid), plan)).bound) lo = mid; else hi = mid - 1;
  }
  return lo;
}

describe('budget evidence: code units, serialized length, exact numbers', () => {
  it('the unit is UTF-16 code units, counted after JSON escaping; emoji count 2, CJK 1 (3 bytes), accents 1 (2 bytes)', () => {
    const s = 'aé検\u{1F642}"\\\n';
    expect(s.length).toBe(8);
    expect([...s].length).toBe(7);
    expect(Buffer.byteLength(s, 'utf8')).toBe(1 + 2 + 3 + 4 + 1 + 1 + 1);
    expect(JSON.stringify(s)).toBe('"aé検\u{1F642}\\"\\\\\\n"');
    expect(JSON.stringify(s).length).toBe(s.length + 2 + 3); // quotes + three escapes
  });

  it('ASCII six-facts fixture: exact numbers', async () => {
    const m = await measure(asciiReview(7629), plainPlan(7093));
    show('ascii-7629', m);
    expect(m.bound).toBe(true);
    expect(m.reviewUnits).toBe(7629);
    expect(m.reviewUnits).toBe(m.reviewCodePoints);
    expect(m.reviewUnits).toBe(m.reviewUtf8Bytes);
    expect(m.budget).toBe(Math.min(TAIL_MAX, 6000 + m.rowSerializedUnits!));
    expect(m.total!).toBeLessThanOrEqual(m.budget!);
    expect(m.planShownUnits!).toBeGreaterThanOrEqual(PLAN_MIN);
  });

  it('non-ASCII fixture (accents, CJK, emoji, quotes, backslashes, tabs, newlines): serialized units, code points and bytes all differ', async () => {
    const m = await measure(mixedReview(5000), plainPlan(7093));
    show('mixed-5000', m);
    expect(m.bound).toBe(true);
    expect(m.reviewCodePoints).toBeLessThan(m.reviewUnits); // emoji are 2 units, 1 point
    expect(m.reviewUtf8Bytes).toBeGreaterThan(m.reviewUnits);
    expect(m.rowSerializedUnits!).toBeGreaterThan(m.reviewUnits); // escapes for quotes, backslashes, tabs, newlines
    expect(m.budget).toBe(Math.min(TAIL_MAX, 6000 + m.rowSerializedUnits!)); // the budget follows the serialized units, not code points or bytes
    expect(m.total!).toBeLessThanOrEqual(m.budget!);
  });

  it('boundary: ASCII review sizes at the limit (n-1, n, n+1) and which limit binds', async () => {
    const plan = plainPlan(7093);
    const n = await threshold(asciiReview, plan, 1000, 14000);
    const rows = [await measure(asciiReview(n - 1), plan), await measure(asciiReview(n), plan), await measure(asciiReview(n + 1), plan)];
    show('ascii-boundary', { n, rows });
    expect(rows.map((r) => r.bound)).toEqual([true, true, false]);
    expect(rows[1]!.planShownUnits!).toBeGreaterThanOrEqual(PLAN_MIN);
    expect(rows[1]!.total!).toBeLessThanOrEqual(TAIL_MAX);
    expect(rows[2]!.note).toBe('limitation');
  });

  it('boundary: mixed non-ASCII (n-1, n, n+1)', async () => {
    const plan = plainPlan(7093);
    const n = await threshold(mixedReview, plan, 1000, 14000);
    const rows = [await measure(mixedReview(n - 1), plan), await measure(mixedReview(n), plan), await measure(mixedReview(n + 1), plan)];
    show('mixed-boundary', { n, rows });
    expect(rows.map((r) => r.bound)).toEqual([true, true, false]);
    expect(rows[1]!.total!).toBeLessThanOrEqual(TAIL_MAX);
  });

  it('boundary: CJK review with an ASCII plan: the 14000 code-unit cap binds first (bytes are reported, not limited)', async () => {
    const plan = plainPlan(7093);
    const n = await threshold(cjkReview, plan, 1000, 14000);
    const rows = [await measure(cjkReview(n - 1), plan), await measure(cjkReview(n), plan), await measure(cjkReview(n + 1), plan)];
    show('cjk-ascii-plan-boundary', { n, rows });
    expect(rows.map((r) => r.bound)).toEqual([true, true, false]);
    expect(rows[1]!.total).toBe(TAIL_MAX);
  });

  it('boundary: CJK review AND CJK plan: no byte rule, the 14000 code-unit cap binds as for ASCII', async () => {
    const cjkPlan = `# Plan\nPLAN-FIRST\n${CJK_LINE.repeat(Math.ceil(7093 / CJK_LINE.length))}`.slice(0, 7073) + '\nPLAN-LAST\n';
    const n = await threshold(cjkReview, cjkPlan, 1000, 14000);
    const rows = [await measure(cjkReview(n - 1), cjkPlan), await measure(cjkReview(n), cjkPlan), await measure(cjkReview(n + 1), cjkPlan)];
    show('cjk-cjk-plan-boundary', { n, rows });
    expect(rows.map((r) => r.bound)).toEqual([true, true, false]);
    expect(rows[1]!.total!).toBeLessThanOrEqual(TAIL_MAX);
    expect(rows[1]!.planShownUnits!).toBeGreaterThanOrEqual(PLAN_MIN);
    expect(rows[2]!.note).toBe('limitation');
  });
});
