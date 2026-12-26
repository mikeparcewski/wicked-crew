// The steering-author LANDING at the gate (crew#388) — route behavior over a stubbed adapter.
//
// The defect this pins against: the doctrine said "approved rules land via the rules CRUD with
// provenance.source 'chat' — the run itself writes nothing", and NOTHING performed that write.
// POST /runs/:id/gate confirmed the gate and stopped; every chat-authored rule ever approved was
// silently lost (campaign 2026-09-01 scenario C5, run f3db4335). These tests pin the contract the
// gate route now owes:
//
//  - APPROVE of a steering-author propose gate LANDS the proposal: the store write happens
//    (upsertConformanceRule, chat provenance forced), the response carries `landing`, and the
//    audit trail records `governance.rule.upserted` per rule.
//  - The proposal is read MACHINE-READABLY first (the propose phase's proposed-rules.json in the
//    run's steering inbox); the stored transcript is the fallback.
//  - IDEMPOTENT: a replayed approve of the SAME proposal finds the durable marker and re-lands
//    nothing; a revised proposal (a send-back to propose) lands (core#649 M8).
//  - A gate approved before propose ran (a preset's plan-approval pause) lands nothing.
//  - FAIL-LOUD: an unparseable proposal still approves the RUN but answers an explicit
//    `landing.outcome: "failed"` + `governance.steering.landing_failed` — never a silent no-op.
//  - A REJECT lands nothing. An AMEND-approve lands the proposal UNCHANGED (the amend steers the
//    run, not the rule). A gated /resume lands too (no side door). Non-steering gates untouched.

process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CoreAdapter } from '../src/core/adapter.js';
import { RuleChangedError, ruleRevision } from '../src/governance/rule-revision.js';
import { createServer } from '../src/api/server.js';
import { steeringInboxDir } from '../src/api/governance-steering.js';
import { steeringLandedRecordPath, steeringProposalPath } from '../src/api/steering-landing.js';
import type { Actor, ConformanceRule, SessionView } from '../src/core/types.js';
import { baseSkillOff } from './setup/base-skill-off.js';
import { removeScratch } from './setup/scratch.js';
import { withRunViews } from './support/run-views.js';

let dir: string;
let adapter: CoreAdapter;
let app: Awaited<ReturnType<typeof createServer>>;
let baseUrl: string;
let priorInboxDir: string | undefined;

/** Mutable per-case state the stubbed adapter answers from. */
let views: SessionView[] = [];
let upserted: ConformanceRule[] = [];
let confirmCalls: { runId: string; approve: boolean; amend?: string }[] = [];
let transcript: string | null = null;
let transcriptReads: string[] = [];
/** Runs inside the stubbed confirm: a source that changes between the validation and the landing. */
let onConfirm: (() => void) | null = null;
/** crew#1846: the store read the landing makes before it writes refuses. */
let listFails = false;
/** crew#1846: rule ids the store refuses to write. */
let failIds = new Set<string>();

const PROBLEM =
  "Author steering rules for the 'operations' steering type (use it as the default steering_type for every proposed rule without a better fit).\n\nOperator intent:\nnever deploy on friday";

const PROPOSAL = [
  {
    id: 'POL-0001',
    rule_type: 'policy',
    statement: 'never deploy on friday',
    severity: 'error',
    confidence: 0.9,
    targets: {},
    provenance: { source: 'chat', source_kinds: [] },
    steering_type: 'operations',
  },
];

/** A steering-author run parked at its propose gate (TH-12: the phase RAN, then paused). */
function steeringRun(id: string): SessionView {
  return {
    session: {
      id,
      workflow_id: 'steering-author',
      problem: PROBLEM,
      entity_mode: 'shared',
      collection_scope: null,
      clis: ['claude'],
      status: 'awaiting_human',
      human_confirm: 'none',
      unit_ix: 2,
      attempt: 1,
      workdir: null,
      repo_ref: null,
      extra_write_roots: [steeringInboxDir(id)],
      archived_at: null,
      archive_note: null,
    },
    units: [
      { id: `${id}:analyze`, ord: 1, session_id: id, status: 'done' },
      { id: `${id}:propose`, ord: 2, session_id: id, status: 'distributed' },
    ],
  } as unknown as SessionView;
}

/** A legacy human-gated run of another workflow — the regression control. */
function featureRun(id: string): SessionView {
  const v = steeringRun(id);
  v.session.workflow_id = 'feature';
  v.units = [
    { id: `${id}:clarify`, ord: 1, session_id: id, status: 'distributed' },
  ] as unknown as SessionView['units'];
  return v;
}

