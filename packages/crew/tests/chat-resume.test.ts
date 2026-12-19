// c-weekly-review: a closed chat (the daemon restarted) is RESUMED, not replaced: the same conversation id, history, instance and
// lead seat; an explicit human call only; an unavailable lead seat is refused, never swapped. Driven through the real routes over
// two daemon boots on one state home.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { createServer } from '../src/api/server.js';
import { boundedOpening } from '../src/api/chat-history.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent, LaunchRunInput } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';

const armedStateHome = crewStateHome();
const armedSettings = process.env['WICKED_CREW_SYSTEM_SETTINGS'];

describe('resuming a closed chat', () => {
  let scratch: string;
  let home: string;
  let app: FastifyInstance;
  const launches: LaunchRunInput[] = [];
  const listeners: Array<(e: CoreEvent) => void> = [];
  let leadSignedIn = true;

  const adapter = (): CoreAdapter => ({
    dbPath: join(home, 'core.db'),
    projectsSupported: () => true,
    getSettings: async () => ({}),
    ping: async () => 'ok',
    onLaunch: (): (() => void) => () => undefined,
    onEvent: (fn: (e: CoreEvent) => void): (() => void) => (listeners.push(fn), () => undefined),
    listRepos: async () => [{ id: 'r-crew', name: 'wicked-crew', root_path: join(scratch, 'repo-crew'), default_branch: 'main', registered_at: 1 }],
    projectGet: async () => null,
    projectList: async () => [],
    projectMembers: async () => [],
    launchRun: async (input: LaunchRunInput) => (launches.push(input), input.sessionId ?? `run-${launches.length}`),
    sessions: async () => [],
    sessionsDetail: async () => [],
    runEvents: async () => [],
    listWorkflows: () => BUILTIN_WORKFLOWS,
    workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }),
    getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id),
    catalog: async () => [],
    listPresets: async () => [],
    supportsPowerMode: () => false,
    chatClose: async () => undefined,
    chatList: async () => [],
    onboardedRepoOf: () => undefined,
  }) as unknown as CoreAdapter;

  const boot = async (): Promise<FastifyInstance> => {
    const a = await createServer(adapter(), {
      seats: { signedIn: (key: string) => (key.split('#')[0] ?? key) !== 'claude' || leadSignedIn },
      evalStoreRoot: join(scratch, 'evals'),
      projectEvents: { disabled: true },
      interactiveWsRelay: { disabled: true },
      stallWatchdog: { enabled: false },
      skills: { disabled: true },
      auth: { mode: 'off' },
      auditPath: join(scratch, 'audit.log'),
    });
    await a.ready();
    return a;
  };

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'chat-resume-'));
    home = join(scratch, 'state-home');
    mkdirSync(home);
    mkdirSync(join(scratch, 'repo-crew'));
    setCrewStateHome(home);
    process.env['WICKED_CREW_SYSTEM_SETTINGS'] = join(scratch, 'settings.json');
    app = await boot();
  }, 150_000);

  afterAll(async () => {
    await app.close();
    setCrewStateHome(armedStateHome);
    if (armedSettings === undefined) delete process.env['WICKED_CREW_SYSTEM_SETTINGS'];
    else process.env['WICKED_CREW_SYSTEM_SETTINGS'] = armedSettings;
    removeScratch(scratch);
  });

  const history = async (id: string) => ((await app.inject({ method: 'GET', url: `/api/v1/chats/${id}/messages` })).json() as { chat: { id: string; status: string; messageCount: number; createdAt: string; cli: string | null; resumable?: boolean; closeReason?: string } }).chat;
  const records = async (id: string) => ((await app.inject({ method: 'GET', url: `/api/v1/chats/${id}/messages` })).json() as { messages?: Array<Record<string, unknown>> }).messages ?? [];
  const entryFile = (id: string) => JSON.parse(readFileSync(join(home, 'chats', 'history', `${id}.json`), 'utf8')) as { instance: string; createdAt: number; opening?: { primary?: string; repoRefs?: string[] } };

  it('after a restart the chat keeps its id, history and instance; resume puts it on the SAME lead seat; a send works; the receipt is in the history; no archive entry is made', async () => {
    const opened = await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'harbor-1', clis: ['claude'], primary: 'claude', repoRefs: ['r-crew'] } });
    expect(opened.statusCode, opened.body).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/v1/chats/harbor-1/messages', payload: { text: 'review this week' } })).statusCode).toBe(202);
    for (const fn of listeners) fn({ type: 'chatReply', chat: 'harbor-1', cliKey: 'claude', text: 'Here is the review.', ok: true } as unknown as CoreEvent);
    await new Promise((r) => setTimeout(r, 50));
    const before = entryFile('harbor-1');
    expect(before.opening).toMatchObject({ primary: 'claude', repoRefs: ['r-crew'] });
    await app.close();

    // The daemon restarts: the chat reads, but is closed and cannot be sent to.
    app = await boot();
    // The history says WHY it closed and that it can be resumed, so a client shows Resume only when it is available.
    expect(await history('harbor-1')).toMatchObject({ status: 'closed', messageCount: 2, closeReason: 'restart_orphan', resumable: true });
    const refused = await app.inject({ method: 'POST', url: '/api/v1/chats/harbor-1/messages', payload: { text: 'and now?' } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'chat_not_open' });
    expect(refused.json().error).toContain('POST /chats/harbor-1/resume');

    const resumed = await app.inject({ method: 'POST', url: '/api/v1/chats/harbor-1/resume' });
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(resumed.json()).toMatchObject({ chatId: 'harbor-1', lead: 'claude', resumed: { by: expect.any(String), from: { status: 'closed' }, to: { status: 'open', lead: 'claude' } } });
    // The SAME conversation: id, instance and start time unchanged, nothing archived under <id>--<closedAt>.
    const after = entryFile('harbor-1');
    expect(after.instance).toBe(before.instance);
    expect(after.createdAt).toBe(before.createdAt);
    const listed = (await app.inject({ method: 'GET', url: '/api/v1/chats?status=all' })).json() as { items?: Array<{ id: string }> };
    expect((listed.items ?? []).filter((c) => c.id.startsWith('harbor-1')).map((c) => c.id)).toEqual(['harbor-1']);
    // History intact, the receipt appended, and a send now works.
    const recs = await records('harbor-1');
    expect(recs.filter((r) => r['kind'] === 'user' || r['kind'] === 'seat')).toHaveLength(2);
    expect(recs.at(-1)).toMatchObject({ kind: 'transport_resumed', to: { status: 'open', lead: 'claude' }, from: { status: 'closed' } });
    expect(await history('harbor-1')).toMatchObject({ status: 'open', resumable: false });
    expect((await app.inject({ method: 'POST', url: '/api/v1/chats/harbor-1/messages', payload: { text: 'and now?' } })).statusCode).toBe(202);
    // Resuming an open chat is a 409, not a second open.
    expect((await app.inject({ method: 'POST', url: '/api/v1/chats/harbor-1/resume' })).json()).toMatchObject({ code: 'already_open' });
  });

  it('an unavailable lead seat refuses clearly, opens nothing and never switches the seat; an unknown chat is 404', async () => {
    const opened = await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'harbor-2', clis: ['claude'], primary: 'claude' } });
    expect(opened.statusCode, opened.body).toBe(201);
    await app.close();
    leadSignedIn = false;
    try {
      app = await boot();
      expect((await history('harbor-2')).status).toBe('closed');
      const r = await app.inject({ method: 'POST', url: '/api/v1/chats/harbor-2/resume' });
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json()).toMatchObject({ code: 'lead_seat_unavailable', seat: 'claude' });
      expect(r.json().error).toContain('will not switch the seat or model');
      expect((await history('harbor-2')).status).toBe('closed'); // nothing opened, nothing archived
      expect((await app.inject({ method: 'POST', url: '/api/v1/chats/no-such-chat/resume' })).statusCode).toBe(404);
    } finally {
      leadSignedIn = true;
    }
    // The seat is back: the same chat resumes.
    await app.close();
    app = await boot();
    expect((await app.inject({ method: 'POST', url: '/api/v1/chats/harbor-2/resume' })).statusCode).toBe(200);
  });
});

