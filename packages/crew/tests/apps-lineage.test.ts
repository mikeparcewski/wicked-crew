// c-weekly-review W-PR8: conversation lineage and the assignments read model (JOURNEY.md section 17).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConversationLineage, MAX_DEPTH } from '../src/apps/actions/lineage.js';
import { assignmentsOf } from '../src/apps/assignments.js';
import { AppStageService, AppStageStore } from '../src/apps/actions/stages.js';
import type { AppAction, AppAssignmentsResponse, AppStageResponse, ConversationLineageResponse } from '../src/core/types.js';
import { startWeeklyTracker } from './fixtures/weekly-review/tracker.mjs';
import { appsHarness, type Harness, specWith } from './support/apps-harness.js';

const LOOP = { allow: ['127.0.0.0/8'] };
const action: AppAction = { id: 'create_followup', kind: 'api', source: 'harbor', call: { kind: 'tool', tool: 'createTask' }, args: { title: { kind: 'param', name: 'title' }, owner: { kind: 'viewer', claim: 'email' } }, params: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } };

describe('the lineage store', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'lineage-'));
  it('a chat that continues nothing is its own root; links make the oldest chat the root; the link is idempotent', () => {
    const dir = tmp();
    try {
      const l = new ConversationLineage(join(dir, 'l.json'));
      expect(l.rootOf('priya', 'chat-1')).toBe('chat-1');
      l.link('priya', 'chat-2', 'chat-1');
      l.link('priya', 'chat-3', 'chat-2');
      l.link('priya', 'chat-3', 'chat-2');
      expect(l.rootOf('priya', 'chat-3')).toBe('chat-1');
      expect(l.chain('priya', 'chat-3')).toEqual(['chat-1', 'chat-2', 'chat-3']);
      // Durable across a reopen.
      expect(new ConversationLineage(join(dir, 'l.json')).rootOf('priya', 'chat-3')).toBe('chat-1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a second parent, a cycle, itself, a bad id and a chain too deep; one person cannot move another person\'s scope', () => {
    const dir = tmp();
    try {
      const l = new ConversationLineage(join(dir, 'l.json'));
      l.link('priya', 'b', 'a');
      expect(() => l.link('priya', 'b', 'c')).toThrow(/one parent/);
      expect(() => l.link('priya', 'a', 'b')).toThrow(/loop/);
      expect(() => l.link('priya', 'a', 'a')).toThrow(/itself/);
      expect(() => l.link('priya', 'x y', 'a')).toThrow(/conversation id/);
      let prev = 'n0';
      for (let i = 1; i < MAX_DEPTH; i++) {
        l.link('priya', `n${i}`, prev);
        prev = `n${i}`;
      }
      expect(() => l.link('priya', 'one-too-many', prev)).toThrow(/at most/);
      // Sam's view of the same chat ids is untouched.
      expect(l.rootOf('sam', 'b')).toBe('b');
      expect(l.rootOf('priya', 'b')).toBe('a');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('joining two chains refuses a total over the depth cap (the parent chain plus everything already under the child), so a root is always a root', () => {
    const dir = tmp();
    try {
      const l = new ConversationLineage(join(dir, 'l.json'));
      // Chain A: a0 <- a1 <- ... (40 long). Chain B: b0 <- b1 <- ... (40 long).
      for (let i = 1; i < 40; i++) l.link('priya', `a${i}`, `a${i - 1}`);
      for (let i = 1; i < 40; i++) l.link('priya', `b${i}`, `b${i - 1}`);
      expect(l.height('priya', 'b0')).toBe(40);
      // b0 under a39 would make 80 chats deep: refused, and nothing changed.
      expect(() => l.link('priya', 'b0', 'a39')).toThrow(/at most/);
      expect(l.rootOf('priya', 'b39')).toBe('b0');
      // A join that fits is fine and the deepest chat resolves to the true root.
      l.link('priya', 'b0', 'a10');
      expect(l.rootOf('priya', 'b39')).toBe('a0');
      expect(l.chain('priya', 'b39').length).toBe(11 + 40);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a damaged lineage file throws a cause that names the file, never a silent empty lineage', () => {
    const dir = tmp();
    try {
      const f = join(dir, 'l.json');
      writeFileSync(f, '{nope');
      expect(() => new ConversationLineage(f)).toThrow(/could not be read as a conversation lineage.*lineage is off/);
      writeFileSync(f, JSON.stringify({ version: 9, links: {} }));
      expect(() => new ConversationLineage(f)).toThrow(/not a conversation lineage/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a model switch that opens a new chat keeps the staged write (A13: the key survives)', () => {
  let h: Harness;
  let fx: Awaited<ReturnType<typeof startWeeklyTracker>>;
  beforeAll(async () => {
    fx = await startWeeklyTracker();
    h = await appsHarness();
    await h.register({ name: 'harbor', kind: 'rest', url: `${fx.origin}/v1`, openapiUrl: `${fx.origin}/openapi.json`, address: LOOP });
    await h.newApp('review');
    expect((await h.land('review', specWith([], [action]))).status).toBe(200);
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    await fx?.close();
  });
  const stage = async (title: string, conversation: string, as: 'priya' | 'sam' = 'priya') => (await h.call('POST', '/apps/review/actions/create_followup/stage', { version: 2, params: { title }, conversation }, as)).body as unknown as AppStageResponse;

  it('without a link two chats are two scopes; linking the continuing chat makes the same write the same stage and key', async () => {
    const first = await stage('Switch me', 'chat-a');
    const apart = await stage('Switch me', 'chat-b');
    expect(apart.stage.id).not.toBe(first.stage.id);
    const link = await h.call('POST', '/conversations/chat-c/lineage', { parent: 'chat-a' });
    expect(link.status, JSON.stringify(link.body)).toBe(200);
    expect(link.body).toMatchObject({ conversationId: 'chat-a', chain: ['chat-a', 'chat-c'] });
    const again = await stage('Switch me', 'chat-c');
    expect(again.created).toBe(false);
    expect(again.stage.id).toBe(first.stage.id);
    expect(again.stage.key).toBe(first.stage.key);
    expect(again.stage).toMatchObject({ conversation: 'chat-a', conversationId: 'chat-a' });
    // A stage made before any link is untouched by it (nothing to migrate).
    expect(first.stage.key).toMatch(/^[0-9a-f]{32}$/);
    // Another person's same-named chat is not moved by priya's link.
    const sam = await stage('Switch me', 'chat-c', 'sam');
    expect(sam.stage.id).not.toBe(first.stage.id);
    expect(sam.stage.key).not.toBe(first.stage.key);
  });

  it('linking a chat that already staged writes under its own id is refused (it would split them), and nothing is linked', async () => {
    const own = await stage('Staged first', 'chat-own');
    const r = await h.call('POST', '/conversations/chat-own/lineage', { parent: 'chat-a' });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'lineage_scope_has_stages' });
    expect(((await h.call('GET', '/conversations/chat-own/lineage')).body as unknown as ConversationLineageResponse).conversationId).toBe('chat-own');
    // The stage and its key are unchanged and still answer from its own chat.
    expect((await stage('Staged first', 'chat-own')).stage.key).toBe(own.stage.key);
    // A chat that staged nothing links fine.
    expect((await h.call('POST', '/conversations/chat-fresh/lineage', { parent: 'chat-a' })).status).toBe(200);
  });

  it('lineage routes are human only and validate', async () => {
    expect((await h.call('POST', '/conversations/chat-d/lineage', { parent: 'chat-a' }, 'seat')).status).toBe(403);
    expect((await h.call('GET', '/conversations/chat-a/lineage', undefined, 'seat')).status).toBe(403);
    expect((await h.call('POST', '/conversations/chat-d/lineage', { parent: 'bad id' })).status).toBe(400);
    expect((await h.call('POST', '/conversations/chat-d/lineage', { parent: 'chat-d' })).status).toBe(409);
    expect(((await h.call('GET', '/conversations/chat-c/lineage')).body as unknown as ConversationLineageResponse).conversationId).toBe('chat-a');
  });

  it('the assignments read model: stage rows carry the lineage root and, where nothing reports a model, say so', async () => {
    const mine = await stage('Assigned', 'chat-a');
    await h.stages.locked((tx) => tx.update(tx.get(mine.stage.id)!, { review: { state: 'passed', digest: mine.stage.digest, seat: 'codex', model: 'gpt-5.6-sol', modelSource: 'provider_report', contextKind: 'fresh', standIn: false, runId: 'rv-1', evidenceClass: 'E3', at: 1 } }));
    const res = (await h.call('GET', '/apps/review/assignments')).body as unknown as AppAssignmentsResponse;
    const rows = res.assignments.filter((a) => a.stage?.id === mine.stage.id);
    expect(rows.map((r) => r.role)).toEqual(['writer', 'reviewer']);
    expect(rows[0]).toMatchObject({ role: 'writer', acceptedBy: 'priya', conversationId: 'chat-a', model: null, modelSource: 'unknown', evidenceClass: 'E4', stage: { key: mine.stage.key } });
    expect(rows[1]).toMatchObject({ role: 'reviewer', seat: 'codex', model: 'gpt-5.6-sol', modelSource: 'provider_report', evidenceClass: 'E3', conversationId: 'chat-a', runId: 'rv-1' });
    // Another person sees none of them; an agent seat is refused.
    expect(((await h.call('GET', '/apps/review/assignments', undefined, 'sam')).body as unknown as AppAssignmentsResponse).assignments.some((a) => a.stage?.id === mine.stage.id)).toBe(false);
    expect((await h.call('GET', '/apps/review/assignments', undefined, 'seat')).status).toBe(403);
  });
});

describe('assignmentsOf over receipts shaped as the store writes them (store.ts landTurnLocked: `reviewed` and `accepted`)', () => {
  const actor = { id: 'priya', kind: 'human' as const, trust: 'operator' as const };
  it('a reviewed version is a builder and an independent reviewer (E3); an accepted one is a builder and the person (E4); no model is invented', () => {
    const rows = assignmentsOf({
      app: 'review',
      actor,
      stages: [],
      rootOf: (c) => c,
      receipts: [
        { kind: 'you', tree: 't1', version: 2, at: 1, actor },
        { kind: 'reviewed', tree: 't3', version: 3, at: 3, actor, review: { runId: 'apps-review-aa', builder: 'claude', reviewer: 'codex' } },
        { kind: 'accepted', tree: 't4', version: 4, at: 4, actor, acceptance: { runId: 'apps-review-bb', builder: 'claude', acceptedBy: 'priya' } },
      ],
    });
    expect(rows.map((r) => [r.role, r.seat, r.evidenceClass, r.artifactRef.version])).toEqual([
      ['builder', 'claude', 'E0', 3],
      ['reviewer', 'codex', 'E3', 3],
      ['builder', 'claude', 'E0', 4],
      ['acceptor', null, 'E4', 4],
    ]);
    expect(rows.every((r) => r.model === null && r.modelSource === 'unknown')).toBe(true);
    expect(rows[3]).toMatchObject({ acceptedBy: 'priya', runId: 'apps-review-bb' });
  });
});

describe('a link landing while a stage waits for the lock', () => {
  it('is seen: the root is resolved inside the lock, so the write is the SAME stage under the root, never a second one under the old chat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lineage-race-'));
    try {
      const lineage = new ConversationLineage(join(dir, 'l.json'));
      const store = new AppStageStore(join(dir, 's.json'));
      const actor = { id: 'priya', kind: 'human' as const, trust: 'operator' as const };
      const basis = async () => ({ version: 2, tree: 'a'.repeat(40), actionHash: 'b'.repeat(64) });
      const svc = new AppStageService({ stages: store, lineage, basis, audit: { record: () => undefined } as never });
      const first = (await svc.stage('review', 'create_followup', { version: 2, params: { title: 'Raced' }, conversation: 'chat-a', actor })).stage;
      // Hold the store's lock; start staging the same write from chat-c; link chat-c under chat-a; release the lock.
      let release!: () => void;
      const held = store.locked(() => new Promise<void>((r) => { release = r; }));
      const racing = svc.stage('review', 'create_followup', { version: 2, params: { title: 'Raced' }, conversation: 'chat-c', actor });
      await new Promise((r) => setTimeout(r, 20));
      lineage.link('priya', 'chat-c', 'chat-a');
      release();
      await held;
      const out = await racing;
      expect(out.created).toBe(false);
      expect(out.stage.id).toBe(first.id);
      expect(out.stage.key).toBe(first.key);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
