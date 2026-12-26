/** The accepted card's displayed checks must agree with its engine run, all the way through Go. */
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as bus from 'wicked-bus';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { ArtifactProposal, ChatTranscriptRecord, CoreEvent, LaunchRunInput, Preset, SessionView } from '../src/core/types.js';
import { draftPresetFor, derivedGate, resolveOption, servedState } from '../src/workflow-catalog/build-v2.js';
import { CreateLauncher, reconcileBoundAttempts } from '../src/interactive/proposal-create.js';
import { DocBindingStore } from '../src/interactive/doc-binding.js';
import { DRAFT_COMPLETED, VERSION_CREATED, startInteractiveDraftSubscriber, type InteractiveDraftSubscription } from '../src/interactive/draft-events.js';
import { removeScratch } from './setup/scratch.js';

const empty = servedState({ defs: [], presets: [], entries: [] });
describe('CS5 shared draft selection and gates', () => {
  const options = ['rfp', 'rfi', 'questionnaire', 'condense', 're-audience', 'generalize', 'convert', 'refresh', 'future', null, undefined];
  it.each([
    ['respond', 'interactive-draft-sourced'], ['rework', 'interactive-draft-sourced'],
    ['communicate', 'interactive-draft'], ['document', 'interactive-draft'],
    ['other', 'interactive-draft'], [null, 'interactive-draft'], [undefined, 'interactive-draft'],
  ] as const)('draftPresetFor(%s) covers every option (%s)', (card, expected) => {
    for (const option of options) {
      expect(draftPresetFor(card, option)).toBe(expected);
    }
  });
  it.each([
    ['respond', null, ['fidelity-to-source', 'draft-floor']],
    ['rework', null, ['fidelity-to-source', 'draft-floor']],
    ['communicate', 'narrative', ['draft-floor']], ['document', null, ['draft-floor']],
  ] as const)('%s document launch displays exactly its draft checks', (card, option, expected) => {
    expect(derivedGate({ kind: 'document', style: 'doc' }, [], false, [], false, 'document', card, option)).toEqual(expected);
    // Cover the caller too: dropping card/option here would hide the sourced check.
    expect(resolveOption(card, option, empty)!.resolved.gate).toEqual(expected);
  });
  it('preserves non-document gate derivation even with a sourced card', () => {
    expect(derivedGate({ kind: 'run', workflow: 'x' }, [], false, [], false, 'report', 'respond', 'rfp')).toEqual([]);
    expect(derivedGate({ kind: 'compose' }, [], false, [], false, 'proposals', 'rework', 'convert')).toEqual(['traces-to-requirements']);
  });
});

const scratch: string[] = [];
const subscriptions: InteractiveDraftSubscription[] = [];
afterEach(async () => {
  for (const sub of subscriptions.splice(0)) await sub.stop();
  for (const dir of scratch.splice(0)) removeScratch(dir);
});
async function waitFor(check: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: 8000, interval: 25 });
}

/** Existing draft-events harness: real temporary bus and subscriber, fake engine, real Go dispatcher. */
/** The built-in sourced draft's promise (core: `interactive-draft` plus a trailing fidelity-to-source `check`). */
const SOURCED_STEPS = [{ catalog: 'produce', id: 'draft' }, { catalog: 'critique', id: 'check', rubric: 'fidelity-to-source' }];
const SOURCED_BUILTIN = { name: 'interactive-draft-sourced', created_by: 'builtin', scope: 'global', steps: SOURCED_STEPS };

