// crew#2366, crew#2367: after a restart Crew may no longer be able to save the document a waiting job makes. The approval
// is refused with the reason, before the engine is asked, and the job keeps waiting. Rejecting and stopping stay possible.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../src/api/server.js';
import { CoreAdapter } from '../src/core/adapter.js';
import type { LaunchPlan, SessionView } from '../src/core/types.js';
import { DocBindingStore } from '../src/interactive/doc-binding.js';
import { reconcileBoundAttempts, type ReconcileDeps } from '../src/interactive/proposal-create.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { plainGate, turnGateRow } from './fixtures/ask-turn-1960.js';
import { removeScratch } from './setup/scratch.js';

const REASON = 'Crew was restarted while this job waited, and it can no longer save this document. Stop the job. Then choose Try again if it is offered, or ask again.';
const REASON_NO_CARD = 'Crew was restarted before this job finished, and it can no longer save its result. Stop the job, then ask for the work again.';

let dir: string;
let home: string;
let adapter: CoreAdapter;
let app: FastifyInstance | undefined;
let core: Record<string, ReturnType<typeof vi.fn>>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crew-held-doc-'));
  home = crewStateHome();
  setCrewStateHome(join(dir, 'state')); // each test its own records
  adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
  core = {};
  for (const m of ['confirmGate', 'resumeRun', 'launchRun', 'grantStandIns', 'independencePreflight', 'reassignUnit']) core[m] = vi.fn(async () => 'executing');
  Object.assign((adapter as unknown as { core: object }).core, core);
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  adapter.close();
  setCrewStateHome(home);
  removeScratch(dir);
});

function attempt(bindings: DocBindingStore, runId: string, op: 'create' | 'refine'): void {
  const ref = `_unfiled/${runId}`;
  bindings.begin(
    { ref, mount: '_unfiled', doc: runId, projectId: null, owner: 'maria', chatId: 'c1', chatInstance: 'i1', scopeProject: null, proposalId: 'c1:t2', cutoffTurnId: 't2', repos: [], graphDb: null },
    { pid: 'c1:t2', runId, base: 0, op },
  );
  bindings.markLaunched(ref, runId);
}
const waiting = (id: string): SessionView => ({ session: { id, status: 'awaiting_human' }, units: [] }) as unknown as SessionView;

describe('the restart check says which waiting jobs can no longer save their document', () => {
  async function check(op: 'create' | 'refine', over: Partial<ReconcileDeps> = {}): Promise<string[]> {
    const bindings = new DocBindingStore(join(dir, 'bindings'));
    attempt(bindings, 'held', op);
    const told: string[] = [];
    await reconcileBoundAttempts({
      bindings, sessions: async () => [waiting('held')], waitMs: 0, cancelRun: async (): Promise<void> => { told.push('cancel'); },
      docVersions: () => null, chatIdOf: (id) => id, settleAccepting: async () => false, ensureLaunchRecord: () => {},
      hasLandingFailed: () => false, linkDocument: () => {}, onOutcome: () => told.push('outcome'), log: () => {},
      onUnsaved: (id) => told.push(`unsaved ${id}`), onHeldChecked: () => told.push('checked'), ...over,
    });
    return told;
  }
  it('an edit cannot be followed again', async () => {
    expect(await check('refine', { watchHeld: async () => true })).toEqual(['unsaved held', 'checked']);
  });
  it.each([['not verified', async (): Promise<boolean> => false], ['check failed', async (): Promise<boolean> => { throw new Error('unreadable'); }]] as const)('a new document that is %s', async (_, watchHeld) => {
    expect(await check('create', { watchHeld })).toEqual(['unsaved held', 'checked']);
  });
  it('a new document with no draft service', async () => {
    expect(await check('create')).toEqual(['unsaved held', 'checked']);
  });
  it('a verified new document is not reported', async () => {
    expect(await check('create', { watchHeld: async () => true })).toEqual(['checked']);
  });
  it('the check ends also when the engine cannot list its jobs, or no job waits', async () => {
    const told: string[] = [];
    await expect(check('create', { sessions: async (): Promise<SessionView[]> => { throw new Error('down'); }, onUnsaved: (id) => told.push(`unsaved ${id}`), onHeldChecked: () => told.push('checked') })).rejects.toThrow('down');
    expect(told).toEqual(['unsaved held', 'checked']);
    expect(await check('create', { bindings: new DocBindingStore(join(dir, 'none')) })).toEqual(['checked']);
  });
});

describe('the adapter refuses to continue such a job', () => {
  const plan = { steps: [] } as unknown as LaunchPlan;
  it('refuses every answer that continues it, before the engine; reject and new launches pass', async () => {
    adapter.setHeldRunCheck(async (id) => (id === 'held' ? REASON : null));
    const notice = vi.fn();
    adapter.onLaunch(notice);
    for (const answer of [
      () => adapter.confirmGate('held', true),
      () => adapter.confirmGate('held', false, 'again', 'request_changes'),
      () => adapter.confirmGate('held', true, undefined, 'edit_plan', undefined, plan),
      () => adapter.grantStandIns('held', 'job', 1, 'maria'),
      () => adapter.resumeRun('held'),
      () => adapter.reassignUnit('held', 0, 'codex'),
    ]) await expect(answer()).rejects.toThrow(REASON);
    expect(notice).not.toHaveBeenCalled();
    for (const m of ['confirmGate', 'grantStandIns', 'resumeRun', 'reassignUnit']) expect(core[m], m).not.toHaveBeenCalled();
    await expect(adapter.confirmGate('held', false)).resolves.toBe('executing');
    await expect(adapter.confirmGate('other', true)).resolves.toBe('executing');
    await expect(adapter.launchRun({ sessionId: 'held', problem: 'p', clisJson: '[]' })).resolves.toBe('executing');
  });
});

