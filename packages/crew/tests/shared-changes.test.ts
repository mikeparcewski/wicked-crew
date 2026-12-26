// Live notices for shared results: what each change announces, and who hears of it (never a private chat's work).
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';

import { tokenHash } from '../src/api/auth.js';
import { createServer } from '../src/api/server.js';
import { announcingEstate, announcingProjectBus, sharedChangeOfAudit, sharedChangeOfProjectFact } from '../src/api/shared-changes.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent, LaunchRunInput, SharedChangedFrame } from '../src/core/types.js';
import { busTesting } from '../src/core/bus.js';
import { broadcast } from '../src/events/bus.js';
import { DecisionLedger } from '../src/decisions/ledger.js';
import { newDecisionId } from '../src/decisions/land.js';
import type { DecisionRecord } from '../src/decisions/types.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import { withRunViews } from './support/run-views.js';
import { removeScratch } from './setup/scratch.js';

describe('what a change announces', () => {
  it('a recorded change names its kind and id, and none of its content', () => {
    expect(sharedChangeOfAudit({ action: 'schedule.saved', detail: { id: 'nightly', workflow: 'w', everyHours: 24 } })).toEqual({ type: 'sharedChanged', kind: 'schedule', id: 'nightly' });
    expect(sharedChangeOfAudit({ action: 'governance.rule.upserted', detail: { id: 'r1', statement: 'SECRET' } })).toEqual({ type: 'sharedChanged', kind: 'rule', id: 'r1' });
    expect(sharedChangeOfAudit({ action: 'apps.app.created', detail: { app: 'sales', projectId: 'p1', repoId: 'x' } })).toEqual({ type: 'sharedChanged', kind: 'app', id: 'sales', project_id: 'p1' });
    expect(sharedChangeOfAudit({ action: 'run.delivered', runId: 'run-1', detail: { url: 'https://example.test/pr/1' } })).toEqual({ type: 'sharedChanged', kind: 'run', run_id: 'run-1' });
  });

  it('personal work is not announced: an unaccepted app turn, a chat action, a helper choice, a job record with no job', () => {
    for (const action of ['apps.turn.launched', 'apps.turn.discarded', 'chat.lead.changed', 'chat.guidance.selected', 'chat.resumed', 'chat.scope.repo_picked', 'persona.saved', 'auth.token.mint']) {
      expect(sharedChangeOfAudit({ action, runId: 'r', detail: { app: 'a', id: 'x', chatId: 'c' } }), action).toBeNull();
    }
    expect(sharedChangeOfAudit({ action: 'run.delivered', detail: {} })).toBeNull();
    expect(sharedChangeOfAudit({ action: 'estate.proposal.submitted', detail: {} })).toBeNull();
  });

  it('a project fact names the project, a member fact its reference, an unnamed member nothing', async () => {
    expect(sharedChangeOfProjectFact('wicked.crew.project.created', { project_id: 'p1', name: 'NAME' })).toEqual({ type: 'sharedChanged', kind: 'project', id: 'p1', project_id: 'p1' });
    expect(sharedChangeOfProjectFact('wicked.crew.membership.attached', { project_id: 'p1', member: { kind: 'crew.repo', ref: 'repo-1' } })).toEqual({ type: 'sharedChanged', kind: 'member', project_id: 'p1', member: { kind: 'crew.repo', ref: 'repo-1' } });
    expect(sharedChangeOfProjectFact('wicked.crew.membership.detached', { project_id: 'p1', member: { kind: 'unknown', ref: 'm1' } })).toBeNull();
    expect(sharedChangeOfProjectFact('wicked.crew.decision.detected', { project_id: 'p1' })).toBeNull();
    const said: SharedChangedFrame[] = [];
    const emit = vi.fn(async () => true);
    await announcingProjectBus({ emit, dbPath: null, stop: async () => undefined }, (f) => said.push(f)).emit('wicked.crew.project.updated', { project_id: 'p1' }, 'k');
    expect(emit).toHaveBeenCalledOnce();
    expect(said).toHaveLength(1);
  });

  it('a landed estate write is announced; a read, a refused write, a write that changed nothing and a decision\'s own entry are not', async () => {
    const said: SharedChangedFrame[] = [];
    let answer: unknown = { id: 'p' };
    const call = announcingEstate<[string, Record<string, unknown>], unknown>(async () => { if (answer instanceof Error) throw answer; return answer; }, (f) => said.push(f));
    await call('proposal.submit', { payload: { content: 'x' } });
    expect(said).toEqual([{ type: 'sharedChanged', kind: 'proposal' }]);
    await call('proposal.submit', { payload: { rule: 'x', decision: { id: 'dec_1' } } });
    await call('memory.list', {});
    answer = { deleted_count: 0 };
    await call('memory.erase', { id: 'none' });
    answer = new Error('refused');
    await expect(call('memory.retire', { id: 'm' })).rejects.toThrow('refused');
    expect(said).toHaveLength(1);
    answer = { retired_count: 1 };
    await call('memory.retire', { id: 'm' });
    expect(said.at(-1)).toEqual({ type: 'sharedChanged', kind: 'memory' });
  });
});

