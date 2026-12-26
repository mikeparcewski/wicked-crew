// crew#293 — POST /runs accepts deliver:"pr" and threads it to the adapter.
// crew#393 — the deliver DEFAULT: a repo-scoped launch that names a CODE-WORK workflow (a def
// with at least one non-evaluator `executes_code` phase) delivers unless somebody said otherwise (per-launch
// `deliver: 'none'`, or the daemon's `deliverDefault` setting); repo-less, free-text, and
// read-only-workflow launches (chat and its kin — the deliver script fails a clean worktree
// loudly, so defaulting it on would fail every repo-scoped chat) default to no deliver phase.
//
// Fastify inject() with a stub adapter (no NAPI): the route's job is to parse, validate,
// RESOLVE the default, and hand the option to CoreAdapter.launchRun — composition itself is
// covered by deliver-launch.test.ts. `clisJson` is always supplied so the route never consults
// the real council roster.

import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { addonSupportsHelperGates } from '../src/core/adapter.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { LaunchRunInput, WorkflowDef } from '../src/core/types.js';
import type { FastifyInstance } from 'fastify';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import { removeScratch } from './setup/scratch.js';
// (J6 K1) A domain-extraction launch carries its scope only on an addon that can (Core.supportsDomainScope).
vi.mock('../src/core/adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/adapter.js')>()),
  addonSupportsDomainScope: () => true,
}));

/** A minimal code-work def: one `executes_code` build phase — what makes the default engage. */
const CODE_WORK_DEF = {
  id: 'feature',
  phases: [
    { id: 'build', kind: 'build', gate_type: null, gate: 'auto', executes_code: true, verified_evidence: false, required_deliverables: [], depends_on: [], role: 'creator', skill_ref: null, allowed_skills: [], validator_pin: null },
  ],
} as unknown as WorkflowDef;

/** An EVALUATOR that executes code (domain-extraction's `coverage` writes its own report into the
 *  tree, wicked-core#414) and no other code phase anywhere — nothing to deliver. */
const EVALUATOR_CODE_DEF = {
  id: 'domain-extraction',
  phases: [
    { id: 'extract', kind: 'recon', gate_type: 'value', gate: 'auto', executes_code: false, verified_evidence: false, required_deliverables: [], depends_on: [], role: 'creator', skill_ref: null, allowed_skills: [], validator_pin: null },
    { id: 'coverage', kind: 'test', gate_type: 'execution', gate: { human_confirm_if: 'verdict_not_pass' }, executes_code: true, verified_evidence: true, required_deliverables: ['coverage-report.json'], depends_on: ['extract'], role: 'evaluator', skill_ref: null, allowed_skills: [], validator_pin: '9fddcc159580ed33' },
  ],
} as unknown as WorkflowDef;

/** A read-only def (chat-shaped): no `executes_code` phase anywhere — the default stays off. */
const READ_ONLY_DEF = {
  id: 'chat',
  phases: [
    { id: 'explore', kind: 'recon', gate_type: 'value', gate: 'auto', executes_code: false, verified_evidence: false, required_deliverables: [], depends_on: [], role: 'neutral', skill_ref: null, allowed_skills: [], validator_pin: null },
  ],
} as unknown as WorkflowDef;

type MockAdapter = {
  launchRun: Mock;
  getSettings: Mock;
  getWorkflow: Mock;
  listRepos?: Mock;
};

function buildApp(mockAdapter: MockAdapter): FastifyInstance {
  const app = Fastify({ logger: false });
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (!body) return done(null, undefined);
    try {
      done(null, JSON.parse(body as string));
    } catch (e) {
      done(e as Error);
    }
  });
  registerRoutes(
    app,
    mockAdapter as unknown as CoreAdapter,
    new GateCache(),
    new ElicitationCache(),
  );
  return app;
}