async function send(method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function auditEntries(runId: string, action: string): Promise<Record<string, unknown>[]> {
  const { body } = await send('GET', `/audit?runId=${runId}&action=${action}`);
  return body['entries'] as Record<string, unknown>[];
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'steering-gate-landing-'));
  priorInboxDir = process.env['WICKED_STEERING_INBOX_DIR'];
  process.env['WICKED_STEERING_INBOX_DIR'] = join(dir, 'inbox');

  adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
  adapter.sessionsDetail = async () => views;
  adapter.sessions = async () => views.map((v) => v.session.id);
  adapter.steeringSupported = () => true;
  adapter.confirmGate = async (runId: string, approve: boolean, amend?: string) => {
    confirmCalls.push({ runId, approve, ...(amend !== undefined ? { amend } : {}) });
    onConfirm?.();
    const run = views.find((v) => v.session.id === runId);
    if (run) run.session.status = approve ? 'completed' : 'cancelled';
    return approve ? 'completed' : 'cancelled';
  };
  // The store as the adapter keeps it: the latest write per id, and a write with an expected revision refused when
  // the rule changed (core/adapter.ts upsertConformanceRule, crew#1846).
  const latest = (): ConformanceRule[] => [...new Map(upserted.map((r) => [r.id, r])).values()];
  adapter.upsertConformanceRule = async (rule: ConformanceRule, expectedRevision?: string) => {
    if (failIds.has(rule.id)) throw new Error('store refused');
    if (expectedRevision !== undefined) {
      const current = latest().find((r) => r.id === rule.id);
      const revision = current === undefined ? null : ruleRevision(current);
      if (revision !== expectedRevision) throw new RuleChangedError(revision);
    }
    upserted.push(rule);
  };
  adapter.listConformanceRules = async () => {
    if (listFails) throw new Error('store busy');
    return latest();
  };
  adapter.workOutput = async (unitId: string) => {
    transcriptReads.push(unitId);
    return transcript;
  };
  // Durable interaction rows: none — gate reads fall through to the event log in these tests.
  adapter.interactionRequests = async () => [];
  adapter.runEvents = async () => [];

  app = await createServer(withRunViews(adapter), { auditPath: join(dir, 'audit.log') });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

beforeEach(() => {
  views = [];
  upserted = [];
  confirmCalls = [];
  transcript = null;
  transcriptReads = [];
  onConfirm = null;
  listFails = false;
  failIds = new Set();
});

afterAll(async () => {
  await app.close();
  adapter.close();
  if (priorInboxDir === undefined) delete process.env['WICKED_STEERING_INBOX_DIR'];
  else process.env['WICKED_STEERING_INBOX_DIR'] = priorInboxDir;
  removeScratch(dir);
});

/** Land the proposal file the propose phase writes (the machine-readable primary source). */
function writeProposalFile(runId: string, content: string = JSON.stringify(PROPOSAL)): void {
  mkdirSync(steeringInboxDir(runId), { recursive: true });
  writeFileSync(steeringProposalPath(runId), content, 'utf8');
}