describe('resume under pressure: concurrent resumes, the real refusal reason, legacy entries, who may resume', () => {
  let scratch2: string;
  let home2: string;
  beforeAll(() => {
    scratch2 = mkdtempSync(join(tmpdir(), 'chat-resume-more-'));
    home2 = join(scratch2, 'state-home');
    mkdirSync(home2);
    setCrewStateHome(home2);
  });
  afterAll(() => {
    setCrewStateHome(armedStateHome);
    removeScratch(scratch2);
  });
  let project: 'none' | 'active' | 'archived' = 'active';
  let projectRepos: string[] = [];
  const adapter2 = () => ({ dbPath: join(home2, 'core.db'), projectsSupported: () => true, getSettings: async () => ({}), ping: async () => 'ok', onLaunch: () => () => undefined, onEvent: () => () => undefined, listRepos: async () => [{ id: 'r-crew', name: 'wicked-crew', root_path: join(scratch2, 'repo'), default_branch: 'main', registered_at: 1 }], projectGet: async (id: string) => (project === 'none' ? null : { id, status: project }), projectList: async () => [], projectMembers: async () => projectRepos.map((ref) => ({ member_kind: 'crew.repo', member_ref: ref })), projectMemberAttach: async () => ({ member: { id: 'm-1', attached_at: 1 }, created: true }), projectMemberDetach: async () => true, launchRun: async (i: LaunchRunInput) => i.sessionId ?? 'run-1', sessions: async () => [], sessionsDetail: async () => [], runEvents: async () => [], listWorkflows: () => BUILTIN_WORKFLOWS, workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }), getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id), catalog: async () => [], listPresets: async () => [], supportsPowerMode: () => false, chatClose: async () => undefined, chatList: async () => [], onboardedRepoOf: () => undefined }) as unknown as CoreAdapter;
  const bootWith = async (auth: Record<string, unknown>): Promise<FastifyInstance> => {
    const a = await createServer(adapter2(), { seats: { signedIn: () => true }, evalStoreRoot: join(scratch2, 'evals'), projectEvents: { disabled: true }, interactiveWsRelay: { disabled: true }, stallWatchdog: { enabled: false }, skills: { disabled: true }, auth, auditPath: join(scratch2, 'audit.log') } as never);
    await a.ready();
    return a;
  };
  const seedClosed = (id: string, entry: Record<string, unknown>) => {
    const dir = join(home2, 'chats', 'history');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, startedOn: null, cli: 'claude', createdAt: 1000, status: 'closed', closedAt: 2000, actorId: null, instance: `inst-${id}`, ...entry }));
    writeFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify({ at: 1, turnId: 't1', kind: 'user', text: 'hello', seats: ['claude'] })}\n`);
  };

  it('two parallel resumes: exactly one opens the chat (on the same entry, no archive, history restored), the other is told it is being resumed', async () => {
    seedClosed('c-race', { opening: { primary: 'claude', clis: ['claude'] } });
    const a = await bootWith({ mode: 'off' });
    try {
      const [x, y] = await Promise.all([a.inject({ method: 'POST', url: '/api/v1/chats/c-race/resume' }), a.inject({ method: 'POST', url: '/api/v1/chats/c-race/resume' })]);
      expect([x.statusCode, y.statusCode].sort()).toEqual([200, 409]);
      const loser = x.statusCode === 409 ? x : y;
      expect(loser.json()).toMatchObject({ code: 'already_open' });
      const entries = readdirSync(join(home2, 'chats', 'history')).filter((f) => f.startsWith('c-race') && f.endsWith('.json'));
      expect(entries).toEqual(['c-race.json']);
      expect(JSON.parse(readFileSync(join(home2, 'chats', 'history', 'c-race.json'), 'utf8')).instance).toBe('inst-c-race');
      const recs = ((await a.inject({ method: 'GET', url: '/api/v1/chats/c-race/messages' })).json() as { messages: Array<{ kind: string }> }).messages;
      expect(recs.map((r) => r.kind)).toEqual(['user', 'transport_resumed']);
    } finally {
      await a.close();
    }
  });

  it('a refusal that is not about the seats is said as it is (an archived project), never relabelled as an unavailable seat', async () => {
    seedClosed('c-archived', { opening: { primary: 'claude', projectId: 'p-old', scopeKind: 'project' }, projectId: 'p-old' });
    const a = await bootWith({ mode: 'off' });
    project = 'archived';
    try {
      const r = await a.inject({ method: 'POST', url: '/api/v1/chats/c-archived/resume' });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ code: 'resume_refused' });
      expect(r.json().error).toContain('archived');
      expect(r.json().code).not.toBe('lead_seat_unavailable');
    } finally {
      project = 'active';
      await a.close();
    }
  });

  it('the legacy flag lands in the SAME write that reopens the chat (no crash window), and it survives a real restart: a boot on the same state home still re-proves the scope', async () => {
    seedClosed('harbor-atomic', { projectId: 'p-harbor' });
    const a = await bootWith({ mode: 'off' });
    try {
      projectRepos = [];
      expect((await a.inject({ method: 'POST', url: '/api/v1/chats/harbor-atomic/resume' })).statusCode).toBe(200);
      // The entry on disk is open AND already legacy: there is no second write between them to lose.
      const onDisk = JSON.parse(readFileSync(join(home2, 'chats', 'history', 'harbor-atomic.json'), 'utf8')) as { status: string; opening?: { legacy?: boolean } };
      expect(onDisk.status).toBe('open');
      expect(onDisk.opening?.legacy).toBe(true);
    } finally {
      await a.close();
    }
    // A restart folds the open chat closed; the entry re-read from disk still says legacy, so a project that has since gained a repository refuses.
    const b = await bootWith({ mode: 'off' });
    try {
      projectRepos = ['r-crew'];
      const res = await b.inject({ method: 'POST', url: '/api/v1/chats/harbor-atomic/resume' });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'opening_unrecoverable' });
    } finally {
      projectRepos = [];
      await b.close();
    }
  });

  it('LEGACY entries (no opening): a project with no repositories resumes scoped to THAT project only; a project with repositories, an unreadable one, and no project at all are refused (opening_unrecoverable); never unscoped', async () => {
    seedClosed('harbor-legacy', { projectId: 'p-harbor' });
    seedClosed('legacy-repos', { projectId: 'p-repos' });
    seedClosed('legacy-noproject', {});
    const a = await bootWith({ mode: 'off' });
    try {
      projectRepos = [];
      const ok = await a.inject({ method: 'POST', url: '/api/v1/chats/harbor-legacy/resume' });
      expect(ok.statusCode, ok.body).toBe(200);
      // The chat stays LEGACY: it closes again, the project gains a repository, and the NEXT resume re-proves the scope and refuses.
      expect((await a.inject({ method: 'POST', url: '/api/v1/chats/harbor-legacy/close' })).statusCode).toBe(200);
      projectRepos = ['r-crew'];
      const again = await a.inject({ method: 'POST', url: '/api/v1/chats/harbor-legacy/resume' });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: 'opening_unrecoverable' });
      projectRepos = [];
      expect((await a.inject({ method: 'POST', url: '/api/v1/chats/harbor-legacy/resume' })).statusCode).toBe(200);
      expect(JSON.stringify(ok.json().scope)).toContain('p-harbor');
      expect(JSON.stringify(ok.json().scope)).not.toContain('"everything"');
      projectRepos = ['r-crew'];
      const repos = await a.inject({ method: 'POST', url: '/api/v1/chats/legacy-repos/resume' });
      expect(repos.statusCode).toBe(409);
      expect(repos.json()).toMatchObject({ code: 'opening_unrecoverable' });
      expect(repos.json().error).toContain('holds 1 repository');
      const none = await a.inject({ method: 'POST', url: '/api/v1/chats/legacy-noproject/resume' });
      expect(none.json()).toMatchObject({ code: 'opening_unrecoverable' });
      // Nothing was opened for the refused ones: both are still closed.
      for (const id of ['legacy-repos', 'legacy-noproject']) expect(((await a.inject({ method: 'GET', url: `/api/v1/chats/${id}/messages` })).json() as { chat: { status: string } }).chat.status).toBe('closed');
    } finally {
      projectRepos = [];
      await a.close();
    }
  });

  it('the CURRENT lead wins over the one the chat was first opened with (the entry\'s answering CLI is kept up to date)', async () => {
    seedClosed('c-switched', { cli: 'codex', opening: { primary: 'claude', clis: ['claude'] } });
    const a = await bootWith({ mode: 'off' });
    try {
      const r = await a.inject({ method: 'POST', url: '/api/v1/chats/c-switched/resume' });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().lead).toBe('codex');
    } finally {
      await a.close();
    }
  });

  it('only a person resumes, only the chat\'s owner: an agent is 403 human_only and another person gets 404, nothing opened', async () => {
    const tokens = join(scratch2, 'tokens.json');
    const hash = (t: string) => createHash('sha256').update(t).digest('hex');
    writeFileSync(tokens, JSON.stringify({ tokens: [{ sha256: hash('owner'), actor: { id: 'maria', kind: 'human', trust: 'operator' } }, { sha256: hash('other'), actor: { id: 'sam', kind: 'human', trust: 'operator' } }, { sha256: hash('bot'), actor: { id: 'ci', kind: 'agent', trust: 'operator' } }] }));
    seedClosed('c-owned', { actorId: 'maria', opening: { primary: 'claude', clis: ['claude'] } });
    const a = await bootWith({ mode: 'required', tokensPath: tokens });
    try {
      const as = (t: string) => ({ authorization: `Bearer ${t}` });
      const bot = await a.inject({ method: 'POST', url: '/api/v1/chats/c-owned/resume', headers: as('bot') });
      expect(bot.statusCode).toBe(403);
      expect(bot.json()).toMatchObject({ code: 'human_only' });
      expect((await a.inject({ method: 'POST', url: '/api/v1/chats/c-owned/resume', headers: as('other') })).statusCode).toBe(404);
      expect(((await a.inject({ method: 'GET', url: '/api/v1/chats/c-owned/messages', headers: as('owner') })).json() as { chat: { status: string } }).chat.status).toBe('closed');
      expect((await a.inject({ method: 'POST', url: '/api/v1/chats/c-owned/resume', headers: as('owner') })).statusCode).toBe(200);
    } finally {
      await a.close();
    }
  });
});

describe('why a chat closed, and whether it can be resumed (what a client reads to show Resume)', () => {
  it('a person\'s own Close says closed_by_person and an entry written before the opening was recorded falls back to its lead CLI; a live chat is not resumable', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'chat-resume-reason-'));
    const home = join(scratch, 'state-home');
    mkdirSync(home);
    setCrewStateHome(home);
    const a = await createServer({ dbPath: join(home, 'core.db'), projectsSupported: () => true, getSettings: async () => ({}), ping: async () => 'ok', onLaunch: () => () => undefined, onEvent: () => () => undefined, listRepos: async () => [], projectGet: async () => null, projectList: async () => [], projectMembers: async () => [], launchRun: async (i: LaunchRunInput) => i.sessionId ?? 'run-1', sessions: async () => [], sessionsDetail: async () => [], runEvents: async () => [], listWorkflows: () => BUILTIN_WORKFLOWS, workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }), getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id), catalog: async () => [], listPresets: async () => [], supportsPowerMode: () => false, chatClose: async () => undefined, chatList: async () => [], onboardedRepoOf: () => undefined } as unknown as CoreAdapter, { seats: { signedIn: () => true }, evalStoreRoot: join(scratch, 'evals'), projectEvents: { disabled: true }, interactiveWsRelay: { disabled: true }, stallWatchdog: { enabled: false }, skills: { disabled: true }, auth: { mode: 'off' }, auditPath: join(scratch, 'audit.log') });
    try {
      await a.ready();
      expect((await a.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'c-person', clis: ['claude'], primary: 'claude' } })).statusCode).toBe(201);
      const live = ((await a.inject({ method: 'GET', url: '/api/v1/chats/c-person/messages' })).json() as { chat: { status: string; resumable?: boolean; closeReason?: string } }).chat;
      expect(live).toMatchObject({ status: 'open', resumable: false });
      expect(live.closeReason).toBeUndefined();
      expect((await a.inject({ method: 'POST', url: '/api/v1/chats/c-person/close' })).statusCode).toBe(200);
      const closed = ((await a.inject({ method: 'GET', url: '/api/v1/chats/c-person/messages' })).json() as { chat: { status: string; resumable?: boolean; closeReason?: string } }).chat;
      expect(closed).toMatchObject({ status: 'closed', closeReason: 'closed_by_person', resumable: true });
      // An entry from before the opening was recorded: the lead CLI on the entry is the fallback; none at all = not resumable.
      const file = join(home, 'chats', 'history', 'c-person.json');
      const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      delete stored['opening'];
      writeFileSync(file, JSON.stringify(stored));
      expect(((await a.inject({ method: 'GET', url: '/api/v1/chats/c-person/messages' })).json() as { chat: { resumable?: boolean } }).chat.resumable).toBe(true);
      writeFileSync(file, JSON.stringify({ ...stored, cli: null }));
      expect(((await a.inject({ method: 'GET', url: '/api/v1/chats/c-person/messages' })).json() as { chat: { resumable?: boolean } }).chat.resumable).toBe(false);
      expect((await a.inject({ method: 'POST', url: '/api/v1/chats/c-person/resume' })).json()).toMatchObject({ code: 'lead_seat_unknown' });
    } finally {
      await a.close();
      setCrewStateHome(armedStateHome);
      removeScratch(scratch);
    }
  });
});

describe('what a chat remembers of its opening', () => {
  it('keeps ids and names only, bounded: nothing else is carried, long ids are cut, lists are capped', () => {
    const out = boundedOpening({ scopeKind: 'repo', projectId: 'p'.repeat(500), repoRefs: Array.from({ length: 80 }, (_v, i) => `r${i}`), primary: 'claude', clis: ['claude'], token: 'secret-token', path: '/home/x' } as never);
    expect(Object.keys(out).sort()).toEqual(['clis', 'primary', 'projectId', 'repoRefs', 'scopeKind']);
    expect(out.projectId).toHaveLength(128);
    expect(out.repoRefs).toHaveLength(32);
    expect(JSON.stringify(out)).not.toContain('secret-token');
  });
});