describe('POST /runs deliver option (crew#293)', () => {
  let mockAdapter: MockAdapter;
  let app: FastifyInstance;

  beforeEach(async () => {
    mockAdapter = {
      launchRun: vi.fn().mockResolvedValue('run-1'),
      // The shipped default settings shape — individual tests override the resolved value.
      getSettings: vi.fn().mockResolvedValue({ graphNodeLimit: 150, deliverDefault: 'pr' }),
      getWorkflow: vi.fn().mockReturnValue(CODE_WORK_DEF),
    };
    app = buildApp(mockAdapter);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('accepts deliver:"pr" with a workflow and threads it to launchRun', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { problem: 'ship it', clisJson: '[]', workflow: 'feature', deliver: 'pr' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ runId: 'run-1' });

    expect(mockAdapter.launchRun).toHaveBeenCalledTimes(1);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect(input.workflow).toBe('feature');
    expect(input.deliver).toBe('pr');
  });

  // F-E2E-030 — the deliver gate: the engine confirms the push by default; only an explicit
  // `deliverGate: 'auto'` reaches the adapter as `autoDeliver: true`.
  it('deliverGate:"auto" threads autoDeliver: true to launchRun (the explicit opt-out)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      // QE-IN-APP-WORKFLOWS: `feature` requires QE acceptance, which delivers only through the gate
      // (or with an explicit skip) — a def that requires nothing is the opt-out's subject here.
      payload: { problem: 'ship it', clisJson: '[]', workflow: 'code-chore', deliver: 'pr', deliverGate: 'auto' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect(input.deliver).toBe('pr');
    expect(input.autoDeliver).toBe(true);
  });

  it('omitting deliverGate, or sending "human", leaves autoDeliver OFF the input — the gate is the engine default', async () => {
    for (const extra of [{}, { deliverGate: 'human' }]) {
      mockAdapter.launchRun.mockClear();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/runs',
        payload: { problem: 'ship it', clisJson: '[]', workflow: 'feature', deliver: 'pr', ...extra },
      });
      expect(res.statusCode).toBe(201);
      const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
      expect('autoDeliver' in input).toBe(false);
    }
  });

  it('humanConfirm:"none" is NOT a deliver-gate opt-out (it is that field\'s default and typo fallback)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { problem: 'ship it', clisJson: '[]', workflow: 'feature', deliver: 'pr', humanConfirm: 'none' },
    });
    expect(res.statusCode).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect(input.humanConfirm).toBe('none');
    expect('autoDeliver' in input).toBe(false);
  });

  it('400 on deliverGate with deliver:"none" — nothing to gate, said loudly', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { problem: 'ship it', clisJson: '[]', workflow: 'feature', deliver: 'none', deliverGate: 'auto' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toMatch(/no deliver phase to gate/);
    expect(mockAdapter.launchRun).not.toHaveBeenCalled();
  });

  it('400 on an unknown deliverGate — "human" and "auto" are the only two', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { problem: 'ship it', clisJson: '[]', workflow: 'feature', deliver: 'pr', deliverGate: 'yolo' },
    });
    expect(res.statusCode).toBe(400);
    expect(mockAdapter.launchRun).not.toHaveBeenCalled();
  });

  it('omitting deliver on a REPO-LESS workflow launch leaves the field off entirely (crew#393)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { problem: 'ship it', clisJson: '[]', workflow: 'feature' },
    });
    expect(res.statusCode).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect('deliver' in input).toBe(false);
    // The repo-less default never consults the setting — it is 'none' by construction.
    // The setting says 'pr' and the input still carries no deliver: the deliver default did not decide.
    // (getSettings itself may be read: a QE workflow launch reads the qeAcceptance setting.)
  });

  it('400 on deliver without a workflow — nothing launches', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { problem: 'ship it', clisJson: '[]', deliver: 'pr' },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: string; details?: { message?: string }[] };
    // The refine's message names the requirement so the caller can fix the request.
    expect(JSON.stringify(body)).toContain('requires a workflow');
    expect(mockAdapter.launchRun).not.toHaveBeenCalled();
  });

  it('400 on an unknown deliver mode — "pr" and "none" are the only two', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { problem: 'ship it', clisJson: '[]', workflow: 'feature', deliver: 'branch' },
    });
    expect(res.statusCode).toBe(400);
    expect(mockAdapter.launchRun).not.toHaveBeenCalled();
  });
});

