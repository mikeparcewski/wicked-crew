// DES-CHAT-ARTIFACTS-001 §4.2-§4.3 (slice A2): the resolver and the accept flow over in-memory deps — the cases the
// server harness cannot stage (a live job filed under the chat, a document being revised, a launcher that fails or
// stays live, a chat id reused mid-accept, a slow resolution). Every refusal is checked to record and start nothing.
import type { SameSeatPlan } from '../src/interactive/review-models.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import type { Actor, ArtifactProposal, ChatTranscriptRecord, CoreEvent, SessionView } from '../src/core/types.js';
import { CATALOG_SEEDS } from '../src/workflow-catalog/catalog-data.js';
import {
  CHAT_ENDED,
  ChatProposals,
  foldProposals,
  LaunchRefusal,
  LaunchOnceRegistry,
  liveInRuns,
  proposalRunId,
  type ChatProposalDeps,
  type ProposalChat,
  type ProposalDispatch,
  type ProposalDispatcher,
} from '../src/api/chat-proposals.js';
import { splitMakeBlocks } from '../src/decisions/chat-recorder.js';

/** A demo cut's `demo-cut.json` marker exactly as wicked-interactive's import and recut write it (the video tool's own
 *  `isCut` rule, which crew reads too): tests/fixtures/demo-cut/routes-0.17.0.json `_source`. */
const CUT_MARKER = readFileSync(new URL('./fixtures/demo-cut/demo-cut.json', import.meta.url), 'utf8');

