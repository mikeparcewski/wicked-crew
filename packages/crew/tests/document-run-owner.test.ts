import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatHistoryStore } from '../src/api/chat-history.js';
import { proposalRunId } from '../src/api/chat-proposals.js';
import { frameHiddenFrom, plainChatRunHidden } from '../src/api/chat-run-privacy.js';
import { canRecordHeldLaunch, markDocumentRun, recoverDocumentRuns } from '../src/api/document-run-owner.js';
import { RunTimingIndex } from '../src/api/run-timing-index.js';
import type { SessionView } from '../src/core/types.js';
import { reconcileBoundAttempts } from '../src/interactive/proposal-create.js';
import { DocBindingStore } from '../src/interactive/doc-binding.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sample(refine = false, team = true) {
  const root = mkdtempSync(join(tmpdir(), 'bound-private-'));
  roots.push(root);
  const id = 'original';
  const actor = 'author';
  const pid = id + ':draft';
  const runId = proposalRunId(pid);
  const ref = '_unfiled/deck';
  const dir = join(root, 'history');
  const file = join(root, 'events.jsonl');
  const read = () => new ChatHistoryStore({ pathOf: () => file }, null, { dir });
  const chats = read();
  chats.opened(id, { cli: 'claude', actorId: team ? actor : null });
  const instance = chats.stateOf(id)!.instance;
  const accepting = { kind: 'proposal_accepting', pid, actor, identity: { runId, artifactRef: ref },
    resolution: { pid, chatId: id, kind: refine ? 'refine' : 'create' } };
  writeFileSync(file, JSON.stringify(accepting) + '\n');
  const binding = { ref, mount: '_unfiled', doc: 'deck', owner: refine ? 'first-creator' : actor,
    chatId: refine ? 'source-chat' : id, chatInstance: refine ? 'source-instance' : instance,
    projectId: null, scopeProject: null, proposalId: pid, repos: [], graphDb: null, cutoffTurnId: null };
  const docs = new DocBindingStore(join(root, 'bindings'));
  const attempt = { pid, runId, base: 0, ...(refine ? { op: 'refine' as const, chatId: id, chatInstance: instance } : {}) };
  docs.begin(binding, attempt);
  const request = { runId, proposalId: pid, actor, artifactRef: ref, chatId: id };
  const idx = new RunTimingIndex();
  const launch = { runId, ts: Date.now(), actor: { id: 'daemon', kind: 'system', trust: 'admin' } as const,
    detail: { chatId: id, actor, proposalId: pid, artifactRef: ref } };
  const mark = join(dir, 'private-runs', runId + '.json');
  const deps = (history = chats) => ({ authMode: () => 'required' as const, chatHistory: () => history, runTimingIndex: idx });
  return { docs, idx, launch, binding, attempt, read, chats, accepting, file, mark, request, runId, actor, ref, id, instance, deps };
}