describe('POST /runs/:id/gate on a steering-author propose gate (crew#388)', () => {
  it('APPROVE lands the proposal: store write + landing field + per-rule audit — and the store GET proves it', async () => {
    const RUN = 'land-approve-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN);

    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(status).toBe(200);
    expect(body['status']).toBe('completed');
    expect(body['landing']).toMatchObject({
      outcome: 'landed',
      ruleIds: ['POL-0001'],
      source: 'deliverable',
    });

    // The store write happened, chat provenance forced — the doctrine's exact promise.
    expect(upserted).toHaveLength(1);
    expect(upserted[0]!.id).toBe('POL-0001');
    expect(upserted[0]!.provenance.source).toBe('chat');

    // The store GET proves it (what the studio's Steering page reloads).
    const rules = await send('GET', '/governance/rules');
    expect(rules.status).toBe(200);
    const listed = rules.body['rules'] as ConformanceRule[];
    expect(listed.some((r) => r.id === 'POL-0001' && r.provenance.source === 'chat')).toBe(true);

    // AUDITABLE: governance.rule.upserted with the chat provenance + the run id.
    const entries = await auditEntries(RUN, 'governance.rule.upserted');
    expect(entries).toHaveLength(1);
    expect(entries[0]!['detail']).toMatchObject({
      id: 'POL-0001',
      source: 'chat',
      via: 'steering-author',
    });
  });

  it('IDEMPOTENT: a replayed approve finds the marker and re-lands nothing', async () => {
    const RUN = 'land-replay-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN);

    const first = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect((first.body['landing'] as Record<string, unknown>)['outcome']).toBe('landed');
    expect(upserted).toHaveLength(1);

    // Simulate the replay window (daemon restarted mid-request / double-driven gate): the run
    // reads as awaiting_human again, the approve is re-posted.
    views = [steeringRun(RUN)];
    const second = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(second.status).toBe(200);
    expect(second.body['landing']).toMatchObject({
      outcome: 'landed',
      ruleIds: ['POL-0001'],
      alreadyLanded: true,
    });
    // Landed ONCE: the store took exactly one write, and the audit shows exactly one upsert.
    expect(upserted).toHaveLength(1);
    expect(await auditEntries(RUN, 'governance.rule.upserted')).toHaveLength(1);
  });

  // core#649 M8: `steering-author` is a preset, so the run is PA-scoped and floor-filled.
  it('a gate approved BEFORE propose ran (the plan-approval pause) lands nothing and reports no landing', async () => {
    const RUN = 'land-preset-plan-gate-1';
    const run = steeringRun(RUN);
    // The engine marks every unit `distributed` at seat assignment, before any runs: the cursor
    // (`unit_ix`: the next unit to execute) is what says propose has not run.
    run.session.unit_ix = 1;
    run.units = [
      { id: `${RUN}:pa-scope`, ord: 1, session_id: RUN, status: 'done' },
      { id: `${RUN}:analyze`, ord: 2, session_id: RUN, status: 'distributed' },
      { id: `${RUN}:propose`, ord: 3, session_id: RUN, status: 'distributed' },
    ] as unknown as SessionView['units'];
    views = [run];
    writeProposalFile(RUN);

    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(status).toBe(200);
    expect(body['landing']).toBeUndefined();
    expect(upserted).toHaveLength(0);
    expect(await auditEntries(RUN, 'governance.steering.landing_failed')).toHaveLength(0);
  });

  it('a REVISED proposal approved after a send-back lands; the same proposal re-approved does not', async () => {
    const RUN = 'land-revised-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN);
    const first = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect((first.body['landing'] as Record<string, unknown>)['outcome']).toBe('landed');
    expect(upserted).toHaveLength(1);

    // A floor phase after propose sent the run back; propose wrote a revised proposal and paused.
    const revised = [{ ...PROPOSAL[0]!, statement: 'never deploy on friday or saturday' }];
    writeProposalFile(RUN, JSON.stringify(revised));
    views = [steeringRun(RUN)];
    const second = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(second.body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['POL-0001'] });
    expect((second.body['landing'] as Record<string, unknown>)['alreadyLanded']).toBeUndefined();
    expect(upserted).toHaveLength(2);
    expect(upserted[1]!.statement).toBe('never deploy on friday or saturday');

    views = [steeringRun(RUN)];
    const third = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(third.body['landing']).toMatchObject({ alreadyLanded: true });
    expect(upserted).toHaveLength(2);
  });

  it('the same rules in a different key order are the same proposal: no second landing', async () => {
    const RUN = 'land-keyorder-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN);
    await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(upserted).toHaveLength(1);
    const reordered = PROPOSAL.map((r) => Object.fromEntries(Object.entries(r).reverse()));
    writeProposalFile(RUN, JSON.stringify(reordered));
    views = [steeringRun(RUN)];
    const again = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(again.body['landing']).toMatchObject({ alreadyLanded: true });
    expect(upserted).toHaveLength(1);
  });

  it('a marker from before M8 (no digest) does not stop a revised proposal from landing', async () => {
    const RUN = 'land-legacy-marker-1';
    views = [steeringRun(RUN)];
    mkdirSync(dirname(steeringLandedRecordPath()), { recursive: true });
    writeFileSync(
      steeringLandedRecordPath(),
      JSON.stringify({ [RUN]: { ruleIds: ['POL-0001'], source: 'deliverable', at: '2026-10-01T00:00:00Z' } }),
      'utf8',
    );
    writeProposalFile(RUN, JSON.stringify([{ ...PROPOSAL[0]!, statement: 'revised after the upgrade' }]));
    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['POL-0001'] });
    expect(upserted.map((r) => r.statement)).toEqual(['revised after the upgrade']);
  });

  it('a re-post against a run that already moved on stays a 409 (the standing guard)', async () => {
    const RUN = 'land-409-1';
    const run = steeringRun(RUN);
    run.session.status = 'completed';
    views = [run];
    const { status } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(status).toBe(409);
    expect(upserted).toHaveLength(0);
  });

  it('FAIL-LOUD: an unparseable proposal approves the RUN but answers an explicit landing failure', async () => {
    const RUN = 'land-loud-1';
    views = [steeringRun(RUN)];
    // No proposal file; the stored transcript is prose with no JSON array anywhere.
    transcript = 'I analyzed the handbook and propose codifying the deploy freeze, details above.';

    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    // The approve itself SUCCEEDS for the run — the gate decision already happened.
    expect(status).toBe(200);
    expect(body['status']).toBe('completed');
    // ...but the landing is loudly failed, with an operator-readable reason. Never a no-op.
    const landing = body['landing'] as Record<string, unknown>;
    expect(landing['outcome']).toBe('failed');
    expect(landing['ruleIds']).toEqual([]);
    expect(String(landing['error'])).toMatch(/could not be parsed/);
    expect(upserted).toHaveLength(0);
    // The transcript WAS consulted (the fallback ran) — read for the propose unit.
    expect(transcriptReads).toContain(`${RUN}:propose`);
    // And the audit trail carries the failure.
    const entries = await auditEntries(RUN, 'governance.steering.landing_failed');
    expect(entries).toHaveLength(1);
    expect(String((entries[0]!['detail'] as Record<string, unknown>)['error'])).toMatch(
      /could not be parsed/,
    );
  });

  it('falls back to the stored transcript when the proposal file is missing', async () => {
    const RUN = 'land-transcript-1';
    views = [steeringRun(RUN)];
    transcript = `Proposal:\n\`\`\`json\n${JSON.stringify(PROPOSAL)}\n\`\`\`\n`;

    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(body['landing']).toMatchObject({
      outcome: 'landed',
      ruleIds: ['POL-0001'],
      source: 'transcript',
    });
    expect(upserted).toHaveLength(1);
  });

  it('REJECT lands nothing — the proposal stays an artifact', async () => {
    const RUN = 'land-reject-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN);

    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: false });
    expect(status).toBe(200);
    expect(body['status']).toBe('cancelled');
    expect('landing' in body).toBe(false);
    expect(upserted).toHaveLength(0);
  });

  it('AMEND-approve lands the proposal UNCHANGED — the amend steers the run, not the rule', async () => {
    const RUN = 'land-amend-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN);

    const { body } = await send('POST', `/runs/${RUN}/gate`, {
      approve: true,
      amend: 'also mention the change-freeze calendar next time',
    });
    expect((body['landing'] as Record<string, unknown>)['outcome']).toBe('landed');
    // The amend reached the ENGINE (it steers the run's continuation)...
    expect(confirmCalls).toEqual([
      { runId: RUN, approve: true, amend: 'also mention the change-freeze calendar next time' },
    ]);
    // ...and the landed rule is byte-for-byte the proposal, not the note.
    expect(upserted).toHaveLength(1);
    expect(upserted[0]!.statement).toBe('never deploy on friday');
  });

  it('a missing steering_type lands with the type the run was authored for (problem preamble)', async () => {
    const RUN = 'land-type-1';
    views = [steeringRun(RUN)];
    const untyped = [{ ...PROPOSAL[0], steering_type: undefined }];
    writeProposalFile(RUN, JSON.stringify(untyped));

    await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(upserted).toHaveLength(1);
    expect((upserted[0] as unknown as Record<string, unknown>)['steering_type']).toBe('operations');
  });

  it('legacy non-steering-author gates are untouched: no landing field, no store write', async () => {
    const RUN = 'land-legacy-1';
    views = [featureRun(RUN)];
    writeProposalFile(RUN); // even a stray file must not tempt the legacy path

    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(status).toBe(200);
    expect(body).toEqual({ status: 'completed', assurance: null }); // wicked-core#850: the gated unit's receipt (none here)
    expect(upserted).toHaveLength(0);
  });
});

