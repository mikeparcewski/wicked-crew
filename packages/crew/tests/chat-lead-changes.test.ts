import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { textHash } from '../src/apps/check.js';
import { AskPathIndex, isAskTurn, isLeadChangeCheckpoint } from '../src/api/ask-paths.js';
import { buildPacket, packetForPointed, recordedConversation, withCompletedAnswer, verifyAnswerQuote, PACKET_MAX_BYTES, TAIL_MAX } from '../src/api/chat-handoff-packet.js';
import { ChatLeadChanges } from '../src/api/chat-lead-changes.js';
import { chatModelInvocation } from '../src/api/chat-model.js';

it('changes the lead inside the existing ask only after a completed answer and under the lease', () => {
  const paths = new AskPathIndex();
  const existing = paths.open('conversation', ['claude'], 'claude');
  const first = paths.reserve('conversation')!;
  expect(paths.started('conversation', first, 'previous', 'answer-1')).toBe(true);
  const settled = { session: { id: 'previous', status: 'awaiting_human' }, units: [{ id: 'previous:answer-1', status: 'done' }] };
  expect(isAskTurn(settled)).toBe(true);
  expect(isAskTurn({ ...settled, units: [{ id: 'previous:review-1', status: 'done' }] })).toBe(false);
  const reservation = paths.reserve('conversation')!;
  expect(paths.reserve('conversation')).toBeNull();
  expect(paths.changeLead('conversation', reservation + 1, { key: 'codex' })).toBe(false);
  expect(paths.changeLead('conversation', reservation, { key: 'codex' })).toBe(true);
  expect(paths.get('conversation')).toBe(existing);
  expect(paths.get('conversation')).toMatchObject({ chatId: 'conversation', pa: 'codex', primary: 'codex', eligible: ['codex'], steps: [] });
  expect(paths.get('conversation')?.runId).toBeUndefined();
  paths.release('conversation', reservation);
  const next = paths.reserve('conversation')!;
  expect(paths.started('conversation', next, 'follow-up', 'answer-1')).toBe(true);
  expect(paths.chatOf('follow-up')).toBe('conversation');
});

it('allows a replacement lead after a terminal failed answer and leaves a live decision in place', () => {
  const path = { runId: 'before', steps: ['answer-1'] };
  const failed = { session: { id: 'before', status: 'failed' }, units: [{ id: 'before:answer-1', status: 'rejected' }] };
  expect(isLeadChangeCheckpoint(failed, path)).toBe(true);
  expect(isLeadChangeCheckpoint({ ...failed, session: { id: 'before', status: 'awaiting_human' } }, path)).toBe(false);
  expect(isLeadChangeCheckpoint({ ...failed, units: [{ id: 'before:build', status: 'rejected' }] }, path)).toBe(false);
  expect(isLeadChangeCheckpoint(failed, { ...path, runId: 'other' })).toBe(false);
});

it('adds a canonical model pin to an established headless invocation and leaves existing pins and wrappers alone', () => {
  expect(chatModelInvocation('claude', 'claude -p {prompt}', 'claude-sonnet-5-5')).toBe('claude --model=claude-sonnet-5-5 -p {prompt}');
  expect(chatModelInvocation('codex#2', 'codex exec --json {prompt}', 'gpt-5.6-sol')).toBe('codex exec --model=gpt-5.6-sol --json {prompt}');
  expect(chatModelInvocation('codex', 'codex exec --model=provider-choice {prompt}', 'gpt-5.6-sol')).toBeNull();
  expect(chatModelInvocation('codex', '/custom-wrapper {prompt}', 'gpt-5.6-sol')).toBeNull();
  expect(chatModelInvocation('codex', 'codex exec --json {prompt}', 'invalid model')).toBeNull();
});

function transcriptFor(messages: { kind: string; text: string }[]) {
  const packet = buildPacket({
    chatId: 'workshop', scopeStatement: 'Workshop', messages,
    openItems: [], plan: '', workState: '', gateHistory: [], rules: [], evidenceIndex: [], attachments: [],
    constraints: { profile: 'Auto', level: 'effective', parties: [], barred_as_reviewers: [], from: 'claude', to: 'codex' },
  });
  return packet.text.split('## transcript_tail\n')[1]!.split('\n\n## open_items')[0]!;
}