const ME: Actor = { id: 'maria', kind: 'human', trust: 'operator' };
const ROOT = mkdtempSync(join(tmpdir(), 'chat-proposals-accept-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function doc(project: string, name: string, head: number): void {
  const dir = join(ROOT, project, name);
  mkdirSync(dir, { recursive: true });
  for (let v = 1; v <= head; v += 1) writeFileSync(join(dir, `_v${v}.html`), `<h1>v${v}</h1>`);
  writeFileSync(join(dir, 'versions.json'), JSON.stringify({ head, versions: Array.from({ length: head }, (_, i) => ({ version: i + 1 })) }));
}

function run(id: string, o: { status?: string; project?: string | null; doc?: string | null; workflow?: string; created?: number; ended?: number } = {}): SessionView {
  return {
    session: { id, status: o.status ?? 'cancelled', project_id: o.project ?? null, document_id: o.doc ?? null, run_identity: { name: o.workflow ?? 'wf' }, workflow_id: o.workflow ?? 'wf', created_at: o.created, ended_at: o.ended },
    units: [{ id: `${id}:u1`, ord: 1, assigned_cli: 'codex', status: 'done' }],
  } as unknown as SessionView;
}

/** A launcher whose runs can stay live, fail, or be slow. */
class FakeLauncher implements ProposalDispatcher {
  launched: ProposalDispatch[] = [];
  live_ = new Set<string>();
  fail: string | null = null;
  stayLive = false;
  async find(identity: { runId: string }): Promise<boolean> { return this.launched.some((d) => d.identity.runId === identity.runId); }
  async launch(d: ProposalDispatch): Promise<void> {
    if (this.fail !== null) throw new Error(this.fail);
    this.launched.push(d);
    if (this.stayLive) this.live_.add(d.identity.runId);
  }
  async live(runId: string): Promise<boolean> { return this.live_.has(runId); }
}

interface Rig {
  svc: ChatProposals;
  records: Map<string, ChatTranscriptRecord[]>;
  instances: Map<string, string>;
  chats: Map<string, ProposalChat>;
  runs: SessionView[];
  chatOfRun: Map<string, string>;
  launcher: FakeLauncher;
  frames: CoreEvent[];
  audits: string[];
  docsRootCalls: string[];
  roster: Array<{ key: string; name: string; runs?: string }>;
  hold: { runs: Promise<void> | null };
  attachments: Array<{ id: string; name: string }>;
  /** The one-seat check: the engine takes stand-ins for the workflow, and what the seat's models allow. */
  oneSeat: { standIns: boolean; plan: SameSeatPlan; only?: string };
}

function rig(timing: Partial<Pick<ChatProposalDeps, 'runHiddenFromChat' | 'runCostUsd'>> = {}): Rig {
  const r: Rig = {
    svc: null as unknown as ChatProposals,
    records: new Map(),
    instances: new Map(),
    chats: new Map(),
    runs: [],
    chatOfRun: new Map(),
    launcher: new FakeLauncher(),
    frames: [],
    audits: [],
    docsRootCalls: [],
    roster: [{ key: 'claude', name: 'Claude Code' }, { key: 'codex', name: 'Codex' }],
    hold: { runs: null },
    attachments: [],
    oneSeat: { standIns: false, plan: { ok: false, blocker: 'unset' } },
  };
  const registry = new LaunchOnceRegistry();
  for (const k of ['create', 'refine', 'theme', 'demo'] as const) registry.register(k, r.launcher);
  const deps: ChatProposalDeps = {
    flags: () => ({ context: true, instructions: true, proposals: true, create: true, refine: true, theme: true, demo: true }),
    catalog: CATALOG_SEEDS,
    records: (c) => [...(r.records.get(c) ?? [])],
    append: (c, rec) => {
      const list = r.records.get(c);
      if (list === undefined) return false;
      list.push(rec);
      return true;
    },
    instanceOf: (c) => r.instances.get(c) ?? null,
    projectOf: (c) => r.chats.get(c)?.projectId ?? null,
    chat: (c) => r.chats.get(c) ?? null,
    rosterEligible: () => r.roster,
    standInsFor: (w) => r.oneSeat.standIns && (r.oneSeat.only === undefined || r.oneSeat.only === w),
    sameSeatCheck: async () => r.oneSeat.plan,
    runs: async () => {
      if (r.hold.runs !== null) await r.hold.runs;
      return r.runs;
    },
    chatOfRun: (id) => r.chatOfRun.get(id),
    isAskPath: () => false,
    docsRoot: async (projectId) => {
      r.docsRootCalls.push(projectId);
      return ['mikes', 'other', 'default'].includes(projectId) ? join(ROOT, projectId === 'default' ? '_unfiled' : projectId) : null;
    },
    projectName: async (p) => (p === 'mikes' ? 'Mikes' : null),
    attachments: () => r.attachments,
    workflowSteps: async () => 3,
    runCostUsd: async (v) => (v.session.id.startsWith('costed') ? 0.5 + Number(v.session.id.slice(-1)) / 10 : null),
    ...timing,
    registry,
    broadcast: (f) => r.frames.push(f),
    audit: (event) => r.audits.push(event),
    now: () => 1_000,
  };
  r.svc = new ChatProposals(deps);
  return r;
}

/** A chat with one owner turn (and a context record naming runs/docs) — returns the turn id. */
function chatWith(r: Rig, chatId: string, o: { projectId?: string | null; words?: string; namedRuns?: string[]; namedDocs?: string[]; open?: string; owner?: boolean; analysis?: boolean } = {}): string {
  const turnId = `t${(r.records.get(chatId)?.length ?? 0) + 1}`;
  if (!r.records.has(chatId)) r.records.set(chatId, []);
  if (!r.instances.has(chatId)) r.instances.set(chatId, 'i1');
  r.chats.set(chatId, { projectId: o.projectId ?? null, repos: [{ id: 'r-crew', name: 'wicked-crew' }], lead: 'claude', seats: ['claude'], analysis: o.analysis === true });
  const list = r.records.get(chatId)!;
  list.push({ at: 1, turnId, kind: 'user', text: o.words ?? 'make it', seats: ['claude'], ...(o.owner === false ? {} : { owner: true as const }) });
  list.push({
    at: 1, turnId, kind: 'context', runs: [], refused: [], page: false,
    named: { runs: o.namedRuns ?? [], docs: o.namedDocs ?? [] },
    ...(o.open !== undefined ? { artifact: { ref: o.open, title: 'Coverage deck', kind: 'slides', viewed: 1, head: 1, projectId: null, copies: [], anchors: [] } } : {}),
  });
  list.push({ at: 2, turnId, kind: 'seat', cliKey: 'claude', text: 'answer', ok: true, usage: null });
  return turnId;
}

async function propose(r: Rig, chatId: string, turnId: string, block: Record<string, unknown>): Promise<ArtifactProposal | null> {
  r.svc.onReply({ chat: chatId, cliKey: 'claude', turnId, ok: true, blocks: [JSON.stringify(block)] });
  await r.svc.settled();
  const p = [...(r.records.get(chatId) ?? [])].reverse().find((x) => x.kind === 'proposal' && x.proposal.pid === `${chatId}:${turnId}`);
  return p !== undefined && p.kind === 'proposal' ? p.proposal : null;
}

const kinds = (r: Rig, chatId: string): string[] => (r.records.get(chatId) ?? []).map((x) => x.kind).filter((k) => k.startsWith('proposal'));

beforeEach(() => {
  doc('mikes', 'coverage-deck', 2);
  doc('other', 'their-deck', 1);
});

describe('the resolver', () => {
  it.each([
    ['make a deck called Domain coverage for new engineers', 'Domain coverage', 'Domain coverage'],
    ['make a deck for new engineers', 'Invented by the seat', 'Presentation'],
  ])('an entry block keeps its title only when the person said it (crew#1728): %s', async (words, title, expected) => {
    const r = rig();
    const t = chatWith(r, 'c1', { words });
    const p = (await propose(r, 'c1', t, { entry: 'presentation', title }))!;
    expect(p.what.title).toBe(expected);
  });

  it('a refine of an unnamed or out-of-scope document is blocked before anything of it is read, and carries no target', async () => {
    const r = rig();
    const t = chatWith(r, 'c1', { projectId: 'mikes' });
    const p = await propose(r, 'c1', t, { refine: 'other/their-deck', ask: 'x' });
    expect(p?.blocked).toBe('their deck · not open or named in this chat');
    expect(p?.target).toBeUndefined();
    expect(r.docsRootCalls).not.toContain('other');
    const t2 = chatWith(r, 'c2', { projectId: 'mikes', namedDocs: ['other/their-deck'] });
    const q = await propose(r, 'c2', t2, { refine: 'other/their-deck', ask: 'x' });
    expect(q?.blocked).toBe("their deck · not in this chat's project");
    expect(r.docsRootCalls).not.toContain('other');
  });

  it('studio#1140: a refine of a demo cut is blocked (a video changes through a cut card) and carries no target, so Go starts nothing', async () => {
    const dir = join(ROOT, 'mikes', 'demo-8e0ffbece431');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '_v2.html'), '<h1>Sign-in demo</h1>');
    writeFileSync(join(dir, 'versions.json'), JSON.stringify({ head: 2, kind: 'demo', versions: [{ version: 2, kind: 'demo' }] }));
    writeFileSync(join(dir, 'demo-cut.json'), CUT_MARKER);
    const r = rig();
    const t = chatWith(r, 'c1', { projectId: 'mikes', open: 'mikes/demo-8e0ffbece431' });
    const p = (await propose(r, 'c1', t, { refine: 'mikes/demo-8e0ffbece431', ask: 'change the chapter caption' }))!;
    expect(p.blocked).toBe("Coverage deck · a demo video: ask for its change in this chat as a video change, not a page change (or change it by hand in the video editor)");
    expect(p.target).toBeUndefined();
    const res = await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    expect(res.code).toBe(409);
    expect(r.launcher.launched).toEqual([]);
  });

  it('studio#1140: a refine recorded before cuts were blocked never launches on a cut at Go', async () => {
    const dir = join(ROOT, 'mikes', 'cut-later');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '_v1.html'), '<h1>v1</h1>');
    writeFileSync(join(dir, 'versions.json'), JSON.stringify({ head: 1, versions: [{ version: 1 }] }));
    const r = rig();
    const t = chatWith(r, 'c1', { projectId: 'mikes', open: 'mikes/cut-later' });
    const p = (await propose(r, 'c1', t, { refine: 'mikes/cut-later', ask: 'change the caption' }))!;
    expect(p.blocked).toBeNull();
    expect(p.target).toMatchObject({ ref: 'mikes/cut-later', base: 1 });
    // The same document is a cut when Go is pressed (a card an older crew recorded on a cut).
    writeFileSync(join(dir, 'demo-cut.json'), CUT_MARKER);
    const res = await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    expect(res.code).toBe(409);
    expect(res.body).toMatchObject({ code: 'proposal_blocked', error: "Coverage deck · a demo video: ask for its change in this chat as a video change, not a page change (or change it by hand in the video editor)" });
    expect(r.launcher.launched).toEqual([]);
    expect(kinds(r, 'c1')).toEqual(['proposal']);
  });

  it('studio#1140: the cut a run\'s "Edit the cut" makes (no top-level kind) is blocked at the card and at Go', async () => {
    const dir = join(ROOT, 'mikes', 'demo-1a2b3c4d5e6f');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '_v0.html'), '<p>Importing…</p>');
    writeFileSync(join(dir, '_v1.html'), '<h1>Sign-in demo</h1>');
    const real = { head: 1, versions: [{ version: 0, parent: null, feedback_file: null, html_file: '_v0.html' }, { version: 1, parent: 0, kind: 'demo' }] };
    writeFileSync(join(dir, 'versions.json'), JSON.stringify(real));
    writeFileSync(join(dir, 'demo-cut.json'), CUT_MARKER);
    const blockedText = "Coverage deck · a demo video: ask for its change in this chat as a video change, not a page change (or change it by hand in the video editor)";
    const r = rig();
    const t = chatWith(r, 'c1', { projectId: 'mikes', open: 'mikes/demo-1a2b3c4d5e6f' });
    const p = (await propose(r, 'c1', t, { refine: 'mikes/demo-1a2b3c4d5e6f', ask: 'change the chapter caption' }))!;
    expect(p.blocked).toBe(blockedText);
    expect(p.target).toBeUndefined();
    // A card recorded while it was still the placeholder (version 0 only, no marker yet) is stopped at Go once it is a
    // cut (the import writes its marker before anything else).
    rmSync(join(dir, 'demo-cut.json'));
    writeFileSync(join(dir, 'versions.json'), JSON.stringify({ head: 0, versions: [real.versions[0]] }));
    const t2 = chatWith(r, 'c2', { projectId: 'mikes', open: 'mikes/demo-1a2b3c4d5e6f' });
    const q = (await propose(r, 'c2', t2, { refine: 'mikes/demo-1a2b3c4d5e6f', ask: 'change the chapter caption' }))!;
    expect(q.blocked).toBeNull();
    writeFileSync(join(dir, 'demo-cut.json'), CUT_MARKER);
    const res = await r.svc.decide('c2', q.pid, { decision: 'go' }, ME, 'i1');
    expect(res.code).toBe(409);
    expect(res.body).toMatchObject({ code: 'proposal_blocked', error: blockedText });
    expect(r.launcher.launched).toEqual([]);
  });

  it('#1406: refine keeps authorized sources, anchors on refresh, and unchanged allow on retry', async () => {
    const r = rig();
    const t = chatWith(r, 'c1', { open: 'mikes/coverage-deck', namedRuns: ['source-run'] });
    r.runs.push(run('source-run'));
    const context = r.records.get('c1')!.find((rec) => rec.kind === 'context')!;
    if (context.kind === 'context' && context.artifact !== undefined) context.artifact.anchors = ['heading'];
    const deps = (r.svc as unknown as { deps: ChatProposalDeps }).deps;
    deps.protectedEdits = async (_ref, _head, touches) => ({ ok: true, entries: [
      { id: 'text:heading#12345678', kind: 'text', label: 'heading', wid: 'heading', touched: touches.includes('heading') },
      { id: 'text:changed#87654321', kind: 'text', label: 'changed', wid: 'changed', touched: false },
    ] });
    const p = (await propose(r, 'c1', t, { refine: 'mikes/coverage-deck', ask: 'tighten it', sources: ['run:source-run'] }))!;
    expect(p.sources).toContainEqual(expect.objectContaining({ token: 'run:source-run', status: 'ok' }));
    expect(p).toHaveProperty('anchors', ['heading']);
    doc('mikes', 'coverage-deck', 3);
    await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    const refreshed = foldProposals(r.records.get('c1')!).get(p.pid)!.proposal;
    expect(refreshed.protected?.find((e) => e.wid === 'heading')?.touched).toBe(true);
    await r.svc.decide('c1', p.pid, { decision: 'go', edits: { allow: ['text:heading#12345678', 'text:changed#87654321'] } }, ME, 'i1');
    deps.protectedEdits = async () => ({ ok: true, entries: [
      { id: 'text:heading#12345678', kind: 'text', label: 'heading', wid: 'heading', touched: true },
      { id: 'text:changed#00000000', kind: 'text', label: 'changed', wid: 'changed', touched: false },
    ] });
    const pid = await r.svc.appendRetry('c1', p.pid, proposalRunId(p.pid), 'mikes/coverage-deck', 'failed');
    expect(foldProposals(r.records.get('c1')!).get(pid!)?.proposal).toHaveProperty('allow', ['text:heading#12345678']);
  });

  it('a document the person typed by its ref counts as named; words from another sender do not', async () => {
    const r = rig();
    const t = chatWith(r, 'c1', { words: 'Change mikes/coverage-deck: slide 1 as a timeline' });
    expect(await propose(r, 'c1', t, { refine: 'mikes/coverage-deck', ask: 'timeline' })).toMatchObject({ blocked: null, target: { base: 2 } });
    const t2 = chatWith(r, 'c2', { words: 'Change mikes/coverage-deck please', owner: false });
    expect((await propose(r, 'c2', t2, { refine: 'mikes/coverage-deck', ask: 'x' }))?.blocked).toMatch(/not open or named/);
    // A longer name or path is not the document: nothing of it is read.
    for (const words of ['see mikes/coverage-deck-2', 'see mikes/coverage-deck/notes', 'see mikes/coverage-deck.html', 'see mikes/coverage-deck_x']) {
      const id = `p-${words.length}-${words.at(-1)}`;
      const t3 = chatWith(r, id, { words });
      expect((await propose(r, id, t3, { refine: 'mikes/coverage-deck', ask: 'x' }))?.blocked, words).toMatch(/not open or named/);
    }
    // Sentence punctuation after the ref is still the ref.
    const t4 = chatWith(r, 'c4', { words: 'Please change mikes/coverage-deck.' });
    expect((await propose(r, 'c4', t4, { refine: 'mikes/coverage-deck', ask: 'x' }))?.blocked).toBeNull();
  });

  it('a demo address must be one the person gave, whole: a prefix, a substring or a query-string URL is not', async () => {
    const r = rig();
    const words = 'Record a demo of http://192.168.1.100:8080/app and https://app.local/auth?redirect=https://evil.example/phish please.';
    for (const [url, blocked] of [
      ['http://192.168.1.100:8080/app', 'The recorder reaches only an app running on this machine (localhost)'],
      ['http://192.168.1.10', 'The app address must come from you: say it in the chat'],
      ['https://evil.example/phish', 'The app address must come from you: say it in the chat'],
      ['http://localhost:5173/req', null],
    ] as const) {
      const id = `d-${url.length}`;
      const t = chatWith(r, id, { words: `${words} Also http://localhost:5173/req.` });
      const p = await propose(r, id, t, { entry: 'demo-video', url, audience: 'eng', show: 'x' });
      expect(p?.blocked, url).toBe(blocked);
    }
    // An agent's message carrying the address does not make it the person's.
    const t = chatWith(r, 'agent-said', { words: 'http://localhost:3000', owner: false });
    expect((await propose(r, 'agent-said', t, { entry: 'demo-video', url: 'http://localhost:3000' }))?.blocked).toBe('The app address must come from you: say it in the chat');
  });

  it('an analysis chat proposes nothing; one card per turn (a second seat never replaces it)', async () => {
    const r = rig();
    const t = chatWith(r, 'a1', { analysis: true });
    expect(await propose(r, 'a1', t, { entry: 'presentation' })).toBeNull();
    const t2 = chatWith(r, 'c1', { words: 'a deck called First, please' });
    await propose(r, 'c1', t2, { entry: 'presentation', title: 'First' });
    r.svc.onReply({ chat: 'c1', cliKey: 'codex', turnId: t2, ok: true, blocks: [JSON.stringify({ entry: 'presentation', title: 'Second' })] });
    await r.svc.settled();
    const ps = (r.records.get('c1') ?? []).filter((x) => x.kind === 'proposal');
    expect(ps).toHaveLength(1);
    expect(ps[0]!.kind === 'proposal' && ps[0]!.proposal.what.title).toBe('First');
  });

  it('a late reply to an earlier turn never takes the chat back from a newer turn’s card', async () => {
    const r = rig();
    const t1 = chatWith(r, 'c1');
    const t2 = chatWith(r, 'c1');
    await propose(r, 'c1', t2, { entry: 'presentation', title: 'Newer' });
    r.svc.onReply({ chat: 'c1', cliKey: 'codex', turnId: t1, ok: true, blocks: [JSON.stringify({ entry: 'presentation', title: 'Late' })] });
    await r.svc.settled();
    const f = foldProposals(r.records.get('c1')!);
    expect([...f.keys()]).toStrictEqual([`c1:${t2}`]);
    expect(f.get(`c1:${t2}`)?.state).toBe('open');
  });

  it('resolutions publish in reply order: a slow older one never supersedes a newer one', async () => {
    const r = rig();
    const t1 = chatWith(r, 'c1');
    const t2 = chatWith(r, 'c1');
    let release!: () => void;
    r.hold.runs = new Promise<void>((res) => { release = res; });
    r.svc.onReply({ chat: 'c1', cliKey: 'claude', turnId: t1, ok: true, blocks: [JSON.stringify({ entry: 'presentation', title: 'Older' })] });
    r.svc.onReply({ chat: 'c1', cliKey: 'claude', turnId: t2, ok: true, blocks: [JSON.stringify({ theme: { name: 'Newer', patch: { ambient: true } } })] });
    await new Promise((res) => setTimeout(res, 10));
    r.hold.runs = null;
    release();
    await r.svc.settled();
    const f = foldProposals(r.records.get('c1')!);
    expect(f.get(`c1:${t1}`)?.state).toBe('superseded');
    expect(f.get(`c1:${t2}`)?.state).toBe('open');
  });

  it('time and cost: the median over completed runs; dollars only from 3 runs whose every step reported a cost', async () => {
    const r = rig();
    r.runs = [
      run('costed-1', { status: 'completed', workflow: 'interactive-draft', created: 0, ended: 600 }),
      run('costed-2', { status: 'completed', workflow: 'interactive-draft', created: 0, ended: 540 }),
      run('plain-3', { status: 'completed', workflow: 'interactive-draft', created: 0, ended: 480 }),
      run('failed-4', { status: 'failed', workflow: 'interactive-draft', created: 0, ended: 60 }),
    ];
    const t = chatWith(r, 'c1');
    const two = await propose(r, 'c1', t, { entry: 'document-static', title: 'x' });
    expect(two?.time).toMatchObject({ minutes: [10, 20], steps: 3, median: { runs: 3, minutes: 9, costUsd: null, costRuns: 2 } });
    expect(two?.time?.label).toBe('About 10–20 min · 3 steps · median of 3 past documents here: 9 min');
    r.runs.push(run('costed-5', { status: 'completed', workflow: 'interactive-draft', created: 0, ended: 420 }));
    const t2 = chatWith(r, 'c2');
    expect((await propose(r, 'c2', t2, { entry: 'document-static', title: 'x' }))?.time?.median).toMatchObject({ runs: 4, costUsd: 0.7, costRuns: 3 });
  });

  it.each([
    { workflow: 'interactive-draft', block: { entry: 'document-static', title: 'x' } },
    { workflow: 'interactive-chat', block: { refine: 'mikes/coverage-deck', ask: 'tighten it' } },
    { workflow: 'demo', block: { entry: 'demo-video', url: 'http://localhost:5173/req', show: 'x' } },
  ])('counts and prices only runs visible to this chat for $workflow', async ({ workflow, block }) => {
    const reads: string[] = [];
    const r = rig({
      runHiddenFromChat: (id, chatId) => id.startsWith('private-') && chatId !== 'owner',
      runCostUsd: async ({ session }) => {
        reads.push(session.id);
        return session.id.startsWith('private-') ? 4 : 1;
      },
    });
    const done = (id: string, created: number, minutes: number) =>
      run(id, { status: 'completed', workflow, created, ended: created + minutes * 60 });
    // Newer private runs would fill both sample windows if visibility were checked too late.
    const privateRuns = Array.from({ length: 20 }, (_, i) => done(`private-${i}`, i + 3, 90));
    r.runs = [done('shared-a', 1, 5), done('shared-b', 2, 9), ...privateRuns];
    const estimate = async (id: string) => {
      const turn = chatWith(r, id, { projectId: 'mikes', open: 'mikes/coverage-deck', words: 'Show http://localhost:5173/req' });
      return (await propose(r, id, turn, block))?.time;
    };
    const shared = { runs: 2, minutes: 7, costUsd: null, costRuns: 2 };
    const teammate = await estimate('teammate');
    expect(teammate?.median).toEqual(shared);
    expect(teammate?.label).toContain('median of 2 past');
    expect(teammate?.label).not.toContain('$');
    expect(reads).toEqual(['shared-b', 'shared-a']);
    expect((await estimate('owner'))?.median).toEqual({ runs: 20, minutes: 90, costUsd: 4, costRuns: 10 });
    // The owner's cached costs must not become visible on the next card.
    expect((await estimate('another-teammate'))?.median).toEqual(shared);
    r.runs = privateRuns;
    expect((await estimate('no-visible-runs'))?.median).toBeNull();
  });

  it('message: names the earlier answer; two spellings of one run are one chip; the frame carries the chat’s project', async () => {
    const r = rig();
    r.runs = [run('29bbbfb1-1111-4000-8000-000000000001', { project: 'mikes' })];
    const t = chatWith(r, 'c1', { projectId: 'mikes', namedRuns: ['29bbbfb1-1111-4000-8000-000000000001'] });
    const p = await propose(r, 'c1', t, { entry: 'document-static', sources: [`message:${t}`, 'run:29bbbfb1', 'run:29BBBFB1-1111-4000-8000-000000000001'] });
    expect(p?.sources.map((s) => [s.token, s.label.replace(/ at \d\d:\d\d$/, ''), s.status])).toStrictEqual([
      [`message:${t}`, "claude's answer", 'ok'],
      ['run:29bbbfb1-1111-4000-8000-000000000001', 'run 29bbbfb1 · stopped', 'ok'],
    ]);
    expect(r.frames.at(-1)).toMatchObject({ type: 'chatProposal', chat: 'c1', project_id: 'mikes', record: { kind: 'proposal' } });
  });
});