describe('POST /runs/:id/resume on a gated steering-author run (no side door)', () => {
  it('a gated resume IS an approve — it lands the proposal exactly like the gate route', async () => {
    const RUN = 'land-resume-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN);

    const { status, body } = await send('POST', `/runs/${RUN}/resume`);
    expect(status).toBe(200);
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['POL-0001'] });
    expect(upserted).toHaveLength(1);
    expect(upserted[0]!.provenance.source).toBe('chat');
  });
});

// program DES-LEARN §3.1: Learn reads the drafted rules before the person decides, and the approve names
// the ones kept. Only those land; the rest are declined (audited), and a stale pick never lands.
describe('steering-author draft read + keepRules (DES-LEARN §3.1)', () => {
  const TWO = [
    PROPOSAL[0]!,
    { ...PROPOSAL[0]!, id: 'POL-0002', statement: 'every pull request links an issue', steering_type: 'development' },
  ];

  it('GET /governance/steering/author/:runId/draft answers the normalized draft, ready at the gate', async () => {
    const RUN = 'draft-read-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const { status, body } = await send('GET', `/governance/steering/author/${RUN}/draft`);
    expect(status).toBe(200);
    expect(body['ready']).toBe(true);
    expect(body['source']).toBe('deliverable');
    const rules = body['rules'] as ConformanceRule[];
    expect(rules.map((r) => r.id)).toEqual(['POL-0001', 'POL-0002']);
    // The same normalization the landing applies: chat provenance forced.
    expect(rules.every((r) => r.provenance.source === 'chat')).toBe(true);
    expect(upserted).toHaveLength(0);
    expect(confirmCalls).toHaveLength(0);
  });

  it('the draft of a run before propose ran is not ready; another workflow is a 404', async () => {
    const RUN = 'draft-early-1';
    const run = steeringRun(RUN);
    run.session.unit_ix = 1;
    views = [run, featureRun('draft-feature-1')];
    const early = await send('GET', `/governance/steering/author/${RUN}/draft`);
    expect(early.status).toBe(200);
    expect(early.body).toMatchObject({ ready: false, rules: [] });
    const other = await send('GET', '/governance/steering/author/draft-feature-1/draft');
    expect(other.status).toBe(404);
    expect(other.body['code']).toBe('not_steering_author');
  });

  it('APPROVE with keepRules lands only the kept rules and audits the declined ones', async () => {
    const RUN = 'keep-subset-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0002'] });
    expect(status).toBe(200);
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['POL-0002'], declinedIds: ['POL-0001'] });
    expect(upserted.map((r) => r.id)).toEqual(['POL-0002']);
    const declined = await auditEntries(RUN, 'governance.steering.declined');
    expect(declined).toHaveLength(1);
    expect(declined[0]!['detail']).toMatchObject({ ruleIds: ['POL-0001'] });
  });

  it('keepRules: [] approves the gate and lands nothing', async () => {
    const RUN = 'keep-none-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: [] });
    expect(status).toBe(200);
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: [], declinedIds: ['POL-0001', 'POL-0002'] });
    expect(upserted).toHaveLength(0);
  });

  it('a kept id the draft no longer has is a 409 draft_changed: the gate stays open, nothing lands', async () => {
    const RUN = 'keep-stale-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0009'] });
    expect(status).toBe(409);
    expect(body['code']).toBe('draft_changed');
    expect(confirmCalls).toHaveLength(0);
    expect(upserted).toHaveLength(0);
  });

  it('keepRules on another workflow\'s gate is a 409 no_draft; with a reject it is a 400', async () => {
    const RUN = 'keep-feature-1';
    views = [featureRun(RUN)];
    const wrongGate = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['X'] });
    expect(wrongGate.status).toBe(409);
    expect(wrongGate.body['code']).toBe('no_draft');
    const withReject = await send('POST', `/runs/${RUN}/gate`, { approve: false, action: 'reject', keepRules: ['X'] });
    expect(withReject.status).toBe(400);
    expect(confirmCalls).toHaveLength(0);
  });

  it('keepRules at a later gate of a steering-author run (a floor phase after propose) is a 409 no_draft', async () => {
    const RUN = 'keep-later-gate-1';
    const run = steeringRun(RUN);
    run.units = [...run.units, { id: `${RUN}:review`, ord: 3, session_id: RUN, status: 'done' }] as unknown as SessionView['units'];
    run.session.unit_ix = 3;
    views = [run];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const draft = await send('GET', `/governance/steering/author/${RUN}/draft`);
    expect(draft.body['ready']).toBe(false);
    const res = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0001'] });
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('no_draft');
    expect(confirmCalls).toHaveLength(0);
  });

  it('lands the proposal it validated: a source that changes during the confirm is not re-read', async () => {
    const RUN = 'keep-snapshot-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    onConfirm = () => writeProposalFile(RUN, JSON.stringify([{ ...TWO[1]!, statement: 'REPLACED after validation' }]));
    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0002'] });
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['POL-0002'] });
    expect(upserted.map((r) => r.statement)).toEqual(['every pull request links an issue']);
  });

  it('a different pick of the same proposal after a send-back lands; the same pick replayed does not', async () => {
    const RUN = 'keep-repick-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0001'] });
    expect(upserted.map((r) => r.id)).toEqual(['POL-0001']);
    views = [steeringRun(RUN)];
    const replay = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0001'] });
    expect(replay.body['landing']).toMatchObject({ alreadyLanded: true, ruleIds: ['POL-0001'] });
    expect(upserted).toHaveLength(1);
    views = [steeringRun(RUN)];
    const repick = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0002'] });
    expect(repick.body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['POL-0002'], declinedIds: ['POL-0001'] });
    expect(repick.body['landing']).not.toHaveProperty('alreadyLanded');
    expect(upserted.map((r) => r.id)).toEqual(['POL-0001', 'POL-0002']);
  });
});