it('keeps the original answer across a lead change when more than eight short messages fit', () => {
  const turns = [
    { kind: 'person', text: 'What is the budget for six weeks at $80 per week?' },
    { kind: 'claude', text: 'The original budget is $480.' },
    ...Array.from({ length: 9 }, (_, index) => ({ kind: index % 2 ? 'codex' : 'person', text: 'Brief revision ' + index })),
    { kind: 'codex', text: 'The revised budget is $320.' },
  ];
  const transcript = transcriptFor(turns);
  for (const turn of turns) expect(transcript).toContain(turn.text);
  expect(transcript.indexOf('$480')).toBeLessThan(transcript.indexOf('$320'));
  expect(transcript).not.toContain('omittedMessages');
});

it('preserves both ends and marks a gap without cutting the latest answer or its JSON fence', () => {
  const transcript = transcriptFor([
    { kind: 'person', text: 'Opening question' }, { kind: 'claude', text: 'Original answer' },
    ...Array.from({ length: 40 }, (_, index) => ({ kind: index % 2 ? 'codex' : 'person', text: '原文'.repeat(700) })),
    { kind: 'person', text: 'Current question with ``` in a message' }, { kind: 'codex', text: 'Latest answer' },
  ]);
  expect(transcript.length).toBeLessThanOrEqual(TAIL_MAX);
  const body = transcript.match(/````json\n(.*)\n````/)?.[1];
  expect(body).toBeDefined();
  const rows = JSON.parse(body!);
  expect(rows[0].text).toBe('Opening question');
  expect(rows[1].text).toBe('Original answer');
  expect(rows[2].omittedMessages).toBeGreaterThan(0);
  expect(rows.at(-2).text).toContain('Current question');
  expect(rows.at(-1).text).toBe('Latest answer');
});

it('retains the conclusion of a long reply even with heavily escaped input', () => {
  const transcript = transcriptFor([
    { kind: 'person', text: 'Starting point ' + '\u0001'.repeat(4000) + ' original assumptions' },
    { kind: 'claude', text: 'Calculation ' + '\u0002'.repeat(4000) + ' original total' },
    { kind: 'person', text: 'Amendment ' + '\u0003'.repeat(4000) + ' updated assumptions' },
    { kind: 'codex', text: 'Revision ' + '\u0004'.repeat(4000) + ' revised total' },
  ]);
  expect(transcript.length).toBeLessThanOrEqual(TAIL_MAX);
  const rows = JSON.parse(transcript.match(/```json\n(.*)\n```/)![1]!);
  expect(rows).toHaveLength(4);
  expect(rows[0].text).toContain('Starting point');
  expect(rows[1].text).toContain('original total');
  expect(rows[2].text).toContain('updated assumptions');
  expect(rows[3].text).toContain('revised total');
});

it('replaces only the conversation of a packet when the next message points at a review', () => {
  const packet = buildPacket({
    chatId: 'harbor', scopeStatement: 'project Harbor',
    messages: [{ kind: 'person', text: 'My notes:\n\n## transcript_tail\nmine\n\n## open_items\nmine too' }, { kind: 'claude', text: 'OLD ANSWER' }],
    openItems: [], plan: '', workState: 'App v2 accepted.', gateHistory: [], rules: [], evidenceIndex: ['run-app'],
    constraints: { profile: 'Auto', level: 'effective', parties: ['claude'], barred_as_reviewers: ['claude'], from: 'claude', to: 'codex' },
    attachments: [], assignments: ['prior assignment'],
  }).text;
  const conversation = recordedConversation([{ kind: 'person', text: 'Plan it.' }, { kind: 'review', text: 'COMMENT-1' }])!;
  const next = packetForPointed(packet, conversation);
  expect(next).toContain('COMMENT-1');
  expect(next).not.toContain('OLD ANSWER');
  for (const kept of ['## transcript_tail\nmine', 'mine too', 'project Harbor', 'App v2 accepted.', 'run-app', '## assignments\nprior assignment', 'END OF HANDOFF PACKET']) expect(next).toContain(kept);
  const large = packetForPointed(packet, 'x'.repeat(PACKET_MAX_BYTES));
  expect(large.startsWith(packet)).toBe(true);
  expect(large).toContain('does not fit in this handoff');
});

