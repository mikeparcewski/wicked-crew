// R4: the private mark of a chat's own run is DURABLE (written before the launch, kept with the chat's ownership data), the
// predicate fails closed, run learnings never see a private run, and project member lists hide private chat and run ids.
// Real createServer under `auth: required`, restarted over the same temp state; only the engine adapter is a stub.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { SystemSnapshot } from 'wicked-crew-api-types';

import { tokenHash } from '../src/api/auth.js';
import { createServer } from '../src/api/server.js';
import { ChatHistoryStore } from '../src/api/chat-history.js';
import { AuditLog } from '../src/api/audit.js';
import { proposalRunId } from '../src/api/chat-proposals.js';
import { DocBindingStore } from '../src/interactive/doc-binding.js';
import { isPrivateChatRun, plainChatRunHidden } from '../src/api/chat-run-privacy.js';
import { RunTimingIndex } from '../src/api/run-timing-index.js';
import { SourceReadLog } from '../src/knowledge/gate/record.js';
import { DecisionLedger } from '../src/decisions/ledger.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent, LaunchRunInput, RosterSeat } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';
import { withRunViews } from './support/run-views.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';

const armedStateHome = crewStateHome();
const armedEnv = { settings: process.env['WICKED_CREW_SYSTEM_SETTINGS'], mode: process.env['WICKED_CREW_RUN_LEARNINGS'], dir: process.env['WICKED_CREW_LEARNINGS_DIR'] };
const SECRET = 'zebrafinch-quarterly-layoff-plan';
const SECRET2 = 'okapi-acquisition-target-list';
const JOB_TEXT = 'narwhal-release-checklist for the shared project';
const GO_TEXT = 'Fix the login page 500 error please';
const NODE_RUN = 'camp-1:node-a:a0'; // a campaign node's own run id (engine-origin: no crew launch record)
const LEGACY_RUN = 'legacy-ask-run'; // a session the engine holds that crew has no record of
const OWNER = 'owner-token';
const OTHERS = ['other-token', 'observer-token', 'admin-token', 'agent-token', 'system-token'] as const;

