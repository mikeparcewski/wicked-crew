// Owner-only plain-chat runs (G16 privacy fix): the run a plain chat launches is its opener's, an explicit job is the project's.
// Real createServer under `auth: required`, real routes / search / run-timing hydration / review sampler; only the engine adapter is a stub.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';

import { tokenHash } from '../src/api/auth.js';
import { createServer } from '../src/api/server.js';
import { plainChatRunHidden } from '../src/api/chat-run-privacy.js';
import { RunTimingIndex } from '../src/api/run-timing-index.js';
import { ReviewService, collectRunFacts } from '../src/insights/review-service.js';
import { DecisionLedger } from '../src/decisions/ledger.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent, LaunchRunInput, RosterSeat, SessionView } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';

const armedStateHome = crewStateHome();
const armedSettings = process.env['WICKED_CREW_SYSTEM_SETTINGS'];
const SECRET = 'zebrafinch-quarterly-layoff-plan';
const JOB_TEXT = 'narwhal-release-checklist for the shared project';

describe('plain chat runs are owner-only; explicit jobs stay shared', () => {
  let scratch: string;
  let home: string;
  let app: FastifyInstance;
  let local: FastifyInstance;
  let legacy: FastifyInstance;
  const listeners: Array<(e: CoreEvent) => void> = [];
  let oldRun = '';
  let emitDuringLaunch: string | null = null;
  let boot: () => Promise<FastifyInstance> = async () => app;
  const launches: LaunchRunInput[] = [];
  let chatRun = '';
  let jobRun = '';

  const viewOf = (input: LaunchRunInput): SessionView => ({
    session: { id: input.sessionId!, status: 'completed', problem: input.problem, created_at: Date.now(), extra_write_roots: [] },
    units: [{ id: `${input.sessionId}-u1`, ord: 1, phase: 'answer-1', status: 'completed', instructions: JSON.stringify(input.plan ?? {}) }],
  }) as unknown as SessionView;

  const adapter = (): CoreAdapter => ({
    dbPath: join(home, 'core.db'),
    projectsSupported: () => true,
    getSettings: async () => ({}),
    ping: async () => 'ok',
    onLaunch: (): (() => void) => () => undefined,
    onEvent: (fn: (e: CoreEvent) => void): (() => void) => { listeners.push(fn); return () => undefined; },
    listRepos: async () => [{ id: 'r-crew', name: 'wicked-crew', root_path: join(scratch, 'repo-crew'), default_branch: 'main', registered_at: 1 }],
    projectGet: async () => null,
    projectList: async () => [],
    projectMembers: async () => [],
    launchRun: async (input: LaunchRunInput) => {
      launches.push(input);
      // A frame the engine emits DURING launch, before launchRun returns (the window before the durable launch record).
      if (emitDuringLaunch !== null) {
        // The real first frame: sessionStarted carries the whole first question (`problem`).
        for (const fn of listeners) fn({ type: 'sessionStarted', session: input.sessionId, problem: `${emitDuringLaunch} ${input.problem}`, status: 'executing' } as unknown as CoreEvent);
      }
      return input.sessionId!;
    },
    proposePlan: async () => ({ ok: true }),
    confirmGate: async () => 'awaiting_human',
    runView: async (id: string) => { const l = launches.find((x) => x.sessionId === id); return l === undefined ? null : viewOf(l); },
    sessions: async () => launches.map((input) => input.sessionId!),
    sessionsDetail: async () => launches.map(viewOf),
    runEvents: async () => [],
    workOutput: async () => null,
    listWorkflows: () => BUILTIN_WORKFLOWS,
    workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }),
    getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id),
    catalog: async () => [],
    listPresets: async () => [],
    supportsPowerMode: () => false,
    chatClose: async () => undefined,
    cancelRun: async () => undefined,
    chatList: async () => [],
    onboardedRepoOf: () => undefined,
  }) as unknown as CoreAdapter;

  const auth = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

  beforeAll(async () => {
    vi.spyOn(CoreAdapter, 'judgeCoverage').mockReturnValue(JSON.stringify({ covered: true, singleIdentity: false, authors: [], benched: [] }));
    scratch = mkdtempSync(join(tmpdir(), 'chat-path-run-privacy-'));
    home = join(scratch, 'state-home');
    mkdirSync(home);
    mkdirSync(join(scratch, 'repo-crew'));
    setCrewStateHome(home);
    process.env['WICKED_CREW_SYSTEM_SETTINGS'] = join(scratch, 'settings.json');
    const roster = CoreAdapter.roster() as RosterSeat[];
    vi.spyOn(CoreAdapter, 'roster').mockReturnValue(roster.map((s) => s.key === 'claude' ? { ...s, display_name: 'Claude' } : s));
    const tokensPath = join(scratch, 'tokens.json');
    writeFileSync(tokensPath, JSON.stringify({ tokens: [
      { sha256: tokenHash('owner-token'), actor: { id: 'maria', kind: 'human', trust: 'operator' } },
      { sha256: tokenHash('observer-token'), actor: { id: 'watcher', kind: 'human', trust: 'observer' } },
      { sha256: tokenHash('other-token'), actor: { id: 'sam', kind: 'human', trust: 'operator' } },
      { sha256: tokenHash('admin-token'), actor: { id: 'root', kind: 'human', trust: 'admin' } },
    ] }));
    const opts = {
      seats: { signedIn: (key: string) => key === 'claude' },
      evalStoreRoot: join(scratch, 'evals'),
      projectEvents: { disabled: true },
      interactiveWsRelay: { disabled: true },
      stallWatchdog: { enabled: false },
      skills: { disabled: true },
    } as const;
    // Same state home, trail and tokens: a fresh daemon boots over what the first one recorded (hydrates the ask-path markers).
    boot = async () => { const a = await createServer(adapter(), { ...opts, auth: { mode: 'required', tokensPath }, auditPath: join(scratch, 'audit.log') }); await a.ready(); return a; };
    app = await createServer(adapter(), { ...opts, auth: { mode: 'required', tokensPath }, auditPath: join(scratch, 'audit.log') });
    await app.ready();
    local = await createServer(adapter(), { ...opts, auth: { mode: 'off' }, auditPath: join(scratch, 'audit-local.log') });
    await local.ready();

    // maria's plain chat: her first message launches the chat's own run, through the real message route.
    const opened = await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'maria-chat', clis: ['claude'], repoRefs: ['r-crew'], accepts: ['job'] }, ...auth('owner-token') });
    expect(opened.statusCode, opened.body).toBe(201);
    const sent = await app.inject({ method: 'POST', url: '/api/v1/chats/maria-chat/messages', payload: { text: `what about the ${SECRET}?` }, ...auth('owner-token') });
    expect(sent.statusCode, sent.body).toBe(202);
    await vi.waitFor(() => expect(launches.length).toBeGreaterThan(0));
    chatRun = launches[0]!.sessionId!;
    // An OLD record: a chat opened and answered before the daemon ran with auth (auth off, no token, no real opener).
    const oldOpen = await local.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'old-chat', clis: ['claude'], repoRefs: ['r-crew'], accepts: ['job'] } });
    expect(oldOpen.statusCode, oldOpen.body).toBe(201);
    const oldSent = await local.inject({ method: 'POST', url: '/api/v1/chats/old-chat/messages', payload: { text: 'old record: the unicorn-merger memo' } });
    expect(oldSent.statusCode, oldSent.body).toBe(202);
    await vi.waitFor(() => expect(launches.length).toBeGreaterThan(1));
    oldRun = launches[1]!.sessionId!;
    // The same state home and launch trail, now under auth: required (a restart into team mode).
    legacy = await createServer(adapter(), { ...opts, auth: { mode: 'required', tokensPath }, auditPath: join(scratch, 'audit-local.log') });
    await legacy.ready();
    // sam's explicit job (a direct launch, no chat): a real project job.
    const job = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: JOB_TEXT, clisJson: '[]' }, ...auth('other-token') });
    expect([200, 201, 202], job.body).toContain(job.statusCode);
    jobRun = (job.json() as { sessionId?: string; id?: string; run?: { id?: string } }).sessionId ?? launches.at(-1)!.sessionId!;
    expect(jobRun).not.toBe(chatRun);
  }, 150_000);

  afterAll(async () => {
    await app.close();
    await local.close();
    await legacy.close();
    vi.restoreAllMocks();
    setCrewStateHome(armedStateHome);
    if (armedSettings === undefined) delete process.env['WICKED_CREW_SYSTEM_SETTINGS'];
    else process.env['WICKED_CREW_SYSTEM_SETTINGS'] = armedSettings;
    removeScratch(scratch);
  });

  const get = (url: string, token: string) => app.inject({ method: 'GET', url, ...auth(token) });
  const listed = async (token: string): Promise<string[]> => ((await get('/api/v1/runs', token)).json() as { runs: Array<{ session: { id: string } }> }).runs.map((r) => r.session.id);

  it('the first chat message really launched the chat run, as an ask-path run of that chat', async () => {
    expect(launches[0]!.problem).toContain(SECRET);
    const served = ((await get(`/api/v1/runs/${chatRun}`, 'owner-token')).json() as { run: { session: Record<string, unknown> } }).run.session;
    expect(served['ask_path']).toBe(true);
    expect(served['problem']).toContain(SECRET);
  });

  it('GET /runs: the owner sees her chat run; observer, other operator and admin do not; the job is listed to all', async () => {
    expect(await listed('owner-token')).toEqual(expect.arrayContaining([chatRun, jobRun]));
    for (const t of ['observer-token', 'other-token', 'admin-token']) {
      const ids = await listed(t);
      expect(ids, t).not.toContain(chatRun);
      expect(ids, t).toContain(jobRun);
      expect(JSON.stringify((await get('/api/v1/runs', t)).json()), t).not.toContain(SECRET);
    }
  });

  it('GET /runs/:id and its sub-reads: owner 200; others the same 404 as an unknown run; the job is readable by all', async () => {
    for (const path of ['', '/events', '/evidence', '/working-doc', '/gate', '/units/answer-1/output']) {
      const mine = await get(`/api/v1/runs/${chatRun}${path}`, 'owner-token');
      // The owner is never answered the hidden-run refusal (a route may still say 404 for its own reason, e.g. no open gate).
      expect(mine.body, `owner ${path}`).not.toBe(JSON.stringify({ error: 'Run not found' }));
      for (const t of ['observer-token', 'other-token', 'admin-token']) {
        const res = await get(`/api/v1/runs/${chatRun}${path}`, t);
        expect(res.statusCode, `${t} ${path}`).toBe(404);
        expect(res.body, `${t} ${path}`).toBe(JSON.stringify({ error: 'Run not found' }));
        expect(res.body, `${t} ${path}`).not.toContain(SECRET);
      }
    }
    const unknown = await get('/api/v1/runs/not-a-run', 'other-token');
    const hidden = await get(`/api/v1/runs/${chatRun}`, 'other-token');
    expect(hidden.statusCode).toBe(unknown.statusCode);
    expect(hidden.body).toBe(unknown.body);
    for (const t of ['observer-token', 'other-token', 'owner-token']) {
      const res = await get(`/api/v1/runs/${jobRun}`, t);
      expect(res.statusCode, t).toBe(200);
      expect(res.body).toContain(JOB_TEXT);
    }
  });

  it('search: the owner finds her chat run and chat transcript; other readers find neither; the job is found by all', async () => {
    const find = async (q: string, t: string) => JSON.stringify((await get(`/api/v1/search?q=${q}&limit=20`, t)).json());
    await vi.waitFor(async () => expect(await find('zebrafinch', 'owner-token')).toContain(chatRun));
    for (const t of ['observer-token', 'other-token', 'admin-token']) {
      const body = await find('zebrafinch', t);
      expect(body, t).not.toContain(chatRun);
      expect(body, t).not.toContain('maria-chat');
      expect(body, t).not.toContain(SECRET);
      expect(await find('narwhal', t), t).toContain(jobRun);
    }
  });

  it('the default project member list and the system snapshot leave out the hidden run', async () => {
    const members = async (t: string) => JSON.stringify((await get('/api/v1/projects/default/members', t)).json());
    expect(await members('owner-token')).toContain(chatRun);
    for (const t of ['observer-token', 'other-token']) {
      const body = await members(t);
      expect(body, t).not.toContain(chatRun);
      expect(body, t).toContain(jobRun);
    }
    const sys = async (t: string) => JSON.stringify((await get('/api/v1/system', t)).json());
    for (const t of ['observer-token', 'other-token']) expect(await sys(t), t).not.toContain(SECRET);
  });

  it('role checks are unchanged: an observer still cannot launch, an operator still can; the owner opens her own chat', async () => {
    const denied = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'x' }, ...auth('observer-token') });
    expect(denied.statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/v1/chats/maria-chat', ...auth('owner-token') })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/chats/maria-chat', ...auth('other-token') })).statusCode).toBe(404);
  });

  it('auth: off (local mode) is unchanged: every run is listed and readable', async () => {
    const ids = ((await local.inject({ method: 'GET', url: '/api/v1/runs' })).json() as { runs: Array<{ session: { id: string } }> }).runs.map((r) => r.session.id);
    expect(ids).toEqual(expect.arrayContaining([chatRun, jobRun]));
    expect((await local.inject({ method: 'GET', url: `/api/v1/runs/${chatRun}` })).statusCode).toBe(200);
  });

  // The Recent Work review's sampler: real collectRunFacts + the real predicate over a real RunTimingIndex; chat owners from a fake store.
  describe('the Recent Work sample (review-recent-work) and fail-closed ownership', () => {
    const views = [
      { session: { id: 'chat-run', status: 'completed', problem: `what about the ${SECRET}?`, created_at: 1_000_000 }, units: [] },
      { session: { id: 'job-run', status: 'completed', problem: JOB_TEXT, created_at: 1_000_000 }, units: [] },
      { session: { id: 'analyze-run', status: 'completed', problem: 'analysis chat', created_at: 1_000_000 }, units: [] },
      { session: { id: 'ownerless-run', status: 'completed', problem: 'old ownerless chat', created_at: 1_000_000 }, units: [] },
      { session: { id: 'chatless-run', status: 'completed', problem: 'ask with no chat id', created_at: 1_000_000 }, units: [] },
    ] as unknown as SessionView[];
    const idx = new RunTimingIndex();
    idx.setAskPath('chat-run'); idx.setChatId('chat-run', 'c1');
    idx.setAskPath('analyze-run'); idx.setChatId('analyze-run', 'c2'); idx.setChatWorkflow('analyze-run', 'analyze');
    idx.setAskPath('ownerless-run'); idx.setChatId('ownerless-run', 'c-old');
    idx.setAskPath('chatless-run');
    const owners: Record<string, string | null> = { c1: 'maria', c2: 'maria', 'c-old': null };
    const store = { ownedBy: (c: string, a: string | null) => a !== null && owners[c] !== undefined && owners[c] !== null && owners[c] === a };
    const deps = { authMode: () => 'required', runTimingIndex: idx, chatHistory: () => store };
    const sample = async (actorId: string | null | undefined, d = deps) => (await collectRunFacts(
      { sessionsDetail: async () => views, runEvents: async () => [] },
      { startMs: 0, endMs: 10_000_000_000, excludeRun: (id) => plainChatRunHidden(d, id, actorId) },
      2_000_000, () => undefined,
    )).map((r) => r.id).sort();

    it('the team review samples no chat-path run: not the owner\'s own, not a second operator\'s, not a schedule\'s', async () => {
      // The service passes `undefined` (no person) for every launch: a review is a shared job.
      expect(await sample(undefined)).toEqual(['job-run']);
    });

    it('the real ReviewService.snapshot (what prepareLaunch folds into the sample file) leaves the chat-path runs out', async () => {
      const now = 1_000_000_000 + 3_600_000;
      const svc = new ReviewService({
        store: { lastCompleted: () => undefined } as never, reviewsDir: join(scratch, 'reviews'), estateTool: async () => null, log: () => undefined, now: () => new Date(now),
        adapter: { sessionsDetail: async () => views, runEvents: async () => [], seatsForWorkflow: async () => [] },
        chatRunHidden: (id, actor) => plainChatRunHidden(deps, id, actor),
      });
      const snap = await svc.snapshot([], now);
      const ids = snap.runs.map((r) => r.id);
      expect(ids).toEqual(['job-run']);
      expect(JSON.stringify(snap)).not.toContain(SECRET);
    });

    it('fail closed: a run whose chat has no recorded opener, no chat id, or no chat store is hidden from everyone; the owner keeps hers', () => {
      expect(plainChatRunHidden(deps, 'chat-run', 'maria')).toBe(false);
      expect(plainChatRunHidden(deps, 'chat-run', 'sam')).toBe(true);
      expect(plainChatRunHidden(deps, 'analyze-run', 'sam')).toBe(true);
      for (const who of ['maria', 'sam', 'root']) {
        expect(plainChatRunHidden(deps, 'ownerless-run', who), who).toBe(true);
        expect(plainChatRunHidden(deps, 'chatless-run', who), who).toBe(true);
        expect(plainChatRunHidden({ ...deps, chatHistory: () => null }, 'chat-run', who), who).toBe(true);
      }
      expect(plainChatRunHidden(deps, 'job-run', 'sam')).toBe(false);
    });

    it('local mode samples everything and hides nothing', async () => {
      const off = { ...deps, authMode: () => 'off' };
      expect(await sample(undefined, off)).toHaveLength(5);
      expect(plainChatRunHidden(off, 'ownerless-run', 'sam')).toBe(false);
      expect(await collectRunFacts({ sessionsDetail: async () => views, runEvents: async () => [] }, { startMs: 0, endMs: 10_000_000_000 }, 2_000_000, () => undefined)).toHaveLength(5);
    });
  });

  it.each(['owner-token', 'other-token', 'observer-token', 'admin-token'])(
    'denies direct access to a chat without a recorded owner in team mode for %s',
    async (token) => {
      for (const suffix of ['/messages', '']) {
        const read = await legacy.inject({ method: 'GET', url: '/api/v1/chats/old-chat' + suffix, ...auth(token) });
        expect(read.statusCode, suffix).toBe(404);
        expect(read.body).not.toContain('unicorn-merger');
      }
      const resume = await legacy.inject({ method: 'POST', url: '/api/v1/chats/old-chat/resume', ...auth(token) });
      expect(resume.statusCode).toBe(token === 'observer-token' ? 403 : 404);
      expect(resume.body).not.toContain('unicorn-merger');
    },
  );

  it('keeps direct history for its recorded owner and for the original local instance', async () => {
    const old = await local.inject({ method: 'GET', url: '/api/v1/chats/old-chat/messages' });
    expect(old.statusCode).toBe(200);
    expect(old.body).toContain('unicorn-merger');
    const path = '/api/v1/chats/maria-chat/messages';
    const own = await app.inject({ method: 'GET', url: path, ...auth('owner-token') });
    expect(own.statusCode).toBe(200);
    expect(own.body).toContain(SECRET);
    for (const token of ['other-token', 'observer-token', 'admin-token']) {
      const other = await app.inject({ method: 'GET', url: path, ...auth(token) });
      expect(other.statusCode).toBe(404);
      expect(other.body).not.toContain(SECRET);
    }
  });

  it('an old record (a chat and run from before auth) is hidden from every token in team mode and still readable in local mode', async () => {
    for (const t of ['owner-token', 'other-token', 'observer-token', 'admin-token']) {
      const res = await legacy.inject({ method: 'GET', url: `/api/v1/runs/${oldRun}`, ...auth(t) });
      expect(res.statusCode, t).toBe(404);
      expect(res.body, t).toBe(JSON.stringify({ error: 'Run not found' }));
      const ids = ((await legacy.inject({ method: 'GET', url: '/api/v1/runs', ...auth(t) })).json() as { runs: Array<{ session: { id: string } }> }).runs.map((r) => r.session.id);
      expect(ids, t).not.toContain(oldRun);
      expect(JSON.stringify((await legacy.inject({ method: 'GET', url: '/api/v1/search?q=unicorn&limit=20', ...auth(t) })).json()), t).not.toContain('unicorn-merger');
    }
    expect((await local.inject({ method: 'GET', url: `/api/v1/runs/${oldRun}` })).statusCode).toBe(200);
  });

  // REAL SOCKETS: a listening server on a throwaway port (127.0.0.1, port 0), real ws clients with bearer headers.
  it('/ws: a non-owner (observer, other operator, admin) receives no frame of the chat or its run; the owner receives both; a job frame reaches all', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    expect(port).not.toBe(7751);
    const sockets = new Map<string, { ws: WebSocket; frames: string[] }>();
    for (const t of ['owner-token', 'observer-token', 'other-token', 'admin-token']) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${t}` } });
      const frames: string[] = [];
      ws.on('message', (m) => frames.push(String(m)));
      await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
      sockets.set(t, { ws, frames });
    }
    const emit = (e: Record<string, unknown>) => { for (const fn of listeners) fn(e as unknown as CoreEvent); };
    emit({ type: 'chatReply', chat: 'maria-chat', cliKey: 'claude', turnId: 't-ws', text: `the ${SECRET} answer`, ok: true });
    emit({ type: 'unitOutput', session: chatRun, unit: 'u1', text: `the ${SECRET} output` });
    emit({ type: 'unitOutput', session: jobRun, unit: 'u1', text: 'job frame marker-jobframe' });
    await vi.waitFor(() => { for (const [t, { frames }] of sockets) expect(frames.join('\n'), t).toContain('marker-jobframe'); });
    const seen = (t: string) => sockets.get(t)!.frames.join('\n');
    expect(seen('owner-token')).toContain('the zebrafinch');
    expect(seen('owner-token')).toContain('"type":"chatReply"');
    expect(seen('owner-token')).toContain('output');
    for (const t of ['observer-token', 'other-token', 'admin-token']) {
      expect(seen(t), t).not.toContain(SECRET);
      expect(seen(t), t).not.toContain('maria-chat');
      expect(seen(t), t).not.toContain(chatRun);
    }
    console.log(`WS PROBE port=${port} frames: ${[...sockets].map(([t, { frames }]) => `${t}=${frames.length}`).join(' ')}`);
    for (const { ws } of sockets.values()) ws.close();
  });

  it('LOCAL single-user mode keeps everything: chat run, run sub-reads, writes, search, project members and chat frames (auth: off)', async () => {
    const lget = (url: string) => local.inject({ method: 'GET', url });
    for (const path of ['', '/events', '/evidence']) expect((await lget(`/api/v1/runs/${oldRun}${path}`)).body, path).not.toBe(JSON.stringify({ error: 'Run not found' }));
    expect((await local.inject({ method: 'POST', url: `/api/v1/runs/${oldRun}/cancel`, payload: {} })).body).not.toBe(JSON.stringify({ error: 'Run not found' }));
    expect(JSON.stringify((await lget('/api/v1/search?q=unicorn&limit=20')).json())).toContain(oldRun);
    expect(JSON.stringify((await lget('/api/v1/projects/default/members')).json())).toContain(oldRun);
    expect((await lget('/api/v1/chats/maria-chat')).statusCode).toBeLessThan(500);
  });

  const listening = async (): Promise<number> => {
    if (app.server.listening !== true) await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    return typeof addr === 'object' && addr !== null ? addr.port : 0;
  };
  const openSocket = async (port: number, token: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${token}` } });
    const frames: string[] = [];
    ws.on('message', (m) => frames.push(String(m)));
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    return { ws, frames };
  };

  it('LAUNCH WINDOW: a frame the engine emits before launchRun returns never reaches a non-owner (ownership is registered before the launch)', async () => {
    const port = await listening();
    const owner = await openSocket(port, 'owner-token');
    const other = await openSocket(port, 'other-token');
    const admin = await openSocket(port, 'admin-token');
    emitDuringLaunch = 'marker-launch-window-frame';  // inside launchRun, before it returns: the real ordering

    try {
      expect((await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'window-chat', clis: ['claude'], repoRefs: ['r-crew'], accepts: ['job'] }, ...auth('owner-token') })).statusCode).toBe(201);
      const sent = await app.inject({ method: 'POST', url: '/api/v1/chats/window-chat/messages', payload: { text: 'window question zebrafinch-window' }, ...auth('owner-token') });
      expect(sent.statusCode, sent.body).toBe(202);
    } finally { emitDuringLaunch = null; }
    await vi.waitFor(() => expect(owner.frames.join('\n')).toContain('marker-launch-window-frame'));
    for (const [n, c] of [['other', other], ['admin', admin]] as const) {
      expect(c.frames.join('\n'), n).not.toContain('marker-launch-window-frame');
      expect(c.frames.join('\n'), n).not.toContain('zebrafinch-window');
    }
    for (const c of [owner, other, admin]) c.ws.close();
  });

  it('POSITIVE OWNER CONTROLS: the owner still reads and acts on her own chat run, decisions and chat; a shared job is unchanged; an observer write is 403', async () => {
    expect((await get(`/api/v1/runs/${chatRun}`, 'owner-token')).statusCode).toBe(200);
    expect(await listed('owner-token')).toContain(chatRun);
    for (const path of ['cancel', 'archive']) expect((await app.inject({ method: 'POST', url: `/api/v1/runs/${chatRun}/${path}`, payload: {}, ...auth('owner-token') })).body, path).not.toBe(JSON.stringify({ error: 'Run not found' }));
    expect((await get('/api/v1/chats/maria-chat', 'owner-token')).statusCode).toBe(200);
    // her own follow-up in the same chat still goes through the real message route
    const again = await app.inject({ method: 'POST', url: '/api/v1/chats/maria-chat/messages', payload: { text: 'and a follow-up' }, ...auth('owner-token') });
    expect([202, 409], again.body).toContain(again.statusCode);
    // a read-only analysis chat of hers: her own run is hers (visible to her, hidden from others)
    const an = await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'maria-analyze', clis: ['claude'], repoRefs: ['r-crew'], workflow: 'analyze' }, ...auth('owner-token') });
    if (an.statusCode === 201) {
      const before = launches.length;
      const sent = await app.inject({ method: 'POST', url: '/api/v1/chats/maria-analyze/messages', payload: { text: 'analyze the repo' }, ...auth('owner-token') });
      if (sent.statusCode === 202) {
        await vi.waitFor(() => expect(launches.length).toBeGreaterThan(before));
        const run = launches.at(-1)!.sessionId!;
        expect((await get(`/api/v1/runs/${run}`, 'owner-token')).statusCode).toBe(200);
        expect((await get(`/api/v1/runs/${run}`, 'other-token')).statusCode).toBe(404);
      }
    }
    // other people's chat runs: agents and the system answer 404 too, an observer's write stays 403
    expect((await get(`/api/v1/runs/${jobRun}`, 'observer-token')).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/v1/runs/${jobRun}/archive`, payload: {}, ...auth('observer-token') })).statusCode).toBe(403);
  });

  it('a deleted chat hides its run from everyone, its owner included (fail closed)', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'del-chat', clis: ['claude'], repoRefs: ['r-crew'] }, ...auth('owner-token') })).statusCode).toBe(201);
    const before = launches.length;
    expect((await app.inject({ method: 'POST', url: '/api/v1/chats/del-chat/messages', payload: { text: 'to be deleted' }, ...auth('owner-token') })).statusCode).toBe(202);
    await vi.waitFor(() => expect(launches.length).toBeGreaterThan(before));
    const run = launches.at(-1)!.sessionId!;
    expect((await get(`/api/v1/runs/${run}`, 'owner-token')).statusCode).toBe(200);
    const gone = await app.inject({ method: 'DELETE', url: '/api/v1/chats/del-chat', ...auth('owner-token') });
    expect(gone.statusCode, gone.body).toBeLessThan(300);
    for (const t of ['owner-token', 'other-token', 'admin-token']) expect((await get(`/api/v1/runs/${run}`, t)).statusCode, t).toBe(404);
  });

  it('FOREIGN DECISION WRITES: a non-owner POST on a private decision id answers the unknown-decision 404; the owner is not refused; a shared decision is unchanged', async () => {
    const rec = (id: string, origin: Record<string, unknown>) => ({
      op: 'record', v: 1, id, at: Date.now(), project_id: null, host: { kind: 'chat', recorder: 'test' },
      origin: { actor: { id: 'maria', kind: 'human', trust: 'operator' }, auth_mode: 'required', words: `words of ${id}`, message_sha256: id, words_source: 'typed', redacted: false, ...origin },
      labels: { deterministic: { template: null, exclusions: [], dgc: { durable: false, general: false, checkable: false }, recurrence: { count: 1, first_at: 1, projects: [] } } },
      derived: { statement: null, polarity: null, key: null, scope: 'project', steering_type: 'development' }, route: 'record',
    });
    const ledger = new DecisionLedger();
    ledger.appendRecord(rec('w-chat', { chat_id: 'maria-chat', words: `plan the ${SECRET}` }) as never);
    ledger.appendRecord(rec('w-job', { run_id: jobRun, words: 'shared gate note' }) as never);
    const dec = await boot();
    try {
      const post = (id: string, action: string, t: string) => dec.inject({ method: 'POST', url: `/api/v1/decisions/${id}/${action}`, payload: action === 'dismiss' ? { reason: 'one-off' } : {}, ...auth(t) });
      for (const action of ['remember', 'undo', 'dismiss', 'widen']) {
        const unknown = await post('no-such-decision', action, 'other-token');
        const foreign = await post('w-chat', action, 'other-token');
        expect(foreign.statusCode, action).toBe(404);
        expect(foreign.body.replace('w-chat', 'X'), action).toBe(unknown.body.replace('no-such-decision', 'X'));
        expect((await post('w-chat', action, 'admin-token')).statusCode, `admin ${action}`).toBe(404);
        expect((await post('w-chat', action, 'observer-token')).statusCode, `observer ${action}`).toBe(403);
        // the owner is past the privacy check (whatever the decision itself answers, it is not the unknown-decision 404 body)
        expect((await post('w-chat', action, 'owner-token')).body, `owner ${action}`).not.toContain('is not in the ledger');
        // a shared job's decision is another operator's to act on, as before
        expect((await post('w-job', action, 'other-token')).body, `shared ${action}`).not.toContain('is not in the ledger');
      }
    } finally { await dec.close(); }
  });

  it('DEFAULT EVALS and CAMPAIGNS: chat runs and chat decisions are not eval inputs and not in campaign rollups (team mode)', async () => {
    const campaigns = JSON.stringify((await get('/api/v1/campaigns', 'other-token')).json());
    expect(campaigns).not.toContain(SECRET);
    expect(campaigns).not.toContain(chatRun);
    // the default evals read runs and decisions through the same served rows: a real run, then every read of its results.
    // (Not discriminating on its own: the eval corpus here has no real cases; the exclusion itself is the filter on the eval inputs in routes.ts.)
    const ran = await app.inject({ method: 'POST', url: '/api/v1/testing/default-evals/run', payload: {}, ...auth('other-token') });
    expect(ran.statusCode, ran.body.slice(0, 200)).toBeLessThan(500);
    for (const url of ['/api/v1/testing/default-evals', '/api/v1/testing/default-evals/shape-sample']) {
      const body = JSON.stringify((await get(url, 'observer-token')).json());
      expect(body, url).not.toContain(SECRET);
      expect(body, url).not.toContain(chatRun);
      expect(body, url).not.toContain('maria-chat');
    }
    expect(ran.body).not.toContain(SECRET);
  });

  it('RETRY OF a hidden run: refused exactly like an unknown run (400); the owner may retry her own (G17 F2)', async () => {
    const launch = (retryOf: string, t: string) => app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'again', clisJson: '[]', retryOf }, ...auth(t) });
    const unknown = await launch('no-such-run', 'other-token');
    const hidden = await launch(chatRun, 'other-token');
    expect(unknown.statusCode).toBe(400);
    expect(hidden.statusCode).toBe(400);
    expect(hidden.body.replace(chatRun, 'X')).toBe(unknown.body.replace('no-such-run', 'X'));
    expect((await launch(chatRun, 'admin-token')).statusCode).toBe(400);
    expect((await launch(chatRun, 'owner-token')).statusCode).not.toBe(400);
    expect((await launch(jobRun, 'other-token')).statusCode).not.toBe(400);
  });

  it('AUDIT, SEAT RECORD and GATE HISTORY show no private run id, chat id or launch line to others; the owner keeps hers (G17 F4/F5)', async () => {
    const audit = async (t: string) => JSON.stringify((await get('/api/v1/audit?limit=500', t)).json());
    expect(await audit('owner-token')).toContain(chatRun);
    for (const t of ['observer-token', 'other-token', 'admin-token']) {
      const body = await audit(t);
      expect(body, t).not.toContain(chatRun);
      expect(body, t).not.toContain('maria-chat');
      expect(body, t).toContain(jobRun);
    }
    for (const url of ['/api/v1/audit?action=gate.decided&limit=500', '/api/v1/roster/record', '/api/v1/insights']) {
      const body = JSON.stringify((await get(url, 'other-token')).json());
      expect(body, url).not.toContain(chatRun);
      expect(body, url).not.toContain(SECRET);
    }
  });

  it('AUDIT: a change of helper names its chat as `conversationId`; before the first answer it has no run, and only the owner reads it', async () => {
    const entry = {
      ts: Date.now(), action: 'chat.lead.changed', actor: { id: 'maria', kind: 'human', trust: 'operator' },
      detail: { conversationId: 'maria-chat', checkpoint: 'before-answer', to: { seat: 'private-seat', model: null, modelSource: 'unknown' } },
    };
    appendFileSync(join(scratch, 'audit.log'), JSON.stringify(entry) + '\n');
    const read = async (t: string) => JSON.stringify((await get('/api/v1/audit?action=chat.lead.changed&limit=500', t)).json());
    expect(await read('owner-token')).toContain('private-seat');
    for (const t of ['observer-token', 'other-token', 'admin-token']) {
      const body = await read(t);
      expect(body, t).not.toContain('private-seat');
      expect(body, t).not.toContain('maria-chat');
    }
  });

  it('write routes on a hidden run answer the same 404 as an unknown run; the owner is not refused; role checks still come first (P6)', async () => {
    const post = (url: string, t: string) => app.inject({ method: url.endsWith('/guidance') ? 'PUT' : 'POST', url, payload: {}, ...auth(t) });
    const unknown = await post('/api/v1/runs/not-a-run/cancel', 'other-token');
    // a path no route serves says the same for a hidden run as for an unknown one
    expect((await post(`/api/v1/runs/${chatRun}/no-such-route`, 'other-token')).body.replace(chatRun, 'X')).toBe((await post('/api/v1/runs/not-a-run/no-such-route', 'other-token')).body.replace('not-a-run', 'X'));
    for (const path of ['cancel', 'archive', 'guidance', 'gate']) {
      const hidden = await post(`/api/v1/runs/${chatRun}/${path}`, 'other-token');
      expect(hidden.statusCode, path).toBe(404);
      expect(hidden.body, path).toBe(JSON.stringify({ error: 'Run not found' }));
      expect((await post(`/api/v1/runs/${chatRun}/${path}`, 'admin-token')).statusCode, `admin ${path}`).toBe(404);
      const mine = await post(`/api/v1/runs/${chatRun}/${path}`, 'owner-token');
      expect(mine.body, `owner ${path}`).not.toBe(JSON.stringify({ error: 'Run not found' }));
      // an observer's write is refused for its role, as before the fix, and says nothing about the run
      expect((await post(`/api/v1/runs/${chatRun}/${path}`, 'observer-token')).statusCode, `observer ${path}`).toBe(403);
    }
    expect(unknown.statusCode).toBe(404);
    // a shared job is still the other operator's to act on
    expect((await post(`/api/v1/runs/${jobRun}/archive`, 'owner-token')).statusCode).not.toBe(404);
  });

  it('/decisions: the typed words of a chat turn (and a decision in its run) go to the chat opener only; project decisions stay shared (P1)', async () => {
    const rec = (id: string, origin: Record<string, unknown>) => ({
      op: 'record', v: 1, id, at: Date.now(), project_id: null, host: { kind: 'chat', recorder: 'test' },
      origin: { actor: { id: 'maria', kind: 'human', trust: 'operator' }, auth_mode: 'required', words: `words of ${id}`, message_sha256: id, words_source: 'typed', redacted: false, ...origin },
      labels: { deterministic: { template: null, exclusions: [], dgc: { durable: false, general: false, checkable: false }, recurrence: { count: 1, first_at: 1, projects: [] } } },
      derived: { statement: null, polarity: null, key: null, scope: 'project', steering_type: 'development' }, route: 'record',
    });
    const ledger = new DecisionLedger();
    ledger.appendRecord(rec('d-chat', { chat_id: 'maria-chat', turn_id: 't1', words: `plan the ${SECRET}` }) as never);
    ledger.appendRecord(rec('d-run', { run_id: chatRun, words: `gate note ${SECRET}` }) as never);
    ledger.appendRecord(rec('d-job', { run_id: jobRun, words: 'job gate note' }) as never);
    // A daemon that boots after the records exist: its ledger reads them on first use.
    const dec = await boot();
    const ids = async (t: string) => ((await dec.inject({ method: 'GET', url: '/api/v1/decisions', ...auth(t) })).json() as { decisions: Array<{ id: string }> }).decisions.map((d) => d.id).sort();
    // (the real chat recorder may add its own record of maria's message: the owner sees every one of hers)
    expect(await ids('owner-token')).toEqual(expect.arrayContaining(['d-chat', 'd-job', 'd-run']));
    for (const t of ['other-token', 'admin-token']) {
      const mine = ((await dec.inject({ method: 'GET', url: '/api/v1/decisions', ...auth(t) })).json() as { decisions: Array<{ id: string; origin: { chat_id?: string; run_id?: string } }> }).decisions;
      expect(mine.some((d) => d.origin.chat_id === 'maria-chat' || d.origin.run_id === chatRun), t).toBe(false);
      expect(await ids(t), t).toContain('d-job');
      expect(await ids(t), t).not.toEqual(expect.arrayContaining(['d-chat']));
      expect(JSON.stringify((await dec.inject({ method: 'GET', url: '/api/v1/decisions', ...auth(t) })).json()), t).not.toContain(SECRET);
    }
    expect((await dec.inject({ method: 'GET', url: '/api/v1/decisions', ...auth('observer-token') })).statusCode).toBe(403);
    await dec.close();
  });

  it('/ws: every frame type that names the chat reaches the opener only, whether it carries chat, chatId or chat_id (P2)', async () => {
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    const open = async (t: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${t}` } });
      const frames: string[] = [];
      ws.on('message', (m) => frames.push(String(m)));
      await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
      return { ws, frames };
    };
    const owner = await open('owner-token');
    const other = await open('other-token');
    const emit = (e: Record<string, unknown>) => { for (const fn of listeners) fn(e as unknown as CoreEvent); };
    emit({ type: 'chatDecisions', chat: 'maria-chat', turn_id: 't9', note: 'marker-decisions-frame' });
    emit({ type: 'chatCitations', chatId: 'maria-chat', note: 'marker-citations-frame' });
    emit({ type: 'chatProposal', chat_id: 'maria-chat', note: 'marker-proposal-frame' });
    emit({ type: 'chatReply', chat: 'old-chat', cliKey: 'claude', turnId: 't8', text: 'marker-old-chat-frame', ok: true });
    emit({ type: 'unitOutput', session: jobRun, unit: 'u1', text: 'marker-shared-frame' });
    await vi.waitFor(() => expect(other.frames.join('\n')).toContain('marker-shared-frame'));
    const mine = owner.frames.join('\n');
    for (const m of ['marker-decisions-frame', 'marker-citations-frame', 'marker-proposal-frame']) {
      expect(mine, m).toContain(m);
      expect(other.frames.join('\n'), m).not.toContain(m);
    }
    // a chat with no recorded opener (an old record) reaches nobody in team mode
    expect(mine).not.toContain('marker-old-chat-frame');
    expect(other.frames.join('\n')).not.toContain('marker-old-chat-frame');
    owner.ws.close(); other.ws.close();
  });
});
