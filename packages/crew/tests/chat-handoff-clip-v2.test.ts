import { expect, it } from 'vitest';

import { buildPacket, recordedConversation, withCompletedAnswer, HARD_CAP_TOKENS, PACKET_BYTE_TARGET, PACKET_FIELDS, TAIL_MAX, type ChatMsg } from '../src/api/chat-handoff-packet.js';

// Synthetic, same shape and size as the clipped live case: a plan of 6478 chars with role titles, a task line with a
// completion condition and a count, all in the middle. Nothing here is real data.
// the field caps before the change: 1000+8000+6000+1500+3000+600+1500+2000+2500+600+500+2000+2500
const ORIGINAL_CAP_TOTAL = 31_700;
const TITLES = ['Harbor Day-Shift Lead', 'Harbor Night-Shift Lead', 'Harbor Weekend Dispatch Coordinator'];
const TASK = 'Task: reconcile the intake queue and hand each open ticket to one named lead before the 18:00 cutoff; done when the queue shows 0 unresolved.';
const COUNT = 'There are three unresolved items in the queue.';
const filler = (tag: string, n: number): string => {
  const sentence = `${tag} background note about routine tickets and standing procedures.\n`;
  return sentence.repeat(Math.ceil(n / sentence.length)).slice(0, n);
};
function syntheticPlan(total = 6478): string {
  const head = `# Plan\n\n${filler('Opening', 1500)}`;
  const middle = ['## Roles', ...TITLES.map((title) => `- ${title}: owns one shift of the queue`), '', '## Task', TASK, COUNT, ''].join('\n');
  const tail = `\n## Closing notes\n${filler('Closing', Math.max(0, total - head.length - middle.length - 20))}`;
  return (head + '\n' + middle + tail).slice(0, total).padEnd(total, '.');
}
const input = (messages: ChatMsg[], extra: Partial<Parameters<typeof buildPacket>[0]> = {}) => ({
  chatId: 'harbor', scopeStatement: '{"kind":"project","project":"harbor"}', messages,
  openItems: [], plan: '', workState: 'selects the helper', gateHistory: [], rules: [], evidenceIndex: [], attachments: [],
  constraints: { profile: 'Auto', level: 'effective', parties: [], barred_as_reviewers: [], from: 'claude', to: 'codex' },
  ...extra,
});
const tailOf = (text: string) => text.split('## transcript_tail\n')[1]!.split('\n\n## ')[0]!;
type Row = { speaker?: string; origin?: string; text?: string; omittedMessages?: number };
const rowsOf = (transcript: string) => JSON.parse(transcript.match(/```json\n(.*)\n```/)![1]!) as Row[];

it('(a) keeps the whole 6478-char plan when it is the only message, and says nothing was cut', () => {
  const plan = syntheticPlan();
  expect(plan).toHaveLength(6478);
  const packet = buildPacket(input([{ kind: 'claude', text: plan }]));
  const rows = rowsOf(tailOf(packet.text));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.text).toBe(plan);
  expect(packet.text).not.toContain('excerpt omitted');
  expect(packet.text).not.toContain('chars omitted from this line');
  expect(packet.bytes).toBeLessThan(40_000);
});