describe('who hears of it, over real sockets', () => {
  const WHO = ['owner', 'other', 'observer', 'admin'] as const;
  type Who = (typeof WHO)[number];

  const PROJECT = { id: 'p1', name: 'P1', description: null, status: 'active', scope: 'project:p1', created_at: 1, updated_at: 1 };
  const BUS = '/shared-changes/bus.db';

  /** A sign-in daemon with four people. `relays`: with the project events and the interactive relay on. `kept`: a home an
   *  earlier daemon left behind. */
  async function daemon(onTestFinished: (fn: () => void | Promise<void>) => void, { relays = false, kept }: { relays?: boolean; kept?: string } = {}) {
    const armed = crewStateHome();
    vi.stubEnv('WICKED_MEMORY_EMBEDDER', 'hash');
    const scratch = kept ?? mkdtempSync(join(tmpdir(), 'shared-changes-'));
    const home = join(scratch, 'state-home');
    mkdirSync(home, { recursive: true });
    setCrewStateHome(home);
    vi.stubEnv('WICKED_CREW_SYSTEM_SETTINGS', join(scratch, 'settings.json'));
    onTestFinished(() => { vi.unstubAllEnvs(); setCrewStateHome(armed); if (kept === undefined) removeScratch(scratch); });
    const tokensPath = join(scratch, 'tokens.json');
    const token = (name: Who, id: string, trust: string) => ({ sha256: tokenHash(`${name}-token`), actor: { id, kind: 'human', trust } });
    writeFileSync(tokensPath, JSON.stringify({ tokens: [token('owner', 'maria', 'operator'), token('other', 'sam', 'operator'), token('observer', 'watcher', 'observer'), token('admin', 'root', 'admin')] }));
    const launches: LaunchRunInput[] = [];
    const mk = (id: string, problem: string) => ({ session: { id, status: 'completed', problem, title: 'job', created_at: Date.now(), archived_at: null, extra_write_roots: [], project_id: 'p1', workflow_id: null, repo_ref: null, mode: 'shared' }, units: [] });
    const adapter = withRunViews({
      dbPath: join(home, 'core.db'), ...(relays ? { busDbPath: BUS } : {}), projectsSupported: () => true, getSettings: async () => ({}), ping: async () => 'ok',
      onLaunch: () => () => undefined, onEvent: () => () => undefined,
      listRepos: async () => [], projectGet: async (id: string) => (id === 'p1' ? PROJECT : null), projectList: async () => [PROJECT], projectCreate: async () => PROJECT,
      projectMemberAttach: async (_p: string, kind: string, ref: string) => ({ member: { id: `m-${ref}`, project_id: 'p1', member_kind: kind, member_ref: ref, meta: null, attached_at: 1, attached_by: 'api' }, created: true }), projectMembers: async () => [],
      launchRun: async (input: LaunchRunInput) => { launches.push(input); return input.sessionId!; },
      proposePlan: async () => ({ ok: true }), confirmGate: async () => 'awaiting_human',
      sessions: async () => launches.map((i) => i.sessionId!), sessionsDetail: async () => launches.map((i) => mk(i.sessionId!, i.problem)),
      runEvents: async () => [], workOutput: async () => 'out', archiveRun: async () => true,
      listWorkflows: () => BUILTIN_WORKFLOWS, workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }), getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id), catalog: async () => [],
      listPresets: async () => [], supportsPowerMode: () => false, chatClose: async () => undefined, cancelRun: async () => undefined, chatList: async () => [], onboardedRepoOf: () => undefined,
    }) as unknown as CoreAdapter;
    const app = await createServer(adapter, { seats: { signedIn: (k: string) => k === 'claude' }, evalStoreRoot: join(scratch, 'evals'), ...(relays ? { projectEvents: { pollIntervalMs: 20 }, interactiveWsRelay: { pollIntervalMs: 20 } } : { projectEvents: { disabled: true }, interactiveWsRelay: { disabled: true } }), stallWatchdog: { enabled: false }, skills: { disabled: true }, auth: { mode: 'required', tokensPath }, auditPath: join(scratch, 'audit.log') });
    const sockets: WebSocket[] = [];
    onTestFinished(async () => { for (const ws of sockets) ws.terminate(); await app.close(); });
    await app.ready();
    const as = (w: Who, method: 'POST' | 'PUT' | 'GET', path: string, payload?: Record<string, unknown>) =>
      app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${w}-token` }, ...(payload !== undefined ? { payload } : {}) });

    const connect = async (): Promise<Record<Who, string[]>> => {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('expected a loopback listener');
      const heard: Record<Who, string[]> = { owner: [], other: [], observer: [], admin: [] };
      for (const w of WHO) {
        const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws?access_token=${w}-token`);
        sockets.push(ws);
        ws.on('message', (m) => heard[w].push(String(m)));
        await new Promise<void>((res, rej) => { ws.on('open', () => res()); ws.on('error', rej); });
      }
      return heard;
    };
    const stop = async (): Promise<void> => { for (const ws of sockets) ws.terminate(); await app.close(); };
    return { as, connect, stop, scratch };
  }
  /** A decision as crew records one. */
  const decision = (origin: Record<string, unknown>): DecisionRecord => ({
      op: 'record', v: 1, id: newDecisionId(), at: Date.now(), project_id: 'p1', host: 'gate',
      origin: { actor: { id: 'maria', kind: 'human', trust: 'operator' }, auth_mode: 'required', words: 'PRIVATE WORDS', message_sha256: 'x', proposal: null, words_source: 'typed', redacted: false, ...origin },
      labels: { deterministic: { template: null, exclusions: [], dgc: { durable: false, general: false, checkable: false }, recurrence: { count: 0, first_at: 0, projects: [] } } },
      derived: { statement: null, polarity: null, key: null, scope: 'project', steering_type: 'development' }, route: 'ledger',
    } as unknown as DecisionRecord);

  it('shared changes reach the team; a private chat\'s job and decision reach only its opener', async ({ onTestFinished }) => {
    const { as, connect } = await daemon(onTestFinished);
    const CHAT = 'shared-changes-private-chat';
    await as('owner', 'POST', '/chats', { chatId: CHAT, clis: ['claude'] });
    const PRIV = ((await as('owner', 'POST', `/chats/${CHAT}/messages`, { text: 'Answer here in chat.' })).json() as { runId: string }).runId;
    const SHARED = ((await as('owner', 'POST', '/runs', { problem: 'a shared job', clisJson: '[]' })).json() as { runId: string }).runId;
    expect(PRIV).toBeTruthy();
    expect(SHARED).toBeTruthy();

    // Two decisions in the ledger the daemon reads: one at the shared job's gate, one in the owner's private chat.
    const open = decision({ run_id: SHARED });
    const mine = decision({ chat_id: CHAT, turn_id: 't1' });
    const mineByRun = decision({ run_id: PRIV });
    const seed = new DecisionLedger();
    for (const r of [open, mine, mineByRun]) seed.appendRecord(r);

    const heard = await connect();

    for (const id of [open.id, mine.id, mineByRun.id]) expect((await as('owner', 'POST', `/decisions/${id}/dismiss`, { reason: 'one-off' })).statusCode, id).toBe(200);
    expect((await as('owner', 'POST', `/runs/${SHARED}/archive`, { archived: true })).statusCode).toBe(200);
    expect((await as('owner', 'POST', `/runs/${PRIV}/archive`, { archived: true })).statusCode).toBe(200);
    expect((await as('owner', 'PUT', '/schedules/nightly', { workflow: BUILTIN_WORKFLOWS[0]!.id, everyHours: 48 })).statusCode).toBe(200);
    // The owner's last frame is in: every earlier one has been written to every socket.
    await vi.waitFor(() => { for (const w of WHO) expect(heard[w].some((f) => f.includes('"kind":"schedule"')), w).toBe(true); }, { timeout: 10_000 });

    const has = (w: Who, s: string): boolean => heard[w].some((f) => f.includes(s));
    for (const w of ['owner', 'other', 'admin'] as const) expect(has(w, open.id), `${w}: the shared decision`).toBe(true);
    // Decisions are an operator's read, so an observer hears of none.
    expect(has('observer', 'decisionChanged')).toBe(false);
    for (const w of WHO) expect(heard[w].filter((f) => f.includes('sharedChanged') && f.includes(SHARED)), `${w}: the shared job`).toHaveLength(1);
    for (const id of [mine.id, mineByRun.id, PRIV]) {
      expect(has('owner', id), `owner: ${id}`).toBe(true);
      for (const w of ['other', 'observer', 'admin'] as const) expect(has(w, id), `${w}: ${id}`).toBe(false);
    }
    for (const w of WHO) expect(has(w, 'PRIVATE WORDS')).toBe(false);
  }, 120_000);

  const start = async (as: Awaited<ReturnType<typeof daemon>>['as'], chat: string): Promise<{ PRIV: string; SHARED: string }> => {
    await as('owner', 'POST', '/chats', { chatId: chat, clis: ['claude'] });
    const PRIV = ((await as('owner', 'POST', `/chats/${chat}/messages`, { text: 'Answer here in chat.' })).json() as { runId: string }).runId;
    const SHARED = ((await as('owner', 'POST', '/runs', { problem: 'a shared job', clisJson: '[]' })).json() as { runId: string }).runId;
    return { PRIV, SHARED };
  };
  const has = (heard: Record<Who, string[]>, w: Who, text: string): boolean => heard[w].some((f) => f.includes(text));

  it('after a restart the same people hear of the same decisions; one whose chat has no provable owner reaches nobody', async ({ onTestFinished }) => {
    const first = await daemon(onTestFinished);
    const CHAT = 'restart-private-chat';
    const { SHARED } = await start(first.as, CHAT);
    const open = decision({ run_id: SHARED });
    const mine = decision({ chat_id: CHAT, turn_id: 't1' });
    // A chat this daemon has no record of, and one of its own chats named by an instance that never existed.
    const unknownChat = decision({ chat_id: 'nobody-knows-this-chat' });
    const unknownInstance = decision({ chat_id: CHAT, chat_instance: 'never-was' });
    const ledger = new DecisionLedger();
    for (const r of [open, mine, unknownChat, unknownInstance]) ledger.appendRecord(r);
    await first.stop();

    const again = await daemon(onTestFinished, { kept: first.scratch });
    const heard = await again.connect();
    for (const id of [open.id, mine.id]) expect((await again.as('owner', 'POST', `/decisions/${id}/dismiss`, { reason: 'one-off' })).statusCode, id).toBe(200);
    // Not even the person the record names may act on one crew cannot prove is theirs.
    for (const id of [unknownChat.id, unknownInstance.id]) for (const w of WHO) {
      expect((await again.as(w, 'POST', `/decisions/${id}/dismiss`, { reason: 'one-off' })).statusCode, `${w} ${id}`).toBe(w === 'observer' ? 403 : 404);
    }
    // Said anyway (as the recorder says a decision it just wrote), it reaches nobody.
    for (const id of [unknownChat.id, unknownInstance.id]) broadcast({ type: 'decisionChanged', id, state: 'recorded', project_id: 'p1' } as unknown as CoreEvent);
    await again.as('owner', 'PUT', '/schedules/nightly', { workflow: BUILTIN_WORKFLOWS[0]!.id, everyHours: 48 });
    await vi.waitFor(() => { for (const w of WHO) expect(has(heard, w, '"kind":"schedule"'), w).toBe(true); }, { timeout: 10_000 });
    for (const w of ['owner', 'other', 'admin'] as const) expect(has(heard, w, open.id), w).toBe(true);
    expect(has(heard, 'observer', 'decisionChanged')).toBe(false);
    expect(has(heard, 'owner', mine.id)).toBe(true);
    for (const w of ['other', 'observer', 'admin'] as const) expect(has(heard, w, mine.id), w).toBe(false);
    for (const w of WHO) for (const id of [unknownChat.id, unknownInstance.id]) expect(has(heard, w, id), `${w} ${id}`).toBe(false);
  }, 120_000);

  it('with the project events and the interactive relay on: shared members and documents reach the team, a private chat\'s only its opener', async ({ onTestFinished }) => {
    // An in-memory bus, read and written the way the engine's is.
    const rows: Record<string, unknown>[] = [];
    const engine = {
      busRead: async (after: number, limit: number) => JSON.stringify({ rows: limit === 0 ? [] : rows.filter((r) => (r['event_id'] as number) > after).slice(0, limit), next: rows.length }),
      busEmit: async (json: string) => { const e = JSON.parse(json) as Record<string, unknown>; rows.push({ ...e, event_id: rows.length + 1, emitted_at: Date.now() }); return rows.length; },
    };
    const before = busTesting.unattached;
    busTesting.unattached = () => engine as never;
    onTestFinished(() => { busTesting.unattached = before; });
    const { as, connect } = await daemon(onTestFinished, { relays: true });
    const CHAT = 'relay-private-chat';
    const { PRIV, SHARED } = await start(as, CHAT);
    const heard = await connect();
    const attach = (kind: string, ref: string) => as('owner', 'POST', '/projects/p1/members', { kind, ref });
    for (const [kind, ref] of [['crew.run', SHARED], ['crew.run', PRIV], ['crew.chat', CHAT]] as const) expect((await attach(kind, ref)).statusCode, ref).toBe(201);
    const doc = (type: string, payload: Record<string, unknown>): void => {
      rows.push({ event_id: rows.length + 1, event_type: `wicked.interactive.${type}`, domain: 'wicked-interactive', subdomain: 'doc', payload: { project_id: 'p1', ...payload }, emitted_at: Date.now() });
    };
    doc('doc.created', { document_id: 'team-plan' });
    doc('version.created', { document_id: 'my-draft', version: 1, run_id: PRIV });
    doc('chat.posted', { document_id: 'my-draft', chat_id: CHAT, text: 'PRIVATE WORDS' });
    doc('version.created', { document_id: 'team-plan', version: 2 });
    await vi.waitFor(() => { for (const w of WHO) expect(heard[w].filter((f) => f.includes('interactiveEvent') && f.includes('team-plan')), w).toHaveLength(2); }, { timeout: 10_000 });
    for (const w of WHO) expect(heard[w].filter((f) => f.includes('"kind":"member"') && f.includes(SHARED)), w).toHaveLength(1);
    for (const secret of [PRIV, CHAT, 'my-draft', 'PRIVATE WORDS']) {
      expect(has(heard, 'owner', secret), secret).toBe(true);
      for (const w of ['other', 'observer', 'admin'] as const) expect(has(heard, w, secret), `${w}: ${secret}`).toBe(false);
    }
  }, 120_000);
});