// crew#1982: Learn lands kept rules from the DRAFT read, not from a gate read. The draft read names the opening of the
// gate whose drafts it returns (the record's `gate_seq`, core#1808), so an answer made on it is refused (409
// gate_changed) once that opening has closed and the gate re-opened, at the same ord too.
describe('the draft read names the gate opening it was read at (crew#1982)', () => {
  /** The engine's durable gate row as wicked-core writes it (`src/interaction.rs` `InteractionRequest`: serde
   *  snake_case, `gate_seq` the opening), the shape tests/gate-seq.test.ts pins; here at the propose unit's ord. */
  const gateRow = (gateSeq: number | null) => ({ kind: 'gate', ord: 2, gate_kind: 'phase', prompt: 'Review the drafted rules', created_at: 1, ...(gateSeq !== null ? { gate_seq: gateSeq } : {}) });
  const TWO = [
    PROPOSAL[0]!,
    { ...PROPOSAL[0]!, id: 'POL-0002', statement: 'every pull request links an issue', steering_type: 'development' },
  ];
  let seq: number | null = 3;
  let saved: typeof adapter.interactionRequests;
  beforeEach(() => {
    seq = 3;
    saved = adapter.interactionRequests;
    adapter.interactionRequests = async () => [gateRow(seq)] as unknown as Awaited<ReturnType<typeof adapter.interactionRequests>>;
  });
  afterEach(() => { adapter.interactionRequests = saved; });

  it('a ready draft carries the ord and the opening of the gate the record shows open', async () => {
    const RUN = 'draft-opening-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const { status, body } = await send('GET', `/governance/steering/author/${RUN}/draft`);
    expect(status).toBe(200);
    expect(body['ready']).toBe(true);
    expect(body).toMatchObject({ gateOrd: 2, gateSeq: 3 });
  });

  it('kept rules answered on that read are refused once the gate closed and re-opened at the same ord: nothing lands', async () => {
    const RUN = 'draft-opening-2';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const read = await send('GET', `/governance/steering/author/${RUN}/draft`);
    // The gate closes and opens again at the same ord before the person decides.
    seq = 4;
    const res = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0001'], ord: read.body['gateOrd'], gateSeq: read.body['gateSeq'] });
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('gate_changed');
    expect(confirmCalls).toHaveLength(0);
    expect(upserted).toHaveLength(0);
    // Read again: the new opening is named, and an answer on it lands.
    const again = await send('GET', `/governance/steering/author/${RUN}/draft`);
    expect(again.body).toMatchObject({ ready: true, gateOrd: 2, gateSeq: 4 });
    const ok = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0001'], ord: again.body['gateOrd'], gateSeq: again.body['gateSeq'] });
    expect(ok.status).toBe(200);
    expect(upserted.map((r) => r.id)).toEqual(['POL-0001']);
  });

  it('an engine that does not number openings: the ord is named, no opening is invented', async () => {
    seq = null;
    const RUN = 'draft-opening-3';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const { body } = await send('GET', `/governance/steering/author/${RUN}/draft`);
    expect(body).toMatchObject({ ready: true, gateOrd: 2 });
    expect(body).not.toHaveProperty('gateSeq');
  });

  it('an engine that keeps no gate rows names no gate, so kept rules answered on the read still land', async () => {
    adapter.interactionRequests = async () => [];
    const RUN = 'draft-opening-5';
    // The open gate is known only from the event log (no durable row): the record cannot confirm an ord named to it.
    const events = adapter.runEvents;
    adapter.runEvents = async () => [{ type: 'awaitingHuman', session: RUN, ord: 2, gateSeq: 3, gateKind: 'phase', prompt: 'Review the drafted rules' }] as unknown as Awaited<ReturnType<typeof adapter.runEvents>>;
    onConfirm = () => { adapter.runEvents = events; };
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const read = await send('GET', `/governance/steering/author/${RUN}/draft`);
    expect(read.body['ready']).toBe(true);
    expect(read.body).not.toHaveProperty('gateOrd');
    expect(read.body).not.toHaveProperty('gateSeq');
    const res = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['POL-0001'], ...(read.body['gateOrd'] !== undefined ? { ord: read.body['gateOrd'] } : {}) });
    expect(res.status).toBe(200);
    expect(upserted.map((r) => r.id)).toEqual(['POL-0001']);
  });

  it('a draft that is not ready names no gate', async () => {
    const RUN = 'draft-opening-4';
    const run = steeringRun(RUN);
    run.session.status = 'executing';
    views = [run];
    writeProposalFile(RUN, JSON.stringify(TWO));
    const { body } = await send('GET', `/governance/steering/author/${RUN}/draft`);
    expect(body['ready']).toBe(false);
    expect(body).not.toHaveProperty('gateOrd');
    expect(body).not.toHaveProperty('gateSeq');
  });
});

