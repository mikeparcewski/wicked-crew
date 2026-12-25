// ws output boundary (G17): nested stream and team frames must not cross to recipients who may not read the run or chat.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { tokenHash } from '../src/api/auth.js';
import { createServer } from '../src/api/server.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent, LaunchRunInput } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';
import WebSocket from 'ws';
import { withRunViews } from './support/run-views.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';

describe('ws output boundary: nested frames reach only recipients who may read the run or chat', () => {
  const MARK = 'WSB-private-request-marker-4242';
  const WHO = ['owner', 'other', 'observer', 'admin'] as const;
  const out: string[] = [];
  const say = (...a: unknown[]) => { out.push(a.join('|')); };
  afterAll(() => { for (const l of out) process.stdout.write(`PROBE|${l}\n`); });
  const auth = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });

  it('team, interactive, project and chained frames: counts per recipient, positive controls, late joiner', async ({ onTestFinished }) => {
    const armedStateHome = crewStateHome();
    vi.stubEnv('WICKED_MEMORY_EMBEDDER', 'hash');
    const launches: LaunchRunInput[] = []; const listeners: Array<(e: CoreEvent) => void> = [];
    const scratch = mkdtempSync(join(tmpdir(), 'wsb-')); const home = join(scratch, 'state-home'); mkdirSync(home); setCrewStateHome(home);
    vi.stubEnv('WICKED_CREW_SYSTEM_SETTINGS', join(scratch, 'settings.json'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      setCrewStateHome(armedStateHome);
      removeScratch(scratch);
    });
    const tokensPath = join(scratch, 'tokens.json');
    writeFileSync(tokensPath, JSON.stringify({ tokens: [
      { sha256: tokenHash('owner-token'), actor: { id: 'maria', kind: 'human', trust: 'operator' } },
      { sha256: tokenHash('other-token'), actor: { id: 'sam', kind: 'human', trust: 'operator' } },
      { sha256: tokenHash('observer-token'), actor: { id: 'watcher', kind: 'human', trust: 'observer' } },
      { sha256: tokenHash('admin-token'), actor: { id: 'root', kind: 'human', trust: 'admin' } },
    ] }));
    const mk = (id: string, problem: string) => ({ session: { id, status: 'running', problem, title: problem.split('\n')[0], created_at: Date.now(), archived_at: null, extra_write_roots: [], project_id: 'p1', workflow_id: null, repo_ref: null, mode: 'shared' }, units: [] });
    const adapter = (): CoreAdapter => withRunViews({
      dbPath: join(home, 'core.db'), projectsSupported: () => true, getSettings: async () => ({}), ping: async () => 'ok',
      onLaunch: (): (() => void) => () => undefined,
      onEvent: (fn: (e: CoreEvent) => void): (() => void) => { listeners.push(fn); return () => undefined; },
      listRepos: async () => [], projectGet: async () => null, projectList: async () => [], projectMembers: async () => [],
      launchRun: async (input: LaunchRunInput) => { launches.push(input); return input.sessionId!; },
      proposePlan: async () => ({ ok: true }), confirmGate: async () => 'awaiting_human',
      sessions: async () => launches.map((i) => i.sessionId!), sessionsDetail: async () => launches.map((i) => mk(i.sessionId!, i.problem)),
      runEvents: async () => [], workOutput: async () => 'out',
      listWorkflows: () => BUILTIN_WORKFLOWS, workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }), getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id), catalog: async () => [],
      listPresets: async () => [], supportsPowerMode: () => false, chatClose: async () => undefined, cancelRun: async () => undefined, chatList: async () => [], onboardedRepoOf: () => undefined,
    }) as unknown as CoreAdapter;
    const app = await createServer(adapter(), { seats: { signedIn: (k: string) => k === 'claude' }, evalStoreRoot: join(scratch, 'evals'), projectEvents: { disabled: true }, interactiveWsRelay: { disabled: true }, stallWatchdog: { enabled: false }, skills: { disabled: true }, auth: { mode: 'required', tokensPath }, auditPath: join(scratch, 'audit.log') });
    const sockets: WebSocket[] = [];
    onTestFinished(async () => {
      for (const ws of sockets) ws.terminate();
      await app.close();
    });
    await app.ready();
    const CHAT = 'wsb-private-chat-0001';
    await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: CHAT, clis: ['claude'] }, ...auth('owner-token') });
    const sent = await app.inject({ method: 'POST', url: `/api/v1/chats/${CHAT}/messages`, payload: { text: `Answer here in chat. ${MARK}` }, ...auth('owner-token') });
    expect(sent.statusCode).toBeGreaterThanOrEqual(200);
    expect(sent.statusCode).toBeLessThan(300);
    const runIdOf = (body: unknown): string => {
      if (typeof body !== 'object' || body === null || !('runId' in body) ||
          typeof body.runId !== 'string' || !body.runId) throw new Error('Expected a run identifier');
      return body.runId;
    };
    const PRIV = runIdOf(sent.json());
    expect(PRIV).toBeTruthy();
    const job = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'SHARED-JOB wsb fix', clisJson: '[]' }, ...auth('owner-token') });
    expect(job.statusCode).toBeGreaterThanOrEqual(200);
    expect(job.statusCode).toBeLessThan(300);
    const SHARED = runIdOf(job.json());
    expect(SHARED).toBeTruthy();
    expect(PRIV).not.toBe(SHARED);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback listener');
    const port = address.port;
    const socks: Record<string, string[]> = {};
    for (const w of WHO) { const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?access_token=${w}-token`); sockets.push(ws); socks[w] = []; ws.on('message', (m) => socks[w]!.push(String(m))); await new Promise<void>((res, reject) => { ws.on('open', () => res()); ws.on('error', reject); }); }
    const emit = (f: unknown) => { for (const fn of listeners) fn(f as CoreEvent); };
    let n = 0; const team = (type: string, runId: string, extra: Record<string, unknown> = {}) => emit({ type: 'teamEvent', event: { event_id: ++n, event_type: `wicked.team.${type}`, payload: { run_id: runId, ...extra }, emitted_at: Date.now() }, project_id: 'p1' });
    // five types + other team rows for the PRIVATE run (the request text sits in the payload)
    team('path.started', PRIV, { cli: 'claude', request: MARK }); team('plan.proposed', PRIV, { steps: [{ instructions: `Answer: ${MARK}` }] }); team('plan.accepted', PRIV, { steps: [{ id: 'answer-1' }] });
    team('step.claimed', PRIV, { step_id: 'answer-1', note: MARK }); team('ledger.folded', PRIV, { summary: MARK }); team('step.completed', PRIV, { step_id: 'answer-1', output: 'the full answer text' }); team('member.joined', PRIV, { seat: 'claude' }); team('path.ended', PRIV, {});
    emit({ type: 'interactiveEvent', event: { event_type: 'wicked.interactive.doc.draft', payload: { project_id: 'p1', chat_id: CHAT, run_id: PRIV, text: MARK } } });
    emit({ type: 'projectActivity', project_id: 'p1', source: 'interactive', event_type: 'x', payload: { run_id: PRIV, chat: CHAT, text: MARK }, ts: 1 });
    emit({ type: 'runChained', session: 'some-other-run', from: PRIV, workflow: 'distill-learnings', project_id: 'p1' });
    emit({ type: 'mcpCallCompleted', record: { session: PRIV, tool: 't', args: MARK } });
    emit({ type: 'unitOutputDelta', session: PRIV, ord: 0, text: MARK });
    emit({ type: 'decisionChanged', id: 'd1', state: 'recorded', project_id: 'p1' }); // carries ids and state only (no text): not classifiable by run or chat id, residual W2
    // shared job + org level frames (positive controls)
    team('path.started', SHARED, { cli: 'claude' }); team('plan.proposed', SHARED, { steps: [{ instructions: 'SHARED-JOB wsb fix' }] }); team('step.completed', SHARED, { output: 'shared output' });
    emit({ type: 'unitCompleted', session: SHARED, unit: 0 });
    team('member.joined', 'engine-x-no-chat-record', { seat: 'codex' }); // a run with no chat link and no private mark
    emit({ type: 'projectActivity', project_id: 'p1', source: 'interactive', event_type: 'org', payload: { project_id: 'p1', note: 'org level' }, ts: 2 });
    await new Promise((r) => setTimeout(r, 700));
    // late joiner: connects after, expects no replay
    const late: string[] = []; const lw = new WebSocket(`ws://127.0.0.1:${port}/ws?access_token=other-token`); sockets.push(lw); lw.on('message', (m) => late.push(String(m))); await new Promise<void>((res, reject) => { lw.on('open', () => res()); lw.on('error', reject); });
    await new Promise((r) => setTimeout(r, 500));
    const stat = (frames: string[]) => ({ frames: frames.length, marker: frames.filter((g) => g.includes(MARK)).length, privRun: frames.filter((g) => g.includes(PRIV)).length, privChat: frames.filter((g) => g.includes(CHAT)).length, shared: frames.filter((g) => g.includes(SHARED)).length, org: frames.filter((g) => g.includes('org level')).length, noChatRun: frames.filter((g) => g.includes('engine-x-no-chat-record')).length });
    const st: Record<string, ReturnType<typeof stat>> = {}; for (const w of WHO) st[w] = stat(socks[w]!);
    for (const w of WHO) say('COUNTS', w, JSON.stringify(st[w]));
    say('COUNTS', 'late-joiner(other)', JSON.stringify(stat(late)));
    for (const w of ['other', 'observer', 'admin'] as const) { expect(st[w]!.marker, `${w} marker`).toBe(0); expect(st[w]!.privRun, `${w} private run id`).toBe(0); expect(st[w]!.privChat, `${w} private chat id`).toBe(0); }
    // positive controls
    expect(st['owner']!.marker).toBeGreaterThan(0); expect(st['owner']!.privRun).toBeGreaterThan(0); expect(st['owner']!.privChat).toBeGreaterThan(0);
    for (const w of WHO) { expect(st[w]!.shared, `${w} shared job frames`).toBeGreaterThan(0); expect(st[w]!.org, `${w} org frames`).toBe(1); expect(st[w]!.noChatRun, `${w} record-less engine run frame`).toBe(1); }
    expect(late.length).toBe(0);
  }, 120_000);
});