describe('the accept flow', () => {
  it('a live job filed under the chat refuses Go (nothing recorded, nothing started); Not now still records', async () => {
    const r = rig();
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation', title: 'x' }))!;
    r.runs = [run('busy-run', { status: 'executing' })];
    r.chatOfRun.set('busy-run', 'c1');
    const go = await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    expect(go).toMatchObject({ code: 409, body: { code: 'chat_busy' } });
    expect(kinds(r, 'c1')).toStrictEqual(['proposal']);
    expect(r.launcher.launched).toHaveLength(0);
    expect((await r.svc.decide('c1', p.pid, { decision: 'not_now' }, ME, 'i1')).code).toBe(200);
    expect(kinds(r, 'c1')).toStrictEqual(['proposal', 'proposal_decided']);
  });

  it('a document being revised refuses a refine of it: document_busy', async () => {
    const r = rig();
    const t = chatWith(r, 'c1', { open: 'mikes/coverage-deck' });
    const p = (await propose(r, 'c1', t, { refine: 'mikes/coverage-deck', ask: 'x' }))!;
    r.runs = [run('revising', { status: 'executing', project: 'mikes', doc: 'coverage-deck' })];
    expect(await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).toMatchObject({ code: 409, body: { code: 'document_busy' } });
    expect(r.launcher.launched).toHaveLength(0);
  });

  it('two proposals of one chat answered at once start ONE job (the chat lock spans the busy check and the launch)', async () => {
    const r = rig();
    r.launcher.stayLive = true;
    const t1 = chatWith(r, 'c1');
    const p1 = (await propose(r, 'c1', t1, { entry: 'presentation', title: 'one' }))!;
    // An interrupted Go on p1 (accepting, no run), then a newer proposal p2.
    r.records.get('c1')!.push({ at: 3, turnId: t1, kind: 'proposal_accepting', pid: p1.pid, actor: 'maria', edits: null, resolution: p1, identity: { artifactRef: '_unfiled/one', runId: proposalRunId(p1.pid) } });
    const t2 = chatWith(r, 'c1');
    const p2 = (await propose(r, 'c1', t2, { entry: 'presentation', title: 'two' }))!;
    const [a, b] = await Promise.all([r.svc.decide('c1', p1.pid, { decision: 'go' }, ME, 'i1'), r.svc.decide('c1', p2.pid, { decision: 'go' }, ME, 'i1')]);
    expect([a.code, b.code].sort()).toStrictEqual([200, 409]);
    expect([a, b].find((x) => x.code === 409)?.body).toMatchObject({ code: 'chat_busy' });
    expect(r.launcher.launched).toHaveLength(1);
  });

  it('a refine whose head moved while the busy check waited re-resolves instead of starting', async () => {
    const r = rig();
    const t = chatWith(r, 'c1', { open: 'mikes/coverage-deck' });
    const p = (await propose(r, 'c1', t, { refine: 'mikes/coverage-deck', ask: 'x' }))!;
    let release!: () => void;
    r.hold.runs = new Promise<void>((res) => { release = res; });
    const pending = r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    await new Promise((res) => setTimeout(res, 10));
    doc('mikes', 'coverage-deck', 3); // a hand edit lands meanwhile
    r.hold.runs = null;
    release();
    expect(await pending).toMatchObject({ code: 409, body: { code: 'proposal_reresolved', view: { proposal: { target: { base: 3 } } } } });
    expect(r.launcher.launched).toHaveLength(0);
  });

  it('a source that moved project, a helper that signed out, or a gone project refuses Go', async () => {
    const r = rig();
    r.runs = [run('29bbbfb1-aaaa', { project: 'mikes' })];
    const t = chatWith(r, 'c1', { projectId: 'mikes', namedRuns: ['29bbbfb1-aaaa'] });
    const p = (await propose(r, 'c1', t, { entry: 'presentation', sources: ['run:29bbbfb1-aaaa'] }))!;
    expect(p.sources[0]?.status).toBe('ok');
    r.runs = [run('29bbbfb1-aaaa', { project: 'other' })];
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).body).toMatchObject({ code: 'source_gone', error: 'run 29bbbfb1 · stopped moved to another project since this was proposed' });
    r.runs = [run('29bbbfb1-aaaa', { project: 'mikes' })];
    r.roster = [{ key: 'claude', name: 'Claude Code' }];
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).body).toMatchObject({ code: 'helper_unavailable', error: "codex can't work now; pick another helper" });
    expect(r.launcher.launched).toHaveLength(0);
    expect(kinds(r, 'c1')).toStrictEqual(['proposal']);
  });

  it.each(['presentation', 'document-interactive'])('one helper that has two models gets a one-seat card for %s: the real seat, labelled, never an independent review; Go launches with that one seat', async (entry) => {
    const r = rig();
    r.roster = [{ key: 'claude', name: 'Claude Code' }];
    r.oneSeat = { standIns: true, plan: { ok: true, writerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-opus-5-5' } };
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry, title: 'Deck' }))!;
    expect(p.blocked).toBeNull();
    expect(p.helpers).toEqual({
      seats: ['claude'],
      label: 'Claude Code: writes, then a same CLI / different-model check of the page (not an independent review; the writing run\'s own check is not model-checked yet)',
      check: { kind: 'same_cli_different_model', writerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-opus-5-5' },
    });
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).code).toBe(200);
    expect(r.launcher.launched[0]!.resolution.helpers?.seats).toEqual(['claude']);
  });

  it('Go plans the one-seat card again: a seat whose models moved, or an engine that stopped taking stand-ins, refuses; two seats launch as before with the check wired', async () => {
    const r = rig();
    r.roster = [{ key: 'claude', name: 'Claude Code' }];
    r.oneSeat = { standIns: true, plan: { ok: true, writerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-opus-5-5' } };
    const p = (await propose(r, 'c1', chatWith(r, 'c1'), { entry: 'presentation', title: 'Deck' }))!;
    r.oneSeat = { standIns: true, plan: { ok: true, writerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-haiku-5-5' } };
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).body).toMatchObject({ code: 'helper_unavailable', error: "this helper's models changed; check the card again" });
    r.oneSeat = { standIns: false, plan: { ok: true, writerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-opus-5-5' } };
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).body).toMatchObject({ code: 'helper_unavailable' });
    expect(r.launcher.launched).toHaveLength(0);
    const two = rig();
    two.oneSeat = { standIns: true, plan: { ok: false, blocker: 'never consulted with two helpers' } };
    const q = (await propose(two, 'c1', chatWith(two, 'c1'), { entry: 'presentation', title: 'Deck' }))!;
    expect(q.helpers?.seats).toHaveLength(2);
    expect(q.helpers?.check).toBeUndefined();
    expect((await two.svc.decide('c1', q.pid, { decision: 'go' }, ME, 'i1')).code).toBe(200);
    expect(two.launcher.launched).toHaveLength(1);
  });

  // Two names for one CLI write and check nothing between them (`core/seat-login.ts`).
  const PROFILE = `claude#studio_${'a'.repeat(32)}`;
  it('two helpers of one CLI are one helper: the card takes the one-helper path, never a second name as the checker', async () => {
    const r = rig();
    r.roster = [{ key: 'claude', name: 'Claude Code' }, { key: PROFILE, name: 'Claude review' }];
    r.oneSeat = { standIns: true, plan: { ok: true, writerModel: 'claude-sonnet-5-5', reviewerModel: 'claude-opus-5-5' } };
    const p = (await propose(r, 'c1', chatWith(r, 'c1'), { entry: 'presentation', title: 'Deck' }))!;
    expect(p.blocked).toBeNull();
    expect(p.helpers).toMatchObject({ seats: ['claude'], check: { kind: 'same_cli_different_model' } });
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).code).toBe(200);
    expect(r.launcher.launched[0]!.resolution.helpers?.seats).toEqual(['claude']);
  });

  it('with a third helper the checker is the one on another CLI, and picking the pair by hand is refused with the reason', async () => {
    const r = rig();
    r.roster = [{ key: 'claude', name: 'Claude Code' }, { key: PROFILE, name: 'Claude review' }, { key: 'codex', name: 'Codex' }];
    const p = (await propose(r, 'c1', chatWith(r, 'c1'), { entry: 'presentation', title: 'Deck' }))!;
    expect(p.helpers?.seats).toEqual(['claude', 'codex']);
    const bad = await r.svc.decide('c1', p.pid, { decision: 'go', edits: { helpers: ['claude', PROFILE] } }, ME, 'i1');
    expect(bad.body).toMatchObject({ error: "Claude review runs the same CLI as Claude Code, so it can't check that work independently: pick a helper that runs a different CLI" });
    expect(r.launcher.launched).toHaveLength(0);
    // A record that runs another CLI's program is that CLI too.
    r.roster = [{ key: 'claude', name: 'Claude Code' }, { key: 'mine', name: 'Mine', runs: 'claude' }, { key: 'codex', name: 'Codex' }];
    expect((await propose(r, 'c1', chatWith(r, 'c1'), { entry: 'presentation', title: 'Deck 2' }))!.helpers?.seats).toEqual(['claude', 'codex']);
  });

  it('one helper with no second model, or an engine that takes no stand-ins for the job, stays blocked with the reason (never a same-model check)', async () => {
    const r = rig();
    r.roster = [{ key: 'claude', name: 'Claude Code' }];
    const t = chatWith(r, 'c1');
    r.oneSeat = { standIns: true, plan: { ok: false, blocker: 'Claude Code offers only one model, so a check by Claude Code would not be a different model' } };
    const p = (await propose(r, 'c1', t, { entry: 'presentation', title: 'Deck' }))!;
    expect(p.helpers).toBeNull();
    expect(p.blocked).toBe('Needs a second helper to check it: Claude Code offers only one model, so a check by Claude Code would not be a different model. Sign in a second helper.');
    // Stand-ins allowed for another workflow than the one this card launches: still blocked.
    r.oneSeat = { standIns: true, only: 'interactive-chat', plan: { ok: true, writerModel: 'a', reviewerModel: 'b' } };
    expect((await propose(r, 'c1', chatWith(r, 'c1'), { entry: 'presentation', title: 'Deck 1' }))!.blocked).toBe('Needs a second helper to check it');
    r.oneSeat = { standIns: false, plan: { ok: true, writerModel: 'a', reviewerModel: 'b' } };
    const q = (await propose(r, 'c1', chatWith(r, 'c1'), { entry: 'presentation', title: 'Deck 2' }))!;
    expect(q.blocked).toBe('Needs a second helper to check it');
    expect((await r.svc.decide('c1', q.pid, { decision: 'go' }, ME, 'i1')).body).toMatchObject({ code: 'proposal_blocked' });
  });

  it('a missing second helper is lifted by choosing two; the decided card shows what was accepted', async () => {
    const r = rig();
    r.roster = [{ key: 'claude', name: 'Claude Code' }];
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation', title: 'Original' }))!;
    expect(p.blocked).toBe('Needs a second helper to check it');
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).body).toMatchObject({ code: 'proposal_blocked' });
    r.roster = [{ key: 'claude', name: 'Claude Code' }, { key: 'pi', name: 'Pi' }];
    const go = await r.svc.decide('c1', p.pid, { decision: 'go', edits: { helpers: ['claude', 'pi'], title: 'Edited' } }, ME, 'i1');
    expect(go.code).toBe(200);
    expect(go.body).toMatchObject({ view: { state: 'decided', proposal: { what: { title: 'Edited' }, helpers: { seats: ['claude', 'pi'] }, blocked: null } } });
    // A retry answers the same, edited card.
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).body).toMatchObject({ view: { proposal: { what: { title: 'Edited' } } } });
  });

  it('two chats refining one document at once start ONE revision (the document lock and its live run)', async () => {
    const r = rig();
    r.launcher.stayLive = true;
    const ta = chatWith(r, 'ca', { open: 'mikes/coverage-deck' });
    const tb = chatWith(r, 'cb', { open: 'mikes/coverage-deck' });
    const pa = (await propose(r, 'ca', ta, { refine: 'mikes/coverage-deck', ask: 'a' }))!;
    const pb = (await propose(r, 'cb', tb, { refine: 'mikes/coverage-deck', ask: 'b' }))!;
    const [a, b] = await Promise.all([r.svc.decide('ca', pa.pid, { decision: 'go' }, ME, 'i1'), r.svc.decide('cb', pb.pid, { decision: 'go' }, ME, 'i1')]);
    expect([a.code, b.code].sort()).toStrictEqual([200, 409]);
    expect([a, b].find((x) => x.code === 409)?.body).toMatchObject({ code: 'document_busy' });
    expect(r.launcher.launched).toHaveLength(1);
  });

  it('an interrupted Go whose helper signed out resumes with two working helpers chosen now (and nothing else changed)', async () => {
    const r = rig();
    const t = chatWith(r, 'c1', { words: 'a deck titled Keep' });
    const p = (await propose(r, 'c1', t, { entry: 'presentation', title: 'Keep' }))!;
    r.records.get('c1')!.push({ at: 3, turnId: t, kind: 'proposal_accepting', pid: p.pid, actor: 'maria', edits: null, resolution: p, identity: { artifactRef: '_unfiled/keep', runId: proposalRunId(p.pid) } });
    r.roster = [{ key: 'claude', name: 'Claude Code' }, { key: 'pi', name: 'Pi' }];
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).body).toMatchObject({ code: 'helper_unavailable' });
    expect((await r.svc.decide('c1', p.pid, { decision: 'go', edits: { title: 'Changed' } }, ME, 'i1')).body).toMatchObject({ code: 'edits_invalid' });
    const go = await r.svc.decide('c1', p.pid, { decision: 'go', edits: { helpers: ['claude', 'pi'] } }, ME, 'i1');
    expect(go.code).toBe(200);
    expect(go.body).toMatchObject({ view: { proposal: { what: { title: 'Keep' }, helpers: { seats: ['claude', 'pi'] } } } });
    expect(r.launcher.launched[0]?.identity.runId).toBe(proposalRunId(p.pid));
  });

  it('a stub dispatch found after a crash is adopted and recorded as a stub', async () => {
    const r = rig();
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation' }))!;
    const identity = { artifactRef: '_unfiled/x', runId: proposalRunId(p.pid) };
    r.records.get('c1')!.push({ at: 3, turnId: t, kind: 'proposal_accepting', pid: p.pid, actor: 'maria', edits: null, resolution: p, identity });
    // The launcher already has it, and is the test configuration's stub.
    Object.assign(r.launcher, { stub: true });
    r.launcher.launched.push({ kind: 'create', pid: p.pid, chatId: 'c1', actor: ME, identity, resolution: p });
    const go = await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    expect(go.body).toMatchObject({ view: { state: 'decided', result: { adopted: true, stub: true } } });
    const decided = r.records.get('c1')!.find((x) => x.kind === 'proposal_decided');
    expect(decided).toMatchObject({ result: { adopted: true, stub: true } });
    expect(r.launcher.launched).toHaveLength(1);
  });

  it('a failed launch keeps accepting (with the view); Go again starts it once; a crash-adopted stub stays a stub', async () => {
    const r = rig();
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation' }))!;
    r.launcher.fail = 'engine down';
    const failed = await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    expect(failed).toMatchObject({ code: 502, body: { code: 'launch_failed', view: { state: 'accepting' } } });
    r.launcher.fail = null;
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).code).toBe(200);
    expect(r.launcher.launched).toHaveLength(1);
    // Adoption reports the launcher's stub flag.
    const stubReg = new LaunchOnceRegistry();
    const stub: ProposalDispatcher = { stub: true, find: async () => true, launch: async () => undefined };
    stubReg.register('create', stub);
    expect(await stubReg.find('create', { artifactRef: null, runId: 'x' })).toStrictEqual({ stub: true });
  });

  it('every refusal after the accepting write names that record (crew#1695)', async () => {
    const r = rig();
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation' }))!;
    r.launcher.fail = 'engine down';
    const failed = await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    const accepting = r.records.get('c1')!.filter((x) => x.kind === 'proposal_accepting');
    expect(accepting).toHaveLength(1);
    expect(failed).toMatchObject({ code: 502, body: { code: 'launch_failed', acceptingAt: accepting[0]!.at } });
    // A typed launch refusal (it reopens the card) names it too.
    r.launcher.fail = null;
    const refusing: ProposalDispatcher = { find: async () => false, launch: async () => { throw new LaunchRefusal(409, { code: 'power_unavailable', error: 'no power here' }); } };
    const reg = (r.svc as unknown as { deps: ChatProposalDeps }).deps.registry;
    reg.register('create', refusing);
    const refused = await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    const second = r.records.get('c1')!.filter((x) => x.kind === 'proposal_accepting');
    expect(second).toHaveLength(2);
    expect(refused).toMatchObject({ code: 409, body: { code: 'power_unavailable', acceptingAt: second[1]!.at } });
    // The rig's clock never moves: each Go's record is still told apart (xreview r2).
    expect(second[1]!.at).toBeGreaterThan(second[0]!.at);
  });

  it('a chat that ended is refused without its id (crew#1745)', async () => {
    const r = rig();
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation' }))!;
    r.instances.set('c1', 'i2');
    const out = await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    expect(out).toMatchObject({ code: 409, body: { code: 'chat_gone', error: CHAT_ENDED } });
    expect(JSON.stringify(out.body)).not.toContain('c1');
    expect(CHAT_ENDED).toMatch(/new chat/u);
  });

  it('a chat closed and its id reused mid-accept: nothing is recorded on the new chat and nothing starts', async () => {
    const r = rig();
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation' }))!;
    let release!: () => void;
    r.hold.runs = new Promise<void>((res) => { release = res; });
    const pending = r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    await new Promise((res) => setTimeout(res, 10));
    // The id is reused: a new instance with its own (empty) transcript.
    r.instances.set('c1', 'i2');
    r.records.set('c1', []);
    r.hold.runs = null;
    release();
    expect(await pending).toMatchObject({ code: 409, body: { code: 'chat_gone' } });
    expect(r.records.get('c1')).toStrictEqual([]);
    expect(r.launcher.launched).toHaveLength(0);
  });
});