async function world(presets: 'sourced' | 'missing' | 'unreadable' | 'saved-only' = 'sourced', grounded: boolean | 'partial' = false, attached = false) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-cs5-'));
  scratch.push(dir);
  const repo = { id: 'r1', name: 'Synthetic', rootPath: join(dir, 'fixture') };
  const repos = grounded ? [repo] : [];
  if (grounded) {
    mkdirSync(join(repo.rootPath, 'lib'), { recursive: true });
    writeFileSync(join(repo.rootPath, 'README'), 'original evidence');
    writeFileSync(join(repo.rootPath, 'lib', 'one.ts'), 'export const one = 1;');
    if (grounded === 'partial') repos.push({ id: 'r2', name: 'Absent', rootPath: join(dir, 'gone') });
  }
  const state = { status: 'awaiting_human' };
  const docs = join(dir, 'docs');
  mkdirSync(docs);
  const dbPath = join(dir, 'bus.db');
  const db = bus.openDb({ db_path: dbPath }) as unknown as {
    prepare(sql: string): { all(): Array<{ event_type: string; payload: string }> };
  };
  const bindings = new DocBindingStore(join(dir, 'bindings'));
  const listeners = new Set<(event: CoreEvent) => void>();
  const launches: LaunchRunInput[] = [];
  const listPresets = vi.fn(async () => {
    if (presets === 'unreadable') throw new Error('old engine');
    // An Unfiled draft reads the global listing: a saved global row under the built-in's name (kept from before it was a
    // built-in) replaces it there, so there is no built-in to compare it to (crew#1445).
    if (presets === 'saved-only') return [{ ...SOURCED_BUILTIN, created_by: 'me' }] as unknown as Preset[];
    return (presets === 'sourced' ? [SOURCED_BUILTIN] : [{ name: 'interactive-draft', created_by: 'builtin', steps: [] }]) as unknown as Preset[];
  });
  const adapter = {
    listPresets, listRepos: async () => repos.map((r) => ({ id: r.id, root_path: r.rootPath })), catalog: async () => [],
    runView: async (id: string) => {
      if (state.status === 'offline') throw new Error('engine unavailable');
      return { session: { id, status: state.status }, units: [] };
    },
    launchRun: async (input: LaunchRunInput) => { launches.push(input); return input.sessionId; },
    onEvent: (listener: (event: CoreEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  } as unknown as CoreAdapter;
  const sub = await startInteractiveDraftSubscriber(adapter, {
    dbPath, ledgerPath: join(dir, 'ledger.json'), draftDir: join(dir, 'drafts'),
    pollIntervalMs: 25, heartbeatMs: 60_000, bindings, chatIdOf: (id) => id,
    draftFloorIo: { gardenRoot: () => null }, log: () => {},
  });
  expect(sub).not.toBeNull();
  subscriptions.push(sub!);
  const transcript: ChatTranscriptRecord[] = [];
  const report = join(dir, 'report.txt');
  if (attached) {
    writeFileSync(report, 'measured: 3476 of 4333');
    transcript.push({ at: 0, turnId: 't1', kind: 'user', text: 'Use the attached report.', owner: true, seats: ['claude'],
      attachments: [{ id: 'rep1', chatId: 'c1', name: 'report.txt', mediaType: 'text/plain', kind: 'text', bytes: 22, sha256: 'x', createdAt: '' }] });
  }
  const launcher = new CreateLauncher({
    bindings, runExists: async () => false, docsRoot: async () => docs,
    createDoc: async (_projectId, body) => {
      const root = join(docs, String(body['name']));
      mkdirSync(root);
      writeFileSync(join(root, 'versions.json'), JSON.stringify({ head: 0, kind: 'doc', versions: [{ version: 0 }] }));
      return { status: 200, body: {} };
    },
    launchBound: (spec) => sub!.launchBound(spec),
    records: () => transcript, instanceOf: () => 'i1', chatIdOf: (id) => id,
    repos: async () => repos, graphFor: async () => null,
    clisJsonFor: () => '[{"key":"claude"},{"key":"codex"}]', styleOf: () => 'doc',
    packetDeps: { runs: async () => [], brief: async () => { throw new Error('no run source'); }, docsRoot: async () => null,
      attachment: (chat, id) => attached && chat === 'c1' && id === 'rep1' ? { name: 'report.txt', path: report } : null },
  });
  const go = async (card: string | undefined, option: string | null = null, chat = false, projectId: string | null = null) => {
    const resolution: ArtifactProposal = {
      pid: 'c1:p:a11b22c33d44e55ff660', chatId: 'c1', turnId: null, kind: 'create', seat: 'claude', words: 'Show three key facts about the synthetic product.',
      what: { entry: 'document-static', title: 'Response', label: 'Document', outcome: null },
      brief: 'A response from supplied material', reason: null, sources: chat ? [{ token: 'chat', label: 'this chat', status: 'ok' }] : [], repos: repos.map((r) => r.name), repoRefs: repos.map((r) => r.id),
      helpers: { seats: ['claude', 'codex'], label: 'Writer and checker' }, time: null, stops: null,
      filedIn: { projectId, label: 'This chat' }, blocked: null,
      ...(card !== undefined ? { shape: { card, option, depth: null, by: 'person' as const, source: 'pick' as const } } : {}),
    };
    transcript.push({ at: 1, kind: 'proposal', turnId: 'person:a11b22c33d44e55ff660', proposal: resolution });
    await launcher.launch({ kind: 'create', pid: resolution.pid, chatId: 'c1', actor: { id: 'person', kind: 'human', trust: 'operator' },
      identity: { artifactRef: `${projectId ?? '_unfiled'}/response`, runId: 'run-response' }, resolution });
    return resolution;
  };
  const events = () => db.prepare('SELECT event_type, payload FROM events ORDER BY event_id').all()
    .map((e) => ({ type: e.event_type, payload: JSON.parse(e.payload) as Record<string, unknown> }));
  return { dir, repo, state, dbPath, adapter, sub: sub!, launches, listPresets, go, bindings, events,
    fire: (event: CoreEvent) => { for (const listener of listeners) listener(event); },
    outPath: join(dir, 'drafts', '_unfiled__response', 'attempt-run-response', 'response-v1.html') };
}

describe('CS5 proposal Go through the draft seam', () => {
  it.each([
    ['respond', 'rfp', 'interactive-draft-sourced'], ['rework', 'convert', 'interactive-draft-sourced'],
    ['document', null, 'interactive-draft'], ['communicate', 'narrative', 'interactive-draft'], [undefined, null, 'interactive-draft'],
  ] as const)('%s Go (%s) launches %s', async (card, option, expected) => {
    const w = await world();
    await w.go(card, option);
    expect(w.launches).toHaveLength(1);
    expect(w.launches[0]).toMatchObject({ workflow: expected, sessionId: 'run-response' });
    expect(w.launches[0]!.problem).toContain('A response from supplied material');
    expect(w.launches[0]!.projectId).toBeUndefined();
    expect(w.listPresets).toHaveBeenCalledTimes(expected === 'interactive-draft-sourced' ? 1 : 0);
  });
  it.each(['missing', 'unreadable', 'saved-only'] as const)('refuses a sourced Go when the preset is %s', async (presets) => {
    const w = await world(presets);
    await expect(w.go('respond', 'rfp')).rejects.toThrow("this engine has no sourced draft yet; update wicked-crew's engine");
    expect(w.launches).toEqual([]);
    expect(w.sub.ledger.size()).toBe(0);
    expect(w.bindings.get('_unfiled/response')?.attempts[0]?.launchingAt).toBeUndefined();
    expect(w.sub.inFlightDocs()).toEqual([]);
    expect(existsSync(join(w.dir, 'drafts'))).toBe(false);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
  });
  it('a held or rejected source check and sessionFailed never announce a landing, even with a written draft', async () => {
    const w = await world();
    await w.go('respond', 'rfp');
    expect(w.launches[0]!.workflow).toBe('interactive-draft-sourced');
    writeFileSync(w.outPath, '<html><body><h1>Response</h1><p>Supported response.</p></body></html>');
    w.fire({ type: 'unitPlanned', session: 'run-response', ord: 2, description: 'check — fidelity-to-source', role: 'evaluator', executorType: 'agent' } as unknown as CoreEvent);
    w.fire({ type: 'awaitingHuman', session: 'run-response', ord: 2, prompt: 'Source check failed', gateKind: 'human_confirm' } as unknown as CoreEvent);
    await waitFor(() => w.events().some((e) => String(e.payload['message']).includes('Source check failed')));
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
    w.fire({ type: 'gateDecided', session: 'run-response', ord: 2, allow: false });
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
    w.fire({ type: 'sessionFailed', session: 'run-response', ord: 2 });
    // Wait for terminal bus output so an erroneous asynchronous finalize cannot evade this assertion.
    await waitFor(() => w.events().some((e) => e.type === DRAFT_COMPLETED || String(e.payload['message']).includes('failed (run run-response)')));
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
    expect(w.bindings.get('_unfiled/response')?.attempts[0]).toMatchObject({ outcome: { kind: 'failed' } });
    expect(w.bindings.get('_unfiled/response')?.attempts[0]?.emittedAt).toBeUndefined();
  });
  it('a completed sourced run can announce its draft', async () => {
    const w = await world();
    await w.go('respond', 'rfp');
    writeFileSync(w.outPath, '<html><body><h1>Response</h1><p>Supported response.</p></body></html>');
    w.fire({ type: 'sessionCompleted', session: 'run-response' });
    await waitFor(() => w.events().some((e) => e.type === DRAFT_COMPLETED));
    expect(w.events().find((e) => e.type === DRAFT_COMPLETED)!.payload).toMatchObject({ run_id: 'run-response', expect_head: 0 });
  });
});


describe('a human-held sourced create across a restart', () => {
  async function restart(problem?: 'packet' | 'proposal' | 'run' | 'project' | 'repo' | 'workflow' | 'chat' | 'scope' | 'source' | 'link' | 'ledger' | 'stub' | 'manifest' | 'wrong-who' | 'wrong-doc' | 'missing-source' | 'extra' | 'attemptlink' | 'old-budget' | 'chat-deleted' | 'owner-denied', projectId: string | null = null, duringRead = false,
    repoCase?: 'held' | 'tamper' | 'legacy' | 'partial' | 'missing' | 'symlink' | 'hardlink' | 'extra' | 'scope' | 'replaced-parent', attached = false) {
    const w = await world('sourced', repoCase === 'partial' ? 'partial' : repoCase !== undefined, attached);
    const resolution = await w.go('respond', 'rfp', true, projectId);
    expect(w.launches[0]!.problem).toContain('records/person-request-');
    if (attached) {
      expect(w.launches[0]!.problem).toContain('records/attachment-rep1-report.txt');
      renameSync(join(w.dir, 'report.txt'), join(w.dir, 'removed-report.txt'));
    }
    const mount = projectId ?? '_unfiled';
    const outPath = join(w.dir, 'drafts', `${mount}__response`, 'attempt-run-response', 'response-v1.html');
    const runId = 'run-response';
    const artifactRef = `${mount}/response`;
    const row = { turnId: 'person:a11b22c33d44e55ff660', pid: resolution.pid, actor: 'person' };
    const identity = { runId, artifactRef };
    const records: ChatTranscriptRecord[] = [
      { at: 1, kind: 'proposal', turnId: 'person:a11b22c33d44e55ff660', proposal: resolution },
      { at: 2, kind: 'proposal_accepting', ...row, edits: {}, resolution, identity },
      { at: 3, kind: 'proposal_decided', ...row, decision: 'go', result: { ...identity, adopted: false, stub: problem === 'stub' } },
    ];
    writeFileSync(outPath, '<html><body><h1>Response</h1><p>Supported response.</p></body></html>');
    await w.sub.stop();
    subscriptions.splice(subscriptions.indexOf(w.sub), 1);
    const snapshots = join(w.dir, 'drafts', `${mount}__response`, 'repos');
    const snapshot = join(snapshots, 'r1', 'README');
    if (repoCase) {
      expect(w.launches[0]?.extraWriteRoots).toEqual([join(snapshots, '..')]);
      expect(w.launches[0]?.problem).toContain(join(snapshots, 'r1'));
      expect(w.launches[0]?.problem).not.toContain(w.repo.rootPath);
      expect(w.launches[0]?.repoRef).toBeUndefined();
      const record = join(w.dir, 'bindings', `${mount}__response.json`);
      const data = readFileSync(record, 'utf8');
      expect(data).not.toContain('original evidence');
      if (repoCase === 'partial') {
        expect(existsSync(snapshots)).toBe(false);
      } else {
        expect(readFileSync(snapshot, 'utf8')).toBe('original evidence');
        if (repoCase === 'legacy') {
          const old = JSON.parse(data);
          delete old.attempts[0].snapshotHash;
          writeFileSync(record, JSON.stringify(old));
        }
        if (repoCase === 'tamper') writeFileSync(snapshot, 'modified evidence');
        if (repoCase === 'missing') renameSync(join(snapshots, 'r1', 'lib'), join(w.dir, 'missing'));
        if (repoCase === 'extra') writeFileSync(join(snapshots, 'r1', 'new'), 'unsafe');
        if (repoCase === 'scope') resolution.repoRefs = ['r2'];
        if (repoCase === 'symlink' || repoCase === 'hardlink') {
          renameSync(snapshot, join(w.dir, 'outside'));
          if (repoCase === 'symlink') symlinkSync(join(w.dir, 'outside'), snapshot);
          else linkSync(join(w.dir, 'outside'), snapshot);
        }
        if (repoCase === 'replaced-parent') {
          renameSync(snapshots, join(w.dir, 'outside'));
          symlinkSync(join(w.dir, 'outside'), snapshots);
        }
      }
      // Activity in the source checkout does not authorize a refresh of the evidence.
      writeFileSync(join(w.repo.rootPath, 'README'), 'later version');
    }
    const before = new DocBindingStore(join(w.dir, 'bindings')).all();
    const actions: string[] = [];
    const outcomes: string[] = [];
    const onBoundOutcome = (_ref: string, _runId: string, o: { kind: 'landed' } | { kind: 'failed'; reason: string }) =>
      outcomes.push(o.kind === 'failed' ? o.reason : 'landed');
    if (problem === 'ledger') writeFileSync(join(w.dir, 'ledger.json'), '{}');
    const subscribe = async () => {
      const bindings = new DocBindingStore(join(w.dir, 'bindings'));
      const sub = await startInteractiveDraftSubscriber(w.adapter, {
        dbPath: w.dbPath, ledgerPath: join(w.dir, 'ledger.json'), draftDir: join(w.dir, 'drafts'),
        pollIntervalMs: 25, heartbeatMs: 60_000, bindings, chatIdOf: (id) => id, onBoundOutcome,
        draftFloorIo: { gardenRoot: () => null }, log: () => {},
      });
      subscriptions.push(sub!);
      return { bindings, sub: sub! };
    };
    const launch = w.launches[0]!;
    const session = { id: runId, status: 'awaiting_human', workflow_id: problem === 'workflow' ? 'other' : launch.workflow,
      problem: problem === 'run' ? 'foreign' : launch.problem, ...(problem === 'project' ? { project_id: 'other' } : {}),
      chat_id: problem === 'chat' ? 'other' : 'c1', repo_ref: problem === 'repo' ? 'repo' : null, unit_ix: 4 };
    const view = { session, units: [{ id: 'run-response:check', ord: 4, role: 'evaluator', status: 'rejected' }] } as unknown as SessionView;
    const tamper = () => writeFileSync(join(outPath, '..', 'sources', 'brief-run-response.md'), 'different request');
    if (problem === 'packet') tamper();
    if (problem === 'manifest') writeFileSync(join(outPath, '..', 'sources', 'MANIFEST-run-response.json'), '{}');
    if (problem === 'extra') writeFileSync(join(outPath, '..', 'records', 'message-untrusted.md'), 'unsafe');
    if (problem === 'wrong-who') Object.assign(records[1]!, { actor: 'other' });
    if (problem === 'wrong-doc') Object.assign(identity, { artifactRef: '_unfiled/other' });
    if (problem === 'missing-source') {
      const name = Object.keys(before[0]?.packet ?? {}).find((k) => k.startsWith('person-request-'))!;
      expect(name).toBeDefined();
      renameSync(join(w.dir, 'bindings', `${mount}__response.packet`, name), join(w.dir, 'displaced'));
    }
    if (problem === 'old-budget') session.problem = session.problem.replace('QUALITY FLOOR', 'mismatched snapshot');
    if (problem === 'attemptlink') {
      const path = join(outPath, '..');
      renameSync(path, join(w.dir, 'displaced'));
      symlinkSync(join(w.dir, 'displaced'), path);
    }
    if (problem === 'proposal') records.pop();
    if (problem === 'source') resolution.brief = 'a different request';
    if (problem === 'link') {
      const file = join(outPath, '..', 'sources', 'brief-run-response.md');
      renameSync(file, join(w.dir, 'displaced'));
      symlinkSync(join(w.dir, 'displaced'), file);
    }
    // Even a successful lookup cannot replace a missing proposal_decided receipt.
    const lookup = vi.fn(async () => true);
    const recover = async ({ bindings, sub }: Awaited<ReturnType<typeof subscribe>>) => reconcileBoundAttempts({
      bindings, sessions: async () => [view], waitMs: 0, records: () => records,
      canRecordHeld: () => problem !== 'owner-denied',
      watchHeld: (held, accepted, adopt) => {
        const watching = sub.watchHeld(held, accepted, adopt);
        if (duringRead) {
          w.fire({ type: 'gateDecided', session: runId, ord: 4, allow: false });
          w.fire({ type: 'sessionFailed', session: runId, ord: 4 });
        }
        return watching;
      },
      projectOf: () => problem === 'scope' ? 'other' : projectId ?? undefined,
      cancelRun: async () => { actions.push('cancel'); }, docVersions: () => null,
      chatIdOf: (id) => problem === 'chat-deleted' ? null : id,
      settleAccepting: lookup,
      ensureLaunchRecord: (_, a) => { if (!w.launches.some(l => l.sessionId === a.runId)) actions.push('launch'); },
      hasLandingFailed: () => false, linkDocument: () => {}, onOutcome: onBoundOutcome, log: () => {},
    });
    if (!duringRead) {
      const first = await subscribe();
      await recover(first);
      expect(first.bindings.all()).toEqual(before);
      await first.sub.stop();
      subscriptions.splice(subscriptions.indexOf(first.sub), 1);
    }
    const { bindings, sub } = await subscribe();
    await recover({ bindings, sub });
    if (!duringRead) await recover({ bindings, sub }); // same-process idempotence too
    expect(lookup).toHaveBeenCalledTimes(problem === 'proposal' ? 3 : 0);
    expect(actions).toEqual([]);
    expect(w.launches).toHaveLength(1);
    if (!duringRead) {
      expect(bindings.all()).toEqual(before);
      expect(sub.inFlightDocs()).toEqual(['response']);
      expect(outcomes).toEqual([]);
    }
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
    return { ...w, sub, bindings, runId, outcomes, tamper, snapshots, snapshot };
  }

  it('uses the original repo evidence through two shutdowns, then removes it on actual completion', async () => {
    const w = await restart(undefined, 'proj-test', false, 'held');
    expect(readFileSync(w.snapshot, 'utf8')).toBe('original evidence');
    expect(w.bindings.attemptOf(w.runId)?.attempt.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    w.fire({ type: 'gateDecided', session: w.runId, ord: 4, allow: true });
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
    w.fire({ type: 'sessionCompleted', session: w.runId });
    await waitFor(() => w.outcomes.length > 0 || w.events().some((e) => e.type === DRAFT_COMPLETED));
    expect(w.outcomes).toEqual([]);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toHaveLength(1);
    expect(existsSync(w.snapshots)).toBe(false);
    expect(readFileSync(join(w.repo.rootPath, 'README'), 'utf8')).toBe('later version');
  });

  it.each(['tamper', 'legacy', 'partial', 'missing', 'symlink', 'hardlink', 'extra', 'scope', 'replaced-parent'] as const)('keeps the gate with %s repo evidence and refuses unverified landing', async (why) => {
    const w = await restart(undefined, null, false, why);
    w.fire({ type: 'sessionCompleted', session: w.runId });
    await waitFor(() => w.outcomes.length > 0 || w.events().some((e) => e.type === DRAFT_COMPLETED));
    expect(w.outcomes).toEqual(['The original draft could not be verified after restart']);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
    expect(existsSync(w.snapshots)).toBe(false);
    if (why === 'replaced-parent') expect(readFileSync(join(w.dir, 'outside', 'r1', 'README'), 'utf8')).toBe('original evidence');
    if (why === 'symlink' || why === 'hardlink') expect(readFileSync(join(w.dir, 'outside'), 'utf8')).toBe('original evidence');
  });

  it('refuses changed repo evidence after a successful recovery', async () => {
    const w = await restart(undefined, null, false, 'held');
    writeFileSync(w.snapshot, 'late modification');
    w.fire({ type: 'sessionCompleted', session: w.runId });
    await waitFor(() => w.outcomes.length > 0 || w.events().some((e) => e.type === DRAFT_COMPLETED));
    // The retry card adds the next step, so the reason never promises a Try again.
    expect(w.outcomes).toEqual(['The repository snapshot changed after restart']);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
    expect(existsSync(w.snapshots)).toBe(false);
  });

  it.each(['sessionFailed', 'runCancelled'] as const)('preserves the real %s and removes verified repo snapshots', async (type) => {
    const w = await restart(undefined, null, false, 'held');
    w.fire({ type, session: w.runId, ord: 4 });
    expect(w.outcomes).toEqual([type === 'sessionFailed' ? 'the run failed' : 'the run was stopped']);
    expect(existsSync(w.snapshots)).toBe(false);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
  });

  it.each(['fresh', 'existing-run', 'permissive', 'relaxed'] as const)('keeps only private snapshots without chmod of existing folders (%s)', async (setup) => {
    const w = await world('sourced', true);
    const drafts = join(w.dir, 'drafts');
    const run = join(drafts, '_unfiled__response');
    const repos = join(run, 'repos');
    const mode = (p: string) => lstatSync(p).mode & 0o777;
    mkdirSync(drafts);
    chmodSync(drafts, 0o755);
    if (setup === 'existing-run' || setup === 'permissive') { mkdirSync(run); chmodSync(run, 0o755); }
    if (setup === 'permissive') {
      mkdirSync(repos);
      chmodSync(repos, 0o755);
      writeFileSync(join(repos, 'unrelated'), 'keep');
    }
    const sourceMode = mode(w.repo.rootPath);
    await w.go('respond', 'rfp', true);
    expect(mode(drafts)).toBe(0o755);
    expect(mode(run)).toBe(setup === 'existing-run' || setup === 'permissive' ? 0o755 : 0o700);
    expect(mode(repos)).toBe(setup === 'permissive' ? 0o755 : 0o700);
    expect(readFileSync(join(repos, 'r1', 'README'), 'utf8')).toBe('original evidence');
    if (setup === 'relaxed') { chmodSync(run, 0o755); chmodSync(repos, 0o755); }
    await w.sub.stop();
    subscriptions.splice(subscriptions.indexOf(w.sub), 1);
    expect(existsSync(join(repos, 'r1'))).toBe(setup === 'fresh' || setup === 'existing-run');
    expect(mode(drafts)).toBe(0o755);
    if (setup === 'permissive') {
      expect(mode(repos)).toBe(0o755);
      expect(readFileSync(join(repos, 'unrelated'), 'utf8')).toBe('keep');
    }
    expect(mode(w.repo.rootPath)).toBe(sourceMode);
    expect(readFileSync(join(w.repo.rootPath, 'README'), 'utf8')).toBe('original evidence');
  });

  it.each(['running', 'offline', 'completed'] as const)('does not retain a repo when the run is %s at shutdown', async (status) => {
    const w = await world('sourced', true);
    await w.go('respond', 'rfp', true);
    const snapshots = join(w.dir, 'drafts', '_unfiled__response', 'repos');
    expect(existsSync(snapshots)).toBe(true);
    w.state.status = status;
    await w.sub.stop();
    subscriptions.splice(subscriptions.indexOf(w.sub), 1);
    expect(existsSync(snapshots)).toBe(false);
  });

  it.each([false, true])('waits for the decision and real completion, announces once, and settles only on a matching landing (chat attachment %s)', async (attached) => {
    const w = await restart(undefined, null, false, undefined, attached);
    w.fire({ type: 'gateDecided', session: w.runId, ord: 4, allow: true });
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
    w.fire({ type: 'sessionCompleted', session: w.runId });
    w.fire({ type: 'sessionCompleted', session: w.runId });
    await waitFor(() => w.events().some((e) => e.type === DRAFT_COMPLETED));
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED).map((e) => e.payload)).toMatchObject([
      { run_id: w.runId, document_id: 'response', expect_head: 0 },
    ]);
    expect(w.outcomes).toEqual([]);
    bus.emit(bus.openDb({ db_path: w.dbPath }), bus.loadConfig({ db_path: w.dbPath }), {
      event_type: VERSION_CREATED, domain: 'wicked-interactive', subdomain: 'versions', producer_id: 'wi-service',
      payload: { document_id: 'response', run_id: w.runId, version: 1, parent: 0, kind: 'generated', ts: new Date().toISOString() },
    });
    await waitFor(() => w.outcomes.length > 0);
    expect(w.outcomes).toEqual(['landed']);
    expect(w.bindings.attemptOf(w.runId)?.attempt.outcome).toMatchObject({ kind: 'landed', version: 1 });
    expect(w.launches).toHaveLength(1);
  });

  it('restores a project-bound check using the membership join when the raw engine view has no project field', async () => {
    const w = await restart(undefined, 'proj-test');
    w.fire({ type: 'gateDecided', session: w.runId, ord: 4, allow: true });
    w.fire({ type: 'sessionCompleted', session: w.runId });
    await waitFor(() => w.events().some((e) => e.type === DRAFT_COMPLETED));
    expect(w.events().find((e) => e.type === DRAFT_COMPLETED)?.payload).toMatchObject({
      project_id: 'proj-test', document_id: 'response', run_id: w.runId, expect_head: 0,
    });
    expect(w.outcomes).toEqual([]);
  });

  it('keeps a terminal failure that arrives during recovery in the correct order', async () => {
    const w = await restart(undefined, null, true);
    await waitFor(() => w.outcomes.length > 0);
    expect(w.outcomes).toEqual(['the run failed']);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
  });

  it('reports the later failure once rather than landing a rejected draft', async () => {
    const w = await restart();
    w.fire({ type: 'gateDecided', session: w.runId, ord: 4, allow: false });
    w.fire({ type: 'sessionFailed', session: w.runId, ord: 4 });
    w.fire({ type: 'sessionFailed', session: w.runId, ord: 4 });
    expect(w.outcomes).toEqual(['the run failed']);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
  });

  it('rechecks the original source hashes at completion', async () => {
    const w = await restart();
    w.tamper();
    w.fire({ type: 'sessionCompleted', session: w.runId });
    await waitFor(() => w.outcomes.length > 0);
    expect(w.outcomes).toEqual([expect.stringContaining('source packet changed')]);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
  });

  it.each(['packet', 'proposal', 'run', 'project', 'repo', 'workflow', 'chat', 'scope', 'source', 'link', 'ledger', 'stub', 'manifest', 'wrong-who', 'wrong-doc', 'missing-source', 'extra', 'attemptlink', 'old-budget', 'chat-deleted', 'owner-denied'] as const)('an unverified %s keeps the gate, then offers recovery only after the actual terminal frame', async (why) => {
    const w = await restart(why);
    w.fire({ type: 'sessionCompleted', session: w.runId });
    await waitFor(() => w.outcomes.length > 0);
    expect(w.outcomes).toEqual(['The original draft could not be verified after restart']);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
    expect(w.launches).toHaveLength(1);
  });

  it('only cleans the matching last attempt when boot discovers its terminal outcome', async () => {
    const w = await restart(undefined, null, false, 'held');
    await w.sub.stop();
    subscriptions.splice(subscriptions.indexOf(w.sub), 1);
    w.sub.clearFinishedSnapshots(w.runId);
    expect(existsSync(w.snapshot)).toBe(true);
    w.bindings.setOutcome('_unfiled/response', w.runId, { kind: 'failed', reason: 'stopped' });
    w.sub.clearFinishedSnapshots(w.runId);
    expect(existsSync(w.snapshots)).toBe(false);
    const binding = w.bindings.get('_unfiled/response')!;
    w.bindings.begin(binding, { pid: 'retry', runId: 'new', base: 0 });
    mkdirSync(w.snapshots);
    writeFileSync(join(w.snapshots, 'current'), 'new');
    w.sub.clearFinishedSnapshots(w.runId);
    expect(readFileSync(join(w.snapshots, 'current'), 'utf8')).toBe('new');
  });

  it('the unavailable original evidence never masks the actual failure or a stop', async () => {
    const w = await restart(undefined, null, false, 'legacy');
    w.fire({ type: 'runCancelled', session: w.runId });
    expect(w.outcomes).toEqual(['The run was stopped. The original draft could not be verified after restart']);
    expect(existsSync(w.snapshots)).toBe(false);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
  });

  it('preserves a later operator stop', async () => {
    const w = await restart();
    w.fire({ type: 'runCancelled', session: w.runId });
    expect(w.outcomes).toEqual(['the run was stopped']);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
  });

  it('requires the worker to have produced an actual file', async () => {
    const w = await restart();
    renameSync(w.outPath, join(w.dir, 'displaced'));
    w.fire({ type: 'gateDecided', session: w.runId, ord: 4, allow: true });
    w.fire({ type: 'sessionCompleted', session: w.runId });
    await waitFor(() => w.outcomes.length > 0);
    expect(w.outcomes).toEqual(['the run finished without writing the draft file']);
    expect(w.events().filter((e) => e.type === DRAFT_COMPLETED)).toEqual([]);
  });
});