describe('the chat accepting a document attempt owns its run', () => {
  for (const refine of [false, true]) {
    it('marks a ' + (refine ? 'refine' : 'draft') + ' before launch, follows its archived instance and never the recycled id', () => {
      const f = sample(refine);
      markDocumentRun(f.chats, f.docs, f.request, f.idx);
      const frame = { type: 'sessionStarted', session: f.runId };
      expect(frameHiddenFrom(f.deps(), frame, f.actor)).toBe(false);
      for (const other of ['observer', 'admin', 'operator', 'first-creator']) {
        expect(frameHiddenFrom(f.deps(), frame, other)).toBe(true);
      }
      const before = readFileSync(f.mark);
      markDocumentRun(f.chats, f.docs, f.request, f.idx);
      expect(readFileSync(f.mark)).toEqual(before);
      f.chats.opened(f.id, { cli: 'codex', actorId: 'other' });
      const after = f.deps(f.read());
      expect(plainChatRunHidden(after, f.runId, f.actor)).toBe(false);
      expect(plainChatRunHidden(after, f.runId, 'other')).toBe(true);
    });
  }

  it.each([false, true])('the pre-launch owner mark survives two boots without a launch audit (refine=%s)', (refine) => {
    const f = sample(refine);
    // Same order as the server and the two subscribers. The crash is before recording run.launched.
    markDocumentRun(f.chats, f.docs, f.request, f.idx);
    f.docs.markLaunching(f.ref, f.runId);
    const before = readFileSync(f.mark);
    for (const launched of [false, true]) {
      if (launched) f.docs.markLaunched(f.ref, f.runId);
      const history = f.read();
      const bindings = new DocBindingStore(join(f.chats.dir, '..', 'bindings'));
      const index = new RunTimingIndex();
      expect(recoverDocumentRuns(history, index, bindings)).toEqual({ repaired: 0, unresolved: 0 });
      history.recoverPrivateRuns(index);
      const deps = { ...f.deps(history), runTimingIndex: index };
      expect(index.hasLaunchRecord(f.runId)).toBe(false);
      const hit = bindings.attemptOf(f.runId)!;
      const may = (who: string) => canRecordHeldLaunch(history, index, bindings, true, hit.binding, hit.attempt, who);
      expect(may(f.actor)).toBe(launched);
      expect(may('other')).toBe(false);
      expect(plainChatRunHidden(deps, f.runId, f.actor)).toBe(false);
      expect(frameHiddenFrom(deps, { type: 'awaitingHuman', session: f.runId }, f.actor)).toBe(false);
      for (const who of ['observer', 'admin', 'first-creator']) expect(plainChatRunHidden(deps, f.runId, who)).toBe(true);
      expect(readFileSync(f.mark)).toEqual(before);
    }
  });

  it.each(['team', 'local', 'legacy', 'absent', 'torn', 'other-chat', 'other-instance', 'other-actor', 'ambiguous',
    'refine', 'refine-local', 'refine-conflict', 'refine-launching'] as const)('a held %s Go requires independent ownership even when decided', async (mode) => {
    const refine = mode.startsWith('refine');
    const team = !mode.endsWith('local');
    const f = sample(refine, team);
    const pid = f.attempt.pid;
    const rows = [
      { at: 1, kind: 'proposal', turnId: 't', proposal: f.accepting.resolution },
      { at: 2, ...f.accepting },
      ...(!refine ? [{ at: 3, kind: 'proposal_decided', pid, actor: f.actor, decision: 'go',
        result: { ...f.accepting.identity, stub: false, adopted: false } }] : []),
    ];
    const transcript = rows.map(r => JSON.stringify(r) + '\n').join('');
    writeFileSync(f.file, transcript);
    if (team && mode !== 'legacy' && mode !== 'absent') {
      markDocumentRun(f.chats, f.docs, f.request, f.idx);
      if (mode === 'other-chat' || mode === 'refine-conflict') {
        f.chats.opened('foreign', { cli: 'claude', actorId: 'other' });
        f.chats.markPrivateRun(f.runId, 'foreign');
      }
      if (mode === 'other-instance') writeFileSync(f.mark, JSON.stringify({ sessionId: f.runId, chatId: f.id, instance: 'different' }));
      if (mode === 'torn') writeFileSync(f.mark, '{');
    }
    f.docs.markLaunching(f.ref, f.runId);
    if (mode !== 'refine-launching') f.docs.markLaunched(f.ref, f.runId);
    if (mode === 'ambiguous') f.docs.begin({ ...f.binding, ref: '_unfiled/second', doc: 'second' }, f.attempt);
    if (mode === 'legacy' || mode === 'local') f.idx.applyLaunchEntry(f.launch);
    if (mode === 'other-actor') f.idx.applyLaunchEntry({ ...f.launch, detail: { ...f.launch.detail, actor: 'other' } });
    const history = f.read();
    const bindings = new DocBindingStore(join(f.chats.dir, '..', 'bindings'));
    if (team) {
      recoverDocumentRuns(history, f.idx, bindings);
      history.recoverPrivateRuns(f.idx);
    }
    const events: string[] = [];
    const held = { session: { id: f.runId, status: 'awaiting_human', workflow_id: refine ? 'interactive-chat' : 'interactive-draft' },
      units: [] } as unknown as SessionView;
    await reconcileBoundAttempts({
      bindings, sessions: async () => [held], waitMs: 0, docVersions: () => null,
      records: id => history.messages(id) ?? [], chatIdOf: (id, instance) => history.idOfInstance(id, instance),
      canRecordHeld: (b, a, who) => canRecordHeldLaunch(history, f.idx, bindings, team, b, a, who),
      watchHeld: async (_, resolution) => { if (resolution) events.push('watch'); return !!resolution; },
      ensureLaunchRecord: () => { if (!f.idx.hasLaunchRecord(f.runId)) events.push('record'); },
      settleAccepting: async () => { events.push('adopt requested'); return false; },
      cancelRun: async () => { events.push('cancel'); },
      hasLandingFailed: () => false, linkDocument: () => {}, onOutcome: () => events.push('publish'), log: () => {},
    });
    expect(events).toEqual(mode === 'team' ? ['record', 'watch'] : mode === 'local' || mode === 'legacy' ? ['watch']
      : mode === 'refine' || mode === 'refine-local' ? ['record', 'adopt requested'] : []);
    expect(bindings.live(f.runId)).toBe(true);
    expect(readFileSync(f.file, 'utf8')).toBe(transcript);
  });

  it('recovers a refinement using the accepting chat even after archive and id reuse', () => {
    const f = sample(true);
    f.docs.markLaunched(f.ref, f.runId);
    f.idx.applyLaunchEntry(f.launch);
    f.chats.opened(f.id, { cli: 'codex', actorId: 'other' });
    const after = f.read();
    recoverDocumentRuns(after, f.idx, f.docs);
    after.recoverPrivateRuns(f.idx);
    expect(plainChatRunHidden(f.deps(after), f.runId, f.actor)).toBe(false);
    for (const other of ['other', 'first-creator', 'observer', 'admin']) {
      expect(plainChatRunHidden(f.deps(after), f.runId, other)).toBe(true);
    }
  });

  it('rejects an unowned launch or a conflict with an existing mark before starting', () => {
    const f = sample();
    for (const edit of [{ actor: 'other' }, { proposalId: 'other' }, { chatId: 'other' }, { artifactRef: '_unfiled/other' }]) {
      expect(() => markDocumentRun(f.chats, f.docs, { ...f.request, ...edit }, f.idx)).toThrow();
    }
    expect(f.chats.privateRunMark(f.runId)).toBe('none');
    f.chats.markPrivateRun(f.runId, '');
    expect(() => markDocumentRun(f.chats, f.docs, f.request, f.idx)).toThrow();
  });

  it.each(['legacy', 'unresolved'])('repairs an exact %s mark during re-Go only with independent launch and instance proof', kind => {
    const f = sample();
    f.docs.markLaunched(f.ref, f.runId);
    f.idx.applyLaunchEntry(f.launch);
    if (kind === 'legacy') f.chats.markPrivateRun(f.runId, '');
    else f.chats.recoverPrivateRuns(f.idx);
    expect(f.chats.hasEmptyRecoveryMark(f.runId)).toBe(true);
    const empty = readFileSync(f.mark);
    f.idx.applyLaunchEntry({ ...f.launch, detail: { ...f.launch.detail, actor: 'another' } });
    expect(() => markDocumentRun(f.chats, f.docs, f.request, f.idx)).toThrow();
    expect(readFileSync(f.mark)).toEqual(empty);
    f.idx.applyLaunchEntry(f.launch);
    markDocumentRun(f.chats, f.docs, f.request, f.idx);
    expect(f.read().privateRunMark(f.runId)).toEqual({ chatId: f.id, instance: f.instance });
    expect(recoverDocumentRuns(f.read(), f.idx, f.docs)).toEqual({ repaired: 0, unresolved: 0 });
  });

  it.each(['no-audit', 'deleted-chat', 'wrong-display', 'shared-id'])('withholds a historical draft with no mark on %s', mode => {
    const f = sample();
    f.docs.markLaunched(f.ref, f.runId);
    if (mode === 'deleted-chat') rmSync(join(f.chats.dir, f.id + '.json'));
    if (mode === 'wrong-display') f.launch.detail.actor = 'different';
    if (mode === 'shared-id') f.docs.begin({ ...f.binding, ref: '_unfiled/conflict', doc: 'conflict' }, f.attempt);
    if (mode !== 'no-audit') f.idx.applyLaunchEntry(f.launch);
    const after = f.read();
    const hit = f.docs.attemptOf(f.runId)!;
    expect(canRecordHeldLaunch(after, f.idx, f.docs, true, hit.binding, hit.attempt, f.actor)).toBe(false);
    expect(recoverDocumentRuns(after, f.idx, f.docs)).toEqual({ repaired: 0, unresolved: 1 });
    after.recoverPrivateRuns(f.idx);
    expect(after.privateRunMark(f.runId)).toEqual({ chatId: '' });
    for (const who of [f.actor, 'observer', 'admin']) expect(plainChatRunHidden(f.deps(after), f.runId, who)).toBe(true);
    expect(() => markDocumentRun(after, f.docs, f.request, f.idx)).toThrow();
  });

  it('does not infer ownership from a deleted binding or a bare launch reference', () => {
    const f = sample();
    f.idx.applyLaunchEntry(f.launch);
    const empty = new DocBindingStore(join(f.chats.dir, 'absent'));
    const after = f.read();
    recoverDocumentRuns(after, f.idx, empty);
    after.recoverPrivateRuns(f.idx);
    expect(after.hasEmptyRecoveryMark(f.runId)).toBe(true);
    expect(() => markDocumentRun(after, empty, f.request, f.idx)).toThrow();
    for (const who of [f.actor, 'observer', 'admin']) expect(plainChatRunHidden(f.deps(after), f.runId, who)).toBe(true);
  });

  it('holds a crash in the launch window until the engine confirms no session exists', () => {
    const f = sample();
    f.docs.markLaunching(f.ref, f.runId);
    const after = f.read();
    recoverDocumentRuns(after, f.idx, f.docs);
    expect(plainChatRunHidden(f.deps(after), f.runId, f.actor)).toBe(true);
    expect(() => markDocumentRun(after, f.docs, f.request, f.idx)).toThrow();
    f.docs.clearLaunching(f.ref, f.runId);
    markDocumentRun(after, f.docs, f.request, f.idx);
    expect(f.read().privateRunMark(f.runId)).toEqual({ chatId: f.id, instance: f.instance });
  });

  it.each(['quote', 'actor', 'wrong-artifact', 'wrong-launch', 'display', 'refusal', 'detached', 'duplicate', 'torn', 'foreign', 'extra', 'instance', 'ask', 'shared'])(
    'keeps an unresolved mark closed on %s', mode => {
      const f = sample();
      f.docs.markLaunched(f.ref, f.runId);
      if (mode === 'quote') writeFileSync(f.file, JSON.stringify({ kind: 'user', text: f.runId }));
      if (mode === 'actor') writeFileSync(f.file, JSON.stringify({ ...f.accepting, actor: 'other' }));
      if (mode === 'wrong-artifact') writeFileSync(f.file, JSON.stringify({ ...f.accepting, identity: { runId: f.runId, artifactRef: '_unfiled/other' } }));
      if (mode === 'display') f.launch.detail.actor = 'different';
      if (mode === 'wrong-launch') f.launch.detail.proposalId = 'different';
      if (mode === 'refusal') writeFileSync(f.file, JSON.stringify(f.accepting) + '\n' +
        JSON.stringify({ kind: 'proposal_decided', actor: f.actor, pid: f.attempt.pid, decision: 'not_now', result: null }));
      if (mode === 'duplicate') f.docs.begin({ ...f.binding, ref: '_unfiled/other', doc: 'other' }, f.attempt);
      if (mode === 'detached') rmSync(join(f.chats.dir, f.id + '.json'));
      f.idx.applyLaunchEntry({ ...f.launch, detail: { ...f.launch.detail,
        ...(mode === 'ask' ? { askPath: true } : {}), ...(mode === 'shared' ? { fromProposal: f.attempt.pid } : {}) } });
      f.chats.markPrivateRun(f.runId, '');
      if (mode === 'torn') writeFileSync(f.mark, '{"chatId":');
      if (mode === 'foreign') writeFileSync(f.mark, JSON.stringify({ sessionId: 'other', chatId: '', at: Date.now() }));
      if (mode === 'extra') writeFileSync(f.mark, JSON.stringify({ sessionId: f.runId, chatId: '', at: Date.now(), x: 0 }));
      if (mode === 'instance') writeFileSync(f.mark, JSON.stringify({ sessionId: f.runId, chatId: f.id, instance: 'different', at: Date.now() }));
      const before = readFileSync(f.mark);
      const after = f.read();
      recoverDocumentRuns(after, f.idx, f.docs);
      after.recoverPrivateRuns(f.idx);
      expect(readFileSync(f.mark)).toEqual(before);
      for (const who of [f.actor, 'observer', 'other', 'admin']) expect(plainChatRunHidden(f.deps(after), f.runId, who)).toBe(true);
    },
  );
});