describe('R4: durable private marks, fail-closed predicate, learning guard, project members', () => {
  let scratch: string;
  let home: string;
  let tokensPath: string;
  let learnDir: string;
  let app: FastifyInstance;
  const launches: LaunchRunInput[] = [];
  const listeners: Array<(e: CoreEvent) => void> = [];
  let m1Run = ''; // maria's chat m1 run (default project)
  let x1Run = ''; // maria's chat x1 run (named project)
  let jobRun = ''; // sam's direct job
  let goRun = ''; // a job launched from maria's conversation via a proposal's Go
  const engineViews = new Map<string, Record<string, unknown>>();

  const viewOf = (input: LaunchRunInput) => ({
    session: { id: input.sessionId, status: 'completed', problem: input.problem, title: null, created_at: Date.now(), archived_at: null, extra_write_roots: [], project_id: null, workflow_id: input.workflow ?? null, repo_ref: input.repoRef ?? null, mode: 'shared' },
    units: [{ ord: 0, id: `${input.sessionId}:u0`, description: JSON.stringify((input as { plan?: unknown }).plan ?? {}), status: 'completed', kind: 'agent', attempts: 0 }],
  });
  const members = (kind: string, ref: string) => ({ id: `m-${ref}`, project_id: 'proj-x', member_kind: kind, member_ref: ref, meta: null, attached_at: 1, attached_by: 'api' });
  const adapter = (): CoreAdapter => withRunViews({
    dbPath: join(home, 'core.db'),
    projectsSupported: () => true,
    getSettings: async () => ({}),
    ping: async () => 'ok',
    onLaunch: (): (() => void) => () => undefined,
    onEvent: (fn: (e: CoreEvent) => void): (() => void) => { listeners.push(fn); return () => undefined; },
    listRepos: async () => [{ id: 'r-crew', name: 'wicked-crew', root_path: join(scratch, 'repo-crew'), default_branch: 'main', registered_at: 1 }],
    projectGet: async (id: string) => (id === 'proj-x' ? { id: 'proj-x', name: 'Named', status: 'active', description: '', created_at: 1, updated_at: 1 } : null),
    projectList: async () => [{ id: 'proj-x', name: 'Named', status: 'active', description: '', created_at: 1, updated_at: 1 }],
    projectMembers: async (id: string) => (id === 'proj-x' ? [members('crew.chat', 'x1'), members('crew.run', x1Run), members('crew.run', jobRun)] : []),
    launchRun: async (input: LaunchRunInput) => { launches.push(input); return input.sessionId!; },
    proposePlan: async () => ({ ok: true }),
    confirmGate: async () => 'awaiting_human',
    sessions: async () => [...launches.map((i) => i.sessionId!), ...engineViews.keys()],
    sessionsDetail: async () => [...launches.map(viewOf), ...engineViews.values()],
    runEvents: async () => [],
    workOutput: async () => null,
    listWorkflows: () => BUILTIN_WORKFLOWS,
    workflowCatalog: async () => ({ workflows: BUILTIN_WORKFLOWS, unavailable: [] }),
    getWorkflow: (id: string) => BUILTIN_WORKFLOWS.find((w) => w.id === id),
    catalog: async () => [],
    listPresets: async () => [{ name: 'bug', scope: 'global', steps: [{ id: 'fix' }], created_by: 'builtin', updated_at: 1 }],
    supportsPowerMode: () => false,
    chatClose: async () => undefined,
    cancelRun: async () => undefined,
    chatList: async () => [{ chatId: 'm1' }, { chatId: 'g1' }],
    onboardedRepoOf: () => undefined,
  } as never) as unknown as CoreAdapter;

  const opts = () => ({
    seats: { signedIn: (key: string) => key === 'claude' || key === 'codex' },
    evalStoreRoot: join(scratch, 'evals'),
    projectEvents: { disabled: true },
    interactiveWsRelay: { disabled: true },
    stallWatchdog: { enabled: false },
    skills: { disabled: true },
  } as const);
  const bootOn = async (auditPath: string): Promise<FastifyInstance> => {
    const a = await createServer(adapter(), { ...opts(), auth: { mode: 'required', tokensPath }, auditPath });
    await a.ready();
    return a;
  };
  const auth = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });
  const get = (a: FastifyInstance, url: string, t: string) => a.inject({ method: 'GET', url, ...auth(t) });
  const listed = async (a: FastifyInstance, t: string): Promise<string[]> => ((await get(a, '/api/v1/runs', t)).json() as { runs: Array<{ session: { id: string } }> }).runs.map((r) => r.session.id);
  const NOT_FOUND = JSON.stringify({ error: 'Run not found' });
  const auditA = () => join(scratch, 'audit.log');

  beforeAll(async () => {
    vi.spyOn(CoreAdapter, 'judgeCoverage').mockReturnValue(JSON.stringify({ covered: true, singleIdentity: false, authors: [], benched: [] }));
    scratch = mkdtempSync(join(tmpdir(), 'chat-path-run-privacy-durable-'));
    home = join(scratch, 'state-home');
    learnDir = join(scratch, 'learnings');
    mkdirSync(home);
    mkdirSync(join(scratch, 'repo-crew'));
    setCrewStateHome(home);
    process.env['WICKED_CREW_SYSTEM_SETTINGS'] = join(scratch, 'settings.json');
    process.env['WICKED_CREW_RUN_LEARNINGS'] = 'extract';
    process.env['WICKED_CREW_LEARNINGS_DIR'] = learnDir;
    const roster = CoreAdapter.roster() as RosterSeat[];
    vi.spyOn(CoreAdapter, 'roster').mockReturnValue(roster.map((s) => s.key === 'claude' ? { ...s, display_name: 'Claude' } : s));
    tokensPath = join(scratch, 'tokens.json');
    writeFileSync(tokensPath, JSON.stringify({ tokens: [
      { sha256: tokenHash(OWNER), actor: { id: 'maria', kind: 'human', trust: 'operator' } },
      { sha256: tokenHash('observer-token'), actor: { id: 'watcher', kind: 'human', trust: 'observer' } },
      { sha256: tokenHash('other-token'), actor: { id: 'sam', kind: 'human', trust: 'operator' } },
      { sha256: tokenHash('admin-token'), actor: { id: 'root', kind: 'human', trust: 'admin' } },
      { sha256: tokenHash('agent-token'), actor: { id: 'bot', kind: 'agent', trust: 'operator' } },
      { sha256: tokenHash('system-token'), actor: { id: 'system', kind: 'system', trust: 'operator' } },
    ] }));
    app = await bootOn(auditA());
    const open = async (chatId: string) => expect((await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId, clis: ['claude'], repoRefs: ['r-crew'], accepts: ['job'] }, ...auth(OWNER) })).statusCode).toBe(201);
    const send = (chatId: string, text: string) => app.inject({ method: 'POST', url: `/api/v1/chats/${chatId}/messages`, payload: { text }, ...auth(OWNER) });
    await open('m1');
    expect((await send('m1', `what about the ${SECRET}?`)).statusCode).toBe(202);
    m1Run = launches.at(-1)!.sessionId!;
    await open('x1');
    expect((await send('x1', `and the ${SECRET2}?`)).statusCode).toBe(202);
    x1Run = launches.at(-1)!.sessionId!;
    const job = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: JOB_TEXT, clisJson: '[]' }, ...auth('other-token') });
    expect([200, 201, 202], job.body).toContain(job.statusCode);
    jobRun = launches.at(-1)!.sessionId!;
    // an explicit shared job launched from a conversation: a proposal and its Go (the proposal marker lands on the launch record)
    await open('g1');
    const r1 = await send('g1', GO_TEXT);
    expect(r1.statusCode, r1.body).toBe(202);
    for (const fn of listeners) fn({ type: 'chatReply', chat: 'g1', cliKey: 'claude', turnId: (r1.json() as { turnId: string }).turnId, text: 'Looks like a bug.', ok: true } as unknown as CoreEvent);
    const n0 = launches.length;
    const made = await app.inject({ method: 'POST', url: '/api/v1/chats/g1/proposals', payload: { card: 'bug', source: 'pick', requestId: 'job1', words: GO_TEXT }, ...auth(OWNER) });
    const pid = (made.json() as { view?: { proposal?: { pid?: string } } }).view?.proposal?.pid;
    expect(pid, made.body).toBeTruthy();
    const go = await app.inject({ method: 'POST', url: `/api/v1/chats/g1/proposals/${encodeURIComponent(pid!)}`, payload: { decision: 'go' }, ...auth(OWNER) });
    expect(go.statusCode, go.body).toBeLessThan(300);
    expect(launches.length, go.body).toBeGreaterThan(n0);
    goRun = launches[n0]!.sessionId!;
    expect(new Set([m1Run, x1Run, jobRun, goRun]).size).toBe(4);
    engineViews.set(NODE_RUN, { session: { id: NODE_RUN, status: 'completed', problem: 'campaign node', title: null, created_at: Date.now(), archived_at: null, extra_write_roots: [], project_id: null, workflow_id: null, repo_ref: null, mode: 'shared' }, units: [] });
    engineViews.set(LEGACY_RUN, { session: { id: LEGACY_RUN, status: 'completed', problem: 'legacy engine session', title: null, created_at: Date.now(), archived_at: null, extra_write_roots: [], project_id: null, workflow_id: null, repo_ref: null, mode: 'shared' }, units: [] });
  }, 150_000);

  afterAll(async () => {
    await app.close().catch(() => undefined);
    vi.restoreAllMocks();
    setCrewStateHome(armedStateHome);
    for (const [k, v] of [['WICKED_CREW_SYSTEM_SETTINGS', armedEnv.settings], ['WICKED_CREW_RUN_LEARNINGS', armedEnv.mode], ['WICKED_CREW_LEARNINGS_DIR', armedEnv.dir]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    try { chmodSync(join(home, 'chats', 'history', 'private-runs'), 0o700); } catch { /* may not exist */ }
    removeScratch(scratch);
  });

  /** The whole read matrix for one booted daemon: private runs hidden from every non-owner, owner and shared jobs intact. */
  const expectProtected = async (a: FastifyInstance, label: string, privateRuns: string[], sharedRuns: string[]) => {
    for (const run of privateRuns) {
      const mine = await get(a, `/api/v1/runs/${run}`, OWNER);
      expect(mine.statusCode, `${label} owner ${run}`).toBe(200);
      expect(await listed(a, OWNER), `${label} owner list`).toContain(run);
      for (const t of OTHERS) {
        expect(await listed(a, t), `${label} ${t} list`).not.toContain(run);
        for (const path of ['', '/events', '/evidence', '/units/u0/output', '/deliver-text']) {
          const res = await get(a, `/api/v1/runs/${run}${path}`, t);
          expect(res.statusCode, `${label} ${t} ${path}`).toBe(404);
          expect(res.body, `${label} ${t} ${path}`).toBe(NOT_FOUND);
        }
        const found = JSON.stringify((await get(a, '/api/v1/search?q=zebrafinch&limit=20', t)).json());
        expect(found, `${label} ${t} search`).not.toContain(run);
        expect(found, `${label} ${t} search`).not.toContain(SECRET);
      }
    }
    for (const run of sharedRuns) {
      for (const t of [OWNER, ...OTHERS]) {
        const res = await get(a, `/api/v1/runs/${run}`, t);
        expect(res.statusCode, `${label} ${t} shared ${run}`).toBe(200);
        expect(await listed(a, t), `${label} ${t} shared list`).toContain(run);
        for (const path of ['/events', '/evidence']) expect((await get(a, `/api/v1/runs/${run}${path}`, t)).body, `${label} ${t} ${path}`).not.toBe(NOT_FOUND);
      }
    }
  };

  it('the first message wrote a durable mark BEFORE launching (file on disk, with the chat id), next to the chat ownership data', () => {
    const dir = join(home, 'chats', 'history', 'private-runs');
    const names = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
    expect(names).toEqual(expect.arrayContaining([`${m1Run}.json`, `${x1Run}.json`]));
    expect(JSON.parse(readFileSync(join(dir, `${m1Run}.json`), 'utf8'))).toMatchObject({ sessionId: m1Run, chatId: 'm1' });
    // the explicit jobs carry no mark
    expect(existsSync(join(dir, `${jobRun}.json`))).toBe(false);
    expect(existsSync(join(dir, `${goRun}.json`))).toBe(false);
  });

  it('ordering: the mark is on disk before launchRun is called (a launch whose mark cannot be written does not happen)', async () => {
    const dir = join(home, 'chats', 'history');
    const seen: boolean[] = [];
    const real = adapter();
    const spy = vi.spyOn(real, 'launchRun').mockImplementation(async (input: LaunchRunInput) => { seen.push(existsSync(join(dir, 'private-runs', `${input.sessionId}.json`))); launches.push(input); return input.sessionId!; });
    const probe = await createServer(real, { ...opts(), auth: { mode: 'required', tokensPath }, auditPath: join(scratch, 'audit-order.log') });
    await probe.ready();
    try {
      expect((await probe.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'ord1', clis: ['claude'], repoRefs: ['r-crew'] }, ...auth(OWNER) })).statusCode).toBe(201);
      expect((await probe.inject({ method: 'POST', url: '/api/v1/chats/ord1/messages', payload: { text: 'ordering question' }, ...auth(OWNER) })).statusCode).toBe(202);
      expect(seen).toEqual([true]);
      // the mark store cannot be written: nothing launches
      const blocked = join(dir, 'private-runs');
      chmodSync(blocked, 0o500);
      try {
        expect((await probe.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'ord2', clis: ['claude'], repoRefs: ['r-crew'] }, ...auth(OWNER) })).statusCode).toBe(201);
        const n = launches.length;
        const res = await probe.inject({ method: 'POST', url: '/api/v1/chats/ord2/messages', payload: { text: 'second ordering question' }, ...auth(OWNER) });
        if (process.getuid?.() !== 0) {
          expect(res.statusCode, res.body).toBe(503);
          expect(launches.length).toBe(n);
        }
      } finally { chmodSync(blocked, 0o700); }
    } finally { spy.mockRestore(); await probe.close(); }
  });

  it('LEARNING GUARD (live): a private run is not swept at its end; a shared job, even one launched from a conversation, still is', async () => {
    for (const run of [m1Run, x1Run, jobRun, goRun]) for (const fn of listeners) fn({ type: 'sessionCompleted', session: run } as unknown as CoreEvent);
    await vi.waitFor(() => { expect(existsSync(join(learnDir, jobRun))).toBe(true); expect(existsSync(join(learnDir, goRun))).toBe(true); }, { timeout: 15_000 });
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(join(learnDir, m1Run))).toBe(false);
    expect(existsSync(join(learnDir, x1Run))).toBe(false);
  });

  it('PROJECT MEMBERS: default and named project, GET /projects/:id and /members, hide private chat ids and run ids from every non-owner; owner and shared jobs stay', async () => {
    const seen = async (t: string, url: string) => JSON.stringify((await get(app, url, t)).json());
    for (const url of ['/api/v1/projects/default', '/api/v1/projects/default/members', '/api/v1/projects/proj-x', '/api/v1/projects/proj-x/members', '/api/v1/projects/default/activity', '/api/v1/projects/proj-x/activity']) {
      for (const t of OTHERS) {
        const body = await seen(t, url);
        for (const id of [m1Run, x1Run, 'm1', 'x1', 'g1']) expect(body, `${t} ${url} ${id}`).not.toContain(id.length > 3 ? id : `"member_ref":"${id}"`);
        expect(body, `${t} ${url}`).not.toContain(SECRET);
      }
    }
    // paired positive controls: the owner sees her own chat and run members; collaborators see the shared jobs
    const ownerNamed = await seen(OWNER, '/api/v1/projects/proj-x/members');
    expect(ownerNamed).toContain('"member_ref":"x1"');
    expect(ownerNamed).toContain(x1Run);
    expect(await seen(OWNER, '/api/v1/projects/proj-x')).toContain(x1Run);
    const ownerDefault = await seen(OWNER, '/api/v1/projects/default/members');
    expect(ownerDefault).toContain('"member_ref":"m1"');
    expect(ownerDefault).toContain(m1Run);
    for (const t of [OWNER, ...OTHERS]) {
      expect(await seen(t, '/api/v1/projects/proj-x/members'), t).toContain(jobRun);
      expect(await seen(t, '/api/v1/projects/proj-x'), t).toContain(jobRun);
      expect(await seen(t, '/api/v1/projects/default/members'), t).toContain(goRun);
      expect(await seen(t, '/api/v1/projects/default'), t).toContain(goRun);
    }
  });

  describe('restarts over the same temp state', () => {
    it('healthy restart: private runs stay hidden from every non-owner (admin, agent and system included); shared jobs and the job from the conversation stay usable; ordinary team data works', async () => {
      new DecisionLedger().appendRecord({
        op: 'record', v: 1, id: 'dec-go', at: Date.now(), project_id: null, host: { kind: 'chat', recorder: 'test' },
        origin: { actor: { id: 'maria', kind: 'human', trust: 'operator' }, auth_mode: 'required', words: 'shared gate note', message_sha256: 'dec-go', words_source: 'typed', redacted: false, run_id: goRun },
        labels: { deterministic: { template: null, exclusions: [], dgc: { durable: false, general: false, checkable: false }, recurrence: { count: 1, first_at: 1, projects: [] } } },
        derived: { statement: null, polarity: null, key: null, scope: 'project', steering_type: 'development' }, route: 'record',
      } as never);
      await app.close();
      app = await bootOn(auditA());
      await expectProtected(app, 'restart', [m1Run, x1Run], [jobRun, goRun, NODE_RUN]);
      for (const t of ['other-token', 'admin-token']) {
        const ids = ((await get(app, '/api/v1/decisions', t)).json() as { decisions: Array<{ id: string }> }).decisions.map((d) => d.id);
        expect(ids, t).toContain('dec-go');
      }
      for (const t of ['other-token', 'observer-token']) {
        expect((await get(app, '/api/v1/projects/default/members', t)).statusCode, t).toBe(200);
        expect(JSON.stringify((await get(app, '/api/v1/search?q=narwhal&limit=20', t)).json()), t).toContain(jobRun);
        expect(JSON.stringify((await get(app, '/api/v1/search?q=login&limit=20', t)).json()), t).toContain(goRun);
        expect((await get(app, '/api/v1/system', t)).statusCode, t).toBe(200);
      }
    });

    it('LEARNING GUARD (recovery): a leftover learnings dir of a private run is not re-ended after a restart; the shared job from a conversation is', async () => {
      await app.close();
      rmSync(join(learnDir, goRun), { recursive: true, force: true });
      mkdirSync(join(learnDir, goRun), { recursive: true });
      rmSync(join(learnDir, m1Run), { recursive: true, force: true });
      mkdirSync(join(learnDir, m1Run), { recursive: true });
      // Supply an empty proposal queue and memory store for CI. The opt-in run uses the real Estate service.
      const estate = await import('../src/core/estate-mcp-client.js');
      const call = estate.callEstateTool;
      const reads = vi.spyOn(estate, 'callEstateTool').mockImplementation(async (tool, args, io) => {
        if (process.env['WICKED_TEST_REAL_ESTATE'] === '1') return call(tool, args, io);
        if (tool === 'proposal.list') return { proposals: [] };
        if (tool === 'memory.list') return { items: [] };
        return call(tool, args, io);
      });
      try {
        app = await bootOn(auditA());
        await app.listen({ port: 0, host: '127.0.0.1' });
        await vi.waitFor(() => expect(existsSync(join(learnDir, goRun, 'filed.json'))).toBe(true), { timeout: 15_000 });
        expect(existsSync(join(learnDir, m1Run, 'filed.json'))).toBe(false);
        expect(readdirSync(join(learnDir, m1Run))).toEqual([]);
        expect(reads).toHaveBeenCalledWith('proposal.list', {});
        expect(reads).toHaveBeenCalledWith('memory.list', {});
      } finally {
        reads.mockRestore();
      }
    });

    it('flag removed from one run, launch entry removed for the other: both stay hidden after restart (the mark is independent of the audit trail); owner keeps hers', async () => {
      await app.close();
      const lines = readFileSync(auditA(), 'utf8').split('\n').filter((l) => l.trim() !== '');
      const tampered = lines.flatMap((l) => {
        const e = JSON.parse(l) as { action?: string; runId?: string; detail?: Record<string, unknown> };
        if (e.action !== 'run.launched') return [l];
        if (e.runId === x1Run) return []; // launch entry gone (no flag, no chat link)
        if (e.runId === m1Run) { delete e.detail?.['askPath']; return [JSON.stringify(e)]; } // flag gone, chat link kept
        return [l];
      });
      const path = join(scratch, 'audit-tampered.log');
      writeFileSync(path, `${tampered.join('\n')}\n`);
      app = await bootOn(path);
      await expectProtected(app, 'tampered', [m1Run, x1Run], [jobRun, goRun, NODE_RUN]);
    });

    it('protects pre-mark conversations when a flag or a launch line went missing, preserving direct and Go jobs', async () => {
      await app.close();
      const dir = join(home, 'chats', 'history', 'private-runs');
      for (const run of [m1Run, x1Run]) rmSync(join(dir, run + '.json'));
      try {
        app = await bootOn(join(scratch, 'audit-tampered.log'));
        await expectProtected(app, 'pre-mark', [m1Run, x1Run], [jobRun, goRun, NODE_RUN]);
        const files = [m1Run, x1Run].map((run) => join(dir, run + '.json'));
        const readBack = () => files.map((f) => readFileSync(f, 'utf8'));
        const marks = readBack();
        for (const m of marks) expect(JSON.parse(m)).toMatchObject({ instance: expect.any(String) });
        expect(existsSync(join(dir, jobRun + '.json'))).toBe(false);
        expect(existsSync(join(dir, goRun + '.json'))).toBe(false);
        await app.close();
        app = await bootOn(join(scratch, 'audit-tampered.log'));
        expect(readBack()).toEqual(marks);
      } finally {
        await app.close();
        app = await bootOn(auditA());
      }
    });

    it('gives back a run from before the marks, whose transcript names no answer run, to its opener only', async () => {
      await app.close();
      const dir = join(home, 'chats', 'history', 'private-runs');
      for (const run of [m1Run, x1Run]) rmSync(join(dir, run + '.json'));
      let stripped = 0;
      for (const chat of ['m1', 'x1']) {
        for (const file of [join(home, 'chats', chat + '.jsonl'), join(home, 'chats', 'history', chat + '.jsonl')]) {
          if (!existsSync(file)) continue;
          const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => {
            const r = JSON.parse(l) as { answer?: unknown };
            if (r.answer !== undefined) stripped += 1;
            delete r.answer;
            return JSON.stringify(r);
          });
          writeFileSync(file, lines.join('\n') + '\n');
        }
      }
      expect(stripped).toBeGreaterThanOrEqual(2);
      app = await bootOn(auditA());
      await expectProtected(app, 'legacy transcript', [m1Run, x1Run], [jobRun, goRun, NODE_RUN]);
    });

    it('audit log deleted entirely: the marks still hide both private runs; explicit shared jobs stay shared; the owner keeps her runs and chat', async () => {
      await app.close();
      app = await bootOn(join(scratch, 'audit-gone.log'));
      await expectProtected(app, 'no-audit', [m1Run, x1Run], [jobRun, goRun]);
      expect((await get(app, '/api/v1/chats/m1', OWNER)).statusCode).toBe(200);
      for (const t of OTHERS) expect((await get(app, '/api/v1/chats/m1', t)).statusCode, t).toBe(404);
    });

    it('HYDRATION FAILURE (the launch history cannot be read at boot): marked and record-less runs are private; a campaign node run is not', async () => {
      await app.close();
      const dirAudit = join(scratch, 'audit-is-a-directory');
      mkdirSync(dirAudit);
      app = await bootOn(dirAudit);
      for (const run of [m1Run, x1Run, LEGACY_RUN]) {
        for (const t of OTHERS) expect((await get(app, `/api/v1/runs/${run}`, t)).statusCode, `${t} ${run}`).toBe(404);
        expect(await listed(app, 'other-token')).not.toContain(run);
      }
      for (const t of [OWNER, ...OTHERS]) {
        expect((await get(app, `/api/v1/runs/${NODE_RUN}`, t)).statusCode, `${t} node run`).toBe(200);
      }
      expect((await get(app, `/api/v1/runs/${m1Run}`, OWNER)).statusCode).toBe(200); // her mark names her chat
      expect((await get(app, `/api/v1/runs/${LEGACY_RUN}`, OWNER)).statusCode).toBe(404); // no owner is knowable: hidden from everyone
    });

    it('MARK STORE unreadable: a chat-linked run without a mark fails closed; a job without chat link and the node run stay readable', async () => {
      await app.close();
      app = await bootOn(auditA());
      // a conversation-linked run with no proposal marker and no mark (an old build's job): it is shared while the stores answer
      const linked = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'linked job question', clisJson: '[]', chatId: 'g1' }, ...auth(OWNER) });
      expect([200, 201, 202], linked.body).toContain(linked.statusCode);
      const linkedRun = launches.at(-1)!.sessionId!;
      expect((await get(app, `/api/v1/runs/${linkedRun}`, 'other-token')).statusCode).toBe(200);
      const dir = join(home, 'chats', 'history', 'private-runs');
      if (process.getuid?.() === 0) return;
      // a fresh daemon (empty mark cache) whose mark store cannot be read
      await app.close();
      chmodSync(dir, 0o000);
      try {
        app = await bootOn(auditA());
        expect((await get(app, `/api/v1/runs/${linkedRun}`, 'other-token')).statusCode).toBe(404);
        expect((await get(app, `/api/v1/runs/${jobRun}`, 'other-token')).statusCode).toBe(200);
        expect((await get(app, `/api/v1/runs/${NODE_RUN}`, 'other-token')).statusCode).toBe(200);
        expect((await get(app, `/api/v1/runs/${goRun}`, 'other-token')).statusCode, 'a Go job stays shared').toBe(200);
      } finally { chmodSync(dir, 0o700); }
    });
  });

  describe('the predicate (unit)', () => {
    const store = (marks: Record<string, { chatId: string } | 'unreadable'>, owners: Record<string, string | null>) => ({
      ownedBy: (c: string, a: string | null) => a !== null && owners[c] === a,
      privateRunMark: (id: string) => marks[id] ?? 'none',
    });
    const deps = (idx: RunTimingIndex, st: ReturnType<typeof store> | null, mode = 'required') => ({ authMode: () => mode, runTimingIndex: idx, chatHistory: () => st });

    it('recovery with absent launch markers does not classify a private run as shared: a boot re-record keeps the flag, the mark wins over a launch entry without it', () => {
      const idx = new RunTimingIndex();
      idx.applyLaunchEntry({ runId: 'r1', ts: 1, actor: { id: 'maria', kind: 'human', trust: 'operator' }, detail: { chatId: 'c1', askPath: true } });
      idx.applyLaunchEntry({ runId: 'r1', ts: 2, actor: { id: 'daemon', kind: 'system', trust: 'admin' }, detail: { chatId: 'c1', recoveredAtBoot: true } });
      expect(idx.isAskPath('r1')).toBe(true);
      idx.applyLaunchEntry({ runId: 'r2', ts: 1, actor: { id: 'maria', kind: 'human', trust: 'operator' }, detail: { chatId: 'c1' } }); // flag lost
      const st = store({ r2: { chatId: 'c1' } }, { c1: 'maria' });
      expect(isPrivateChatRun(deps(idx, st), 'r2')).toBe(true);
      expect(plainChatRunHidden(deps(idx, st), 'r2', 'sam')).toBe(true);
      expect(plainChatRunHidden(deps(idx, st), 'r2', 'maria')).toBe(false);
    });

    it('uses the durable ownership record even if the launch link contradicts it', () => {
      const idx = new RunTimingIndex();
      idx.applyLaunchEntry({ runId: 'x', ts: 2, actor: { id: 'maria', kind: 'human', trust: 'operator' }, detail: { chatId: 'wrong' } });
      const st = store({ x: { chatId: 'c1' } }, { c1: 'maria', wrong: 'sam' });
      expect(plainChatRunHidden(deps(idx, st), 'x', 'sam')).toBe(true);
      expect(plainChatRunHidden(deps(idx, st), 'x', 'maria')).toBe(false);
    });

    it('failed hydration: chat-linked, chat-derived and record-less runs are private; a Go job, a record without chat link and a campaign node are not', () => {
      const idx = new RunTimingIndex();
      const st = store({}, { c1: 'maria' });
      idx.applyLaunchEntry({ runId: 'linked', ts: 1, actor: { id: 'm', kind: 'human', trust: 'operator' }, detail: { chatId: 'c1' } });
      idx.applyLaunchEntry({ runId: 'analysis', ts: 1, actor: { id: 'm', kind: 'human', trust: 'operator' }, detail: { chatWorkflow: 'analyze' } });
      idx.applyLaunchEntry({ runId: 'go', ts: 1, actor: { id: 'm', kind: 'human', trust: 'operator' }, detail: { chatId: 'c1', fromProposal: 'p1' } });
      idx.applyLaunchEntry({ runId: 'plain', ts: 1, actor: { id: 's', kind: 'human', trust: 'operator' }, detail: { workflow: 'bug' } });
      expect(isPrivateChatRun(deps(idx, st), 'linked')).toBe(true); // a legacy chat link is private absent evidence of an explicit job
      expect(isPrivateChatRun(deps(idx, st), 'analysis')).toBe(true);
      expect(isPrivateChatRun(deps(idx, st), 'go')).toBe(false);
      expect(isPrivateChatRun(deps(idx, st), 'plain')).toBe(false);
      idx.markLaunchHistoryUnreadable();
      expect(isPrivateChatRun(deps(idx, st), 'linked')).toBe(true);
      expect(isPrivateChatRun(deps(idx, st), 'analysis')).toBe(true);
      expect(isPrivateChatRun(deps(idx, st), 'never-recorded')).toBe(true);
      expect(isPrivateChatRun(deps(idx, st), 'go')).toBe(false);
      expect(isPrivateChatRun(deps(idx, st), 'plain')).toBe(false);
      expect(isPrivateChatRun(deps(idx, st), 'camp:node:a1')).toBe(false);
      expect(isPrivateChatRun(deps(idx, st, 'off'), 'never-recorded')).toBe(false);
      // no chat store at all: no mark can exist, a run with no ask-path flag is an ordinary run; an unreadable mark store fails closed
      const healthy = new RunTimingIndex();
      healthy.applyLaunchEntry({ runId: 'plain', ts: 1, actor: { id: 's', kind: 'human', trust: 'operator' }, detail: {} });
      expect(isPrivateChatRun(deps(healthy, null), 'never-recorded')).toBe(false);
      expect(isPrivateChatRun(deps(healthy, store({ plain: 'unreadable' }, {})), 'plain')).toBe(false);
      expect(isPrivateChatRun(deps(healthy, store({ x: 'unreadable', y: 'unreadable' }, {})), 'y')).toBe(true);
    });

    it('the mark store: atomic file per session, survives a new store over the same dir, torn file reads as marked, bad ids cannot be marked', () => {
      const d = mkdtempSync(join(tmpdir(), 'marks-'));
      try {
        const transcripts = { pathOf: () => null, read: () => [] } as never;
        const a = new ChatHistoryStore(transcripts, null, { dir: d });
        expect(a.privateRunMark('s1')).toBe('none');
        a.markPrivateRun('s1', 'c1');
        expect(readdirSync(join(d, 'private-runs')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
        const b = new ChatHistoryStore(transcripts, null, { dir: d });
        expect(b.privateRunMark('s1')).toEqual({ chatId: 'c1' });
        writeFileSync(join(d, 'private-runs', 's2.json'), '{"sessionId":');
        expect(b.privateRunMark('s2')).toEqual({ chatId: '' });
        expect(() => b.markPrivateRun('../x', 'c')).toThrow();
        expect(b.privateRunMark('../x')).toBe('none');
      } finally { rmSync(d, { recursive: true, force: true }); }
    });
  });

  describe('admin, agent, system and owner controls on a fresh daemon', () => {
    it('agent and system tokens get 404 on other people\'s chat runs on every read and write; they still launch and read ordinary jobs', async () => {
      await app.close();
      app = await bootOn(auditA());
      for (const t of ['agent-token', 'system-token', 'admin-token']) {
        expect((await get(app, `/api/v1/runs/${m1Run}`, t)).body, t).toBe(NOT_FOUND);
        for (const path of ['cancel', 'archive', 'guidance', 'gate']) {
          const res = await app.inject({ method: path === 'guidance' ? 'PUT' : 'POST', url: `/api/v1/runs/${m1Run}/${path}`, payload: {}, ...auth(t) });
          expect(res.statusCode, `${t} ${path}`).toBe(404);
          expect(res.body, `${t} ${path}`).toBe(NOT_FOUND);
        }
        const retry = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'again', clisJson: '[]', retryOf: m1Run }, ...auth(t) });
        const unknown = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'again', clisJson: '[]', retryOf: 'no-such-run' }, ...auth(t) });
        expect(retry.statusCode, t).toBe(400);
        expect(retry.body.replace(m1Run, 'X'), t).toBe(unknown.body.replace('no-such-run', 'X'));
      }
      const own = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'agent owned job', clisJson: '[]' }, ...auth('agent-token') });
      expect([200, 201, 202], own.body).toContain(own.statusCode);
      const ownRun = launches.at(-1)!.sessionId!;
      for (const t of ['agent-token', 'system-token', 'other-token']) expect((await get(app, `/api/v1/runs/${ownRun}`, t)).statusCode, t).toBe(200);
      expect((await get(app, `/api/v1/runs/${m1Run}`, OWNER)).statusCode).toBe(200);
    });

    it('a private run answers as unknown however its path is spelled: encoded, a sub-route, a write, a full-URL request target', async () => {
      await app.close();
      app = await bootOn(auditA());
      await app.listen({ port: 0, host: '127.0.0.1' });
      const addr = app.server.address();
      if (!addr || typeof addr === 'string') throw new Error('Missing test port');
      // On a real socket, so the request target is sent exactly as written (inject normalises a full URL to its path).
      const raw = (method: string, target: string, t: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: addr.port, method, path: target, headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' } }, (res) => {
          let body = '';
          res.on('data', (c) => { body += String(c); });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end(method === 'POST' ? '{}' : undefined);
      });
      const prefixes = ['/api/v1/runs/', '/api/v1/%72uns/', '/%61pi/v1/run%73/', `http://127.0.0.1:${addr.port}/api/v1/runs/`];
      const encoded = `%${m1Run.charCodeAt(0).toString(16)}${m1Run.slice(1)}`;
      const calls: Array<[string, string]> = [['GET', ''], ['GET', '/events'], ['GET', '/evidence'], ['GET', '/units/u0/output'], ['POST', '/cancel'], ['POST', '/gate']];
      for (const prefix of prefixes) {
        for (const id of [m1Run, encoded]) {
          expect((await raw('GET', prefix + id, OWNER)).status, `${prefix} owner`).toBe(200);
          for (const [method, path] of calls) {
            const res = await raw(method, prefix + id + path, 'other-token');
            expect(res, `${method} ${prefix}${path}`).toEqual({ status: 404, body: NOT_FOUND });
          }
        }
        const injected = await get(app, prefix + m1Run, 'other-token');
        expect(injected.body, `inject ${prefix}`).toBe(NOT_FOUND);
        // an unknown id, and a shared job, answer as they do on the plain path
        for (const [method, path] of calls.slice(0, 4)) {
          expect(await raw(method, `${prefix}no-such-run${path}`, 'other-token'), `${prefix} unknown${path}`).toEqual(await raw(method, `/api/v1/runs/no-such-run${path}`, 'other-token'));
        }
        expect((await raw('GET', prefix + jobRun, 'other-token')).status, `${prefix} shared`).toBe(200);
      }
    });

    it.each([
      ['/api/v1/gates/decided', 'gates', 1000],
      ['/api/v1/sources/queries/agent-queries', 'queries', 20],
    ] as const)('%s leaves a private run out before its limit; the opener keeps hers', async (url, key, max) => {
      await app.close();
      const actor = { id: 'maria', kind: 'human', trust: 'operator' };
      const decided = (runId: string, ts: number) => JSON.stringify({ ts, action: 'gate.decided', actor, runId, detail: { approve: true, ord: 1 } });
      const path = join(scratch, 'audit-gates.log');
      const at = Date.now();
      writeFileSync(path, [readFileSync(auditA(), 'utf8').trimEnd(), decided(jobRun, at), ...Array.from({ length: 1000 }, (_, i) => decided(m1Run, at + 1 + i))].join('\n') + '\n');
      const reads = new SourceReadLog();
      const read = (runId: string, n: number) => reads.append({ callId: `${key}-${runId}-${n}`, at: new Date(at + n).toISOString(), runId, unit: 0, attempt: 0, seat: 'claude', source: key, sourceId: 's1', sqlHash: 'x', outcome: 'ok', rows: 1, truncated: false, ms: 1, released: true });
      await read(jobRun, 0);
      for (let n = 1; n <= 20; n += 1) await read(m1Run, n);
      app = await bootOn(path);
      const runsIn = async (t: string) => ((await get(app, url, t)).json() as Record<string, Array<{ runId: string }>>)[key]!.map((r) => r.runId);
      expect(await runsIn(OWNER)).toEqual(Array.from({ length: max }, () => m1Run));
      for (const t of OTHERS) expect(await runsIn(t), t).toEqual([jobRun]);
      // auth off: one person, nothing is hidden
      const local = await createServer(adapter(), { ...opts(), auth: { mode: 'off' }, auditPath: path });
      try {
        await local.ready();
        expect(((await local.inject({ method: 'GET', url })).json() as Record<string, unknown[]>)[key]).toHaveLength(max);
      } finally { await local.close(); }
    });

    it('GET /system: the seven-day totals count no private run and do not depend on who asks first', async () => {
      const runsRead = async (first: string): Promise<number> => {
        await app.close();
        app = await bootOn(auditA()); // a fresh daemon: nothing cached
        const seen = await vi.waitFor(async () => {
          const { clis } = (await get(app, '/api/v1/system', first)).json() as SystemSnapshot;
          const stats = clis.find((c) => c.stats !== null)?.stats;
          expect(stats, 'the fold landed').toBeTruthy();
          return stats!.runsRead;
        }, { timeout: 25_000 });
        return seen;
      };
      const shared = await runsRead('other-token');
      expect(shared).toBeGreaterThan(0);
      expect(await runsRead(OWNER)).toBe(shared);
    }, 60_000);

    it('/decisions: an unknown id with an invalid body is indistinguishable from a foreign id (writes), for non-owners and admin; the owner is not refused', async () => {
      new DecisionLedger().appendRecord({
        op: 'record', v: 1, id: 'dec-m1', at: Date.now(), project_id: null, host: { kind: 'chat', recorder: 'test' },
        origin: { actor: { id: 'maria', kind: 'human', trust: 'operator' }, auth_mode: 'required', words: `plan the ${SECRET}`, message_sha256: 'dec-m1', words_source: 'typed', redacted: false, chat_id: 'm1' },
        labels: { deterministic: { template: null, exclusions: [], dgc: { durable: false, general: false, checkable: false }, recurrence: { count: 1, first_at: 1, projects: [] } } },
        derived: { statement: null, polarity: null, key: null, scope: 'project', steering_type: 'development' }, route: 'record',
      } as never);
      await app.close();
      app = await bootOn(auditA());
      const post = (id: string, action: string, t: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/v1/decisions/${id}/${action}`, payload: payload as never, ...auth(t) });
      for (const action of ['dismiss', 'same', 'remember']) {
        for (const body of [{}, { bogus: 1 }, { same: 'not-a-bool' }]) {
          for (const t of ['other-token', 'admin-token', 'agent-token']) {
            const unknown = await post('dec-nope', action, t, body);
            const foreign = await post('dec-m1', action, t, body);
            expect(foreign.statusCode, `${t} ${action}`).toBe(404);
            expect(unknown.statusCode, `${t} ${action}`).toBe(404);
            expect(foreign.body.replace('dec-m1', 'X'), `${t} ${action}`).toBe(unknown.body.replace('dec-nope', 'X'));
          }
        }
      }
      for (const url of ['/api/v1/%64ecisions/dec-m1/dismiss', '/api/v1/decisions/%64ec-m1/dismiss']) {
        const spelled = await app.inject({ method: 'POST', url, payload: { reason: 'one-off' }, ...auth('other-token') });
        expect({ status: spelled.statusCode, body: spelled.json() }, url).toEqual({ status: 404, body: { error: 'decision dec-m1 is not in the ledger' } });
      }
      expect((await post('dec-m1', 'dismiss', OWNER, { bogus: 1 })).body).not.toContain('is not in the ledger');
      for (const t of ['other-token', 'admin-token']) {
        const ids = ((await get(app, '/api/v1/decisions', t)).json() as { decisions: Array<{ id: string }> }).decisions.map((d) => d.id);
        expect(ids, t).not.toContain('dec-m1');
      }
      expect(((await get(app, '/api/v1/decisions', OWNER)).json() as { decisions: Array<{ id: string }> }).decisions.map((d) => d.id)).toContain('dec-m1');
    });

    it('a deleted chat hides its run even from its owner, across a restart (the mark outlives the chat)', async () => {
      expect((await app.inject({ method: 'DELETE', url: '/api/v1/chats/x1', ...auth(OWNER) })).statusCode).toBeLessThan(300);
      for (const t of [OWNER, ...OTHERS]) expect((await get(app, `/api/v1/runs/${x1Run}`, t)).statusCode, t).toBe(404);
      await app.close();
      app = await bootOn(auditA());
      for (const t of [OWNER, ...OTHERS]) expect((await get(app, `/api/v1/runs/${x1Run}`, t)).statusCode, `restart ${t}`).toBe(404);
      expect((await get(app, `/api/v1/runs/${m1Run}`, OWNER)).statusCode).toBe(200);
    });

    it('reusing a deleted chat id never hands the previous run to its new opener, even after restart', async () => {
      const fresh = await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'x1', clis: ['claude'], repoRefs: ['r-crew'] }, ...auth('other-token') });
      expect(fresh.statusCode, fresh.body).toBe(201);
      const path = '/api/v1/runs/' + x1Run;
      expect((await get(app, path, 'other-token')).statusCode).toBe(404);
      await app.close();
      app = await bootOn(auditA());
      for (const t of [OWNER, ...OTHERS]) expect((await get(app, path, t)).statusCode, t).toBe(404);
      expect((await get(app, '/api/v1/chats/x1', 'other-token')).statusCode).toBe(200);
    });

    it('reusing a closed id preserves the original owner through the archived conversation instance', async () => {
      await app.close();
      app = await bootOn(auditA());
      const open = (token: string) => app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'kept1', clis: ['claude'], repoRefs: ['r-crew'] }, ...auth(token) });
      expect((await open(OWNER)).statusCode).toBe(201);
      expect((await app.inject({ method: 'POST', url: '/api/v1/chats/kept1/messages', payload: { text: 'what about the archived question?' }, ...auth(OWNER) })).statusCode).toBe(202);
      const run = launches.at(-1)!.sessionId!;
      // Close before stopping the service. A raw stop may still have a live file pending recovery.
      expect((await app.inject({ method: 'POST', url: '/api/v1/chats/kept1/close', ...auth(OWNER) })).statusCode).toBeLessThan(300);
      await app.close();
      app = await bootOn(auditA());
      expect((await open('other-token')).statusCode).toBe(201);
      await expectProtected(app, 'archived', [run], [jobRun, goRun]);
      await app.close();
      app = await bootOn(auditA());
      await expectProtected(app, 'archived restart', [run], [jobRun, goRun]);
    });

    it.each(['delete', 'archive'] as const)('keeps original decisions private across %s and id reuse for reads and writes', async (how) => {
      const id = 'chat-dec-' + how;
      const path = '/api/v1/chats/' + id;
      const open = (token: string) => app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: id, clis: ['claude'], repoRefs: ['r-crew'] }, ...auth(token) });
      const marker = 'private-words-' + how;
      expect((await open(OWNER)).statusCode).toBe(201);
      const history = join(home, 'chats', 'history', id + '.json');
      const { instance } = JSON.parse(readFileSync(history, 'utf8')) as { instance: string };
      expect(typeof instance).toBe('string');
      const item = 'decision-' + how;
      const ledger = new DecisionLedger();
      for (const legacy of [true, false]) {
        ledger.appendRecord({
          op: 'record', v: 1, id: item + (legacy ? '-old' : '-new'), at: Date.now(), project_id: null, host: 'studio-chat',
          origin: { actor: { id: 'maria', kind: 'human', trust: 'operator' }, auth_mode: 'required', words: marker, message_sha256: item, words_source: 'typed', redacted: false, chat_id: id, ...(legacy ? {} : { chat_instance: instance }) },
          labels: { deterministic: { template: null, exclusions: [], dgc: { durable: false, general: false, checkable: false }, recurrence: { count: 1, first_at: 1, projects: [] } } },
          derived: { statement: null, polarity: null, key: null, scope: 'project', steering_type: 'development' }, route: 'ledger',
        } as never);
      }
      const resp = how === 'delete' ? await app.inject({ method: 'DELETE', url: path, ...auth(OWNER) })
        : await app.inject({ method: 'POST', url: path + '/close', ...auth(OWNER) });
      expect(resp.statusCode, resp.body).toBeLessThan(300);
      await app.close();
      app = await bootOn(auditA());
      expect((await open('other-token')).statusCode).toBe(201);
      for (const when of ['live', 'restart']) {
        if (when === 'restart') { await app.close(); app = await bootOn(auditA()); }
        for (const who of [OWNER, 'other-token', 'admin-token']) {
          const q = await get(app, '/api/v1/decisions', who);
          expect(q.statusCode).toBe(200);
          for (const suffix of ['-old', '-new']) {
            if (who === OWNER && how === 'archive') {
              expect(q.body, when).toContain(item + suffix);
            } else {
              expect(q.body, who + when).not.toContain(item + suffix);
              expect(q.body).not.toContain(marker);
              const w = await app.inject({ method: 'POST', url: '/api/v1/decisions/' + item + suffix + '/dismiss', payload: { bogus: 2 }, ...auth(who) });
              expect(w.statusCode, who + when).toBe(404);
            }
          }
        }
      }
    });

    it.each(['close', 'delete'] as const)('prevents another team chat inheriting a retained live transcript after %s', async (how) => {
      const id = 'retained-' + how;
      const path = '/api/v1/chats/' + id;
      const open = (token: string) => app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: id, clis: ['claude'], repoRefs: ['r-crew'] }, ...auth(token) });
      const marker = 'retainedzebra' + how;
      expect((await open(OWNER)).statusCode).toBe(201);
      expect((await app.inject({ method: 'POST', url: path + '/messages', payload: { text: 'what about ' + marker + '?' }, ...auth(OWNER) })).statusCode).toBe(202);
      const job = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'prepare the fuel checklist', clisJson: '[]', chatId: id }, ...auth(OWNER) });
      expect([200, 201, 202], job.body).toContain(job.statusCode);
      const runId = launches.at(-1)!.sessionId!;
      const end = how === 'delete' ? await app.inject({ method: 'DELETE', url: path, ...auth(OWNER) })
        : await app.inject({ method: 'POST', url: path + '/close', ...auth(OWNER) });
      expect(end.statusCode, end.body).toBeLessThan(300);
      const file = join(home, 'chats', id + '.jsonl');
      expect(readFileSync(file, 'utf8')).toContain(marker);
      const renewed = await open('other-token');
      expect((await get(app, path + '/messages', 'other-token')).body).not.toContain(marker);
      expect((await get(app, path, 'other-token')).body).not.toContain(marker);
      expect(renewed.statusCode).toBe(409);
      expect(readFileSync(file, 'utf8')).toContain(marker);
      expect((await get(app, '/api/v1/runs/' + runId, 'other-token')).statusCode).toBe(200);
      if (how === 'close') {
        expect((await get(app, path + '/messages', OWNER)).body).toContain(marker);
        const resumed = await app.inject({ method: 'POST', url: path + '/resume', ...auth(OWNER) });
        expect(resumed.statusCode, resumed.body).toBeLessThan(300);
        expect((await get(app, path + '/messages', OWNER)).body).toContain(marker);
        expect((await app.inject({ method: 'POST', url: path + '/close', ...auth(OWNER) })).statusCode).toBeLessThan(300);
      }
      for (const fn of listeners) fn({ type: 'sessionCompleted', session: runId } as unknown as CoreEvent);
      await vi.waitFor(() => expect(existsSync(file)).toBe(false));
      const fresh = await open('other-token');
      expect(fresh.statusCode, fresh.body).toBe(201);
      expect((await get(app, path + '/messages', 'other-token')).body).not.toContain(marker);
      const hits = await get(app, '/api/v1/search?q=' + marker, 'other-token');
      expect(hits.statusCode).toBe(200);
      expect(JSON.stringify((hits.json() as { groups: unknown[] }).groups)).not.toContain(marker);
    });

    it('rejects retention requests against a private conversation by a different actor, exactly as if absent', async () => {
      const post = (chatId: string) => app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'prepare the fuel checklist', clisJson: '[]', chatId }, ...auth('other-token') });
      const n = launches.length;
      const denied = await post('m1');
      const absent = await post('never-on-this-daemon');
      expect(denied.statusCode).toBe(404);
      expect(denied.body).toBe(absent.body);
      expect(launches).toHaveLength(n);
    });

    it('F1 launch window on a real socket: a non-owner receives no frame carrying the question that the engine emits during launchRun', async () => {
      const WebSocket = (await import('ws')).default;
      if (app.server.listening !== true) await app.listen({ port: 0, host: '127.0.0.1' });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      const open = async (t: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${t}` } });
        const frames: string[] = [];
        ws.on('message', (m) => frames.push(String(m)));
        await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
        return { ws, frames };
      };
      const clients = { owner: await open(OWNER), other: await open('other-token'), admin: await open('admin-token'), observer: await open('observer-token') };
      expect((await app.inject({ method: 'POST', url: '/api/v1/chats', payload: { chatId: 'win1', clis: ['claude'], repoRefs: ['r-crew'] }, ...auth(OWNER) })).statusCode).toBe(201);
      // the engine's first frame arrives inside launchRun (before it returns): emit it from there
      launchHook = (input) => { for (const fn of listeners) fn({ type: 'sessionStarted', session: input.sessionId, problem: `marker-window-q ${input.problem}`, status: 'executing' } as unknown as CoreEvent); };
      try {
        const sent = await app.inject({ method: 'POST', url: '/api/v1/chats/win1/messages', payload: { text: 'window question' }, ...auth(OWNER) });
        expect(sent.statusCode, sent.body).toBe(202);
      } finally { launchHook = null; }
      await vi.waitFor(() => expect(clients.owner.frames.join('\n')).toContain('marker-window-q'));
      for (const [n, c] of Object.entries(clients)) if (n !== 'owner') expect(c.frames.join('\n'), n).not.toContain('marker-window-q');
      for (const c of Object.values(clients)) c.ws.close();
    });
  });

  it('cancelled, active and completed drafts remain visible only to their original owner after two boots, including old empty marks', async () => {
    await app.close();
    const audit = new AuditLog(auditA());
    const chats = new ChatHistoryStore({ pathOf: () => null }, null);
    const docs = new DocBindingStore(join(home, 'chats', 'doc-bindings'));
    const ids: string[] = [];
    const index = new RunTimingIndex();
    for (const mode of ['missing', 'empty', 'running', 'completed']) {
      const chat = 'bound-' + mode;
      chats.opened(chat, { cli: 'claude', actorId: 'maria' });
      const instance = chats.stateOf(chat)!.instance;
      const pid = chat + ':draft';
      const runId = proposalRunId(pid);
      const ref = '_unfiled/' + chat;
      ids.push(runId);
      docs.begin({
        ref, mount: '_unfiled', doc: chat, owner: 'maria', chatId: chat, chatInstance: instance,
        projectId: null, scopeProject: null, proposalId: pid, repos: [], graphDb: null, cutoffTurnId: null,
      }, { pid, runId, base: 0 });
      docs.markLaunched(ref, runId);
      if (mode !== 'running') {
        docs.setOutcome(ref, runId, mode === 'completed' ? { kind: 'landed', version: 1 } : { kind: 'failed', reason: 'cancelled' });
        docs.markPublished(ref, runId);
      }
      chats.closed(chat);
      writeFileSync(join(chats.dir, chat + '.jsonl'), JSON.stringify({
        kind: 'proposal_accepting', pid, actor: 'maria', turnId: 'draft', at: Date.now(), edits: null,
        resolution: { pid, chatId: chat, kind: 'create' }, identity: { runId, artifactRef: ref },
      }) + '\n');
      const actor = { id: 'daemon', kind: 'system', trust: 'admin' } as const;
      const detail = { actor: 'maria', channel: 'studio', chatId: chat, proposalId: pid, artifactRef: ref, deliver: 'none' };
      audit.record('run.launched', actor, { runId, detail });
      if (mode === 'empty') {
        index.applyLaunchEntry({ actor, runId, detail, ts: Date.now() });
        chats.markPrivateRun(runId, ''); // the exact mark an older recovery pass left
        expect(chats.hasEmptyRecoveryMark(runId)).toBe(true);
      }
      const row = viewOf({ sessionId: runId, problem: 'Woodpecker document ' + mode } as LaunchRunInput);
      const status = mode === 'running' ? 'executing' : mode === 'completed' ? mode : 'cancelled';
      engineViews.set(runId, { ...row, session: { ...row.session, status, archived_at: status === 'cancelled' ? Date.now() : null } });
    }
    await audit.flush();
    for (const boot of [1, 2]) {
      if (boot > 1) await app.close();
      app = await bootOn(auditA());
      await vi.waitFor(async () => {
        const found = await get(app, '/api/v1/search?q=woodpecker&limit=20', OWNER);
        expect(found.body).toContain(ids[2]);
        expect(found.body).toContain(ids[3]);
      });
      for (const token of [OWNER, ...OTHERS]) {
        const history = await get(app, '/api/v1/chats?status=closed', token);
        const search = await get(app, '/api/v1/search?q=woodpecker&limit=20', token);
        expect(history.statusCode).toBe(200);
        expect(search.statusCode).toBe(200);
        for (const mode of ['missing', 'empty', 'running', 'completed']) {
          const chat = 'bound-' + mode;
          expect(history.body.includes(chat)).toBe(token === OWNER);
          const messages = await get(app, '/api/v1/chats/' + chat + '/messages', token);
          expect(messages.statusCode).toBe(token === OWNER ? 200 : 404);
          if (token !== OWNER) expect(search.body).not.toContain(chat);
        }
        const rows = (await get(app, '/api/v1/runs?include=archived', token)).json() as { runs: Array<{ session: { id: string } }> };
        for (const run of ids) {
          expect(rows.runs.some(r => r.session.id === run)).toBe(token === OWNER);
          for (const path of ['', '/events', '/gate']) {
            const response = await get(app, '/api/v1/runs/' + run + path, token);
            if (token !== OWNER) {
              expect(response.statusCode).toBe(404);
              expect(response.body).toBe(NOT_FOUND);
            } else if (path === '/gate') {
              expect(response.statusCode).toBe(404);
              expect(response.json()).toEqual({ error: 'No open gate for this run' });
            } else expect(response.statusCode, response.body).toBe(200);
          }
        }
      }
    }

    const WebSocket = (await import('ws')).default;
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing test port');
    const clients: Array<{ socket: InstanceType<typeof WebSocket>; frames: string[]; owner: boolean }> = [];
    try {
      for (const token of [OWNER, ...OTHERS]) {
        const socket = new WebSocket('ws://127.0.0.1:' + addr.port + '/ws', auth(token));
        const frames: string[] = [];
        clients.push({ socket, frames, owner: token === OWNER });
        socket.on('message', m => frames.push(String(m)));
        await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
      }
      // An ordinary shared event after the private ones proves that every socket
      // was active and had already consumed all prior ordered broadcasts.
      for (const run of [...ids, jobRun]) {
        for (const fn of listeners) fn({ type: 'sessionStarted', session: run, status: 'executing',
          problem: 'socket-proof-' + run } as unknown as CoreEvent);
      }
      for (const client of clients) {
        await vi.waitFor(() => expect(client.frames.join(' ')).toContain('socket-proof-' + jobRun));
        for (const run of ids) expect(client.frames.join(' ').includes('socket-proof-' + run)).toBe(client.owner);
      }
    } finally {
      for (const client of clients) client.socket.close();
    }
  });

  let launchHook: ((input: LaunchRunInput) => void) | null = null;
  beforeAll(() => {
    const originalPush = launches.push.bind(launches);
    launches.push = (...items: LaunchRunInput[]): number => { for (const i of items) launchHook?.(i); return originalPush(...items); };
  });
});
