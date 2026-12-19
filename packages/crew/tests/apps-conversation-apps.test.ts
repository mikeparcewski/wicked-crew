// c-weekly-review: which apps a conversation built, so History can reopen an app with no local UI storage.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConversationApps, MAX_APPS, MAX_CHATS, MAX_RUNS } from '../src/apps/actions/conversation-apps.js';
import { assignmentsOf } from '../src/apps/assignments.js';
import type { AppAssignmentsResponse, ConversationAppsResponse } from '../src/core/types.js';
import { appsHarness } from './support/apps-harness.js';

describe('the association store', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'conv-apps-'));
  it('records per person and chat, merges a lineage, orders newest first, is durable and idempotent', () => {
    const dir = tmp();
    try {
      let t = 100;
      const a = new ConversationApps(join(dir, 'a.json'), () => (t += 10));
      a.record('priya', 'chat-1', 'weekly', 'run-1');
      a.record('priya', 'chat-1', 'weekly', 'run-1');
      a.record('priya', 'chat-2', 'weekly', 'run-2');
      a.record('priya', 'chat-2', 'other');
      a.record('sam', 'chat-1', 'sams');
      const rows = new ConversationApps(join(dir, 'a.json')).list('priya', new Set(['chat-1', 'chat-2']));
      expect(rows.map((r) => r.app)).toEqual(['other', 'weekly']);
      expect(rows.find((r) => r.app === 'weekly')!.runs.map((r) => r.runId)).toEqual(['run-2', 'run-1']);
      expect(new ConversationApps(join(dir, 'a.json')).list('priya', new Set(['chat-3']))).toEqual([]);
      expect(new ConversationApps(join(dir, 'a.json')).list('sam', new Set(['chat-1'])).map((r) => r.app)).toEqual(['sams']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is bounded: apps per chat, runs per app, chats per person (the oldest drop)', () => {
    const dir = tmp();
    try {
      const a = new ConversationApps(join(dir, 'a.json'));
      for (let i = 0; i < MAX_RUNS + 5; i++) a.record('p', 'c', 'app', `run-${i}`);
      expect(a.list('p', new Set(['c']))[0]!.runs).toHaveLength(MAX_RUNS);
      for (let i = 0; i < MAX_APPS + 5; i++) a.record('p', 'c2', `app-${i}`);
      expect(a.list('p', new Set(['c2']))).toHaveLength(MAX_APPS);
      for (let i = 0; i < MAX_CHATS + 5; i++) a.record('q', `chat-${i}`, 'x');
      expect(a.list('q', new Set(Array.from({ length: MAX_CHATS + 5 }, (_v, i) => `chat-${i}`)))).toHaveLength(1);
      expect(a.list('q', new Set(['chat-0']))).toEqual([]); // the oldest chat was dropped
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a failed write is undone in memory too: the record is not served from a file that never got it', () => {
    const dir = tmp();
    try {
      writeFileSync(join(dir, 'blocker'), 'a file where a directory is needed');
      const a = new ConversationApps(join(dir, 'blocker', 'a.json'));
      expect(() => a.record('priya', 'chat-1', 'weekly', 'run-1')).toThrow();
      expect(a.list('priya', new Set(['chat-1']))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a damaged file throws a cause naming the file, never a silent empty store', () => {
    const dir = tmp();
    try {
      const f = join(dir, 'a.json');
      writeFileSync(f, '{x');
      expect(() => new ConversationApps(f)).toThrow(/could not be read as a conversation-apps file/);
      writeFileSync(f, JSON.stringify({ version: 3, people: {} }));
      expect(() => new ConversationApps(f)).toThrow(/not a conversation-apps file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the routes (human only, per person, across a lineage)', () => {
  it('records by an explicit call and lists across the lineage; unknown app/turn refused; agent 403; another person sees none', async () => {
    const h = await appsHarness();
    try {
      await h.newApp('weekly');
      await h.newApp('second');
      const post = (chat: string, body: unknown, as: 'priya' | 'sam' | 'seat' = 'priya') => h.call('POST', `/conversations/${chat}/apps`, body, as);
      expect((await post('chat-1', { app: 'weekly' })).body).toMatchObject({ conversationId: 'chat-1', apps: [{ app: 'weekly' }] });
      expect((await post('chat-1', { app: 'second' })).status).toBe(200);
      // The conversation continues in a new chat (a model switch): the apps are found from either chat.
      expect((await h.call('POST', '/conversations/chat-2/lineage', { parent: 'chat-1' })).status).toBe(200);
      const fromChild = (await h.call('GET', '/conversations/chat-2/apps')).body as unknown as ConversationAppsResponse;
      expect(fromChild.conversationId).toBe('chat-1');
      expect(fromChild.apps.map((a) => a.app).sort()).toEqual(['second', 'weekly']);
      expect(((await h.call('GET', '/conversations/chat-1/apps')).body as unknown as ConversationAppsResponse).apps).toHaveLength(2);
      // Refusals.
      // One answer for an unknown app and an unknown turn: the reply never says which exists.
      const noApp = await post('chat-1', { app: 'nope' });
      const noRun = await post('chat-1', { app: 'weekly', run: 'apps-weekly-nonexistent' });
      expect([noApp.status, noRun.status]).toEqual([404, 404]);
      expect(noApp.body).toEqual(noRun.body);
      expect((await post('chat-1', { app: 'weekly', extra: 1 })).status).toBe(400);
      expect((await post('bad id', { app: 'weekly' })).status).toBe(400);
      expect((await post('chat-1', { app: 'weekly' }, 'seat')).status).toBe(403);
      expect((await h.call('GET', '/conversations/chat-1/apps', undefined, 'seat')).status).toBe(403);
      // Per person.
      expect(((await h.call('GET', '/conversations/chat-1/apps', undefined, 'sam')).body as unknown as ConversationAppsResponse).apps).toEqual([]);
    } finally {
      await h.close();
    }
  });
});

describe('the assignments rows carry the conversation their turn was started from (the live shape: builder and acceptor, run associated by #2319)', () => {
  const actor = { id: 'priya', kind: 'human' as const, trust: 'operator' as const };
  const receipts = [{ kind: 'accepted' as const, tree: 't4', version: 4, at: 4, actor, acceptance: { runId: 'apps-harbor-45ba', builder: 'claude', acceptedBy: 'priya' } }];

  it('pure: the run resolves through the association to the lineage root; a run with no association stays null; a model nobody recorded stays null/unknown', () => {
    const rows = assignmentsOf({ app: 'harbor', actor, stages: [], receipts, rootOf: (c) => (c === 'chat-2' ? 'chat-1' : c), chatOfRun: (r) => (r === 'apps-harbor-45ba' ? 'chat-2' : null) });
    expect(rows.map((r) => [r.role, r.seat, r.conversationId])).toEqual([['builder', 'claude', 'chat-1'], ['acceptor', null, 'chat-1']]);
    expect(rows[0]).toMatchObject({ model: null, modelSource: 'unknown' });
    expect(assignmentsOf({ app: 'harbor', actor, stages: [], receipts, rootOf: (c) => c, chatOfRun: () => null }).map((r) => r.conversationId)).toEqual([null, null]);
  });

  it('through the routes: the run is associated, then GET /apps/:app/assignments shows the lineage root on builder and acceptor', async () => {
    const h = await appsHarness();
    try {
      await h.newApp('harbor');
      // The app holds an accepted one-seat version and its turn on record (as the store writes them on landing).
      const stored = (h.store as unknown as { app: (s: string) => { turnLog?: unknown[]; receipts: Record<string, unknown[]> } }).app('harbor');
      stored.turnLog = [{ runId: 'apps-harbor-45ba', state: 'landed' }];
      stored.receipts['t4'] = receipts;
      expect((await h.call('POST', '/conversations/chat-2/lineage', { parent: 'chat-1' })).status).toBe(200);
      expect((await h.call('POST', '/conversations/chat-2/apps', { app: 'harbor', run: 'apps-harbor-45ba' })).status).toBe(200);
      const res = (await h.call('GET', '/apps/harbor/assignments')).body as unknown as AppAssignmentsResponse;
      const mine = res.assignments.filter((a) => a.runId === 'apps-harbor-45ba');
      expect(mine.map((a) => [a.role, a.conversationId])).toEqual([['builder', 'chat-1'], ['acceptor', 'chat-1']]);
      expect(mine[0]).toMatchObject({ seat: 'claude', model: null, modelSource: 'unknown' });
    } finally {
      await h.close();
    }
  });
});