// crew#1846: the landing's write is an upsert by rule id, and the worker numbers from PAT-001 like every
// other author. A drafted id already in force must never replace the rule that holds it.
describe('a drafted id already in force (crew#1846)', () => {
  /** The rule in force, written through the product's own CRUD route (POST /governance/rules). */
  async function ruleInForce(): Promise<void> {
    const res = await send('POST', '/governance/rules', {
      id: 'PAT-001',
      rule_type: 'pattern',
      statement: 'every handler validates its input with zod',
      severity: 'error',
      confidence: 1,
      targets: {},
      provenance: { source: 'ui', source_kinds: [] },
      steering_type: 'development',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  const DRAFT = [{ ...PROPOSAL[0]!, id: 'PAT-001', rule_type: 'pattern', statement: 'never deploy on friday' }];

  it('lands under the next free id and says so; the rule in force is untouched', async () => {
    await ruleInForce();
    const RUN = 'collide-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(DRAFT));
    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(status).toBe(200);
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['PAT-002'], reminted: [{ from: 'PAT-001', to: 'PAT-002' }] });
    expect(body['landing']).not.toHaveProperty('replacedIds');
    // The store took one write for PAT-001 (the CRUD's) and the landing wrote PAT-002.
    expect(upserted.filter((r) => r.id === 'PAT-001').map((r) => r.statement)).toEqual(['every handler validates its input with zod']);
    expect(upserted.find((r) => r.id === 'PAT-002')?.statement).toBe('never deploy on friday');
    const audited = await auditEntries(RUN, 'governance.rule.upserted');
    expect(audited).toHaveLength(1);
    expect(audited[0]!['detail']).toMatchObject({ id: 'PAT-002', draftedId: 'PAT-001' });
    expect(audited[0]!['detail']).not.toHaveProperty('replaced');
    // A replay reports what the landing did, and writes nothing.
    views = [steeringRun(RUN)];
    const replay = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(replay.body['landing']).toMatchObject({ alreadyLanded: true, ruleIds: ['PAT-002'], reminted: [{ from: 'PAT-001', to: 'PAT-002' }] });
    expect(upserted).toHaveLength(2);
  });

  it('two drafted rules with one taken id never land on each other', async () => {
    await ruleInForce();
    const RUN = 'collide-2';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify([...DRAFT, { ...DRAFT[0]!, id: 'PAT-002', statement: 'every PR links an issue' }]));
    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['PAT-003', 'PAT-002'], reminted: [{ from: 'PAT-001', to: 'PAT-003' }] });
    expect(new Set(upserted.map((r) => r.id))).toEqual(new Set(['PAT-001', 'PAT-002', 'PAT-003']));
  });

  it("a send-back re-approve updates the rule this run landed and names it replaced; it never mints a copy", async () => {
    await ruleInForce();
    const RUN = 'collide-revised-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(DRAFT));
    await send('POST', `/runs/${RUN}/gate`, { approve: true });
    writeProposalFile(RUN, JSON.stringify([{ ...DRAFT[0]!, statement: 'never deploy on friday or saturday' }]));
    views = [steeringRun(RUN)];
    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['PAT-002'], replacedIds: ['PAT-002'] });
    expect(body['landing']).not.toHaveProperty('reminted');
    expect(upserted.filter((r) => r.id === 'PAT-001')).toHaveLength(1);
    expect(upserted.filter((r) => r.id === 'PAT-002').map((r) => r.statement)).toEqual(['never deploy on friday', 'never deploy on friday or saturday']);
    expect(upserted.some((r) => r.id === 'PAT-003')).toBe(false);
    const audited = await auditEntries(RUN, 'governance.rule.upserted');
    expect(audited).toHaveLength(2);
    const details = audited.map((e) => e['detail'] as Record<string, unknown>);
    expect(details.filter((d) => d['replaced'] === true)).toEqual([expect.objectContaining({ id: 'PAT-002', draftedId: 'PAT-001' })]);
  });

  it('a marker the run could write (its steering inbox) never makes another rule its own', async () => {
    await ruleInForce();
    const RUN = 'collide-forged-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify([{ ...DRAFT[0]!, id: 'PAT-NEW' }]));
    // The inbox is the run's write root: a worker writes a marker claiming PAT-001 as this run's.
    writeFileSync(join(steeringInboxDir(RUN), 'landed.json'), JSON.stringify({ ruleIds: ['PAT-001'], source: 'deliverable', at: 'x', landedAs: { 'PAT-NEW': 'PAT-001' }, revisions: {} }));
    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['PAT-NEW'] });
    expect(upserted.filter((r) => r.id === 'PAT-001').map((r) => r.statement)).toEqual(['every handler validates its input with zod']);
    expect(steeringLandedRecordPath().startsWith(dirname(steeringInboxDir(RUN)))).toBe(false);
  });

  it("this run's rule edited by someone since it landed is left as they made it; the revision lands as a new rule", async () => {
    await ruleInForce();
    const RUN = 'collide-edited-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(DRAFT));
    await send('POST', `/runs/${RUN}/gate`, { approve: true });
    const edited = await send('POST', '/governance/rules', { ...upserted.find((r) => r.id === 'PAT-002')!, statement: 'edited by a person' });
    expect(edited.status).toBe(200);
    writeProposalFile(RUN, JSON.stringify([{ ...DRAFT[0]!, statement: 'never deploy on friday or saturday' }]));
    views = [steeringRun(RUN)];
    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['PAT-003'], reminted: [{ from: 'PAT-001', to: 'PAT-003' }] });
    expect(body['landing']).not.toHaveProperty('replacedIds');
    expect(upserted.filter((r) => r.id === 'PAT-002').at(-1)!.statement).toBe('edited by a person');
  });

  it('a revised draft that names the id its rule landed under updates that rule', async () => {
    await ruleInForce();
    const RUN = 'collide-landed-id-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(DRAFT));
    await send('POST', `/runs/${RUN}/gate`, { approve: true });
    writeProposalFile(RUN, JSON.stringify([{ ...DRAFT[0]!, id: 'PAT-002', statement: 'revised under its landed id' }]));
    views = [steeringRun(RUN)];
    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['PAT-002'], replacedIds: ['PAT-002'] });
    expect(upserted.some((r) => r.id === 'PAT-003')).toBe(false);
  });

  it('after a partial landing the rules that landed stay this run\'s own', async () => {
    await ruleInForce();
    const RUN = 'collide-partial-1';
    views = [steeringRun(RUN)];
    const two = [DRAFT[0]!, { ...DRAFT[0]!, id: 'POL-0009', rule_type: 'policy', statement: 'every PR links an issue' }];
    writeProposalFile(RUN, JSON.stringify(two));
    failIds = new Set(['POL-0009']);
    const first = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(first.body['landing']).toMatchObject({ outcome: 'failed', ruleIds: ['PAT-002'], reminted: [{ from: 'PAT-001', to: 'PAT-002' }] });
    failIds = new Set();
    writeProposalFile(RUN, JSON.stringify(two.map((r) => ({ ...r, statement: `${r.statement} (revised)` }))));
    views = [steeringRun(RUN)];
    const second = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(second.body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['PAT-002', 'POL-0009'], replacedIds: ['PAT-002'] });
    expect(upserted.some((r) => r.id === 'PAT-003')).toBe(false);
  });

  it('a kept rule is never re-minted onto the id of a rule the person declined', async () => {
    await ruleInForce();
    const RUN = 'collide-keep-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify([DRAFT[0]!, { ...DRAFT[0]!, id: 'PAT-002', statement: 'declined one' }]));
    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true, keepRules: ['PAT-001'] });
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['PAT-003'], declinedIds: ['PAT-002'], reminted: [{ from: 'PAT-001', to: 'PAT-003' }] });
  });

  it('two runs approved at once never pick the same free id', async () => {
    await ruleInForce();
    views = [steeringRun('collide-a'), steeringRun('collide-b')];
    writeProposalFile('collide-a', JSON.stringify(DRAFT));
    writeProposalFile('collide-b', JSON.stringify([{ ...DRAFT[0]!, statement: 'the other run' }]));
    const [a, b] = await Promise.all([
      send('POST', '/runs/collide-a/gate', { approve: true }),
      send('POST', '/runs/collide-b/gate', { approve: true }),
    ]);
    const ids = [a, b].map((r) => (r.body['landing'] as { ruleIds: string[] }).ruleIds[0]);
    expect(new Set(ids)).toEqual(new Set(['PAT-002', 'PAT-003']));
  });

  it('an id named like an Object.prototype key lands as itself', async () => {
    const RUN = 'proto-id-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify([{ ...DRAFT[0]!, id: 'constructor' }]));
    const { body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['constructor'] });
  });

  it('a store it cannot read lands nothing, loudly', async () => {
    const RUN = 'collide-unreadable-1';
    views = [steeringRun(RUN)];
    writeProposalFile(RUN, JSON.stringify(DRAFT));
    listFails = true;
    const { status, body } = await send('POST', `/runs/${RUN}/gate`, { approve: true });
    expect(status).toBe(200);
    expect(body['landing']).toMatchObject({ outcome: 'failed', ruleIds: [] });
    expect(String((body['landing'] as Record<string, unknown>)['error'])).toMatch(/could not be read, so nothing was landed/u);
    expect(upserted).toHaveLength(0);
    expect(await auditEntries(RUN, 'governance.steering.landing_failed')).toHaveLength(1);
  });
});