describe('POST /runs deliver DEFAULT for repo-scoped launches (crew#393)', () => {
  let repo: string;
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'crew-delivery-default-'));
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', join(repo, 'local-only.git')]);
  });
  afterEach(() => removeScratch(repo));
  let mockAdapter: MockAdapter;
  let app: FastifyInstance;

  beforeEach(async () => {
    mockAdapter = {
      launchRun: vi.fn().mockResolvedValue('run-1'),
      getSettings: vi.fn().mockResolvedValue({ graphNodeLimit: 150, deliverDefault: 'pr' }),
      getWorkflow: vi.fn().mockReturnValue(CODE_WORK_DEF),
      listRepos: vi.fn().mockResolvedValue([{ id: 'repo-1', root_path: repo }]),
    };
    app = buildApp(mockAdapter);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const launch = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/v1/runs', payload });

  it('DEFAULT ON: repoRef + a code-work workflow with no deliver field resolves to "pr"', async () => {
    const res = await launch({
      problem: 'fix #352',
      clisJson: '[]',
      workflow: 'feature',
      repoRef: 'repo-1',
    });
    expect(res.statusCode, res.body).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect(input.deliver).toBe('pr');
  });

  it('keeps work local by default when a registered repository has no origin', async () => {
    execFileSync('git', ['-C', repo, 'remote', 'remove', 'origin']);
    const res = await launch({ problem: 'fix the bug locally', clisJson: '[]', workflow: 'feature', repoRef: 'repo-1' });
    expect(res.statusCode, res.body).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect('deliver' in input).toBe(false);
  });

  it('OVERRIDE OFF: an explicit deliver:"none" beats the default — no deliver on the input', async () => {
    const res = await launch({
      problem: 'fix #352',
      clisJson: '[]',
      workflow: 'feature',
      repoRef: 'repo-1',
      deliver: 'none',
    });
    expect(res.statusCode).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect('deliver' in input).toBe(false);
    // The operator decided; the setting is not consulted.
    // The setting says 'pr' and the input still carries no deliver: the deliver default did not decide.
    // (getSettings itself may be read: a QE workflow launch reads the qeAcceptance setting.)
  });

  it('DAEMON SETTING flips the repo-scoped default: deliverDefault "none" ⇒ no deliver', async () => {
    mockAdapter.getSettings.mockResolvedValue({ graphNodeLimit: 150, deliverDefault: 'none' });
    const res = await launch({
      problem: 'fix #352',
      clisJson: '[]',
      workflow: 'feature',
      repoRef: 'repo-1',
    });
    expect(res.statusCode).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect('deliver' in input).toBe(false);
  });

  it('a MISSING deliverDefault reads as "pr" (the shipped default, not off)', async () => {
    mockAdapter.getSettings.mockResolvedValue({ graphNodeLimit: 150 });
    const res = await launch({
      problem: 'fix #352',
      clisJson: '[]',
      workflow: 'feature',
      repoRef: 'repo-1',
    });
    expect(res.statusCode, res.body).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect(input.deliver).toBe('pr');
  });

  it('FREE-TEXT repo-scoped launch (no workflow) defaults to none — there is no def to append to', async () => {
    const res = await launch({ problem: 'fix #352', clisJson: '[]', repoRef: 'repo-1' });
    expect(res.statusCode).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect('deliver' in input).toBe(false);
  });

  it('deliver:"none" is legal WITHOUT a workflow (only "pr" requires one)', async () => {
    const res = await launch({ problem: 'just plan', clisJson: '[]', deliver: 'none' });
    expect(res.statusCode).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect('deliver' in input).toBe(false);
  });

  it('READ-ONLY workflow (no executes_code phase — chat) defaults to none, never a doomed deliver', async () => {
    // The deliver script FAILS a clean worktree loudly ("nothing to deliver"); defaulting the
    // phase onto a workflow that writes nothing would flip completed chats to failed.
    mockAdapter.getWorkflow.mockReturnValue(READ_ONLY_DEF);
    const res = await launch({
      problem: 'what does this repo do?',
      clisJson: '[]',
      workflow: 'chat',
      repoRef: 'repo-1',
    });
    expect(res.statusCode).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect('deliver' in input).toBe(false);
    // The setting is not even consulted — a read-only def can never default on.
    // The setting says 'pr' and the input still carries no deliver: the deliver default did not decide.
    // (getSettings itself may be read: a QE workflow launch reads the qeAcceptance setting.)
  });

  it('a def whose only code phase is an EVALUATOR (domain-extraction) defaults to none', async () => {
    // `coverage` executes code only to write its own report for its validator; nothing else wrote
    // anything a PR could carry — defaulting deliver on would fail every domain-extraction run.
    // (A neutral Tool phase that writes IS code work — the deliver e2e fixtures rely on that.)
    mockAdapter.getWorkflow.mockReturnValue(EVALUATOR_CODE_DEF);
    const res = await launch({
      problem: 'extract the domain',
      clisJson: '[]',
      workflow: 'domain-extraction',
      repoRef: 'repo-1',
      domainScope: { intent: 'the payroll rules' },
    });
    expect(res.statusCode).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect('deliver' in input).toBe(false);
    // The setting says 'pr' and the input still carries no deliver: the deliver default did not decide.
    // (getSettings itself may be read: a QE workflow launch reads the qeAcceptance setting.)
  });

  it('an UNKNOWN workflow id defaults to none (the launch fails on its own workflow error, not a deliver-flavored one)', async () => {
    mockAdapter.getWorkflow.mockReturnValue(null);
    const res = await launch({
      problem: 'fix #352',
      clisJson: '[]',
      workflow: 'no-such-def',
      repoRef: 'repo-1',
    });
    expect(res.statusCode).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect('deliver' in input).toBe(false);
  });

  it('an EXPLICIT deliver:"pr" is threaded even for a read-only def — explicit beats the guard', async () => {
    mockAdapter.getWorkflow.mockReturnValue(READ_ONLY_DEF);
    const res = await launch({
      problem: 'deliver anyway',
      clisJson: '[]',
      workflow: 'chat',
      repoRef: 'repo-1',
      deliver: 'pr',
    });
    expect(res.statusCode, res.body).toBe(201);
    const input = mockAdapter.launchRun.mock.calls[0]![0] as LaunchRunInput;
    expect(input.deliver).toBe('pr');
  });
});

