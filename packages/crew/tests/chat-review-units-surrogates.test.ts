import { describe, expect, it } from 'vitest';

import { TAIL_MAX, recordedConversation, withCompletedAnswer } from '../src/api/chat-handoff-packet.js';

// (1) Unit boundary: `finished_at` and the transcript `at` are epoch MILLISECONDS (13 digits); `ended_at` is epoch SECONDS (10 digits)
// and the code never reads it. (2) Surrogate pairs: no lone surrogate in what is handed to the seat. Synthetic data only.
const F = 1_766_556_000_000; // a realistic 13-digit millisecond finished_at
const GAP = 462_817; // the gap the watcher measured live between a transcript `at` and `finished_at`
const ENDED_S = Math.floor(F / 1000); // a 10-digit seconds value (ended_at style)
const ASK = 'use the six concerns from the review of our Cedar handover plan';
const REVIEW = `# Check\n${Array.from({ length: 6 }, (_, i) => `COMMENT-${i + 1}: the plan misses case ${i + 1}.`).join('\n')}\nVERDICT: PASS\n`;
const PLAN = '# Plan\nPLAN-FIRST\n' + 'Plan routine background line.\n'.repeat(60) + 'PLAN-LAST\n';

type Rec = Record<string, unknown>;
const unit = (ord: number, catalog: string, role: string) => ({ id: `job-a:u${ord}`, ord, catalog, role, assigned_cli: catalog === 'critique' ? 'codex' : 'claude', status: 'done' });
const viewWith = (finished: number | undefined, extra: Record<string, unknown> = {}) => ({ session: { id: 'job-a', status: 'completed', project_id: 'north', ...(finished !== undefined ? { finished_at: finished } : {}), ...extra },
  units: [unit(1, 'understand', 'neutral'), unit(2, 'understand', 'neutral'), unit(3, 'critique', 'evaluator')] });
async function go(finished: number | undefined, extra: Rec[], text: string, sessionExtra: Record<string, unknown> = {}, plan = PLAN, review = REVIEW) {
  const records = [
    { kind: 'proposal', at: F - 2_000_000, proposal: { chatId: 'chat-a', pid: 'p1', launch: 'run', filedIn: { projectId: 'north' }, kind: 'job', shape: { by: 'person', source: 'command' }, seat: 'person', turnId: null, words: 'Plan the Cedar handover.' } },
    { kind: 'proposal_decided', at: F - 1_000_000, pid: 'p1', decision: 'go', result: { runId: 'job-a', stub: false } },
    ...extra,
  ] as unknown as Parameters<typeof withCompletedAnswer>[0];
  return withCompletedAnswer(records, { chatId: 'chat-a', projectId: 'north' }, {
    belongs: () => true, run: async () => viewWith(finished, sessionExtra) as never,
    output: async (u) => (u.endsWith('u2') ? plan : u.endsWith('u3') ? review : 'scope'),
  }, text);
}
const bound = (r: { messages: Array<{ kind: string }> }) => r.messages.some((m) => m.kind === 'review');
const naming = (at: number): Rec[] => [{ kind: 'user', at, text: ASK }, { kind: 'seat', ok: true, cliKey: 'claude', at: at + 10, text: 'ok' }];
const FOLLOW = 'address those comments';

describe('units: finished_at and transcript at are epoch milliseconds, the ordering predicate is strict', () => {
  it('fixture sanity: 13-digit milliseconds, 10-digit seconds, the realistic gap', () => {
    expect(String(F)).toHaveLength(13);
    expect(String(ENDED_S)).toHaveLength(10);
    expect(GAP).toBe(462_817);
  });
  it('the naming turn counts only strictly AFTER finished_at: F-GAP, F-1 and F are plain, F+1 and F+GAP attach', async () => {
    const expected: Array<[number, boolean]> = [[F - GAP, false], [F - 1, false], [F, false], [F + 1, true], [F + GAP, true]];
    for (const [at, attaches] of expected) {
      const r = await go(F, naming(at), FOLLOW);
      expect(bound(r), `naming turn at F${at - F >= 0 ? '+' : ''}${at - F}`).toBe(attaches);
      if (!attaches) expect(r.budget).toBeUndefined();
    }
  });
  it('the explicit naming turn itself (this message) needs no ordering', async () => {
    expect(bound(await go(F, [], ASK))).toBe(true);
  });
  it('ended_at is never read: any ended_at (seconds, milliseconds, absent, zero) gives the same result', async () => {
    const base = await go(F, naming(F + 1), FOLLOW);
    for (const ended of [undefined, ENDED_S, F, 0, F * 10]) {
      const r = await go(F, naming(F + 1), FOLLOW, ended === undefined ? {} : { ended_at: ended });
      expect(r.messages).toEqual(base.messages);
      expect(r.budget).toBe(base.budget);
      const early = await go(F, naming(F - 1), FOLLOW, ended === undefined ? {} : { ended_at: ended });
      expect(bound(early)).toBe(false);
    }
  });
  it('UNSUPPORTED, documented: if finished_at ever arrived in SECONDS (10 digits) the guard would be vacuous, and the ms boundary test above would fail on such a fixture', async () => {
    // A naming turn BEFORE the real finish (F-GAP ms) is later than a seconds-valued finished_at, so it attaches.
    expect(bound(await go(ENDED_S, naming(F - GAP), FOLLOW))).toBe(true);
    // The same boundary expectations as the ms test, run on a seconds fixture, do NOT hold: this is what would catch the mistake.
    const wrongUnit: Array<[number, boolean]> = [[F - 1, false], [F, false]];
    const results = await Promise.all(wrongUnit.map(async ([at]) => bound(await go(ENDED_S, naming(at), FOLLOW))));
    expect(results).toEqual([true, true]);
  });
  it('a missing finished_at falls back to the decision time (pristine behaviour) in the same unit', async () => {
    expect(bound(await go(undefined, naming(F - 1_000_000 + 1), FOLLOW))).toBe(true);
    expect(bound(await go(undefined, naming(F - 1_000_000), FOLLOW))).toBe(false);
  });
});

