// crew#1611: exercise the production CreateLauncher.clisJsonFor through the server and draft seam,
// all the way to the engine-bound launch input. The proposal stub never sees this launch.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ArtifactProposal, ChatMessagesResponse, ChatProposalView, HealthResponse } from 'wicked-crew-api-types';

import { tokenHash } from '../src/api/auth.js';
import { ChatHistoryStore } from '../src/api/chat-history.js';
import { createServer } from '../src/api/server.js';
import { proposalRunId } from '../src/api/chat-proposals.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent, LaunchRunInput, SessionView } from '../src/core/types.js';
import { ensureProjectInteractiveRoot } from '../src/interactive/bridge-root.js';
import * as garden from '../src/interactive/protected-edits.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { removeScratch } from './setup/scratch.js';
import { withRunViews } from './support/run-views.js';

describe('chat document launch roster (production server, crew#1611)', () => {
  const previousStateHome = crewStateHome();
  const launches: LaunchRunInput[] = [];
  const listeners = new Set<(event: CoreEvent) => void>();
  const createdDocs: string[] = [];
  let scratch: string;
  const running = new Map<string, string>();
  const owner = 'draft-operator';
  const denied = ['other-operator', 'reader', 'administrator'];
  const auth = (token: string) => ({ headers: { authorization: 'Bearer ' + token } });
  let app: FastifyInstance | undefined;
  let bridge: FastifyInstance | undefined;

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'chat-document-launch-clis-'));
    const home = join(scratch, 'state-home');
    mkdirSync(home);
    setCrewStateHome(home);
    vi.stubEnv('WICKED_CREW_SYSTEM_SETTINGS', join(scratch, 'settings.json'));
    writeFileSync(process.env['WICKED_CREW_SYSTEM_SETTINGS']!, '{}');

    // Only interactive's document-storage service is a fixture: the production bridge pool adopts
    // this local server, so Go still runs createDocInProcess, CreateLauncher and launchBoundDraft.
    // No wicked-interactive subprocess or npm download is needed.
    const root = ensureProjectInteractiveRoot('default', undefined);
    mkdirSync(root, { recursive: true });
    bridge = Fastify();
    bridge.get('/api/health', async () => ({ ok: true, root }));
    bridge.post<{ Body: { name: string } }>('/api/docs', async (req, reply) => {
      const name = req.body.name;
      const dir = join(root, name);
      mkdirSync(dir);
      writeFileSync(join(dir, 'versions.json'), JSON.stringify({ head: 0, versions: [] }));
      createdDocs.push(name);
      return reply.code(201).send({ name, head: 0, generating: true });
    });
    await bridge.listen({ port: 0, host: '127.0.0.1' });
    const address = bridge.server.address();
    if (address === null || typeof address === 'string') throw new Error('bridge has no TCP address');
    writeFileSync(join(root, '.wi-serve.json'), JSON.stringify({
      port: address.port, host: '127.0.0.1', pid: process.pid, startedAt: new Date().toISOString(), version: '0.17.0',
    }));

    await boot(home, false);
  }, 150_000);

  async function boot(home: string, team: boolean) {
    const tokensPath = join(scratch, 'team-tokens.json');
    if (team) writeFileSync(tokensPath, JSON.stringify({ tokens: [owner, ...denied].map((id, index) => ({
      sha256: tokenHash(id), actor: { id, kind: 'human', trust: ['operator', 'operator', 'observer', 'admin'][index] },
    })) }));
    const adapter = withRunViews({
      dbPath: join(home, 'core.db'),
      projectsSupported: () => true,
      getSettings: async () => ({}),
      ping: async () => 'ok',
      onLaunch: () => () => undefined,
      onEvent: (fn: (event: CoreEvent) => void) => {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      listRepos: async () => [],
      projectList: async () => [],
      projectMembers: async () => [],
      sessions: async () => launches.map((input) => input.sessionId!),
      sessionsDetail: async () => launches.map((input) => ({
        session: { id: input.sessionId, status: running.get(input.sessionId!) ?? (team ? 'completed' : 'awaiting_human'), repo_ref: null, problem: input.problem, workflow_id: input.workflow ?? 'ask', extra_write_roots: [] },
        units: [],
      })) as unknown as SessionView[],
      launchRun: async (input: LaunchRunInput) => {
        const id = input.sessionId ?? `chat-run-${launches.length + 1}`;
        if (team && input.workflow?.startsWith('interactive-')) {
          const mark = join(home, 'chats', 'history', 'private-runs', id + '.json');
          expect(existsSync(mark)).toBe(true);
          running.set(id, 'executing');
        }
        launches.push({ ...input, sessionId: id });
        return id;
      },
      workOutput: async () => '',
      runEvents: async () => [],
      getWorkflow: () => undefined,
      listPresets: async () => [{ name: 'interactive-draft', scope: 'global', steps: [{ id: 'write' }, { id: 'review' }, { id: 'check' }], created_by: 'builtin', updated_at: 1 }],
      proposePlan: async () => ({ ok: true }),
      confirmGate: async () => 'awaiting_human',
      cancelRun: async () => 'cancelled',
      chatClose: async () => undefined,
      chatList: async () => [],
      onboardedRepoOf: () => undefined,
    } as unknown as CoreAdapter);

    app = await createServer(adapter, {
      auth: team ? { mode: 'required', tokensPath } : { mode: 'off' },
      auditPath: join(scratch, 'audit.log'),
      evalStoreRoot: join(scratch, 'evals'),
      seats: { signedIn: () => true },
      chatArtifactsStub: false,
      projectEvents: { disabled: true },
      interactiveWsRelay: { disabled: true },
      stallWatchdog: { enabled: false },
      skills: { disabled: true },
      // Same arming shape as stub-engine-bus-seams.test.ts: setup/bus-double.ts supplies
      // the engine-bus calls for this test's private SQLite file. The draft seam itself is real.
      ...(team ? { interactiveChatEvents: {
        enabled: true, dbPath: join(scratch, 'bus.db'), ledgerPath: join(scratch, 'chat-ledger.json'),
        chatDir: join(scratch, 'changes'), pollIntervalMs: 60_000,
      } } : {}),
      interactiveDraftEvents: {
        enabled: true,
        dbPath: join(scratch, 'bus.db'),
        ledgerPath: join(scratch, 'draft-ledger.json'),
        draftDir: join(scratch, 'drafts'),
        pollIntervalMs: 60_000,
      },
    });
    // Bound like the real daemon: a bridge is only started once the daemon has an origin to give it (crew#2225).
    await app!.listen({ port: 0, host: '127.0.0.1' });
    const health = (await app!.inject({ method: 'GET', url: '/api/v1/health', ...(team ? auth(owner) : {}) })).json() as HealthResponse;
    expect(health.capabilities?.chatArtifacts).toMatchObject({ create: true });
    expect(health.capabilities?.chatArtifacts).not.toHaveProperty('stub', true);
  }

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await bridge?.close();
      vi.unstubAllEnvs();
      setCrewStateHome(previousStateHome);
      if (scratch !== undefined) removeScratch(scratch);
    }
  });

  it.each([
    { label: 'includes OpenCode when picked', helpers: ['claude', 'opencode'] },
    { label: 'excludes OpenCode when unpicked', helpers: ['claude', 'codex'] },
  ])('$label in the engine-bound document roster', async ({ helpers }) => {
    const chatId = `doc-clis-${helpers[1]}`;
    const opened = await app!.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId, clis: ['claude'] } });
    expect(opened.statusCode, opened.body).toBe(201);
    const sent = await app!.inject({ method: 'POST', url: `/api/v1/chats/${chatId}/messages`, payload: { text: 'Make a deck on coverage' } });
    expect(sent.statusCode, sent.body).toBe(202);
    for (const fn of listeners) fn({
      type: 'chatReply', chat: chatId, cliKey: 'claude', ok: true,
      text: 'I can make that.\n\n```wicked-make\n' + JSON.stringify({ entry: 'presentation', title: 'Coverage', sources: ['chat'] }) + '\n```\n',
    } as unknown as CoreEvent);

    let proposal: ArtifactProposal | undefined;
    await vi.waitFor(async () => {
      const response = await app!.inject({ method: 'GET', url: `/api/v1/chats/${chatId}/messages` });
      const records = (response.json() as ChatMessagesResponse).messages;
      const record = records.filter((r) => r.kind === 'proposal').at(-1);
      proposal = record?.kind === 'proposal' ? record.proposal : undefined;
      expect(proposal).toBeDefined();
    });
    expect(proposal).toMatchObject({ kind: 'create', blocked: null });
    // The real registry's opt-in seat is selected only by the person's card edit.
    expect(proposal!.helpers?.seats).not.toContain('opencode');
    const before = launches.length;
    const docsBefore = createdDocs.length;
    const go = await app!.inject({
      method: 'POST', url: `/api/v1/chats/${chatId}/proposals/${encodeURIComponent(proposal!.pid)}`,
      payload: { decision: 'go', edits: { helpers } },
    });
    expect(go.statusCode, go.body).toBe(200);
    const runId = proposalRunId(proposal!.pid);
    expect((go.json() as { view: ChatProposalView }).view).toMatchObject({
      state: 'decided', decision: 'go', result: { runId, stub: false },
    });
    expect(createdDocs).toHaveLength(docsBefore + 1);
    expect(launches).toHaveLength(before + 1);
    const documentLaunch = launches.find((input) => input.sessionId === runId);
    expect(documentLaunch).toMatchObject({ workflow: 'interactive-draft' });
    const roster = JSON.parse(documentLaunch!.clisJson!) as Array<{ key: string }>;
    const keys = roster.map((seat) => seat.key);
    expect(keys).toEqual(helpers);
    // crew#1751: the card's writer (its first helper) leads the draft, so the other helper is the distinct checker.
    expect(documentLaunch!.primary).toBe(helpers[0]);
    if (helpers.includes('opencode')) expect(keys).toContain('opencode');
    else expect(keys).not.toContain('opencode');
  });

  it('marks real authenticated Go, Try again and Refine before launch, then keeps both chats private on restart', async () => {
    const home = crewStateHome();
    await app!.close();
    await boot(home, true);
    const get = (url: string, token = owner) => app!.inject({ method: 'GET', url: '/api/v1' + url, ...auth(token) });
    const post = (url: string, payload: Record<string, unknown>) =>
      app!.inject({ method: 'POST', url: '/api/v1' + url, payload, ...auth(owner) });
    const latest = async (chat: string, retry = false) => {
      let p: ArtifactProposal | undefined;
      await vi.waitFor(async () => {
        const { messages } = (await get('/chats/' + chat + '/messages')).json() as ChatMessagesResponse;
        const record = messages.filter(m => m.kind === 'proposal').at(-1);
        p = record?.kind === 'proposal' ? record.proposal : undefined;
        expect(p?.blocked).toBeNull();
        expect(p!.pid.includes(':retry:')).toBe(retry);
      }, { timeout: 5000 });
      return p!;
    };
    const propose = async (chat: string, block: Record<string, unknown>, ref?: string) => {
      const opened = await post('/chats', { chatId: chat, clis: ['claude'] });
      expect(opened.statusCode, opened.body).toBe(201);
      const sent = await post('/chats/' + chat + '/messages', { text: 'Make a Willow brief',
        ...(ref ? { context: { artifact: { ref, version: 1 } } } : {}) });
      expect(sent.statusCode, sent.body).toBe(202);
      for (const fn of listeners) fn({
        type: 'chatReply', chat, cliKey: 'claude', ok: true,
        text: 'Here is the proposal.\n\n```wicked-make\n' + JSON.stringify(block) + '\n```\n',
      } as unknown as CoreEvent);
      return latest(chat);
    };
    const go = async (p: ArtifactProposal) => {
      const result = await post('/chats/' + p.chatId + '/proposals/' + encodeURIComponent(p.pid), { decision: 'go' });
      expect(result.statusCode, result.body).toBe(200);
      const runId = proposalRunId(p.pid);
      expect(result.json()).toMatchObject({ view: { state: 'decided', decision: 'go', result: { runId, stub: false } } });
      expect(launches.filter(row => row.sessionId === runId)).toHaveLength(1);
      return runId;
    };
    const original = await propose('willow-create', { entry: 'presentation', title: 'Willow brief', sources: ['chat'] });
    const initial = await go(original);
    running.set(initial, 'cancelled');
    for (const fn of listeners) fn({ type: 'runCancelled', session: initial } as unknown as CoreEvent);
    const retry = await latest(original.chatId, true);
    expect(retry.pid).toBe(original.chatId + ':retry:' + initial);
    const second = await go(retry);
    expect(second).not.toBe(initial);
    const dir = join(ensureProjectInteractiveRoot('default', undefined), 'willow-copy');
    mkdirSync(dir);
    writeFileSync(join(dir, '_v1.html'), '<h2 data-wid="heading">Willow</h2>');
    writeFileSync(join(dir, 'versions.json'), JSON.stringify({
      head: 1, versions: [{ version: 1, parent: null, html_file: '_v1.html', kind: 'generated' }],
    }));
    const ref = '_unfiled/willow-copy';
    // As in chat-refine-a5, the external keep checker is a fixture. This one
    // generated version has no hand edits and must never ask to drop any.
    const checkEdits = garden.protectedEdits;
    const mapping = vi.spyOn(garden, 'protectedEdits').mockImplementation((steps, touches) => {
      expect(steps).toMatchObject([{ version: 1 }]);
      expect(touches).toEqual([]);
      return checkEdits(steps, touches, { gardenRoot: () => scratch, run: async argv => {
        expect(argv).toContain('map');
        return { stdout: JSON.stringify({ ok: true, map: {}, entries: [] }), code: 0 };
      } });
    });
    let refine: string;
    try {
      const change = await propose('willow-refine', { refine: ref, ask: 'Add a subtitle' }, ref);
      expect(change.kind).toBe('refine');
      refine = await go(change);
    } finally { mapping.mockRestore(); }
    const attempts = [[initial, original.chatId], [second, original.chatId], [refine, 'willow-refine']] as const;
    const mark = (run: string) => join(home, 'chats', 'history', 'private-runs', run + '.json');
    for (const [run, chat] of attempts) {
      expect(JSON.parse(readFileSync(mark(run), 'utf8'))).toMatchObject({ sessionId: run, chatId: chat });
    }
    await app!.close();
    // The old daemon wrote empty marks on restart. Replaying the original Go must
    // return the original result without creating another attempt.
    const legacy = new ChatHistoryStore({ pathOf: () => null }, null);
    for (const [run] of attempts) legacy.markPrivateRun(run, '');
    await boot(home, true);
    for (const [run, chat] of attempts) {
      expect(JSON.parse(readFileSync(mark(run), 'utf8'))).toMatchObject({ sessionId: run, chatId: chat });
      expect((await get('/runs/' + run)).statusCode).toBe(200);
      for (const token of denied) {
        expect((await get('/runs/' + run, token)).statusCode).toBe(404);
        expect((await get('/chats/' + chat + '/messages', token)).statusCode).toBe(404);
      }
    }
    expect(await go(original)).toBe(initial);
  }, 60_000);
});