// F-E2E-030 — `GET /health.capabilities.deliverGate`: the composer promises the gate only when the
// deployment keeps it.
describe('GET /health capabilities (F-E2E-030)', () => {
  it('reports the engine probe when the adapter has one', async () => {
    const app = buildApp({
      launchRun: vi.fn(),
      getSettings: vi.fn(),
      getWorkflow: vi.fn(),
      ping: vi.fn().mockResolvedValue('ok'),
      engineCapabilities: vi.fn().mockReturnValue({ deliverGate: true }),
    } as unknown as MockAdapter);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', ping: 'ok', capabilities: { deliverGate: true } });
    await app.close();
  });

  it('reports NO deliver gate when the adapter cannot probe the addon — never an invented capability', async () => {
    const app = buildApp({
      launchRun: vi.fn(),
      getSettings: vi.fn(),
      getWorkflow: vi.fn(),
      ping: vi.fn().mockResolvedValue('ok'),
    } as unknown as MockAdapter);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    // DES-L9: `revisesPr` rides beside `deliverGate` — a stub-driven route set honestly reports neither.
    // crew#619: `chatIdOnLaunch` is a crew-side constant so it is always false when engineCapabilities throws.
    // C1: `runChatId` is served by the daemon's own launch index, so it is true whatever the engine.
    // ASK-C1: `askPath` is the core-ts floor (0.7.38) — unknown engine, no capability.
    expect(res.json().capabilities).toEqual({ deliverGate: false, revisesPr: false, chatIdOnLaunch: false, seatChipOnCreate: false, runChatId: true, linkedIssuesExclude: true, trackerLinks: true, walkthroughRoots: false, askPath: false, reducedAssurance: false, standIns: false, qeAcceptanceOverride: false, qeAcceptance: 'required', launchPrimary: true, system: true, attentionRanked: true, chatList: false, chatAttachments: true, chatWorkflows: [], chatAnswerContext: true, studioUsage: false, defaultEvals: true, insights: false, schedules: false, workingDoc: false, powerMode: false, gateActions: false, planGateNote: false, voice: true, workflowCatalog: true, workflowCatalogV2: true, launchShape: true, detectShape: true, chatJobProposals: true, chatJobPower: true, chatHelperGates: addonSupportsHelperGates(), reshapeRun: true, memoryRestore: true, knowledgeForget: true, chatArtifacts: { context: true, instructions: true, proposals: true, create: false, refine: false, theme: true, demo: false, onboard: true, cutInView: true, cut: true } });
    await app.close();
  });
});

