// Only a person takes a check off a job: `skipQeAcceptance` and `reducedAssurance` from an actor that is not a person are
// 403 `human_operator_only`, audited, with nothing launched, on every route that carries them. A job crew launches for a
// person (a chat Start, and a reshape of a job the person started with reduced assurance) keeps the person's choice,
// because it is launched as that person. Real routes, real sign-in, real job launcher, down to the engine's launch.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ChatProposalView } from 'wicked-crew-api-types';

import { createServer } from '../src/api/server.js';
import { tokenHash } from '../src/api/auth.js';
import { emitOnBus } from '../src/core/bus.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent, LaunchRunInput } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import { withRunViews } from './support/run-views.js';

const ACTORS = {
  person: { id: 'priya', kind: 'human', trust: 'operator' },
  agent: { id: 'ci-runner', kind: 'agent', trust: 'operator' },
  system: { id: 'automation', kind: 'system', trust: 'operator' },
} as const;
type Who = keyof typeof ACTORS;
const NOT_PEOPLE: Who[] = ['agent', 'system'];
const SKIP = { skipQeAcceptance: { reason: 'docs only' } };
const REDUCED = { reducedAssurance: true };

const armedStateHome = crewStateHome();
const priorDemo = process.env['WICKED_DEMO_DIR'];
const priorInbox = process.env['WICKED_CAPTURE_INBOX_DIR'];
let scratch: string;
let app: FastifyInstance;
let auditPath: string;
const launches: LaunchRunInput[] = [];
const confirms: unknown[][] = [];
/** The run a reshape answers, waiting at its first plan. */
let held: string | null = null;
let heldStatus = 'awaiting_human';
const listeners: Array<(e: CoreEvent) => void> = [];

const post = (who: Who, url: string, payload: object) =>
  app.inject({ method: 'POST', url: `/api/v1${url}`, payload, headers: { authorization: `Bearer token-${who}` } });

type Line = { action: string; actor: { id: string }; runId?: string; detail?: Record<string, unknown> };
const auditOf = async (action: string): Promise<Line[]> => {
  // The trail is appended off the request path.
  await new Promise((r) => setTimeout(r, 50));
  return existsSync(auditPath)
    ? readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Line).filter((l) => l.action === action)
    : [];
};

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'people-waive-'));
  const home = join(scratch, 'state-home');
  mkdirSync(home);
  mkdirSync(join(scratch, 'repo'));
  process.env['WICKED_DEMO_DIR'] = join(scratch, 'demos');
  process.env['WICKED_CAPTURE_INBOX_DIR'] = join(scratch, 'inbox');
  mkdirSync(process.env['WICKED_DEMO_DIR']);
  mkdirSync(process.env['WICKED_CAPTURE_INBOX_DIR']);
  setCrewStateHome(home);
  auditPath = join(scratch, 'audit.log');
  const tokensPath = join(scratch, 'tokens.json');
  writeFileSync(tokensPath, JSON.stringify({
    version: 1,
    tokens: Object.entries(ACTORS).map(([who, actor]) => ({ sha256: tokenHash(`token-${who}`), actor })),
  }), { mode: 0o600 });
  const adapter = withRunViews({
    dbPath: join(home, 'core.db'),
    busDbPath: join(home, 'bus.db'),
    projectsSupported: () => true,
    getSettings: async () => ({}),
    ping: async () => 'ok',
    onLaunch: () => () => undefined,
    onEvent: (fn: (e: CoreEvent) => void) => { listeners.push(fn); return () => undefined; },
    listRepos: async () => [{ id: 'r-crew', name: 'wicked-crew', root_path: join(scratch, 'repo'), default_branch: 'main', registered_at: 1 }],
    projectGet: async () => null,
    projectList: async () => [],
    projectMembers: async () => [],
    launchRun: async (input: LaunchRunInput) => { launches.push(input); return input.sessionId; },
    sessions: async () => launches.map((l) => l.sessionId),
    sessionsDetail: async () => (held === null ? [] : [{
      session: { id: held, workflow_id: 'bug', problem: 'p', status: heldStatus, repo_ref: 'r-crew', clis: ['claude'], unit_ix: 0, attempt: 0, workdir: null, extra_write_roots: [], archived_at: null, archive_note: null, entity_mode: 'none', collection_scope: null, human_confirm: 'before:1' },
      units: [{ id: `${held}:u1`, session_id: held, ord: 1, status: 'pending' }],
    }]),
    interactionRequests: async (id: string) => (id === held ? [{ kind: 'gate', ord: 1, gate_kind: 'plan_approval', prompt: 'Approve the plan?', created_at: 1 }] : []),
    supportsPlanSendBack: () => true,
    confirmGate: async (...args: unknown[]) => { confirms.push(args); heldStatus = 'cancelled'; return 'cancelled'; },
    runEvents: async () => [],
    listWorkflows: () => BUILTIN_WORKFLOWS,
    workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }),
    getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id),
    catalog: async () => [{ id: 'demo_record' }],
    listPresets: async () => ['bug', 'feature'].map((name) => ({ name, scope: 'global', steps: [{ id: 'fix' }], created_by: 'builtin', updated_at: 1 })),
    supportsPowerMode: () => false,
    supportsStandIns: () => false,
    chatClose: async () => undefined,
    chatList: async () => [],
    onboardedRepoOf: () => undefined,
  }) as unknown as CoreAdapter;
  app = await createServer(adapter, {
    seats: { signedIn: () => true },
    evalStoreRoot: join(scratch, 'evals'),
    projectEvents: { disabled: true },
    interactiveWsRelay: { disabled: true },
    stallWatchdog: { enabled: false },
    skills: { disabled: true },
    auth: { mode: 'required', tokensPath, configPath: join(scratch, 'no-auth.json') },
    auditPath,
  });
  await app.ready();
}, 150_000);

