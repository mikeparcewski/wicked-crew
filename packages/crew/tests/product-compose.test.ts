// crew#372 slice 2: POST /projects/:id/product/compose re-reads the selected requirements on the
// server and launches a governed run through POST /runs itself (a fake POST /runs here records the
// body it was handed). Nothing launches when a ref is unknown or foreign.
import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CoreAdapter } from '../src/core/adapter.js';
import { COMPOSE_MAX_REQUIREMENTS, ComposeSelectionTooLargeError, composeInstructions, composeLaunch, composePreflight, registerProductRoutes, requirementsMapEvidence, reviewInstructions } from '../src/api/product.js';

describe('POST /projects/:id/product/compose (crew#372)', () => {
  let base: string;
  let app: FastifyInstance;
  const launched: Array<{ body: Record<string, unknown>; auth: string | undefined; compose?: unknown; standInChoice?: boolean | undefined }> = [];
  let runsAnswer: { status: number; body: unknown } = { status: 201, body: { runId: 'run-compose-1' } };
  let adapterRef: CoreAdapter;

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'product-compose-'));
    const root = join(base, 'alpha');
    // The repo's requirements graph as the engine reads it from its estate store (operator ruling
    // 2026-10-31: never a file in the repo).
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'estate.db'), '');
    const estateGraph = {
        metadata: { schema_version: '1.0.0', migration_mode: 'x' },
        domains: {
          billing: {
            requirements: {
              r1: { title: 'Invoices are numbered', description: '', business_rules: [{ id: 'b', statement: 'Each invoice gets the next number', confidence: 1, provenance: { source: 's' } }], validations: [], error_paths: [] },
              r2: { title: 'Refunds need approval', description: '', business_rules: [], validations: [], error_paths: [] },
            },
            entities: {},
          },
        },
      };
    const repos = [
      { id: 'alpha', name: 'alpha', root_path: root, code_graph_db: join(root, 'estate.db') },
      { id: 'outsider', name: 'outsider', root_path: root, code_graph_db: join(root, 'estate.db') },
      // A member whose daemon resolved no repo-graph root (wicked-core#406).
      {
        id: 'rootless',
        name: 'rootless',
        root_path: root,
        code_graph_db: '',
        findings: [{ code: 'code_graph_root_unresolvable', message: 'no repo-graph root resolves for this daemon', path: null }],
      },
    ];
    const adapter = {
      projectGet: vi.fn(async (id: string) => (id === 'p1' ? { id } : null)),
      projectMembers: vi.fn(async () => [
        { member_kind: 'crew.repo', member_ref: 'alpha' },
        { member_kind: 'crew.repo', member_ref: 'rootless' },
      ]),
      listRepos: vi.fn(async () => repos),
      getRequirementsGraphForRepo: vi.fn(async (ref: string) => ({ graph: ref === 'alpha' ? estateGraph : null, coverage: null })),
    };
    adapterRef = adapter as unknown as CoreAdapter;
    app = Fastify({ logger: false });
    // DES-CHAT-FIRST-001 C3: the compose launches through the shared launch function, as the caller.
    registerProductRoutes(app, adapter as unknown as CoreAdapter, async (raw, ctx) => {
      launched.push({ body: raw as Record<string, unknown>, auth: `${ctx.actor.id}:${ctx.target ?? ''}`, compose: ctx.compose, standInChoice: (ctx as { standInChoice?: boolean }).standInChoice });
      return { statusCode: runsAnswer.status, payload: runsAnswer.body };
    });
    await app.ready();
  });
  beforeEach(() => {
    launched.length = 0;
    runsAnswer = { status: 201, body: { runId: 'run-compose-1' } };
  });
  afterAll(async () => {
    await app.close();
    rmSync(base, { recursive: true, force: true });
  });

  const compose = (payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/api/v1/projects/p1/product/compose', payload: payload as Record<string, unknown>, headers });

  it('grounds a requirements map in the selected server records from its repository', async () => {
    const [repo] = await adapterRef.listRepos();
    const evidence = await requirementsMapEvidence(adapterRef, repo!, [{ repoId: 'alpha', key: 'billing::r1' }]);
    expect(evidence).toContain('alpha billing::r1: Invoices are numbered');
    expect(evidence).toContain('Each invoice gets the next number');
    expect(evidence).not.toContain('Refunds need approval');
    await expect(requirementsMapEvidence(adapterRef, repo!, [{ repoId: 'outsider', key: 'billing::r1' }]))
      .rejects.toThrow('from the repository this job will map');
    await expect(requirementsMapEvidence(adapterRef, repo!, [{ repoId: 'alpha', key: 'billing::gone' }]))
      .rejects.toThrow('billing::gone is no longer in alpha');
  });

  // crew#1884: the person's answer (`standIns: true`) reaches the launch, and the route asks a person the choice as
  // `POST /runs` does (studio's Draft is to draw it, studio#1468); a chat Backlog job's Go asks it too, a reshape's does not.
  it('takes standIns to the launch; the route and a chat job\'s compose ask the choice (crew#1884)', async () => {
    const res = await compose({ requirements: [{ repoId: 'alpha', key: 'billing::r1' }], standIns: true });
    expect(res.statusCode, res.body).toBe(202);
    expect(launched[0]!.body['standIns']).toBe(true);
    expect(launched[0]!.standInChoice).toBe(true);
    const plain = await compose({ requirements: [{ repoId: 'alpha', key: 'billing::r1' }] });
    expect(plain.statusCode, plain.body).toBe(202);
    expect(launched[1]!.standInChoice).toBe(true);
    const chat = await composeLaunch(adapterRef, async (raw, ctx) => {
      launched.push({ body: raw as Record<string, unknown>, auth: undefined, standInChoice: (ctx as { standInChoice?: boolean }).standInChoice });
      return { statusCode: 201, payload: { runId: 'run-compose-2' } };
    }, 'p1', { requirements: [{ repoId: 'alpha', key: 'billing::r1' }] }, { actor: { id: 'ann', kind: 'human', trust: 'operator' }, log: console }, { fromProposal: 'chat-1:p:x', standIns: { standInChoice: true } });
    expect(chat.code).toBe(202);
    expect(launched[2]!.standInChoice).toBe(true);
    // A reshape's compose does not ask (it rejects the held plan first) but launches aware (codex r2 C5).
    let aware: unknown;
    const reshape = await composeLaunch(adapterRef, async (_raw, ctx) => {
      aware = ctx;
      return { statusCode: 201, payload: { runId: 'run-compose-3' } };
    }, 'p1', { requirements: [{ repoId: 'alpha', key: 'billing::r1' }] }, { actor: { id: 'ann', kind: 'human', trust: 'operator' }, log: console }, { fromProposal: 'chat-1:p:y', standIns: { standInAware: true } });
    expect(reshape.code).toBe(202);
    expect(aware).toMatchObject({ standInAware: true });
    expect((aware as { standInChoice?: unknown }).standInChoice).toBeUndefined();
  });

  it('a requirement of a member with no repo-graph root answers 503 with the diagnosis, and nothing launches', async () => {
    const res = await compose({ requirements: [{ repoId: 'rootless', key: 'billing::r1' }] });
    expect(res.statusCode, res.body).toBe(503);
    expect(res.json().error).toMatch(/no repo-graph root resolves/);
    expect(launched).toEqual([]);
  });

  it('re-reads each requirement and launches produce → critique (human gate) via POST /runs, filed, no deliver', async () => {
    const res = await compose(
      { requirements: [{ repoId: 'alpha', key: 'billing::r1' }, { repoId: 'alpha', key: 'billing::r2' }], instructions: 'one epic per domain' },
      { authorization: 'Bearer t0k' },
    );
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ runId: 'run-compose-1', requirements: 2 });
    expect(launched).toHaveLength(1);
    const body = launched[0]!.body;
    expect(launched[0]!.auth).toBe('local:compose'); // the caller's run, audited as theirs, judged as a compose
    expect(body).toMatchObject({ projectId: 'p1', deliver: 'none' });
    const steps = (body['plan'] as { steps: Array<Record<string, unknown>> }).steps;
    // F34: the review is a `critique` (no validator pin), never the evidence-floored `review` entry.
    expect(steps.map((s) => [s['catalog'], s['id']])).toEqual([['produce', 'draft'], ['critique', 'review']]);
    expect(steps[1]!['gate']).toEqual({ human_confirm: { unconditional: true } });
    // The SERVER's text of each requirement reaches the draft, plus the steer and the artifact shape.
    const draft = String(steps[0]!['instructions']);
    expect(draft).toContain('alpha billing::r1: Invoices are numbered — Each invoice gets the next number');
    expect(draft).toContain('alpha billing::r2: Refunds need approval');
    expect(draft).toContain("Operator's steer: one epic per domain");
    expect(draft).toContain('"requirementRefs"');
    // codex review of the compose PR: the evaluator is handed the SAME list (the engine passes it the draft's output).
    const review = String(steps[1]!['instructions']);
    expect(review).toContain('alpha billing::r1: Invoices are numbered');
    expect(review).toContain('alpha billing::r2: Refunds need approval');
    // crew#372: the launch records what the compose was given, the only facts publish trusts.
    expect(launched[0]!.compose).toEqual({
      projectId: 'p1',
      requirements: [{ repoId: 'alpha', key: 'billing::r1' }, { repoId: 'alpha', key: 'billing::r2' }],
      level: 'stories',
      steps: [
        { id: 'draft', catalog: 'produce', instructionsSha: createHash('sha256').update(draft, 'utf8').digest('hex') },
        { id: 'review', catalog: 'critique', instructionsSha: createHash('sha256').update(review, 'utf8').digest('hex') },
      ],
    });
  });

  it('(DES-CATALOG-002 §4.6) the preflight says what a compose would refuse before anything changes, and nothing for one that launches', async () => {
    expect(await composePreflight(adapterRef, 'p1', [{ repoId: 'alpha', key: 'billing::r1' }], 'one epic per domain')).toBeNull();
    expect(await composePreflight(adapterRef, 'p1', [{ repoId: 'outsider', key: 'billing::r1' }])).toMatch(/not a registered repository of this project/);
    expect(await composePreflight(adapterRef, 'p1', [{ repoId: 'alpha', key: 'billing::nope' }])).toMatch(/no requirement/);
    expect(await composePreflight(adapterRef, 'p1', [])).toMatch(/at least one/);
    expect(launched).toEqual([]);
  });

  it('an unknown key or a repo that is not the project\'s is a 400 naming each; nothing launches', async () => {
    const res = await compose({ requirements: [{ repoId: 'alpha', key: 'billing::nope' }, { repoId: 'outsider', key: 'billing::r1' }, { repoId: 'alpha', key: 'billing::r1' }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().unknown).toEqual([
      { repoId: 'alpha', key: 'billing::nope', reason: 'no such requirement in the repository' },
      { repoId: 'outsider', key: 'billing::r1', reason: 'not a registered repository of this project' },
    ]);
    expect(launched).toEqual([]);
  });

  it('a malformed body is a 400, an unknown project a 404 — nothing launches', async () => {
    expect((await compose({ requirements: [] })).statusCode).toBe(400);
    expect((await compose({ requirements: [{ repoId: 'alpha', key: 'billing::r1' }], extra: 1 })).statusCode).toBe(400);
    const many = Array.from({ length: COMPOSE_MAX_REQUIREMENTS + 1 }, () => ({ repoId: 'alpha', key: 'billing::r1' }));
    expect((await compose({ requirements: many })).statusCode).toBe(400);
    const res = await app.inject({ method: 'POST', url: '/api/v1/projects/nope/product/compose', payload: { requirements: [{ repoId: 'alpha', key: 'billing::r1' }] } });
    expect(res.statusCode).toBe(404);
    expect(launched).toEqual([]);
  });

  it("POST /runs' own refusal is relayed with its status", async () => {
    runsAnswer = { status: 409, body: { error: 'no eligible seat', code: 'no_eligible_seat' } };
    const res = await compose({ requirements: [{ repoId: 'alpha', key: 'billing::r1' }] });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('no_eligible_seat');
  });

  it('the instructions stay under the engine\'s 8 KB step cap at the maximum selection', () => {
    const rows = Array.from({ length: COMPOSE_MAX_REQUIREMENTS }, (_, i) => ({ repoId: `repo-${i}`, key: `domain-${i}::req-${i}`, title: 'T'.repeat(300), statement: 'S'.repeat(300) }));
    const text = composeInstructions('a-project-id', rows, 'x'.repeat(500));
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(7600);
    // Every requirement still has its line, and the artifact shape survives the cut.
    for (let i = 0; i < rows.length; i++) expect(text).toContain(`- repo-${i} domain-${i}::req-${i}: `);
    expect(text).toContain('"requirementRefs"');
    const wide = composeInstructions('p', rows.map((r) => ({ ...r, title: 'é'.repeat(400) })), undefined);
    expect(Buffer.byteLength(wide, 'utf8')).toBeLessThanOrEqual(7600);
    expect(Buffer.byteLength(reviewInstructions('a-project-id', rows), 'utf8')).toBeLessThanOrEqual(7600);
    // codex review of the compose PR: a long ref is never clipped — the description gives way, and refs that
    // cannot fit whole are refused rather than handed to a seat cut.
    const longKeys = rows.map((r, i) => ({ ...r, key: `d::${'k'.repeat(120)}-${i}` }));
    const t = composeInstructions('p', longKeys, undefined);
    for (const r of longKeys) expect(t).toContain(`- ${r.repoId} ${r.key}: `);
    const huge = rows.map((r, i) => ({ ...r, key: `d::${'k'.repeat(190)}-${i}` }));
    expect(() => composeInstructions('p', huge, undefined)).toThrow(ComposeSelectionTooLargeError);
  });

  // F34 (W22, run f1e3f63d): a compose run has no repository, so no worktree, and the engine fails a validator pin
  // closed when there is no worktree to re-verify it against. A compose step whose catalog entry carries a pin (the
  // `review` entry's evidence floor: "the run left a change in its worktree") can never pass, so Draft epics never
  // reached its document. Read against the ENGINE's own catalog, not a copy of it.
  it('(F34) no step of a compose plan carries a validator pin in the engine catalog: a repo-less run cannot re-verify one', async () => {
    const res = await compose({ requirements: [{ repoId: 'alpha', key: 'billing::r1' }] });
    expect(res.statusCode, res.body).toBe(202);
    const body = launched[0]!.body;
    expect(body).not.toHaveProperty('repoRef');
    const steps = (body['plan'] as { steps: Array<Record<string, unknown>> }).steps;
    const dir = mkdtempSync(join(tmpdir(), 'product-compose-catalog-'));
    const engine = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
    try {
      const entries = await engine.catalog();
      for (const step of steps) {
        expect(step).not.toHaveProperty('validator_pin');
        const entry = entries.find((e) => e.id === step['catalog']);
        expect(entry, `catalog entry ${String(step['catalog'])}`).toBeDefined();
        expect([step['id'], entry!.pinned, entry!.validator_pin]).toEqual([step['id'], false, null]); // the id labels a failure
      }
      // The engine's own composition of this plan with no repository (pi review): no phase carries a pin, and the floor
      // adds no second critique beside the authored one.
      const preview = await engine.previewPlan({ steps } as never, {});
      const phases = preview.def.phases.map((ph) => [ph.id, ph.validator_pin]);
      expect(phases).toEqual(expect.arrayContaining([['draft', null], ['review', null]]));
      expect(phases.filter(([, pin]) => pin !== null)).toEqual([]);
      expect(preview.steps.filter((s) => s.catalog === 'critique')).toHaveLength(1);
      // The review step is still a distinct evaluator behind the human gate.
      const review = steps.find((s) => s['id'] === 'review')!;
      expect(entries.find((e) => e.id === review['catalog'])!.role).toBe('evaluator');
      expect(review['gate']).toEqual({ human_confirm: { unconditional: true } });
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