describe('the fence', () => {
  it('another opening is not a close: nothing of a block is left in the reply', () => {
    const text = 'I can make that.\n```wicked-make\n{"entry":"broken"\n```wicked-make\n{"entry":"presentation"}\n```\nDone.';
    const out = splitMakeBlocks(text);
    expect(out.text).toBe('I can make that.\nDone.');
    expect(out.text).not.toContain('presentation');
    // The first opening's body runs to the one real close: one (unparseable) block, nothing truncated.
    expect(out.blocks).toHaveLength(1);
    expect(out.truncated).toBe(false);
  });

  it('a decisions block left open never eats a make block: neither shows', async () => {
    const { splitDecisionsBlock } = await import('../src/decisions/chat-recorder.js');
    const text = 'Sure.\n```wicked-decisions\n{"items":[]\n```wicked-make\n{"entry":"presentation"}\n```\n';
    const d = splitDecisionsBlock(text);
    expect(d.text).toBe('Sure.');
    expect(splitMakeBlocks(d.text).text).toBe('Sure.');
  });
});

describe('r3', () => {
  it('a reply that folds before its own turn is recorded still gets its card (waits for the turn; not suppressed by an older card)', async () => {
    const r = rig();
    const t1 = chatWith(r, 'c1');
    await propose(r, 'c1', t1, { entry: 'presentation', title: 'Older' });
    // Turn 2's reply arrives before the route wrote turn 2's user and context records.
    r.svc.onReply({ chat: 'c1', cliKey: 'claude', turnId: 't-new', ok: true, blocks: [JSON.stringify({ entry: 'presentation', title: 'Newer' })] });
    await new Promise((res) => setTimeout(res, 50));
    r.records.get('c1')!.push({ at: 5, turnId: 't-new', kind: 'user', text: 'a deck', seats: ['claude'], owner: true });
    await r.svc.settled();
    const f = foldProposals(r.records.get('c1')!);
    expect(f.get('c1:t-new')?.state).toBe('open');
    expect(f.get(`c1:${t1}`)?.state).toBe('superseded');
  });

  it('the chat lock is the chat instance: an ended chat answered through its archived alias still waits for its first name', async () => {
    const r = rig();
    r.launcher.stayLive = true;
    const t1 = chatWith(r, 'c1');
    const p1 = (await propose(r, 'c1', t1, { entry: 'presentation', title: 'one' }))!;
    const t2 = chatWith(r, 'c1');
    const p2 = (await propose(r, 'c1', t2, { entry: 'presentation', title: 'two' }))!;
    // p1 was interrupted (accepting); the chat ended and its records are reachable under an alias with the SAME instance.
    r.records.get('c1')!.push({ at: 3, turnId: t1, kind: 'proposal_accepting', pid: p1.pid, actor: 'maria', edits: null, resolution: p1, identity: { artifactRef: '_unfiled/one', runId: proposalRunId(p1.pid) } });
    r.records.set('c1--9', r.records.get('c1')!);
    r.instances.set('c1--9', 'i1');
    r.chats.set('c1--9', r.chats.get('c1')!);
    const [a, b] = await Promise.all([r.svc.decide('c1', p1.pid, { decision: 'go' }, ME, 'i1'), r.svc.decide('c1--9', p2.pid, { decision: 'go' }, ME, 'i1')]);
    expect([a.code, b.code].sort()).toStrictEqual([200, 409]);
    expect(r.launcher.launched).toHaveLength(1);
  });

  it('an interrupted refine whose document moved after a newer proposal exists is superseded, never re-opened', async () => {
    const r = rig();
    const t1 = chatWith(r, 'c1', { open: 'mikes/coverage-deck' });
    const p1 = (await propose(r, 'c1', t1, { refine: 'mikes/coverage-deck', ask: 'x' }))!;
    r.records.get('c1')!.push({ at: 3, turnId: t1, kind: 'proposal_accepting', pid: p1.pid, actor: 'maria', edits: null, resolution: p1, identity: { artifactRef: 'mikes/coverage-deck', runId: proposalRunId(p1.pid) } });
    const t2 = chatWith(r, 'c1');
    await propose(r, 'c1', t2, { entry: 'presentation', title: 'newer' });
    doc('mikes', 'coverage-deck', 3);
    const before = r.records.get('c1')!.length;
    expect(await r.svc.decide('c1', p1.pid, { decision: 'go' }, ME, 'i1')).toMatchObject({ code: 409, body: { code: 'proposal_superseded', view: { state: 'superseded' } } });
    // Recorded once (so every reader folds it superseded), never accepted or launched.
    expect(r.records.get('c1')!.slice(before).map((x) => x.kind)).toStrictEqual(['proposal']);
    expect(foldProposals(r.records.get('c1')!).get(p1.pid)?.state).toBe('superseded');
    expect(r.launcher.launched).toHaveLength(0);
  });

  it('an attachment source is stored by its id (any spelling the seat wrote), and Go finds it still attached', async () => {
    const r = rig();
    r.attachments = [{ id: 'att-1', name: 'notes.pdf' }];
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation', sources: ['attachment: att-1', 'attachment:att-1'] }))!;
    expect(p.sources).toStrictEqual([{ token: 'attachment:att-1', label: 'notes.pdf', status: 'ok' }]);
    expect((await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1')).code).toBe(200);
  });

  it('the digest turns create or demo on only with a catalog entry to name', () => {
    const r = rig();
    const d = r.svc.digest();
    expect([d.create, d.demo]).toStrictEqual([true, true]);
    for (const catalog of [[], CATALOG_SEEDS.filter((c) => c.launch.kind === 'demo'), CATALOG_SEEDS.filter((c) => c.launch.kind === 'document')]) {
      const svc = new ChatProposals({ ...(r.svc as unknown as { deps: ChatProposalDeps }).deps, catalog });
      const g = svc.digest();
      expect(g.create).toBe(catalog.some((c) => c.launch.kind === 'document'));
      expect(g.demo).toBe(catalog.some((c) => c.launch.kind === 'demo'));
    }
  });

  it('run ids: a custom id keeps its case and matches exactly; a short named id works; a uuid matches in capitals', async () => {
    const r = rig();
    r.runs = [run('Run_Alpha'), run('run_alpha'), run('x'), run('29bbbfb1-aaaa-4000-8000-000000000001')];
    const t = chatWith(r, 'c1', { namedRuns: ['Run_Alpha', 'run_alpha', 'x', '29bbbfb1-aaaa-4000-8000-000000000001'] });
    const p = await propose(r, 'c1', t, { entry: 'presentation', sources: ['run:Run_Alpha', 'run:x', 'run:29BBBFB1'] });
    expect(p?.sources.map((s) => [s.token, s.status])).toStrictEqual([
      ['run:Run_Alpha', 'ok'],
      ['run:x', 'ok'],
      ['run:29bbbfb1-aaaa-4000-8000-000000000001', 'ok'],
    ]);
    // A custom id's prefix is not it; a full uuid in capitals wins over a longer id it prefixes.
    r.runs.push(run('29bbbfb1-aaaa-4000-8000-000000000001-2'));
    const t2 = chatWith(r, 'c2', { namedRuns: ['Run_Alpha', '29bbbfb1-aaaa-4000-8000-000000000001', '29bbbfb1-aaaa-4000-8000-000000000001-2'] });
    const q = await propose(r, 'c2', t2, { entry: 'presentation', sources: ['run:Run_Al', 'run:29BBBFB1-AAAA-4000-8000-000000000001'] });
    expect(q?.sources.map((s) => [s.token, s.status])).toStrictEqual([
      ['run:Run_Al', 'struck'],
      ['run:29bbbfb1-aaaa-4000-8000-000000000001', 'ok'],
    ]);
  });

  it('a complete uuid is exact-only: absent, it never selects a longer id it prefixes (even added by the person)', async () => {
    const r = rig();
    r.runs = [run('29bbbfb1-1111-4000-8000-000000000001-2')];
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation', sources: ['chat'] }))!;
    const go = await r.svc.decide('c1', p.pid, { decision: 'go', edits: { sources: ['chat', 'run:29bbbfb1-1111-4000-8000-000000000001'] } }, ME, 'i1');
    expect(go).toMatchObject({ code: 400, body: { code: 'edits_invalid' } });
    expect(r.launcher.launched).toHaveLength(0);
  });

  it('the seat is told the same loopback hosts the resolver accepts', async () => {
    const { chatMakeLines } = await import('../src/api/chat-scope.js');
    const { LOCAL_HOSTS } = await import('../src/api/chat-proposals.js');
    const text = chatMakeLines({ create: false, refine: false, theme: false, demo: true, entries: [{ id: 'demo-video', title: 'Demo video', kind: 'demo', outcome: 'x' }] }).join('\n');
    for (const h of LOCAL_HOSTS) expect(text).toContain(h);
  });

  it('a bracketed IPv6 localhost address the person gave is theirs, with or without punctuation after it', async () => {
    const r = rig();
    for (const words of ['Record http://[::1]:5173/app', 'Record http://[::1]:5173/app.']) {
      const id = `v6-${words.length}`;
      const t = chatWith(r, id, { words });
      expect((await propose(r, id, t, { entry: 'demo-video', url: 'http://[::1]:5173/app', audience: 'a', show: 's' }))?.blocked, words).toBeNull();
    }
  });
});

describe('the fold (r2)', () => {
  it('an older proposal re-resolved after a newer one exists is superseded, never re-opened over it', () => {
    const p = (pid: string): ArtifactProposal => ({ pid, chatId: 'c1', turnId: pid.split(':')[1]!, kind: 'refine', seat: 'claude', what: { entry: null, title: 'D', label: 'Change · D', outcome: null }, brief: null, reason: null, sources: [], repos: [], helpers: null, time: null, stops: null, filedIn: { projectId: null, label: 'x' }, blocked: null });
    const f = foldProposals([
      { at: 1, turnId: 't1', kind: 'proposal', proposal: p('c1:t1') },
      { at: 2, turnId: 't1', kind: 'proposal_accepting', pid: 'c1:t1', actor: 'm', edits: null, resolution: p('c1:t1'), identity: { artifactRef: null, runId: 'r' } },
      { at: 3, turnId: 't2', kind: 'proposal', proposal: p('c1:t2') },
      { at: 4, turnId: 't1', kind: 'proposal', proposal: p('c1:t1') },
    ]);
    expect(f.get('c1:t1')?.state).toBe('superseded');
    expect(f.get('c1:t2')?.state).toBe('open');
  });
});

// crew#1779: a check over the chat's started jobs reads the run list once, never one engine read per job.
describe('job liveness reads one run list', () => {
  function startedJobs(r: Rig, chatId: string, statuses: string[]): string[] {
    const ids: string[] = [];
    statuses.forEach((status, i) => {
      const id = `job-run-${i}`;
      const pid = `${chatId}:job${i}`;
      const t = chatWith(r, chatId);
      const proposal = { pid, chatId, turnId: t, kind: 'create', what: { entry: 'presentation', title: `job ${i}`, label: `Job ${i}`, outcome: null } } as unknown as ArtifactProposal;
      r.records.get(chatId)!.push(
        { at: 2, turnId: t, kind: 'proposal', proposal } as unknown as ChatTranscriptRecord,
        { at: 3, turnId: t, kind: 'proposal_decided', pid, actor: 'maria', decision: 'go', result: { runId: id, artifactRef: null, adopted: false, stub: false } } as unknown as ChatTranscriptRecord,
      );
      ids.push(id);
      r.runs.push(run(id, { status }));
    });
    return ids;
  }
  function countedRuns(r: Rig): { reads: number } {
    const n = { reads: 0 };
    const deps = (r.svc as unknown as { deps: ChatProposalDeps }).deps;
    const read = deps.runs;
    deps.runs = async () => {
      n.reads += 1;
      return read();
    };
    deps.registry.register('create', { find: async () => false, launch: async () => undefined, live: liveInRuns });
    return n;
  }

  it('liveJobOf names the live job after one run-list read, however many jobs the chat started', async () => {
    const r = rig();
    const n = countedRuns(r);
    startedJobs(r, 'c1', ['completed', 'cancelled', 'failed', 'completed', 'executing']);
    expect(await r.svc.liveJobOf('c1')).toBe('Job 4');
    expect(n.reads).toBe(1);
  });

  it('liveJobOf reads nothing for a chat that started no job, and null when every job ended', async () => {
    const r = rig();
    const n = countedRuns(r);
    chatWith(r, 'quiet');
    expect(await r.svc.liveJobOf('quiet')).toBeNull();
    expect(n.reads).toBe(0);
    startedJobs(r, 'c2', ['completed', 'failed']);
    expect(await r.svc.liveJobOf('c2')).toBeNull();
    expect(n.reads).toBe(1);
  });

  it("Go's busy check reads the run list once for every started job of the chat", async () => {
    const r = rig();
    const n = countedRuns(r);
    startedJobs(r, 'c1', ['completed', 'cancelled', 'executing']);
    const t = chatWith(r, 'c1');
    const p = (await propose(r, 'c1', t, { entry: 'presentation', title: 'x' }))!;
    n.reads = 0;
    const go = await r.svc.decide('c1', p.pid, { decision: 'go' }, ME, 'i1');
    expect(go).toMatchObject({ code: 409, body: { code: 'chat_busy' } });
    expect(n.reads).toBe(1);
  });
});
