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
import type { LaunchRunInput, SharedChangedFrame } from '../src/core/types.js';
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
    expect(sharedChangeOfAudit({ action: 'run.delivered', runId: 'run-1', detail: { url: 'https://example.test/pr/1' } })).toEqual({ type: 'sharedChanged', kind: 'run', session: 'run-1' });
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

  it('shared changes reach the team; a private chat\'s job and decision reach only its opener', async ({ onTestFinished }) => {
    const armed = crewStateHome();
    vi.stubEnv('WICKED_MEMORY_EMBEDDER', 'hash');
    const scratch = mkdtempSync(join(tmpdir(), 'shared-changes-'));
    const home = join(scratch, 'state-home');
    mkdirSync(home);
    setCrewStateHome(home);
    vi.stubEnv('WICKED_CREW_SYSTEM_SETTINGS', join(scratch, 'settings.json'));
    onTestFinished(() => { vi.unstubAllEnvs(); setCrewStateHome(armed); removeScratch(scratch); });
    const tokensPath = join(scratch, 'tokens.json');
    const token = (name: Who, id: string, trust: string) => ({ sha256: tokenHash(`${name}-token`), actor: { id, kind: 'human', trust } });
    writeFileSync(tokensPath, JSON.stringify({ tokens: [token('owner', 'maria', 'operator'), token('other', 'sam', 'operator'), token('observer', 'watcher', 'observer'), token('admin', 'root', 'admin')] }));
    const launches: LaunchRunInput[] = [];
    const mk = (id: string, problem: string) => ({ session: { id, status: 'completed', problem, title: 'job', created_at: Date.now(), archived_at: null, extra_write_roots: [], project_id: 'p1', workflow_id: null, repo_ref: null, mode: 'shared' }, units: [] });
    const adapter = withRunViews({
      dbPath: join(home, 'core.db'), projectsSupported: () => true, getSettings: async () => ({}), ping: async () => 'ok',
      onLaunch: () => () => undefined, onEvent: () => () => undefined,
      listRepos: async () => [], projectGet: async () => null, projectList: async () => [], projectMembers: async () => [],
      launchRun: async (input: LaunchRunInput) => { launches.push(input); return input.sessionId!; },
      proposePlan: async () => ({ ok: true }), confirmGate: async () => 'awaiting_human',
      sessions: async () => launches.map((i) => i.sessionId!), sessionsDetail: async () => launches.map((i) => mk(i.sessionId!, i.problem)),
      runEvents: async () => [], workOutput: async () => 'out', archiveRun: async () => true,
      listWorkflows: () => BUILTIN_WORKFLOWS, workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }), getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id), catalog: async () => [],
      listPresets: async () => [], supportsPowerMode: () => false, chatClose: async () => undefined, cancelRun: async () => undefined, chatList: async () => [], onboardedRepoOf: () => undefined,
    }) as unknown as CoreAdapter;
    const app = await createServer(adapter, { seats: { signedIn: (k: string) => k === 'claude' }, evalStoreRoot: join(scratch, 'evals'), projectEvents: { disabled: true }, interactiveWsRelay: { disabled: true }, stallWatchdog: { enabled: false }, skills: { disabled: true }, auth: { mode: 'required', tokensPath }, auditPath: join(scratch, 'audit.log') });
    const sockets: WebSocket[] = [];
    onTestFinished(async () => { for (const ws of sockets) ws.terminate(); await app.close(); });
    await app.ready();
    const as = (w: Who, method: 'POST' | 'PUT' | 'GET', path: string, payload?: Record<string, unknown>) =>
      app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${w}-token` }, ...(payload !== undefined ? { payload } : {}) });

    const CHAT = 'shared-changes-private-chat';
    await as('owner', 'POST', '/chats', { chatId: CHAT, clis: ['claude'] });
    const PRIV = ((await as('owner', 'POST', `/chats/${CHAT}/messages`, { text: 'Answer here in chat.' })).json() as { runId: string }).runId;
    const SHARED = ((await as('owner', 'POST', '/runs', { problem: 'a shared job', clisJson: '[]' })).json() as { runId: string }).runId;
    expect(PRIV).toBeTruthy();
    expect(SHARED).toBeTruthy();

    // Two decisions in the ledger the daemon reads: one at the shared job's gate, one in the owner's private chat.
    const decision = (origin: Record<string, unknown>): DecisionRecord => ({
      op: 'record', v: 1, id: newDecisionId(), at: Date.now(), project_id: 'p1', host: 'gate',
      origin: { actor: { id: 'maria', kind: 'human', trust: 'operator' }, auth_mode: 'required', words: 'PRIVATE WORDS', message_sha256: 'x', proposal: null, words_source: 'typed', redacted: false, ...origin },
      labels: { deterministic: { template: null, exclusions: [], dgc: { durable: false, general: false, checkable: false }, recurrence: { count: 0, first_at: 0, projects: [] } } },
      derived: { statement: null, polarity: null, key: null, scope: 'project', steering_type: 'development' }, route: 'ledger',
    } as unknown as DecisionRecord);
    const open = decision({ run_id: SHARED });
    const mine = decision({ chat_id: CHAT, turn_id: 't1' });
    const mineByRun = decision({ run_id: PRIV });
    const seed = new DecisionLedger();
    for (const r of [open, mine, mineByRun]) seed.appendRecord(r);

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
});
