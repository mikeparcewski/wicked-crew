// (B2) The chat offers its person ONE click for its CURRENT job: "include the review follow-ups". The offer rides
// `GET /chats/:id` (`offeredActions`); the click is `GET /chats/:id/followups/:runId`, which returns the capped,
// sanitised block for the composer. It sends nothing, records nothing, attaches no run brief, and reads only this
// chat's current job. Through the real routes; only the engine adapter is a stub.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ChatProposalView } from 'wicked-crew-api-types';

import { createServer } from '../src/api/server.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent, LaunchRunInput, SessionView } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';

const CHAT = 'e288a66e-5334-5255-9254-814498643270';
const OTHER_CHAT = '0b2a7d10-1111-4222-8333-444455556666';
const armedStateHome = crewStateHome();
const HOSTILE = `<b>Rename</b> the helper \`now\` ${'z'.repeat(400)}`;

describe('the one-click include-review-follow-ups action (B2)', () => {
  let scratch: string;
  let home: string;
  let app: FastifyInstance;
  let runId = '';
  let status = 'executing';
  let report = 'VERDICT: PASS\n\nFOLLOW-UPS:\n- Add a negative case for empty input.\n- Drop the sleep in b.test.js.\n';
  const launches: LaunchRunInput[] = [];
  const listeners: Array<(e: CoreEvent) => void> = [];

  const view = (): SessionView => ({
    session: { id: runId, status, repo_ref: 'wicked', workflow_id: 'bug', title: 'Fix the login page', channel: 'studio' },
    units: [
      { id: `${runId}:u1`, session_id: runId, ord: 1, description: 'fix', stage: 'build', role: 'creator', assigned_cli: 'claude', status: 'done', denial_reason: null },
      { id: `${runId}:u2`, session_id: runId, ord: 2, description: 'review', stage: 'review', role: 'evaluator', assigned_cli: 'codex', status: 'done', denial_reason: null },
    ],
  }) as unknown as SessionView;

  const adapter = (): CoreAdapter => ({
    dbPath: join(home, 'core.db'),
    projectsSupported: () => true,
    getSettings: async () => ({}),
    ping: async () => 'ok',
    onLaunch: (): (() => void) => () => undefined,
    onEvent: (fn: (e: CoreEvent) => void): (() => void) => {
      listeners.push(fn);
      return () => undefined;
    },
    listRepos: async () => [{ id: 'wicked', name: 'wicked', root_path: join(scratch, 'repo-wicked'), default_branch: 'main', registered_at: 1 }],
    projectGet: async () => null,
    projectList: async () => [],
    projectMembers: async () => [],
    launchRun: async (input: LaunchRunInput) => {
      launches.push(input);
      if (input.workflow !== undefined) runId = input.sessionId ?? 'run-1';
      return input.sessionId ?? `run-${launches.length}`;
    },
    sessions: async () => (runId === '' ? [] : [runId]),
    sessionsDetail: async () => (runId === '' ? [] : [view()]),
    runView: async (id: string) => (id === runId ? view() : undefined),
    workOutput: async (unit: string) => (unit === `${runId}:u2` ? report : 'built it'),
    runEvents: async () => [],
    listWorkflows: () => BUILTIN_WORKFLOWS,
    workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }),
    getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id),
    catalog: async () => [],
    listPresets: async () => [{ name: 'bug', scope: 'global', steps: [{ id: 'fix' }], created_by: 'builtin', updated_at: 1 }],
    supportsPowerMode: () => false,
    chatClose: async () => undefined,
    chatList: async () => [],
    onboardedRepoOf: () => undefined,
  }) as unknown as CoreAdapter;

  beforeAll(async () => {
    vi.spyOn(CoreAdapter, 'judgeCoverage').mockReturnValue(JSON.stringify({ covered: true, singleIdentity: false, authors: [], benched: [] }));
    scratch = mkdtempSync(join(tmpdir(), 'chat-followups-action-'));
    home = join(scratch, 'state-home');
    mkdirSync(home);
    mkdirSync(join(scratch, 'repo-wicked'));
    setCrewStateHome(home);
    app = await createServer(adapter(), {
      seats: { signedIn: () => true },
      evalStoreRoot: join(scratch, 'evals'),
      projectEvents: { disabled: true },
      interactiveWsRelay: { disabled: true },
      stallWatchdog: { enabled: false },
      skills: { disabled: true },
      auth: { mode: 'off' },
      auditPath: join(scratch, 'audit.log'),
    });
    await app.ready();
  }, 150_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await app.close();
    setCrewStateHome(armedStateHome);
    removeScratch(scratch);
  });

  const detail = async (chat = CHAT) => (await app.inject({ method: 'GET', url: `/api/v1/chats/${chat}` })).json() as { offeredActions?: Array<Record<string, unknown>>; messages?: unknown[] };

  it('offers nothing before a job exists or while it runs; offers one action once it finished with follow-ups', async () => {
    const opened = await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: CHAT, clis: ['claude', 'codex'], repoRefs: ['wicked'], accepts: ['job'] } });
    expect(opened.statusCode, opened.body).toBe(201);
    expect((await detail()).offeredActions).toBeUndefined();
    const sent = await app.inject({ method: 'POST', url: `/api/v1/chats/${CHAT}/messages`, payload: { text: 'the login page 500s' } });
    expect(sent.statusCode, sent.body).toBe(202);
    for (const fn of listeners) fn({ type: 'chatReply', chat: CHAT, cliKey: 'claude', text: 'Looks like a bug.', ok: true } as unknown as CoreEvent);
    await new Promise((r) => setTimeout(r, 50));
    const made = await app.inject({ method: 'POST', url: `/api/v1/chats/${CHAT}/proposals`, payload: { card: 'bug', source: 'pick', requestId: 'b2', words: 'the login page 500s' } });
    expect(made.statusCode, made.body).toBe(201);
    const p = (made.json() as { view: ChatProposalView }).view.proposal;
    const go = await app.inject({ method: 'POST', url: `/api/v1/chats/${CHAT}/proposals/${encodeURIComponent(p.pid)}`, payload: { decision: 'go' } });
    expect(go.statusCode, go.body).toBe(200);
    for (let i = 0; i < 100 && runId === ''; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(runId).not.toBe('');
    // Running: nothing offered.
    status = 'executing';
    expect((await detail()).offeredActions).toBeUndefined();
    // Finished with follow-ups: one action naming the run, the count and the label.
    status = 'completed';
    const offers = (await detail()).offeredActions;
    expect(offers).toHaveLength(1);
    expect(offers![0]).toMatchObject({ kind: 'include-followups', runId, count: 2 });
    expect(typeof offers![0]!['label']).toBe('string');
    // Finished with none: nothing.
    const kept = report;
    report = 'VERDICT: PASS\n\nFOLLOW-UPS: none\n';
    expect((await detail()).offeredActions).toBeUndefined();
    report = kept;
  });

  it('the click returns the block for the composer and changes nothing: no launch, no transcript record, no run brief', async () => {
    status = 'completed';
    const before = await detail();
    const launchesBefore = launches.length;
    const res = await app.inject({ method: 'GET', url: `/api/v1/chats/${CHAT}/followups/${runId}` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json() as { runId: string; count: number; shown: number; text: string; label: string };
    expect(body).toMatchObject({ runId, count: 2, shown: 2 });
    expect(body.text).toBe(`Review follow-ups from "${body.label}" (2):\n- Add a negative case for empty input.\n- Drop the sleep in b.test.js.`);
    expect(body.text).not.toContain(runId);
    expect(launches).toHaveLength(launchesBefore);
    expect((await detail()).messages).toEqual(before.messages);
  });

  it('caps and sanitises what the click returns', async () => {
    status = 'completed';
    const kept = report;
    report = `FOLLOW-UPS:\n${Array.from({ length: 10 }, (_, i) => `- ${i === 0 ? HOSTILE : `plain ${i}`}`).join('\n')}\n`;
    try {
      const res = await app.inject({ method: 'GET', url: `/api/v1/chats/${CHAT}/followups/${runId}` });
      expect(res.statusCode, res.body).toBe(200);
      const first = (res.json() as { text: string }).text.split('\n')[1]!;
      expect(first.length).toBeLessThanOrEqual(2 + 300);
      expect(first).not.toMatch(/[<>`]/);
    } finally {
      report = kept;
    }
  });

  it('refuses what is not this chat\'s current finished job: another run id, another chat, a running job, none', async () => {
    status = 'completed';
    const wrong = await app.inject({ method: 'GET', url: `/api/v1/chats/${CHAT}/followups/${runId}-other` });
    expect(wrong.statusCode, wrong.body).toBe(409);
    expect((wrong.json() as { code: string }).code).toBe('not_current_job');
    const other = await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: OTHER_CHAT, clis: ['claude', 'codex'], repoRefs: ['wicked'], accepts: ['job'] } });
    expect(other.statusCode, other.body).toBe(201);
    const foreign = await app.inject({ method: 'GET', url: `/api/v1/chats/${OTHER_CHAT}/followups/${runId}` });
    expect(foreign.statusCode, foreign.body).toBe(404);
    expect((await detail(OTHER_CHAT)).offeredActions).toBeUndefined();
    status = 'executing';
    const running = await app.inject({ method: 'GET', url: `/api/v1/chats/${CHAT}/followups/${runId}` });
    expect(running.statusCode, running.body).toBe(404);
    status = 'completed';
  });
});