afterAll(async () => {
  await app.close();
  setCrewStateHome(armedStateHome);
  if (priorDemo === undefined) delete process.env['WICKED_DEMO_DIR']; else process.env['WICKED_DEMO_DIR'] = priorDemo;
  if (priorInbox === undefined) delete process.env['WICKED_CAPTURE_INBOX_DIR']; else process.env['WICKED_CAPTURE_INBOX_DIR'] = priorInbox;
  removeScratch(scratch);
});

beforeEach(() => { launches.length = 0; confirms.length = 0; held = null; });

describe('POST /runs', () => {
  const cases = [
    ['skipQeAcceptance', SKIP, 'skip QE acceptance'],
    ['reducedAssurance', REDUCED, 'start a job without an independent reviewer'],
  ] as const;
  for (const [field, body, words] of cases) {
    it.each(NOT_PEOPLE)(`${field} from an operator of kind %s is 403, says what to do, is audited, and launches nothing`, async (who) => {
      const before = (await auditOf('run.launch_refused')).length;
      const res = await post(who, '/runs', { problem: 'p', workflow: 'bug', ...body });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().code).toBe('human_operator_only');
      expect(res.json().error).toContain(`only a person can ${words}`);
      expect(res.json().error).toContain(`Leave ${field} out to start the job with its checks, or ask a person to start it.`);
      expect(launches).toEqual([]);
      const lines = (await auditOf('run.launch_refused')).slice(before);
      expect(lines).toEqual([expect.objectContaining({ actor: ACTORS[who], detail: { reason: 'human_operator_only', field, workflow: 'bug' } })]);
    });

    it(`${field} from a person launches, and reaches the engine`, async () => {
      const res = await post('person', '/runs', { problem: 'p', workflow: 'bug', ...body });
      expect(res.statusCode, res.body).toBe(201);
      expect(launches).toHaveLength(1);
      expect(launches[0]).toMatchObject(field === 'reducedAssurance' ? { reducedAssurance: true } : { skipQeAcceptanceReason: 'docs only' });
    });
  }

  it('an agent still launches with its checks: neither field, reducedAssurance false, or QE acceptance forced', async () => {
    for (const body of [{}, { reducedAssurance: false }, { forceQeAcceptance: true }]) {
      const res = await post('agent', '/runs', { problem: 'p', workflow: 'bug', ...body });
      expect(res.statusCode, res.body).toBe(201);
    }
    expect(launches).toHaveLength(3);
    for (const l of launches) {
      expect(l.reducedAssurance).toBeUndefined();
      expect(l.skipQeAcceptanceReason).toBeUndefined();
    }
  });
});