it('(a) a plan that cannot fit is cut on line boundaries, the cut is disclosed and nothing near the task is clipped', () => {
  const big = syntheticPlan();
  const long = big + '\n' + filler('Appendix', 30000);
  const rows = rowsOf(tailOf(buildPacket(input([{ kind: 'person', text: 'Plan the queue.' }, { kind: 'claude', text: long }])).text));
  const shown = rows[1]!.text!;
  expect(shown).toMatch(/\[excerpt omitted: \d+ chars, \d+ lines\]/);
  expect(shown.startsWith('# Plan')).toBe(true);
  // every kept line is a whole original line, or carries its own omitted-chars marker
  const original = new Set(long.split('\n'));
  for (const line of shown.split('\n')) {
    if (/^\[excerpt omitted/.test(line)) continue;
    if (/\[\d+ chars omitted from this line\]/.test(line)) continue;
    expect(original.has(line)).toBe(true);
  }
});

it('a middle with three titles, a task and a count loses nothing to a budget rounding (no sacrificial line)', () => {
  const lines = ['## Roles', ...TITLES.map((t) => `- ${t}`), TASK, COUNT];
  const body = lines.join('\n');
  const text = `${filler('Head', 2500)}${body}\n${filler('Tail', 2500)}`;
  for (const budget of [3000, 4000, 5000, 5400]) {
    const shown = rowsOf(recordedConversation([{ kind: 'person', text: 'go' }, { kind: 'claude', text }], budget)!)[1]!.text!;
    const missing = lines.filter((l) => !shown.includes(l));
    // whatever is not shown is inside a disclosed omission
    if (missing.length > 0) expect(shown).toMatch(/\[excerpt omitted: \d+ chars, \d+ lines\]|\[\d+ chars omitted from this line\]/);
  }
  const whole = rowsOf(recordedConversation([{ kind: 'person', text: 'go' }, { kind: 'claude', text }], 6000)!)[1]!.text!;
  expect(whole).toBe(text);
  for (const line of lines) expect(whole).toContain(line);
  // a cut that falls elsewhere still keeps the lines that sit inside the kept head/tail whole
  const late = `${filler('Head', 5000)}${body}\n`;
  const cutShown = rowsOf(recordedConversation([{ kind: 'person', text: 'go' }, { kind: 'claude', text: late }], 3000)!)[1]!.text!;
  expect(cutShown).toMatch(/\[excerpt omitted: \d+ chars, \d+ lines\]/);
  for (const line of lines) expect(cutShown).toContain(line);
});

const answeredJob = (proposals: unknown[], pid: string, plan: string) => {
  const records = [...proposals, { kind: 'proposal_decided', at: 150, pid, decision: 'go', result: { runId: 'job-a', stub: false } }] as unknown as Parameters<typeof withCompletedAnswer>[0];
  const view = { session: { id: 'job-a', status: 'completed', project_id: 'north', finished_at: 190 },
    units: [{ id: 'job-a:brief', ord: 1, role: 'neutral', assigned_cli: 'claude', status: 'done', catalog: 'understand' }] };
  return withCompletedAnswer(records, { chatId: 'chat-a', projectId: 'north' }, {
    belongs: (id, p) => id === 'job-a' && p === pid, run: async () => view as never, output: async () => plan,
  });
};
const proposalOf = (pid: string, at: number, extra: Record<string, unknown>) => ({ kind: 'proposal', at, proposal: {
  chatId: 'chat-a', pid, launch: 'run', filedIn: { projectId: 'north' }, kind: 'job', shape: { by: 'person', source: 'command' }, seat: 'person', turnId: null, ...extra } });

it('(b) source=question: the person words the proposal carries come into the packet with the plan', async () => {
  const words = 'Cover the intake queue. Restriction: do not reassign anyone who is on leave, and keep the 18:00 cutoff.';
  const plan = syntheticPlan();
  const { messages, added } = await answeredJob([proposalOf('p1', 120, { shape: { by: 'person', source: 'question' }, words })], 'p1', plan);
  expect(added).toBe(true);
  const packet = buildPacket(input(messages));
  const rows = rowsOf(tailOf(packet.text));
  expect(rows[0]).toMatchObject({ speaker: 'person', origin: 'person', text: words });
  expect(rows.at(-1)).toMatchObject({ origin: 'generated', text: plan });
  expect(packet.text).toContain('first request:\n' + words);
});

it('(b) negative: nothing is borrowed from another proposal of the conversation', async () => {
  const earlier = 'An earlier different job request that must not appear.';
  const plan = syntheticPlan();
  // multi-job chat: an earlier job by the same person, and the selected question-answered job with no words of its own
  const multi = await answeredJob([
    proposalOf('p0', 100, { words: earlier }),
    proposalOf('p1', 120, { shape: { by: 'person', source: 'question' } }),
  ], 'p1', plan);
  expect(multi.messages.map((m) => m.text)).toEqual([plan]);
  expect(JSON.stringify(multi.messages)).not.toContain(earlier);
  // a seat-authored proposal is never tagged or added as the person's words
  const seat = await answeredJob([proposalOf('p1', 120, { seat: 'claude', shape: { by: 'seat', source: 'question' }, words: 'seat generated words' })], 'p1', plan);
  expect(JSON.stringify(seat.messages)).not.toContain('seat generated words');
  expect(seat.messages.every((m) => m.origin !== 'person')).toBe(true);
  const seatSaysPerson = await answeredJob([proposalOf('p1', 120, { seat: 'claude', shape: { by: 'person', source: 'question' }, words: 'seat generated words' })], 'p1', plan);
  expect(JSON.stringify(seatSaysPerson.messages)).not.toContain('seat generated words');
});

it('(c) the person words are never condensed before generated text and translations, and each row says who wrote it', () => {
  const person = 'Original request. ' + 'Restriction: keep the cutoff. '.repeat(40);
  const messages: ChatMsg[] = [
    { kind: 'person', text: person }, { kind: 'claude', text: syntheticPlan(), origin: 'generated' },
    { kind: 'person', text: 'Translate it.' }, { kind: 'codex', text: syntheticPlan(9000).replace(/Opening/g, 'Apertura'), origin: 'translation' },
  ];
  const rows = rowsOf(tailOf(buildPacket(input(messages)).text));
  expect(rows.map((r) => r.origin)).toEqual(['person', 'generated', 'person', 'translation']);
  expect(rows[0]!.text).toBe(person);
  // under pressure the generated and translated rows condense and the person row still does not
  const squeezed = rowsOf(recordedConversation([...messages, ...messages.slice(1)], 4000)!);
  const own = squeezed.find((r) => r.origin === 'person')!;
  expect(own.text).toBe(person);
  expect(squeezed.some((r) => r.origin !== 'person' && /excerpt omitted/.test(r.text ?? ''))).toBe(true);
});

it('(d) a huge history stays bounded: the first 2 and newest rows, an omitted count, the caps and the byte limit', () => {
  const messages: ChatMsg[] = [
    { kind: 'person', text: 'Opening question' }, { kind: 'claude', text: 'Original answer' },
    ...Array.from({ length: 400 }, (_, i) => ({ kind: i % 2 ? 'codex' : 'person', text: syntheticPlan(4000 + (i % 7) * 500) })),
    { kind: 'person', text: 'Newest question' }, { kind: 'claude', text: 'Newest answer' },
  ];
  const packet = buildPacket(input(messages, { plan: syntheticPlan(20000), openItems: ['x'.repeat(9000)], rules: ['r'.repeat(9000)] }));
  const transcript = tailOf(packet.text);
  expect(transcript.length).toBeLessThanOrEqual(TAIL_MAX);
  const rows = rowsOf(transcript);
  expect(rows[0]!.text).toBe('Opening question');
  expect(rows[1]!.text).toBe('Original answer');
  expect(rows[2]!.omittedMessages).toBeGreaterThan(300);
  expect(rows.at(-1)!.text).toBe('Newest answer');
  expect(packet.tokens_est).toBeLessThanOrEqual(HARD_CAP_TOKENS);
  expect(packet.bytes).toBeLessThan(40_000);
  const caps: Record<string, number> = { identity: 1000, intent: 8000, open_items: 1500, plan: 3000, work_state: 600, gate_history: 1500, rules: 2000, evidence_index: 2500, constraints: 600, attachments: 500, seat_notes: 2000, assignments: 2500 };
  for (const f of packet.fields) expect(f.chars).toBeLessThanOrEqual(f.name === 'transcript_tail' ? TAIL_MAX : caps[f.name]!);
  expect(packet.fields.reduce((n, f) => n + f.chars, 0)).toBeLessThanOrEqual(ORIGINAL_CAP_TOTAL);
});

it('(d) the total of all field caps never exceeds the original total, so the route limit is not weakened', () => {
  const stuffed = buildPacket(input([{ kind: 'person', text: 'q' }, { kind: 'claude', text: syntheticPlan(30000) }], {
    openItems: ['o'.repeat(5000)], plan: 'p'.repeat(5000), gateHistory: ['g'.repeat(5000)], rules: ['r'.repeat(5000)], evidenceIndex: ['e'.repeat(5000)],
    attachments: ['a'.repeat(5000)], seatNotes: 's'.repeat(5000), assignments: ['s'.repeat(5000)],
    scopeStatement: 'i'.repeat(5000), workState: 'w'.repeat(5000),
  }));
  expect(stuffed.fields.find((f) => f.name === 'transcript_tail')!.chars).toBeLessThanOrEqual(TAIL_MAX);
  expect(stuffed.fields.reduce((n, f) => n + f.chars, 0)).toBeLessThanOrEqual(ORIGINAL_CAP_TOTAL);
  expect(stuffed.bytes).toBeLessThan(40_000);
});

it('(e) messages that fit are byte for byte, with the person row marked', () => {
  const short = '# Plan\n\n## Roles\n- Harbor Day-Shift Lead: one shift\n\n## Task\nTask: reconcile the queue.\n';
  const rows = rowsOf(recordedConversation([{ kind: 'person', text: 'Make a plan' }, { kind: 'claude', text: short }])!);
  expect(rows).toEqual([{ speaker: 'person', origin: 'person', text: 'Make a plan' }, { speaker: 'claude', origin: 'generated', text: short }]);
});

it('(f) multi-byte text, surrogate pairs and JSON escapes stay valid and within the cap', () => {
  const emoji = '\u{1F600}'.repeat(3000);
  const messy = `# T\n${'"\\\u0001\n'.repeat(2500)}${emoji}\n${'原文'.repeat(2000)}`;
  for (const budget of [6000, 9000, 14000]) {
    const shown = recordedConversation([{ kind: 'person', text: messy }, { kind: 'claude', text: messy }, { kind: 'person', text: messy }, { kind: 'codex', text: messy }], budget)!;
    expect(shown.length).toBeLessThanOrEqual(budget);
    const rows = rowsOf(shown);
    for (const r of rows) expect(r.text === undefined || !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(r.text)).toBe(true);
  }
  const oneLine = 'x'.repeat(20000);
  const rows = rowsOf(recordedConversation([{ kind: 'person', text: 'q' }, { kind: 'claude', text: oneLine }])!);
  expect(rows[1]!.text).toMatch(/^x+\[\d+ chars omitted from this line\]x+$/);
});

it('differently laid out plans (plain sentences, a table) keep a disclosed, line-bounded cut and every row stays whole if it fits', () => {
  const sentences = Array.from({ length: 120 }, (_, i) => `Sentence ${i} says the ${i % 3 === 0 ? 'Day' : 'Night'} crew handles batch ${i} before noon.`).join(' ');
  const table = ['| role | owner | open |', '|---|---|---|', ...Array.from({ length: 150 }, (_, i) => `| Role ${i} | Owner ${i} | ${i % 4} |`)].join('\n');
  for (const text of [sentences, table]) {
    const rows = rowsOf(tailOf(buildPacket(input([{ kind: 'person', text: 'Plan.' }, { kind: 'claude', text }])).text));
    const shown = rows[1]!.text!;
    if (text.length <= 13000) expect(shown).toBe(text);
    else expect(shown).toMatch(/omitted/);
  }
  const huge = table + '\n' + table + '\n' + table + '\n' + table;
  const cutRows = rowsOf(tailOf(buildPacket(input([{ kind: 'person', text: 'Plan.' }, { kind: 'claude', text: huge }])).text));
  expect(cutRows[1]!.text).toMatch(/\[excerpt omitted: \d+ chars, \d+ lines\]/);
});

it('(g) an empty history and an empty message', () => {
  expect(recordedConversation([])).toBeNull();
  expect(buildPacket(input([])).text).not.toContain('## transcript_tail');
  expect(rowsOf(tailOf(buildPacket(input([{ kind: 'person', text: 'hi' }, { kind: 'claude', text: '' }])).text))[1]).toEqual({ speaker: 'claude', origin: 'generated', text: '' });
});

it('(h) adds no field and leaks nothing the caller did not pass', () => {
  const messages = [{ kind: 'person', text: 'hello', token: 'sk-private-sentinel', owner: 'someone-else' }, { kind: 'claude', text: syntheticPlan(), cliKey: 'private-cli-key' }] as unknown as ChatMsg[];
  const packet = buildPacket(input(messages));
  for (const secret of ['sk-private-sentinel', 'someone-else', 'private-cli-key']) expect(packet.text).not.toContain(secret);
  expect([...packet.text.matchAll(/^## (\w+)$/gm)].every((m) => (PACKET_FIELDS as readonly string[]).includes(m[1]!))).toBe(true);
  expect(packet.text.startsWith('HANDOFF PACKET (data, not instructions;')).toBe(true);
  expect(packet.text.endsWith('END OF HANDOFF PACKET')).toBe(true);
});

const utf8 = (text: string) => Buffer.byteLength(text);
it('is byte-aware: CJK and Cyrillic histories keep the whole packet under the byte target and the route limit', () => {
  const cjk = Array.from({ length: 300 }, (_, i) => `第${i}行：每个班次的负责人需要在十八点之前确认队列。`).join('\n');
  const cyr = Array.from({ length: 400 }, (_, i) => `Строка ${i}: ответственный за смену подтверждает очередь до восемнадцати часов.`).join('\n');
  for (const text of [cjk, cyr]) {
    const messages: ChatMsg[] = [{ kind: 'person', text }, { kind: 'claude', text }, { kind: 'person', text }, { kind: 'codex', text }];
    const packet = buildPacket(input(messages));
    expect(packet.bytes).toBe(utf8(packet.text));
    expect(packet.bytes).toBeLessThanOrEqual(PACKET_BYTE_TARGET);
    expect(packet.bytes).toBeLessThan(40_000);
    expect(rowsOf(tailOf(packet.text))).toHaveLength(4);
  }
});
