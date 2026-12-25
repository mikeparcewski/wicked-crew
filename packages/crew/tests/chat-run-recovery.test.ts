// Owner-only chat runs: a run launched before the durable marks existed goes back to the chat's opener on proof only.
// Without proof it gets an `unresolved` mark, which outlives the audit trail and is judged again on a later start.
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatHistoryStore } from '../src/api/chat-history.js';
import { plainChatRunHidden } from '../src/api/chat-run-privacy.js';
import { RunTimingIndex } from '../src/api/run-timing-index.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OPENED = 1_798_000_000_250; // a real Date.now(): millis, not on a whole second
const RUN = 'legacy-run';

function state() {
  const root = mkdtempSync(join(tmpdir(), 'chat-run-recovery-'));
  roots.push(root);
  const dir = join(root, 'history');
  const live = join(root, 'c1.jsonl');
  // What an older daemon wrote: the person's message, with no `answer`.
  writeFileSync(live, JSON.stringify({ at: OPENED, turnId: 't1', kind: 'user', text: 'a question', seats: ['claude'], owner: true }) + '\n');
  const store = (at = OPENED) => new ChatHistoryStore({ pathOf: (id) => (id === 'c1' ? live : null) }, null, { dir, now: () => at });
  const open = (at: number, actorId = 'maria') => store(at).opened('c1', { cli: 'claude', actorId });
  const index = (ts: number | null, detail: Record<string, unknown> = {}, actorId = 'maria') => {
    const idx = new RunTimingIndex();
    if (ts !== null) idx.applyLaunchEntry({ runId: RUN, ts, actor: { id: actorId, kind: 'human', trust: 'operator' }, detail: { chatId: 'c1', askPath: true, ...detail } });
    return idx;
  };
  /** One daemon start over what is on disk: who may read the run. */
  const boot = (idx: RunTimingIndex): string[] => {
    const chats = store();
    chats.recoverPrivateRuns(idx);
    const deps = { authMode: () => 'required', runTimingIndex: idx, chatHistory: () => chats };
    return ['maria', 'sam', 'root'].filter((who) => !plainChatRunHidden(deps, RUN, who));
  };
  const mark = join(dir, 'private-runs', `${RUN}.json`);
  return { dir, open, index, boot, mark, read: () => JSON.parse(readFileSync(mark, 'utf8')) as Record<string, unknown> };
}

describe('recovery of a chat run from before the marks', () => {
  it('gives the run back to the opener, compared in milliseconds, and to nobody else', () => {
    const s = state();
    s.open(OPENED);
    expect(s.boot(s.index(OPENED + 4_000))).toEqual(['maria']);
    expect(s.read()).toMatchObject({ chatId: 'c1', instance: expect.any(String) });
    expect(s.boot(new RunTimingIndex())).toEqual(['maria']); // the audit trail is no longer needed
  });

  it('keeps an unresolved run hidden after the audit trail rotated away', () => {
    const s = state();
    expect(s.boot(s.index(OPENED + 4_000))).toEqual([]);
    expect(s.read()).toMatchObject({ sessionId: RUN, chatId: '', unresolved: true });
    const before = readFileSync(s.mark);
    expect(s.boot(new RunTimingIndex())).toEqual([]);
    expect(readFileSync(s.mark)).toEqual(before);
  });

  it('resolves an unresolved run on a later start that has the proof', () => {
    const s = state();
    s.open(OPENED);
    const entry = join(s.dir, 'c1.json');
    const kept = readFileSync(entry, 'utf8');
    rmSync(entry);
    expect(s.boot(s.index(OPENED + 4_000))).toEqual([]);
    writeFileSync(entry, kept);
    expect(s.boot(s.index(OPENED + 4_000, {}, 'sam'))).toEqual([]); // launched by someone else
    expect(s.read()['unresolved']).toBe(true);
    expect(s.boot(s.index(OPENED + 4_000))).toEqual(['maria']);
    expect(s.read()).not.toHaveProperty('unresolved');
  });

  it.each([['the same person', 'maria'], ['another person', 'sam']])('a chat id reused within the same second by %s does not claim the older run', (_who, actor) => {
    const s = state();
    s.open(OPENED + 300, actor);
    const launchedAt = OPENED;
    expect(Math.floor(launchedAt / 1000)).toBe(Math.floor((OPENED + 300) / 1000));
    expect(s.boot(s.index(launchedAt))).toEqual([]);
    expect(s.boot(s.index(launchedAt))).toEqual([]);
    expect(s.read()['unresolved']).toBe(true);
  });

  it('a launch with no recorded time, or only the time of a boot re-record, proves nothing', () => {
    for (const idx of [(s: ReturnType<typeof state>) => s.index(0), (s: ReturnType<typeof state>) => s.index(OPENED + 4_000, { recoveredAtBoot: true })]) {
      const s = state();
      s.open(OPENED);
      expect(s.boot(idx(s))).toEqual([]);
      expect(s.read()['unresolved']).toBe(true);
    }
  });

  it.each([
    ['an empty mark of an older daemon', JSON.stringify({ sessionId: RUN, chatId: '', at: OPENED })],
    ['a torn mark', '{"sessionId":"legacy-run","chatId":"","unres'],
    ['an unresolved mark with an unknown field', JSON.stringify({ sessionId: RUN, chatId: '', unresolved: true, at: OPENED, x: 1 })],
  ])('leaves %s exactly as it is, hidden from everyone', (_name, raw) => {
    const s = state();
    s.open(OPENED);
    mkdirSync(join(s.dir, 'private-runs'), { recursive: true });
    writeFileSync(s.mark, raw);
    expect(s.boot(s.index(OPENED + 4_000))).toEqual([]);
    expect(readFileSync(s.mark, 'utf8')).toBe(raw);
    expect(s.boot(new RunTimingIndex())).toEqual([]);
  });

  it('never marks an explicit shared job', () => {
    const s = state();
    s.open(OPENED);
    expect(s.boot(s.index(OPENED + 4_000, { askPath: false, fromProposal: 'p1' }))).toEqual(['maria', 'sam', 'root']);
    expect(existsSync(s.mark)).toBe(false);
  });
});