describe('the routes that pass the field on', () => {
  const routes = [
    ['capture', '/projects/p-1/capture', { notes: 'a note' }, () => readdirSync(join(scratch, 'inbox'))],
    ['demo', '/projects/default/demo', { url: 'http://127.0.0.1:5173/', audience: 'a', show: 'b' }, () => readdirSync(join(scratch, 'demos'))],
  ] as const;
  for (const [name, url, body, left] of routes) {
    it.each(NOT_PEOPLE)(`${name}: %s gets the launch's 403 and leaves no files behind`, async (who) => {
      const res = await post(who, url, { ...body, ...REDUCED });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().code).toBe('human_operator_only');
      expect(launches).toEqual([]);
      expect(left()).toEqual([]);
    });
    it(`${name}: a person's launches reduced`, async () => {
      const res = await post('person', url, { ...body, ...REDUCED });
      expect(res.statusCode, res.body).toBe(201);
      expect(launches[0]!.reducedAssurance).toBe(true);
    });
  }

  it.each(NOT_PEOPLE)('a schedule saved with reduced assurance stays a person\'s (%s)', async (who) => {
    const res = await app.inject({ method: 'PUT', url: '/api/v1/schedules/nightly', payload: { workflow: 'bug', everyHours: 24, ...REDUCED }, headers: { authorization: `Bearer token-${who}` } });
    expect(res.statusCode, res.body).toBe(403);
  });

  it('a campaign takes neither field, in any spelling', async () => {
    for (const extra of [SKIP, REDUCED, { skip_qe_acceptance_reason: 'x' }]) {
      const res = await post('agent', '/campaigns', { scenarios: [{ id: 's', agent: { problem: 'p', workflow: 'bug', ...extra } }] });
      expect(res.statusCode, res.body).toBe(400);
    }
  });
});

describe('a job crew launches for a person keeps the person\'s choice', () => {
  it('a chat Start with reduced assurance, then that job reshaped: both launch reduced, as the person', async () => {
    const chatId = 'waive-1';
    const opened = await post('person', '/chats', { chatId, clis: ['claude'], repoRefs: ['r-crew'], accepts: ['job'] });
    expect(opened.statusCode, opened.body).toBe(201);
    const sent = await post('person', `/chats/${chatId}/messages`, { text: 'the login page 500s' });
    expect(sent.statusCode, sent.body).toBe(202);
    for (const fn of listeners) fn({ type: 'chatReply', chat: chatId, cliKey: 'claude', text: 'Looks like a bug.', ok: true } as unknown as CoreEvent);
    await new Promise((r) => setTimeout(r, 50));
    const made = await post('person', `/chats/${chatId}/proposals`, { card: 'bug', source: 'pick', requestId: 'r1', words: 'the login page 500s' });
    expect(made.statusCode, made.body).toBe(201);
    const pid = (made.json() as { view: ChatProposalView }).view.proposal.pid;
    const go = { decision: 'go', edits: { seats: ['claude', 'codex', 'pi'] }, ...REDUCED };
    launches.length = 0;

    const byAgent = await post('agent', `/chats/${chatId}/proposals/${encodeURIComponent(pid)}`, go);
    expect(byAgent.statusCode, byAgent.body).toBe(403);
    expect(launches).toEqual([]);

    const started = await post('person', `/chats/${chatId}/proposals/${encodeURIComponent(pid)}`, go);
    expect(started.statusCode, started.body).toBe(200);
    expect(launches).toHaveLength(1);
    expect(launches[0]!.reducedAssurance).toBe(true);

    // The job waits at its first plan; the person starts it again as another job.
    held = launches[0]!.sessionId!;
    await emitOnBus(join(scratch, 'state-home', 'bus.db'), {
      event_type: 'wicked.team.gate.opened', domain: 'core-fixture', subdomain: 'team', idempotency_key: 'waive-gate-1',
      payload: { run_id: held, gate_id: 'g1', kind: 'plan_approval', plan_rev: 1 },
    } as unknown as Parameters<typeof emitOnBus>[1]);
    const again = { card: 'feature', requestId: 'again-1' };
    const refused = await post('agent', `/runs/${held}/reshape`, again);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(launches).toHaveLength(1);
    let reshaped = await post('person', `/runs/${held}/reshape`, again);
    if (reshaped.statusCode === 409 && reshaped.json().code === 'reshape_loses_check') {
      const { lost, lostSeats } = reshaped.json() as { lost: string[]; lostSeats: string[] };
      reshaped = await post('person', `/runs/${held}/reshape`, { ...again, confirmLoss: [...lost, ...lostSeats] });
    }
    expect(reshaped.statusCode, reshaped.body).toBe(200);
    expect(confirms).toHaveLength(1);
    expect(launches).toHaveLength(2);
    expect(launches[1]).toMatchObject({ workflow: 'feature', reducedAssurance: true });
    const launched = await auditOf('run.launched');
    for (const l of launches) {
      expect(launched.find((e) => e.runId === l.sessionId)).toMatchObject({ actor: ACTORS.person, detail: { reducedAssurance: true } });
    }
  });
});
