// crew#1950 (the Deliver gate): what one `GET /runs/:id/gate` costs at a deliver gate whose run requires QE
// acceptance. On t19 (10 runs at once) a Deliver read took up to 77 s while the same read's record, view and
// engine actions took about 0.1 s. Its slow part was `deliver-qe`: the QE acceptance check, run TWICE per
// read (the skipQe offer and the approve filter), each building the full acceptance view. That view makes an
// engine-ACTOR round trip (`listRepos`) and scans every conformance claim on the store, and the check reads
// neither. These tests pin the cost by counting the engine reads, so they need no wall clock:
//   - an evidence-root run (every repo launch has one, adapter.ts `launchRun` via `walkthroughRootDir`) reads
//     no repo row and no claims, and its event log once;
//   - a run with no evidence root still reads its repo's ledger, and the repo row once;
//   - the answer is the same (approve dropped and skipQe offered with no PASS, approve kept with one);
//   - the shared check lives for one request only: a PASS recorded between two GETs is seen by the second.
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CreateInput } from 'wicked-ledger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import { walkthroughRootDir } from '../src/core/walkthrough-root.js';
import { CREW_RUN_ID_FIELD } from '../src/qe/ledger.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import { removeScratch } from './setup/scratch.js';

const RUN = '3f0c6a52-6a1e-4c55-9d3e-1950de11e001';
const DELIVER_ORD = 3;

let scratch: string;
let repoRoot: string;
let app: FastifyInstance | undefined;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'crew-1950-deliver-'));
  repoRoot = join(scratch, 'repo');
  // The evidence root as a repo launch mints it (adapter.ts: `walkthroughRootDir(input.sessionId)`).
  vi.stubEnv('WICKED_WALKTHROUGH_DIR', join(scratch, 'walkthroughs'));
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllEnvs();
  removeScratch(scratch);
});

async function ledgerAt(root: string) {
  const { createDomainStore } = await import('wicked-ledger');
  const store = createDomainStore({ root: join(root, '.wicked-qe') });
  store.rebuildIndex();
  return store;
}

/** A QE run stamped with the crew run id carrying a PASS (as delivery-assurance.test.ts records one). */
async function stampPass(root: string): Promise<void> {
  const store = await ledgerAt(root);
  const project = store.create('projects', { name: 'p-1950' });
  const scenario = store.create('scenarios', { project_id: project.id, name: 's-1950', format_version: '1' });
  const qe = store.create('runs', {
    project_id: project.id, scenario_id: scenario.id, started_at: new Date().toISOString(), status: 'running',
    [CREW_RUN_ID_FIELD]: RUN,
  } as unknown as CreateInput<'runs'>);
  store.update('runs', qe.id, { status: 'passed', finished_at: new Date().toISOString() });
  store.create('verdicts', { run_id: qe.id, verdict: 'PASS', reviewer: 'qe-test', reason: null });
}

function adapterFor(evidenceRoot: string | null, events: () => Promise<unknown[]> = async () => []) {
  const actions = [
    { action: 'approve', intent: 'deliver', note: 'optional' },
    { action: 'skip_qe', intent: 'skip_qe', note: 'required' },
    { action: 'reject', intent: 'stop', note: 'optional' },
  ];
  return {
    runView: vi.fn(async () => ({
      session: {
        id: RUN, workflow_id: 'bug', status: 'awaiting_human', repo_ref: 'repo-1', workdir: null,
        ...(evidenceRoot !== null ? { evidence_root: evidenceRoot } : {}),
        assurance: { mode: 'full', required: ['qe_acceptance'] },
      },
      units: [{ id: `${RUN}:deliver`, session_id: RUN, ord: DELIVER_ORD, phase_ref: 'deliver', status: 'pending' }],
    })),
    listRepos: vi.fn(async () => [{ id: 'repo-1', name: 'repo', root_path: repoRoot }]),
    listWorkflows: () => BUILTIN_WORKFLOWS,
    interactionRequests: vi.fn(async () => [{ kind: 'gate', ord: DELIVER_ORD, prompt: 'Approve deliver?', gate_kind: 'deliver', created_at: 1 }]),
    runEvents: vi.fn(events),
    listConformanceClaims: vi.fn(async () => []),
    gateActions: vi.fn(async () => ({ ord: DELIVER_ORD, gateKind: 'deliver', actions })),
  };
}

/** The gate already in the cache (as the live `awaitingHuman` frame puts it), so the only event-log read a GET makes
 *  is the QE check's: resolving an uncached gate reads the log too, and that read is not this test's subject. */
async function serve(adapter: ReturnType<typeof adapterFor>): Promise<FastifyInstance> {
  const cache = new GateCache();
  cache.adopt(RUN, { ord: DELIVER_ORD, prompt: 'Approve deliver?', lifecycle: 'open', receivedAt: '2026-11-28T15:35:00Z', gateKind: 'deliver' });
  app = Fastify({ logger: false });
  registerRoutes(app, adapter as unknown as CoreAdapter, cache, new ElicitationCache());
  await app.ready();
  return app;
}