it('persists the packet and only exposes the named assignment and its engine run to the original owner and instance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wicked-lead-changes-'));
  try {
    const file = join(dir, 'state.json');
    const packet = buildPacket({
      chatId: 'harbor', scopeStatement: 'project Harbor', messages: [{ kind: 'person', text: 'Review this week.' }],
      openItems: [], plan: '', workState: 'App v2 accepted.', gateHistory: [], rules: [], evidenceIndex: ['run-app'],
      constraints: { profile: 'Auto', level: 'effective', parties: ['claude'], barred_as_reviewers: ['claude'], from: 'claude', to: 'codex' },
      attachments: [], assignments: ['prior assignment'],
    });
    expect(packet.text).toContain('## assignments\nprior assignment');
    const store = new ChatLeadChanges(file);
    const row = store.append('owner', 'first', {
      conversationId: 'harbor', checkpoint: 'previous:answer-1',
      from: { seat: 'claude', model: null, modelSource: 'unknown' },
      to: { seat: 'codex', model: 'gpt-5.6-sol', modelSource: 'explicit_pin' },
      partiesAfter: ['claude'], seatsRemainingIndependent: [],
    }, packet);
    expect(row).toMatchObject({ event: 'chat.lead.changed', packetSha256: textHash(packet.text), packetBytes: packet.bytes });
    expect(store.latest('owner', 'harbor', 'first')?.packet).toBe(packet.text);
    expect(store.list('owner', 'harbor', 'first')[0]).not.toHaveProperty('packet');
    store.launched(row.id, 'actual-run', 'actual-turn');
    const reopened = new ChatLeadChanges(file);
    expect(reopened.list('owner', 'harbor', 'first')).toEqual([{ ...row, runId: 'actual-run', turnId: 'actual-turn' }]);
    expect(reopened.list('owner', 'harbor', 'second')).toEqual([]);
    expect(reopened.list('someone-else', 'harbor', 'first')).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('carries the middle of a recent draft when the complete exchange fits', () => {
  const reply = 'A'.repeat(1150) + 'keep this date exactly' + 'B'.repeat(1050);
  const shown = recordedConversation([{ kind: 'person', text: 'Make a workflow' }, { kind: 'claude', text: reply }])!;
  expect(shown).toContain(reply);
  expect(shown).not.toContain('[excerpt omitted]');
  expect(shown.length).toBeLessThanOrEqual(6000);
});

it('keeps the newest answer and the original request bounded after encoding', () => {
  const shown = recordedConversation([
    { kind: 'person', text: 'original request' },
    ...Array.from({ length: 32 }, () => ({ kind: 'claude', text: '\\"'.repeat(5000) })),
    { kind: 'codex', text: 'recent answer' },
  ])!;
  expect(shown.length).toBeLessThanOrEqual(6000);
  expect(shown).toContain('original request');
  expect(shown).toContain('omittedMessages');
  expect(shown).toContain('recent answer');
});

it('only recalls a verified completed response from the same conversation and project', async () => {
  type Input = Parameters<typeof withCompletedAnswer>;
  const records = [
    { kind: 'proposal', at: 100, proposal: { chatId: 'chat-a', pid: 'p1', launch: 'run', filedIn: { projectId: 'north' },
      kind: 'job', shape: { by: 'person', source: 'command' }, seat: 'person', turnId: null, words: 'Cover Jan 23' } },
    { kind: 'proposal_decided', at: 150, pid: 'p1', decision: 'go', result: { runId: 'job-a', stub: false } },
    { kind: 'user', at: 210, text: 'Remember that Bo is confirmed.' },
  ] as unknown as Input[0];
  const scope = { chatId: 'chat-a', projectId: 'north' };
  let connected = true;
  const job = {
    session: { id: 'job-a', status: 'completed', project_id: 'north', finished_at: 190 },
    units: [
      { id: 'job-a:brief', ord: 1, role: 'neutral', assigned_cli: 'claude', status: 'done', catalog: 'understand' },
      { id: 'job-a:check', ord: 2, role: 'evaluator', assigned_cli: 'codex', status: 'done', catalog: 'critique' },
    ],
  };
  const reads: string[] = [];
  const source: Input[2] = {
    belongs: (id, pid) => connected && id === 'job-a' && pid === 'p1',
    run: async () => job as unknown as Awaited<ReturnType<Input[2]['run']>>,
    output: async (key) => { reads.push(key); return 'Coverage is missing 3 to 5 pm.'; },
  };
  expect(await withCompletedAnswer(records, scope, source)).toEqual({ added: true, messages: [
    { kind: 'person', text: 'Cover Jan 23', origin: 'person' },
    { kind: 'claude', text: 'Coverage is missing 3 to 5 pm.', origin: 'generated' },
    { kind: 'person', text: 'Remember that Bo is confirmed.', origin: 'person' },
  ] });
  expect(reads).toEqual(['job-a:brief']);
  const plain = { added: false, messages: [{ kind: 'person', text: 'Remember that Bo is confirmed.', origin: 'person' }] };
  expect(await withCompletedAnswer(records, { ...scope, chatId: 'chat-b' }, source)).toEqual(plain);
  expect(await withCompletedAnswer(records, { ...scope, projectId: null }, source)).toEqual(plain);
  connected = false;
  expect(await withCompletedAnswer(records, scope, source)).toEqual(plain);
  connected = true;
  job.session.status = 'awaiting_human';
  expect(await withCompletedAnswer(records, scope, source)).toEqual(plain);
  job.session.status = 'completed';
  job.session.project_id = 'south';
  expect(await withCompletedAnswer(records, scope, source)).toEqual(plain);
  job.session.project_id = 'north';
  job.units[0]!.id = 'foreign:brief';
  expect(await withCompletedAnswer(records, scope, source)).toEqual(plain);
  job.units[0]!.id = 'job-a:brief';
  job.units[1]!.catalog = 'build';
  expect(await withCompletedAnswer(records, scope, source)).toEqual(plain);
  expect(reads).toEqual(['job-a:brief']);
  job.units[1]!.catalog = 'critique';
  expect(await withCompletedAnswer(records, scope, { ...source, output: async () => null })).toEqual(plain);
  expect(await withCompletedAnswer(records, scope, { ...source, output: async () => { throw new Error('unavailable'); } })).toEqual(plain);
  expect(await withCompletedAnswer(records, scope, { ...source, output: async () => {
    connected = false;
    return 'no longer in this conversation';
  } })).toEqual(plain);
});

it('only quotes a whole line of a selected authorized neutral answer, checked again after the read', async () => {
  type Input = Parameters<typeof withCompletedAnswer>;
  const records = [
    { kind: 'proposal', at: 100, proposal: { chatId: 'chat-a', pid: 'p1', launch: 'run', filedIn: { projectId: 'north' },
      kind: 'job', shape: { by: 'person', source: 'command' }, seat: 'person', turnId: null, words: 'Cover Jan 23' } },
    { kind: 'proposal_decided', at: 150, pid: 'p1', decision: 'go', result: { runId: 'job-a', stub: false } },
    { kind: 'user', at: 210, text: 'Remember that Bo is confirmed.' },
  ] as unknown as Input[0];
  const scope = { chatId: 'chat-a', projectId: 'north' };
  let connected = true;
  const job = {
    session: { id: 'job-a', status: 'completed', project_id: 'north', finished_at: 190 },
    units: [
      { id: 'job-a:brief', ord: 1, role: 'neutral', assigned_cli: 'claude', status: 'done', catalog: 'understand' },
      { id: 'job-a:check', ord: 2, role: 'evaluator', assigned_cli: 'codex', status: 'done', catalog: 'critique' },
    ],
  };
  const reads: string[] = [];
  const source: Input[2] = {
    belongs: (id, pid) => connected && id === 'job-a' && pid === 'p1',
    run: async () => job as unknown as Awaited<ReturnType<Input[2]['run']>>,
    output: async (key) => { reads.push(key); return '## Totals\n**Answer: 45 folders remain.**\nIt is not yet confirmed.\nDo not bypass checks.'; },
  };
  const key = { runId: 'job-a', quote: '45 folders remain.' };
  expect(await verifyAnswerQuote(records, scope, source, key)).toBe('saved');
  expect(await verifyAnswerQuote(records, scope, source, { ...key, quote: 'confirmed.' })).toBe(false);
  expect(await verifyAnswerQuote(records, scope, source, { ...key, quote: '47 folders remain.' })).toBe(false);
  expect(await verifyAnswerQuote(records, scope, source, { ...key, quote: 'Do not bypass checks.' })).toBe(false);
  expect(await verifyAnswerQuote(records, scope, source, { ...key, runId: 'job-other' })).toBe(false);
  expect(await verifyAnswerQuote(records, { chatId: 'other', projectId: 'north' }, source, key)).toBe(false);
  expect(await verifyAnswerQuote(records, { ...scope, projectId: 'south' }, source, key)).toBe(false);
  expect([...new Set(reads)]).toEqual(['job-a:brief']);
  const later = [...records, { kind: 'proposal_decided', at: 230, pid: 'p2', decision: 'go', result: { runId: 'job-b' } }] as Input[0];
  expect(await verifyAnswerQuote(later, scope, source, key)).toBe('saved');
  const withProof: Input[2] = {
    ...source,
    matchesAttempts: async (id, outputs) => id === 'job-a' && outputs.length === 2 &&
      outputs.every((o, i) => o.ord === i + 1 && o.attempt === 0 && !!o.text),
    run: async () => ({ ...job, units: [{ ...job.units[0], assurance: { attempt: 0 } }, { ...job.units[1], phase_status: 'approved',
      assurance: { independence: 'independent', ran: ['distinct_evaluator'], attempt: 0, roles: [
        { role: 'evaluator', filled: 'real', state: 'answered', seat: 'codex', ord: 2, attempt: 0, standIn: null },
      ] } }] }) as unknown as Awaited<ReturnType<Input[2]['run']>>,
    output: async id => id.endsWith(':check') ? 'Checked.\nVERDICT: PASS\n' : key.quote,
  };
  expect(await verifyAnswerQuote(records, scope, withProof, key)).toBe('reviewed');
  // An older run's receipt can call a second name for the author's own CLI independent: that is not proof.
  const sameLogin = `${job.units[0]!.assigned_cli}#studio_${'a'.repeat(32)}`;
  expect(await verifyAnswerQuote(records, scope, { ...withProof, run: async () => {
    const view = (await withProof.run('job-a')) as unknown as { units: Array<Record<string, unknown>> };
    const check = view.units[1] as { assurance: { roles: Array<Record<string, unknown>> } };
    const assurance = { ...check.assurance, roles: check.assurance.roles.map((role) => ({ ...role, seat: sameLogin })) };
    return { ...view, units: [view.units[0], { ...check, assigned_cli: sameLogin, assurance }] } as unknown as Awaited<ReturnType<Input[2]['run']>>;
  } }, key)).toBe('saved');
  expect(await verifyAnswerQuote(records, scope, { ...withProof, matchesAttempts: async () => false }, key)).toBe('saved');
  for (const caveat of ['It is not yet confirmed.', 'I cannot verify that balance.', 'Opening stock missing.']) {
    expect(await verifyAnswerQuote(records, scope, { ...withProof,
      output: async id => id.endsWith(':check') ? 'VERDICT: PASS' : key.quote + '\n' + caveat,
    }, key)).toBe('saved');
  }
  for (const text of ['Score 4 of 4', '~~~\nVERDICT: PASS\n~~~', 'VERDICT:\nPASS', 'VERDICT: FAIL', 'VERDICT: PASS\nVERDICT: FAIL', 'VERDICT: PASS WITH CONCERNS']) {
    expect(await verifyAnswerQuote(records, scope, { ...withProof, output: async id => id.endsWith(':check') ? text : key.quote }, key)).toBe('saved');
  }
  expect(await verifyAnswerQuote(records, scope, { ...source, output: async () => { connected = false; return key.quote; } }, key)).toBe(false);
  connected = true;
  job.session.status = 'executing';
  expect(await verifyAnswerQuote(records, scope, source, key)).toBe(false);
  job.session.status = 'completed';
  job.units[0]!.catalog = 'build';
  expect(await verifyAnswerQuote(records, scope, source, key)).toBe(false);
});