// Landing a drafted rule is approving it, so with sign-in required it is a person's act on both routes that confirm
// the gate; an automated account must not change the rules it is judged by.
describe('with sign-in required only a person approves the drafted rules', () => {
  const actors: Record<string, Actor> = {
    bot: { id: 'bot', kind: 'agent', trust: 'operator' },
    root: { id: 'root', kind: 'system', trust: 'admin' },
    maria: { id: 'maria', kind: 'human', trust: 'operator' },
  };
  const auth = { mode: 'required' as const, verifiers: [{ name: 'test', verify: async (t: string) => actors[t] ?? null }] };
  let guarded: Awaited<ReturnType<typeof createServer>>;
  /** The open gate row of the parked run. The engine names the kind on every row it writes (the last test here drives it). */
  let openGate: { ord: number; gate_kind?: string };
  const noRows = async () => [];
  beforeAll(async () => {
    adapter.interactionRequests = async (runId) => [{
      id: 'ir_1', session_id: runId, kind: 'gate', status: 'open', reviewing_ord: null, prompt: 'go on?', answer: null, created_at: 1, resolved_at: null, gate_seq: 1, ...openGate,
    }] as never;
    guarded = await createServer(withRunViews(adapter), { auditPath: join(dir, 'audit-guarded.log'), auth });
    await guarded.ready();
  });
  afterAll(async () => {
    adapter.interactionRequests = noRows;
    await guarded.close();
  });
  /** Park a steering-author run as the engine does: at its plan (before anything is drafted), or at its propose gate. */
  const park = (id: string, at: 'plan' | 'propose'): SessionView => {
    const run = steeringRun(id);
    const step = (name: string, ord: number, gate: unknown) =>
      ({ id: `${id}:${name}`, ord, session_id: id, status: ord <= run.session.unit_ix ? 'done' : 'distributed', gate });
    run.session.unit_ix = at === 'plan' ? 1 : 3;
    run.units = [
      step('pa-scope', 1, 'auto'), step('analyze', 2, 'auto'), step('propose', 3, { human_confirm: { unconditional: true } }), step('critique', 4, 'auto'),
    ] as unknown as SessionView['units'];
    openGate = at === 'plan' ? { ord: 2, gate_kind: 'plan_approval' } : { ord: 4, gate_kind: 'def' };
    views = [run];
    return run;
  };
  const as = async (who: string, path: string, payload: object, server = guarded) => {
    const r = await server.inject({ method: 'POST', url: `/api/v1${path}`, headers: { authorization: `Bearer ${who}` }, payload });
    return { status: r.statusCode, body: r.json() as Record<string, unknown> };
  };

  it.each([
    ['gate', { approve: true }],
    ['gate', { approve: true, keepRules: ['POL-0001'] }],
    ['gate', { approve: true, amend: 'go on' }],
    ['resume', {}],
  ])('POST /runs/:id/%s %j: an agent or a system actor is refused, the gate stays open and no rule lands', async (route, answer) => {
    for (const who of ['bot', 'root']) {
      const RUN = `guarded-${who}-${route}`;
      park(RUN, 'propose');
      writeProposalFile(RUN);
      const r = await as(who, `/runs/${RUN}/${route}`, answer);
      expect(r.status, JSON.stringify(r.body)).toBe(403);
      expect(r.body['code']).toBe('proposal_approve_human_only');
      expect(confirmCalls).toEqual([]);
      expect(upserted).toEqual([]);
    }
  });

  it.each([['gate', { approve: true }], ['resume', {}]])('POST /runs/:id/%s: a human operator still lands them', async (route, answer) => {
    const RUN = `guarded-maria-${route}`;
    park(RUN, 'propose');
    writeProposalFile(RUN);
    const r = await as('maria', `/runs/${RUN}/${route}`, answer);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body['landing']).toMatchObject({ outcome: 'landed', ruleIds: ['POL-0001'] });
  });

  it('an agent may still decline or send back a draft, approve the plan before propose ran, and answer other runs', async () => {
    park('guarded-reject', 'propose');
    expect((await as('bot', '/runs/guarded-reject/gate', { approve: false })).status).toBe(200);
    park('guarded-back', 'propose');
    expect((await as('bot', '/runs/guarded-back/gate', { approve: false, action: 'request_changes', amend: 'shorter' })).status).toBe(200);
    park('guarded-plan', 'plan');
    expect((await as('bot', '/runs/guarded-plan/gate', { approve: true })).status).toBe(200);
    views = [featureRun('guarded-feature')];
    openGate = { ord: 1, gate_kind: 'run_level' };
    expect((await as('bot', '/runs/guarded-feature/gate', { approve: true })).status).toBe(200);
    expect(upserted).toEqual([]);
  });

  it.each([['gate', { approve: true }], ['resume', {}]])('POST /runs/:id/%s: an install consent, or a gate that may be one, in a run of this name stays a person\'s', async (route, answer) => {
    // A project preset may shadow `steering-author` with other steps, so the run's name does not rule an install out.
    const install = park(`guarded-install-${route}`, 'plan');
    openGate = { ord: 2, gate_kind: 'consent' };
    expect(await as('bot', `/runs/${install.session.id}/${route}`, answer)).toMatchObject({ status: 403, body: { code: 'host_program_human_only' } });

    const unread = park(`guarded-unread-${route}`, 'plan');
    openGate = { ord: 2 };
    unread.units.forEach((u) => delete (u as { gate?: unknown }).gate);
    expect(await as('bot', `/runs/${unread.session.id}/${route}`, answer)).toMatchObject({ status: 403, body: { code: 'host_program_human_only' } });
    expect(confirmCalls).toEqual([]);
  });

  it('over the real engine: it names the kind of both gates, an agent approves the plan, and only a person approves the draft', async () => {
    baseSkillOff(); // run mechanics, not grounding (tests/setup/base-skill-off.ts)
    const engine = new CoreAdapter({ dbPath: join(dir, 'engine.db'), stub: true });
    const server = await createServer(engine, { auditPath: join(dir, 'audit-engine.log'), auth, projectEvents: { disabled: true } });
    try {
      await server.ready();
      const RUN = 'steering-real';
      await engine.launchRun({
        problem: PROBLEM, sessionId: RUN, workflow: 'steering-author', reducedAssurance: true,
        clisJson: JSON.stringify([{ key: 'a', display_name: 'a', binary: 'a', headless_invocation: 'a {PROMPT}' }]),
      });
      const openGateKind = async () => (await engine.interactionRequests(RUN, 'open'))?.map((r) => r['gate_kind']);
      await expect.poll(openGateKind, { timeout: 20_000 }).toEqual(['plan_approval']);
      expect((await as('bot', `/runs/${RUN}/gate`, { approve: true }, server)).status).toBe(200);
      await expect.poll(openGateKind, { timeout: 20_000 }).toEqual(['def']);
      for (const [route, answer] of [['gate', { approve: true }], ['resume', {}]] as const) {
        expect(await as('bot', `/runs/${RUN}/${route}`, answer, server)).toMatchObject({ status: 403, body: { code: 'proposal_approve_human_only' } });
      }
      expect(await openGateKind()).toEqual(['def']);
      expect((await as('maria', `/runs/${RUN}/gate`, { approve: true }, server)).status).toBe(200);
    } finally {
      await server.close();
      engine.close();
    }
  }, 60_000);
});