describe('a restarted daemon', () => {
  async function boot(op: 'create' | 'refine', options: Parameters<typeof createServer>[1] = {}): Promise<void> {
    attempt(new DocBindingStore(join(crewStateHome(), 'chats', 'doc-bindings')), 'held', op);
    const views = [plainGate('held'), plainGate('other')];
    adapter.sessionsDetail = async () => views;
    adapter.sessions = async () => views.map((v) => v.session.id);
    adapter.runView = async (id) => views.find((v) => v.session.id === id);
    adapter.interactionRequests = async (id?: string) => [turnGateRow(id!)];
    adapter.gateActions = async () => ({ ord: 1, actions: [{ action: 'reassign', seats: ['claude'] }] }) as never;
    app = await createServer(adapter, { auditPath: join(dir, 'audit.log'), ...options });
  }
  const post = (path: string, payload: object) => app!.inject({ method: 'POST', url: `/api/v1/runs/${path}`, payload });

  it.each(['create', 'refine'] as const)('refuses to approve a waiting %s it cannot save and says why; the job stays, and reject still works', async (op) => {
    await boot(op);
    for (const [path, body] of [['held/gate', { approve: true }], ['held/resume', {}], ['held/reassign', { cli: 'claude' }]] as const) {
      const res = await post(path, body);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error, path).toContain('it can no longer save this document. Stop the job. Then choose Try again if it is offered');
    }
    expect((await post('held/gate', { approve: true })).json().error).toBe(REASON);
    expect(core['confirmGate']).not.toHaveBeenCalled();
    expect(new DocBindingStore(join(crewStateHome(), 'chats', 'doc-bindings')).live('held')).toBe(true);
    const rejected = await post('held/gate', { approve: false });
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect(core['confirmGate']).toHaveBeenCalledOnce();
  });
  it('an answer that arrives while the job is still being checked waits for the result', async () => {
    let list!: () => void;
    const listed = new Promise<void>((resolve) => { list = resolve; });
    await boot('refine');
    await app!.close();
    adapter.sessionsDetail = async () => { await listed; return [plainGate('held')]; };
    app = await createServer(adapter, { auditPath: join(dir, 'audit-2.log') });
    let answered = false;
    const answer = adapter.confirmGate('held', true).catch((err: Error) => err.message).finally(() => { answered = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    list();
    expect(await answer).toBe(REASON);
    expect(core['confirmGate']).not.toHaveBeenCalled();
  });
  it('a job that ended is no longer remembered', async () => {
    Object.defineProperty(adapter, 'stub', { value: false }); // a stub engine arms no document service
    const seam = { enabled: true, dbPath: join(dir, 'bus.db'), pollIntervalMs: 60_000, clisJson: '[]' };
    await boot('refine', {
      projectEvents: { disabled: true }, interactiveWsRelay: { disabled: true }, stallWatchdog: { enabled: false }, skills: { disabled: true },
      interactiveChatEvents: { ...seam, ledgerPath: join(dir, 'chat.json'), chatDir: join(dir, 'chat') },
    });
    await expect(adapter.confirmGate('held', true)).rejects.toThrow(REASON);
    for (const l of (adapter as unknown as { listeners: Set<(e: object) => void> }).listeners) l({ type: 'sessionFailed', session: 'held' });
    await vi.waitFor(() => expect(adapter.confirmGate('held', true)).resolves.toBe('executing'));
  });
  // These jobs have no chat card, so nothing but their handoff row tells that they make a document.
  describe('with a job started inside the document editor', () => {
    const row = (over: object = {}) => ({ runId: 'other', launchedAt: '2026-12-26T00:00:00.000Z', ...over });
    const record = (ledger: string, key: string, entry: object): string => {
      const path = join(crewStateHome(), `interactive-${ledger}-ledger.json`);
      mkdirSync(crewStateHome(), { recursive: true });
      writeFileSync(path, JSON.stringify({ docs: { [key]: entry } }));
      return path;
    };
    it.each([['edit', 'deck:v3'], ['chat', 'deck:m:m1'], ['draft', 'deck']])('refuses to approve a waiting %s job and says what to do; the job stays, and reject still works', async (ledger, key) => {
      const path = record(ledger, key, row());
      const before = readFileSync(path, 'utf8');
      await boot('refine');
      const res = await post('other/gate', { approve: true });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error).toBe(REASON_NO_CARD);
      expect(core['confirmGate']).not.toHaveBeenCalled();
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect((await post('other/gate', { approve: false })).statusCode).toBe(200);
    });
    it.each([['emittedAt'], ['failedAt']])('approves when the row is closed (%s)', async (field) => {
      record('edit', 'deck:v3', row({ [field]: '2026-12-26T00:01:00.000Z' }));
      await boot('refine');
      expect((await post('other/gate', { approve: true })).statusCode).toBe(200);
    });
    it('approves a job that this start of Crew launched itself', async () => {
      await boot('refine');
      record('edit', 'deck:v3', row());
      expect((await post('other/gate', { approve: true })).statusCode).toBe(200);
    });
    it('leaves a job alone that was working, not waiting, at the restart', async () => {
      record('edit', 'deck:v3', row());
      await boot('refine');
      const working = plainGate('other');
      working.session.status = 'executing';
      adapter.runView = async () => working;
      await expect(adapter.resumeRun('other')).resolves.toBe('executing');
    });
  });
  it('approves a job that makes no document', async () => {
    await boot('refine');
    const res = await post('other/gate', { approve: true });
    expect(res.statusCode, res.body).toBe(200);
  });
});