const actionNames = (body: { actions?: Array<{ action: string }> }): string[] => (body.actions ?? []).map((a) => a.action);

describe('GET /runs/:id/gate at a QE-required deliver gate reads the QE check once, off the actor (crew#1950)', () => {
  it('an evidence-root run: no repo row, no claims scan, one event-log read; approve dropped and skipQe offered with no PASS', async () => {
    const evidenceRoot = walkthroughRootDir(RUN);
    await ledgerAt(evidenceRoot);
    const adapter = adapterFor(evidenceRoot);
    const res = await (await serve(adapter)).inject({ method: 'GET', url: `/api/v1/runs/${RUN}/gate` });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(actionNames(body)).toEqual(['skip_qe', 'reject']);
    expect(body.skipQe.qeAcceptance).toMatchObject({ status: 'required', satisfied: false });
    expect(adapter.listRepos).toHaveBeenCalledTimes(0);
    expect(adapter.listConformanceClaims).toHaveBeenCalledTimes(0);
    expect(adapter.runEvents).toHaveBeenCalledTimes(1);
    // The one check is timed once, with its inner reads named.
    const timing = String(res.headers['server-timing']);
    expect(timing.match(/deliver-qe;/g)).toHaveLength(1);
    expect(timing).toMatch(/qe-events;dur=/);
    expect(timing).toMatch(/qe-ledger;dur=/);
    expect(timing).not.toMatch(/qe-repo;/);
  });

  it('an evidence-root run with a PASS in its own ledger keeps approve and offers no skipQe, still with no repo row', async () => {
    const evidenceRoot = walkthroughRootDir(RUN);
    await stampPass(evidenceRoot);
    const adapter = adapterFor(evidenceRoot);
    const res = await (await serve(adapter)).inject({ method: 'GET', url: `/api/v1/runs/${RUN}/gate` });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(actionNames(body)).toContain('approve');
    expect(body.skipQe).toBeUndefined();
    expect(adapter.listRepos).toHaveBeenCalledTimes(0);
    expect(adapter.runEvents).toHaveBeenCalledTimes(1);
  });

  it('SHARED READS: the check is never carried across requests; a PASS recorded between two GETs is seen by the second', async () => {
    const evidenceRoot = walkthroughRootDir(RUN);
    await ledgerAt(evidenceRoot);
    const adapter = adapterFor(evidenceRoot);
    const served = await serve(adapter);

    const before = (await served.inject({ method: 'GET', url: `/api/v1/runs/${RUN}/gate` })).json();
    expect(actionNames(before)).not.toContain('approve');
    expect(before.skipQe).toBeDefined();

    await stampPass(evidenceRoot);
    const after = (await served.inject({ method: 'GET', url: `/api/v1/runs/${RUN}/gate` })).json();
    expect(actionNames(after)).toContain('approve');
    expect(after.skipQe).toBeUndefined();
    expect(adapter.runEvents).toHaveBeenCalledTimes(2);
  });

  it('a run with no evidence root still reads its REPO ledger: the repo row once, and the PASS there counts', async () => {
    await stampPass(repoRoot);
    const adapter = adapterFor(null);
    const res = await (await serve(adapter)).inject({ method: 'GET', url: `/api/v1/runs/${RUN}/gate` });

    expect(res.statusCode).toBe(200);
    expect(actionNames(res.json())).toContain('approve');
    expect(adapter.listRepos).toHaveBeenCalledTimes(1);
    expect(adapter.listConformanceClaims).toHaveBeenCalledTimes(0);
    expect(String(res.headers['server-timing'])).toMatch(/qe-repo;dur=/);
  });

  it('PARTIAL FAILURE: an unreadable event log still denies (no PASS), and the gate still answers', async () => {
    const evidenceRoot = walkthroughRootDir(RUN);
    await ledgerAt(evidenceRoot);
    const adapter = adapterFor(evidenceRoot, async () => {
      throw new Error('log read failed');
    });
    const res = await (await serve(adapter)).inject({ method: 'GET', url: `/api/v1/runs/${RUN}/gate` });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(actionNames(body)).not.toContain('approve');
    expect(body.skipQe.qeAcceptance).toMatchObject({ status: 'required', satisfied: false });
  });

  it('GET /runs/:id/acceptance is unchanged: it shows the repo row and reads the claims for its conformance section', async () => {
    const evidenceRoot = walkthroughRootDir(RUN);
    await ledgerAt(evidenceRoot);
    const adapter = adapterFor(evidenceRoot);
    const res = await (await serve(adapter)).inject({ method: 'GET', url: `/api/v1/runs/${RUN}/acceptance` });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.repo).toEqual({ id: 'repo-1', name: 'repo', rootPath: repoRoot });
    expect(body.conformance).toBeDefined();
    expect(adapter.listRepos).toHaveBeenCalledTimes(1);
    expect(adapter.listConformanceClaims).toHaveBeenCalledTimes(1);
    expect(adapter.runEvents).toHaveBeenCalledTimes(1);
  });
});
