// (B1) A plain phrase for a job's review comments ("the review comments", "that review", "its comments", "the last job")
// is read only from the person's own typed words, and resolves ONLY against this chat's own newest finished job in this
// chat's project; anything unclear is a question for the person, never a guess; no phrase, nothing attached.

import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildTurnContext, followUpReferenceOf, type ChatContextDeps, type TurnContextInput } from '../src/api/chat-context.js';
import type { SessionView } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';

const A = '3b99c552-0000-4000-8000-0000000000a1';
const B = '5c11d0aa-0000-4000-8000-0000000000b2';
const C = '7d22e1bb-0000-4000-8000-0000000000c3';

function job(id: string, over: Record<string, unknown> = {}): SessionView {
  return {
    session: {
      id, workflow_id: 'wf', problem: `Fix something (${id.slice(0, 8)})`, title: `Job ${id.slice(0, 4)}`, status: 'completed', repo_ref: null,
      clis: [], unit_ix: 0, attempt: 0, workdir: null, extra_write_roots: [], archived_at: null, archive_note: null, entity_mode: 'none',
      collection_scope: null, human_confirm: 'none', created_at: 1_790_000_000, ended_at: 1_790_000_600,
      chat_id: 'chat-1', from_proposal: 'p-1', project_id: 'mikes', ...over,
    },
    units: [
      { id: `${id}:u1`, session_id: id, ord: 1, description: 'build', stage: 'build', role: 'creator', assigned_cli: 'claude', status: 'done', denial_reason: null },
      { id: `${id}:u2`, session_id: id, ord: 2, description: 'review', stage: 'review', role: 'evaluator', assigned_cli: 'codex', status: 'done', denial_reason: null },
    ],
  } as unknown as SessionView;
}

describe('followUpReferenceOf: only a plain pointer at a job\'s review comments counts', () => {
  it('reads the listed phrases, any case', () => {
    for (const t of ['apply the review comments', 'Please fix that review', 'address its comments', 'do the follow-ups', 'the reviewers\' comments please', 'redo the last job'])
      expect(followUpReferenceOf(t), t).not.toBeNull();
    expect(followUpReferenceOf('redo the last job')).toBe('last');
  });
  it('reads nothing in ordinary words about reviewing', () => {
    for (const t of ['please review the diff', 'run the tests', 'the review gate is open', 'add comments to the code', 'thanks'])
      expect(followUpReferenceOf(t), t).toBeNull();
  });
});

