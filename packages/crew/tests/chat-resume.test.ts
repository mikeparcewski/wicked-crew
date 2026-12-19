// c-weekly-review: a closed chat (the daemon restarted) is RESUMED, not replaced: the same conversation id, history, instance and
// lead seat; an explicit human call only; an unavailable lead seat is refused, never swapped. Driven through the real routes over
// two daemon boots on one state home.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