/** true if the string has an unpaired surrogate (what String.prototype.isWellFormed would report, written out for the es2023 lib) */
const unpaired = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
const lone = (s: string): boolean => unpaired(s) || /\\ud[89a-f][0-9a-f]{2}/i.test(s);
const wellFormedRows = (text: string) => {
  const m = /(`{3,})json\n([\s\S]*)\n\1\s*$/.exec(text)!;
  return JSON.parse(m[2]!) as Array<{ speaker?: string; text?: string }>;
};
const E = '\u{1F642}';
/** multi-line plan whose every line holds emoji, so cuts on either side can land inside a pair */
const emojiLines = (n: number): string => `# Plan\nPLAN-FIRST ${E}\n${`Plan ${E}${E}${E} line ${E}\n`.repeat(Math.ceil(n / 24))}`.slice(0, n - 20) + `\nPLAN-LAST ${E}\n`;
/** one single very long line of emoji only (no newline: the character-level cut path) */
const emojiOneLine = (n: number): string => `# Plan ${E.repeat(Math.ceil(n / 2))}`.slice(0, n - 12) + ` LAST ${E}`;
const asciiReview = (n: number): string => `# Check\n${Array.from({ length: 6 }, (_, i) => `COMMENT-${i + 1}: x.`).join('\n')}\n${'Check routine background line.\n'.repeat(Math.ceil(n / 31))}`.slice(0, n);

describe('surrogate pairs: no lone surrogate reaches the seat at the clip boundary', () => {
  async function run(plan: string, n: number) {
    const r = await go(F, [], ASK, {}, plan, asciiReview(n));
    return r;
  }
  async function threshold(plan: string): Promise<number> {
    let lo = 1000;
    let hi = 14000;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (bound(await run(plan, mid))) lo = mid; else hi = mid - 1;
    }
    return lo;
  }
  for (const [name, make] of [['emoji on every line', emojiLines], ['one long emoji line', emojiOneLine]] as const) {
    it(`${name}: the carried plan is well-formed at n-1, n, n+1 and across the 40 sizes below the limit; the limitation case is well-formed too`, async () => {
      const plan = make(7093);
      expect(unpaired(plan)).toBe(false);
      const n = await threshold(plan);
      const sizes = [...Array.from({ length: 40 }, (_, i) => n - 39 + i), n + 1];
      let checked = 0;
      for (const size of sizes) {
        const r = await run(plan, size);
        const handedOver = recordedConversation(r.messages, r.budget)!;
        expect(lone(handedOver), `${name} n=${size}`).toBe(false);
        for (const row of wellFormedRows(handedOver)) if (row.text !== undefined) expect(unpaired(row.text), `${name} n=${size} row ${row.speaker}`).toBe(false);
        if (bound(r)) {
          const planRow = wellFormedRows(handedOver).find((x) => x.text?.startsWith('[The plan, step 2'))!;
          expect(planRow.text).toMatch(/\[excerpt omitted: \d+ chars(?:, \d+ lines)?\]|\[\d+ chars omitted from this line\]/);
          expect(handedOver.length).toBeLessThanOrEqual(TAIL_MAX);
        }
        checked++;
      }
      expect([bound(await run(plan, n - 1)), bound(await run(plan, n)), bound(await run(plan, n + 1))]).toEqual([true, true, false]);
      expect(checked).toBe(41);
    });
  }
  it('pristine clip, existing API only (runs on pristine and patched): recordedConversation never splits a pair at any budget from 150 to 7000', () => {
    for (const plan of [emojiLines(7093), emojiOneLine(7093)]) {
      for (let budget = 150; budget <= 7000; budget += 13) {
        const text = recordedConversation([{ kind: 'person', text: `q ${E}` }, { kind: 'claude', text: plan, origin: 'generated' }], budget)!;
        expect(lone(text), `budget ${budget}`).toBe(false);
      }
    }
  });
});