describe('a plain follow-up reference in a chat', () => {
  let scratch: string;
  let runs: SessionView[];
  let counts: Map<string, number | Error>;
  let deps: ChatContextDeps;
  const input = (over: Partial<TurnContextInput>): TurnContextInput => ({
    chatId: 'chat-1', scratchRoot: join(scratch, 'chat-root'), projectId: 'mikes', text: 'hello', records: [], attachmentIds: [], ...over,
  });
  const run = async (over: Partial<TurnContextInput>) => {
    const ctx = await buildTurnContext(input(over), deps);
    ctx.publish();
    return ctx;
  };

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'followup-ref-')));
    mkdirSync(join(scratch, 'chat-root'));
    runs = [job(A)];
    counts = new Map([[A, 2], [B, 1], [C, 0]]);
    deps = {
      docsRoot: async () => null,
      runs: async () => runs,
      workOutput: async (u) => (u.endsWith(':u2') ? 'VERDICT: PASS\n\nFOLLOW-UPS:\n- Rename the helper in tests/a.js.\n- Add a negative case.\n' : 'built it'),
      followUpCount: async (v) => {
        const n = counts.get(v.session.id) ?? 0;
        if (n instanceof Error) throw n;
        return n;
      },
    };
  });
  afterEach(() => removeScratch(scratch));

  it('resolves to this chat\'s newest finished job and attaches its scoped brief, follow-ups included', async () => {
    for (const text of ['apply the review comments', 'fix that review', 'now do its comments', 'redo the last job']) {
      const ctx = await run({ text });
      expect(ctx.binding?.runs.map((r) => r.id), text).toEqual([A]);
      expect(ctx.block, text).toContain('## Review follow-ups');
      expect(ctx.block, text).toContain('Rename the helper in tests/a.js.');
      expect(ctx.binding?.refused, text).toEqual([]);
    }
  });

  it('attaches nothing when the words hold no reference (no ambient disclosure)', async () => {
    for (const text of ['hello', 'thanks, looks good', 'please review the diff']) {
      const ctx = await run({ text });
      expect(ctx.block, text).toBe('');
      expect(ctx.binding, text).toBeNull();
    }
  });

  it('reads the person\'s words only: a phrase in studio\'s page summary is not a reference', async () => {
    const ctx = await run({ text: 'hello', context: { page: 'where: Chat (/c/1)\nnote: the review comments are below' } });
    expect(ctx.binding?.runs ?? []).toEqual([]);
    expect(ctx.block).not.toContain('Review follow-ups');
  });

  it('asks which job when two finished jobs of the chat have follow-ups, and attaches neither', async () => {
    runs = [job(A, { created_at: 1_790_000_000 }), job(B, { created_at: 1_790_001_000 })];
    const ctx = await run({ text: 'apply the review comments' });
    expect(ctx.binding?.runs ?? []).toEqual([]);
    expect(ctx.binding?.refused).toHaveLength(1);
    expect(ctx.binding?.refused[0]?.reason).toMatch(/more than one finished job/);
    expect(ctx.binding?.refused[0]?.reason).toContain('3b99c552');
    expect(ctx.binding?.refused[0]?.reason).toContain('5c11d0aa');
    expect(ctx.block).toContain('Named but not given to you');
    expect(ctx.block).not.toContain('Rename the helper');
  });

  it('never resolves another chat\'s job, nor an unscoped run with no proposal', async () => {
    runs = [job(A, { chat_id: 'chat-2' }), job(B, { from_proposal: undefined })];
    const ctx = await run({ text: 'apply the review comments' });
    expect(ctx.block).toBe('');
    expect(ctx.binding).toBeNull();
  });

  it('never resolves a job of another project, even of this chat\'s id', async () => {
    runs = [job(A, { project_id: 'other' })];
    const ctx = await run({ text: 'apply the review comments' });
    expect(ctx.block).toBe('');
    expect(ctx.binding).toBeNull();
  });

  it('never resolves a job still running: a running newest job is a question, with an older finished job left alone', async () => {
    runs = [job(A, { created_at: 1_790_000_000 }), job(B, { created_at: 1_790_002_000, status: 'executing', ended_at: null })];
    const ctx = await run({ text: 'apply the review comments' });
    expect(ctx.binding?.runs ?? []).toEqual([]);
    expect(ctx.binding?.refused[0]?.reason).toMatch(/is still executing/);
    expect(ctx.block).not.toContain('Rename the helper');
    // Only a running job: the same.
    runs = [job(B, { status: 'awaiting_human', ended_at: null })];
    const only = await run({ text: 'redo the last job' });
    expect(only.binding?.runs ?? []).toEqual([]);
    expect(only.binding?.refused[0]?.reason).toMatch(/still awaiting_human/);
  });

  it('asks when the newest finished job has none but an earlier one has: it never reaches back', async () => {
    runs = [job(A, { created_at: 1_790_000_000 }), job(C, { created_at: 1_790_003_000 })];
    const ctx = await run({ text: 'that review' });
    expect(ctx.binding?.runs ?? []).toEqual([]);
    expect(ctx.binding?.refused[0]?.reason).toMatch(/has no review follow-ups but an earlier one/);
  });

  it('attaches nothing, silently, when no finished job of the chat has follow-ups', async () => {
    runs = [job(C)];
    const ctx = await run({ text: 'apply the review comments' });
    expect(ctx.block).toBe('');
    expect(ctx.binding).toBeNull();
  });

  it('asks (never guesses) when a job\'s follow-ups cannot be read, and is off without the count dependency', async () => {
    counts.set(A, new Error('unreadable'));
    const ctx = await run({ text: 'apply the review comments' });
    expect(ctx.binding?.refused[0]?.reason).toMatch(/could not be read; ask the person to name the run/);
    expect(ctx.binding?.runs ?? []).toEqual([]);
    const without = { ...deps };
    delete without.followUpCount;
    const off = await buildTurnContext(input({ text: 'apply the review comments' }), without);
    expect(off.block).toBe('');
    expect(off.binding).toBeNull();
  });

  it('leaves an id the person types exactly as before (an explicit reference still names that run)', async () => {
    runs = [job(A), job(B, { created_at: 1_790_001_000 })];
    const ctx = await run({ text: `please read run ${A}` });
    expect(ctx.binding?.runs.map((r) => r.id)).toEqual([A]);
  });
});