describe.each(['cache', 'record'])('GET deliver gate with refused QE acceptance on the %s path (crew#1579)', (path) => {
  let app: FastifyInstance;
  let repoRoot: string;

  beforeEach(async () => {
    repoRoot = mkdtempSync(join(tmpdir(), 'crew-deliver-gate-qe-'));
    // The real QE store, with no attributed PASS (as in delivery-assurance.test.ts).
    const { createDomainStore } = await import('wicked-ledger');
    createDomainStore({ root: join(repoRoot, '.wicked-qe') }).rebuildIndex();
  });

  afterEach(async () => {
    await app?.close();
    removeScratch(repoRoot);
  });

  it.each([false, true])('drops approve, serves skipQe, and respects the engine skip action (offered: %s)', async (offersSkip) => {
    const id = 'run-qe-gated';
    const cache = new GateCache();
    if (path === 'cache') {
      cache.adopt(id, { ord: 3, prompt: 'Approve deliver?', lifecycle: 'open', receivedAt: '2026-10-10T10:00:00Z', gateKind: 'deliver' });
    }
    const actions = [
      { action: 'approve', intent: 'deliver', note: 'optional' },
      ...(offersSkip ? [{ action: 'skip_qe', intent: 'skip_qe', note: 'required' }] : []),
      { action: 'reject', intent: 'stop', note: 'optional' },
    ];
    const adapter = {
      runView: vi.fn(async () => ({
        session: {
          id, workflow_id: 'bug', status: 'awaiting_human', repo_ref: 'repo-1', workdir: null,
          assurance: { mode: 'full', required: ['qe_acceptance'] },
        },
        units: [{ id: `${id}:deliver`, session_id: id, ord: 3, phase_ref: 'deliver', status: 'pending' }],
      })),
      listRepos: vi.fn(async () => [{ id: 'repo-1', name: 'repo', root_path: repoRoot }]),
      listWorkflows: () => BUILTIN_WORKFLOWS,
      interactionRequests: vi.fn(async () => [{ kind: 'gate', ord: 3, prompt: 'Approve deliver?', gate_kind: 'deliver', created_at: 1 }]),
      runEvents: vi.fn(async () => []),
      listConformanceClaims: vi.fn(async () => []),
      gateActions: vi.fn(async () => ({ ord: 3, gateKind: 'deliver', actions })),
    };
    app = Fastify({ logger: false });
    registerRoutes(app, adapter as unknown as CoreAdapter, cache, new ElicitationCache());
    await app.ready();

    const res = await app.inject({ method: 'GET', url: `/api/v1/runs/${id}/gate` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.actions).toEqual([
      ...(offersSkip ? [{ action: 'skip_qe', intent: 'skip_qe', note: 'required', humanOnly: true }] : []),
      { action: 'reject', intent: 'stop', note: 'optional' },
    ]);
    expect(body.skipQe).toEqual({
      action: 'skip_qe', reasonRequired: true, actor: 'human_operator', label: 'QE acceptance skipped by operator',
      qeAcceptance: {
        status: 'required', satisfied: false, verdictId: null, reviewer: null,
        reason: expect.stringContaining('records no verdict'),
      },
    });
    expect(adapter.interactionRequests).toHaveBeenCalledTimes(path === 'cache' ? 1 : 2);
  });
});
