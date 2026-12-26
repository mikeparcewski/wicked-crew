// Run learnings (operator 2026-10-30: "with all the run activity, no memories or learnings are being saved").
// A run proposes what it learned to the approve queue, distilled at its end by ONE seat that did not
// build it (nothing is filed when no such seat can run). Everything is a
// `memory` PROPOSAL attributed to the source run; nothing is written without a person's approval; an
// approved learning rides in the next matching launch's brief and never in its PR text.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import type { SessionView } from 'wicked-crew-api-types';
import { extractLearnings, creatorSeats } from '../src/learnings/extract.js';
import { contextSteerNote } from '../src/working-doc/service.js';
import {
  DISTILL_WORKFLOW,
  FILED_FILE,
  HANDOFF_FILE,
  MAX_END_LEARNINGS,
  OUT_DIR,
  REPORT_FILE,
  RunLearningsService,
  checkedCount,
  defaultLearningsDir,
  loadDistillWorkflow,
  parseDistillReport,
  runLearningsMode,
  type ProposalRow,
  type SubmitArgs,
} from '../src/learnings/service.js';
import { RUN_LEARNINGS_OPEN, appliesTo, isApproved, memoryRows, recallLearnings, stripRunLearnings, withRunLearnings } from '../src/learnings/recall.js';
import { learningSubmitEnv, proposalRows } from '../src/learnings/estate.js';
import { registerRoutes } from '../src/api/routes.js';
import type { RuntimeDeps } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import { AuditLog } from '../src/api/audit.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { LaunchRunInput } from '../src/core/types.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';
import type { LooseEvent } from '../src/insights/run-facts.js';
import { removeScratch } from './setup/scratch.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeScratch(d);
});
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'run-learnings-'));
  dirs.push(d);
  return d;
};
const settle = () => new Promise((r) => setTimeout(r, 20));

/** A power-mode bug run shaped like the rig's acf30461: a flaky test, an override, a QE skip, notes, a steer. */
function runView(over: { id?: string; status?: string; workflow?: string; units?: unknown[] } = {}): SessionView {
  return {
    session: {
      id: over.id ?? 'run-1',
      status: over.status ?? 'completed',
      workflow_id: over.workflow ?? 'bug',
      problem: 'Fix acme-core issue #1166\n\nmore',
      title: 'Fix acme-core issue #1166',
      repo_ref: 'acme-core',
      project_id: 'proj-a',
      team: { primary: { cli: 'claude' } },
    },
    units: over.units ?? [
      {
        ord: 2,
        role: 'creator',
        assigned_cli: 'claude',
        repo_checks: {
          checks: [
            { name: 'test', decision: { outcome: 'pass' }, flaky_ids: ['FAIL tests/bridge-reaper.test.ts > finds a child'] },
            {
              name: 'test-full',
              decision: { outcome: 'base_red_unseparated', reason: 'base red, cannot separate' },
              bound_note: '3600s × 3.00 (1-min load 126.9 / 14 cpus)',
              failure_ids: ['test seat_login::tests::a_due_record_fails'],
              base: { run: { failure_ids: ['test seat_login::tests::a_due_record_fails'] } },
            },
          ],
        },
        operator_rulings: [
          {
            action: 'operator_judgment',
            text: 'floor overridden by operator (local (human)): These failures are not this change\'s. The seat_login tests are load-bound: they time out when the host is loaded.',
          },
        ],
      },
      {
        ord: 4,
        role: 'evaluator',
        assigned_cli: 'pi',
        qe_review: { outcome: 'inconclusive', reason: 'its seat has no wicked-nopush git helper, so the deliver_lift fixtures fail at setup', attempts: [{ seat: 'pi' }] },
      },
    ],
  } as unknown as SessionView;
}

const events: LooseEvent[] = [
  {
    type: 'workerMessageQueued',
    ord: 2,
    message:
      "Operator steering from the job's working document (version 1, by the operator). Its Constraints and steering is standing: follow it.\nIt adds to your brief. It does not answer, skip or change any gate.\n- Constraints and steering: Every refusal line starts with \"WICKED-RETRY none\" and names the rule.\n[working-doc 9397a34b:3d104946]",
  },
  { type: 'workerMessageQueued', ord: 2, message: 'retry the unit' },
  {
    type: 'powerWorkingNotes',
    ord: 2,
    seat: 'claude',
    decisions: [{ text: 'any git failure inside the helper keeps git\'s tree', why: 'git\'s clean result is the safe fallback and the lift must not strand.' }],
  },
  { type: 'gateEvaluated', ord: 3, agentVerdict: 'fail', agentReasoning: 'The change edits CHANGELOG.md by hand where the release tooling owns it.', judgeCli: 'codex' },
  { type: 'gateEvaluated', ord: 3, agentVerdict: 'pass', agentReasoning: 'PASS — fine.' },
];

describe('extractLearnings: what a run\'s record says it learned', () => {
  it('keeps the run evidence as material', () => {
    const c = extractLearnings(runView(), events);
    expect(c.every((x) => x.form === 'material')).toBe(true);
    const material = c.filter((x) => x.form === 'material');
    expect(material.map((m) => m.source).sort()).toEqual(['operator_ruling', 'qe_review', 'repo_checks', 'review', 'steer', 'working_notes']);
    const ruling = material.find((m) => m.source === 'operator_ruling')!;
    expect(ruling.content).toMatch(/^The operator overrode a failed check: These failures are not this change's\./u);
    const steer = material.find((m) => m.source === 'steer')!;
    expect(steer.content).toContain('Every refusal line starts with "WICKED-RETRY none"');
    expect(steer.content).not.toMatch(/working-doc|It adds to your brief/u);
    expect(material.find((m) => m.source === 'working_notes')!.content).toMatch(/^Decision: any git failure .* Because: git's clean result/u);
    expect(material.find((m) => m.source === 'review')!).toMatchObject({ kind: 'pattern', cli: 'codex' });
    expect(material.find((m) => m.source === 'qe_review')!).toMatchObject({ cli: 'pi' });
    // A plain "retry the unit" is not the operator's steer, and a PASS verdict flags nothing.
    expect(c.filter((x) => x.source === 'steer')).toHaveLength(1);
    expect(c.filter((x) => x.source === 'review')).toHaveLength(1);
  });

  it('is stable: the same record yields the same keys (a checkpoint and the end agree)', () => {
    expect(extractLearnings(runView(), events).map((c) => c.key)).toEqual(extractLearnings(runView(), events).map((c) => c.key));
  });

  it('names the builders: the power lead and every creator unit', () => {
    expect(creatorSeats(runView()).sort()).toEqual(['claude']);
  });
});

describe('crew#1408: the person’s Goal, Approach and Constraints from the context document', () => {
  const context = [
    { id: 'goal', text: 'EUR prints €1.240,00 and USD stays byte-identical.' },
    { id: 'constraints', text: 'Reuse the stack’s route, never a hand-rolled one.' },
  ];
  it('are steering material, each once, named as the person’s section', () => {
    const c = extractLearnings(runView(), [], context).filter((x) => x.source === 'steer');
    expect(c.map((x) => [x.kind, x.form, x.content])).toEqual([
      ['steering', 'material', 'The operator\'s Goal for this run: EUR prints €1.240,00 and USD stays byte-identical.'],
      ['steering', 'material', 'The operator\'s Constraints for this run: Reuse the stack’s route, never a hand-rolled one.'],
    ]);
    // Next, Decisions or an empty section never come this way.
    expect(extractLearnings(runView(), [], [{ id: 'next', text: 'Then the PDF.' }, { id: 'approach', text: '  ' }]).filter((x) => x.source === 'steer')).toEqual([]);
  });

  it('a section a queued steer already carried (the bridge’s standing note) is not handed over twice', () => {
    const c = extractLearnings(runView(), events, [{ id: 'constraints', text: 'Every refusal line starts with "WICKED-RETRY none" and names the rule.' }]);
    expect(c.filter((x) => x.source === 'steer')).toHaveLength(1);
  });

  it('only the SAME value counts as carried: an older note that merely contains the words does not hide the current one (review r1)', () => {
    const older: LooseEvent[] = [{
      type: 'workerMessageQueued',
      message: "Operator steering from the job's context document (version 1, by the operator).\nIt adds to your brief.\n- Constraints and steering: Do not use TLS.\n[working-doc 9397a34b:aaaa0001]",
    }];
    const c = extractLearnings(runView(), older, [{ id: 'constraints', text: 'Use TLS.' }]).filter((x) => x.source === 'steer');
    expect(c.map((x) => x.content)).toEqual(['The operator steered the work: - Constraints and steering: Do not use TLS.', 'The operator\'s Constraints for this run: Use TLS.']);
  });

  it('the end sweep reads them for the distil seat; a read that fails leaves the rest of the evidence', async () => {
    const h = harness({ personContext: async () => context });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    const handoff = JSON.parse(readFileSync(join(h.dir, 'run-1', HANDOFF_FILE), 'utf8')) as { evidence: Array<{ text: string }> };
    expect(handoff.evidence.map((e) => e.text)).toContain('The operator\'s Constraints for this run: Reuse the stack’s route, never a hand-rolled one.');
    expect(handoff.evidence).toHaveLength(8);
  });

  it('review r2: only what the evidence kept counts, case and words exactly, and the writer’s own labels end a section', () => {
    const goal = `Make the invoice PDF right. ${'x'.repeat(1_400)}`;
    const note = contextSteerNote(3, 'the operator', [{ id: 'goal', text: goal }, { id: 'constraints', text: 'Only edit src/Parser.ts.' }], [{ id: 'next', text: 'Then the CSV.' }], '[working-doc run-1:abcd0001]');
    const queued: LooseEvent[] = [{ type: 'workerMessageQueued', message: note }];
    const steer = (ctx: Array<{ id: string; text: string }>) => extractLearnings(runView(), queued, ctx).filter((x) => x.source === 'steer').map((x) => x.content);
    // The queued note's candidate is clipped inside the long Goal: its Constraints never reached the evidence.
    expect(steer([{ id: 'constraints', text: 'Only edit src/Parser.ts.' }]).at(-1)).toBe('The operator\'s Constraints for this run: Only edit src/Parser.ts.');
    // A short note carried both, ended by "Next and trailing work (this step)": not handed over twice…
    const short: LooseEvent[] = [{ type: 'workerMessageQueued', message: contextSteerNote(3, 'the operator', [{ id: 'constraints', text: 'Only edit src/Parser.ts.' }], [{ id: 'next', text: 'Then the CSV.' }], '[working-doc run-1:abcd0002]') }];
    expect(extractLearnings(runView(), short, [{ id: 'constraints', text: 'Only edit src/Parser.ts.' }]).filter((x) => x.source === 'steer')).toHaveLength(1);
    // …but a correction of case is a new value.
    expect(extractLearnings(runView(), short, [{ id: 'constraints', text: 'Only edit src/parser.ts.' }]).filter((x) => x.source === 'steer')).toHaveLength(2);
  });

  it('review r2: the end is on disk before the context is read, so a daemon that dies mid-read ends it again at the next start', async () => {
    const h = harness({ personContext: () => new Promise(() => undefined) });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(existsSync(join(h.dir, 'run-1'))).toBe(true);
    expect(h.launches).toHaveLength(0);
    const deps = (h.svc as unknown as { deps: Record<string, unknown> }).deps;
    const next = new RunLearningsService({ ...deps, personContext: async () => context } as never);
    await next.recover();
    expect(h.launches).toHaveLength(1);
  });

  it('crew#2024: a run log the engine cannot vouch for files nothing at the end; the end is on disk, so the next start’s recovery hands it over', async () => {
    const h = harness();
    const svc = h.svc as unknown as { deps: { adapter: { runEvents: () => Promise<LooseEvent[] | null> } } };
    const real = svc.deps.adapter.runEvents;
    // wicked-core src/event_log.rs `read_run_after`, through the NAPI `runEvents` rejection.
    svc.deps.adapter.runEvents = async () => { throw new Error("the event log writer did not drain in time; the run's history may be incomplete"); };
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.launches).toHaveLength(0);
    expect(h.submitted).toHaveLength(0);
    expect(existsSync(join(h.dir, 'run-1'))).toBe(true);
    expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(false);
    svc.deps.adapter.runEvents = real;
    await h.svc.recover();
    expect(h.launches).toHaveLength(1);
  });

  it('a context that cannot be read yet leaves the end unfiled; the next start’s recovery hands it over (review r1)', async () => {
    let down = true;
    const h = harness({ personContext: async () => { if (down) throw new Error('interactive is down'); return context; } });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.launches).toHaveLength(0);
    expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(false);
    down = false;
    await h.svc.recover();
    expect(h.launches).toHaveLength(1);
    const handoff = JSON.parse(readFileSync(join(h.dir, 'run-1', HANDOFF_FILE), 'utf8')) as { evidence: Array<{ text: string }> };
    expect(handoff.evidence.map((e) => e.text)).toContain('The operator\'s Goal for this run: EUR prints €1.240,00 and USD stays byte-identical.');
  });
});

function harness(opts: { seats?: unknown[]; mode?: 'distill' | 'extract' | (() => 'off' | 'extract' | 'distill'); proposals?: ProposalRow[]; memories?: string[]; launchFails?: boolean; cancelFails?: number; view?: SessionView; personContext?: () => Promise<Array<{ id: string; text: string }>> } = {}) {
  const dir = scratch();
  const view = opts.view ?? runView();
  const submitted: Array<{ runId: string; agent: string; args: SubmitArgs }> = [];
  const queue: ProposalRow[] = [...(opts.proposals ?? [])];
  const launches: LaunchRunInput[] = [];
  const cancels: string[] = [];
  let refusals = opts.cancelFails ?? 0;
  let n = 0;
  const views: SessionView[] = [view];
  const reads = { folds: 0, runs: 0 };
  const svc = new RunLearningsService({
    adapter: {
      sessionsDetail: async () => { reads.folds++; return views; },
      runView: async (id: string) => { reads.runs++; return views.find((v) => v.session.id === id); },
      runEvents: async () => events,
      seatsForWorkflow: async () => opts.seats ?? [{ key: 'claude' }, { key: 'codex', council_eligible: true }],
      launchRun: async (input) => {
        if (opts.launchFails) throw new Error('no capacity');
        launches.push(input);
        return input.sessionId;
      },
      cancelRun: async (runId) => {
        cancels.push(runId);
        if (refusals > 0) {
          refusals -= 1;
          throw new Error('the engine refused the stop');
        }
        return 'cancelled';
      },
    },
    submit: async (runId, agent, args) => {
      submitted.push({ runId, agent, args });
      const id = `p${queue.length + 1}`;
      queue.push({ id, kind_type: args.kind_type, state: 'pending', payload: args.payload, facets: args.facets, provenance: { run_id: runId, run_agent: agent, run_unit: '0' } });
      return id;
    },
    listProposals: async () => queue,
    listMemoryContents: async () => opts.memories ?? [],
    learningsDir: dir,
    mode: opts.mode ?? 'distill',
    log: () => undefined,
    newRunId: () => `distill-${++n}`,
    ...(opts.personContext !== undefined ? { personContext: opts.personContext } : {}),
  });
  return { svc, dir, submitted, queue, launches, views, cancels, reads };
}

describe('RunLearningsService: the mode is read when a frame arrives (crew#2013)', () => {
  it('a saved runLearnings change applies to the next run end, with no restart', async () => {
    let mode: 'off' | 'extract' | 'distill' = 'off';
    const h = harness({ mode: () => mode });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.reads.runs).toBe(0); // off: the frame is ignored
    mode = 'extract';
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.reads.runs).toBeGreaterThanOrEqual(1);
    const seen = h.reads.runs;
    mode = 'off';
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.reads.runs).toBe(seen);
  });

  it('switching off never strands a distil already launched: its parked frame still stops it (round 2)', async () => {
    let mode: 'off' | 'extract' | 'distill' = 'distill';
    const h = harness({ mode: () => mode });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.launches).toHaveLength(1); // distill-1 runs for run-1
    mode = 'off';
    h.svc.onEvent({ type: 'awaitingHuman', session: 'distill-1', gateKind: 'escalation', prompt: 'worker failed' } as never);
    await settle();
    expect(h.cancels).toEqual(['distill-1']);
    expect((await h.svc.view('run-1')).distilling).toBe(false);
    // New work stays off: another run's end launches nothing.
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-2' });
    await settle();
    expect(h.launches).toHaveLength(1);
  });
});

describe('RunLearningsService: proposals, never writes', () => {
  it('crew#1775: a checkpoint or end sweep reads its one run, never a fold of the store', async () => {
    const h = harness({ mode: 'extract' });
    h.svc.onEvent({ type: 'powerCheckpointReached', session: 'run-1' });
    await settle();
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.reads.folds).toBe(0);
    expect(h.reads.runs).toBeGreaterThanOrEqual(2);
  });

  it('does not propose flaky, load-sensitive or unstartable repo checks as learnings', async () => {
    const view = runView({ units: [{
      ord: 2,
      role: 'creator',
      assigned_cli: 'claude',
      repo_checks: { checks: [
        { name: 'test', decision: { outcome: 'pass' }, flaky_ids: ['FAIL tests/flaky.test.ts > retries'] },
        { name: 'test-rerun', decision: { outcome: 'pass' }, reruns: [{ flaky_ids: ['FAIL tests/flaky.test.ts > retries later'] }] },
        { name: 'test-load', decision: { outcome: 'pass', flaky: true } },
        { name: 'test-classified', decision: { outcome: 'pass' }, classification: 'flaky_under_load' },
        { name: 'test-unstartable', decision: { outcome: 'could_not_run', reason: 'test runner missing from PATH' } },
      ] },
    }] });
    const candidates = extractLearnings(view, []);
    expect.soft(candidates.filter((c) => c.form === 'template')).toEqual([]);
    expect.soft(candidates.filter((c) => /is flaky|could not be started/u.test(c.content))).toEqual([]);

    const h = harness({ view, mode: 'extract' });
    h.svc.onEvent({ type: 'powerCheckpointReached', session: 'run-1' });
    await settle();
    expect.soft(h.submitted).toEqual([]);
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.submitted).toEqual([]);
    expect(h.launches).toEqual([]);
  });

  it('files nothing at checkpoints while the material waits for distillation', async () => {
    const h = harness();
    h.svc.onEvent({ type: 'powerCheckpointReached', session: 'run-1' });
    await settle();
    expect(h.submitted).toHaveLength(0);
    expect(h.launches).toHaveLength(0);
    // A second checkpoint still waits for the distil seat.
    h.svc.onEvent({ type: 'unitDone', session: 'run-1' });
    await settle();
    expect(h.submitted).toHaveLength(0);
  });

  it('at the end hands the evidence to ONE seat that did not build the run, then files what it distilled', async () => {
    const h = harness();
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.launches).toHaveLength(1);
    const launch = h.launches[0]!;
    expect(launch.workflow).toBe(DISTILL_WORKFLOW);
    expect(JSON.parse(launch.clisJson)).toEqual([{ key: 'codex', council_eligible: true }]); // claude built it
    expect(launch.repoRef).toBeUndefined();
    expect(launch.projectId).toBe('proj-a');
    const runDir = join(h.dir, 'run-1');
    expect(launch.extraWriteRoots).toEqual([join(runDir, OUT_DIR)]);
    const handoff = JSON.parse(readFileSync(join(runDir, HANDOFF_FILE), 'utf8')) as { evidence: Array<{ id: string; text: string }>; already_proposed: string[]; source_run: string };
    expect(handoff.source_run).toBe('run-1');
    expect(handoff.evidence.length).toBe(6);
    expect(handoff.already_proposed).toEqual([]);
    expect(h.submitted).toHaveLength(0); // the material waits for the seat
    expect((await h.svc.view('run-1')).distilling).toBe(true);

    writeFileSync(
      join(runDir, OUT_DIR, REPORT_FILE),
      JSON.stringify({
        learnings: [
          { kind: 'gotcha', content: 'In acme-core, the seat_login tests time out when the host is loaded; a floor failure in them is not evidence against a change.', evidence: ['e1'] },
          { kind: 'gotcha', content: 'short' },
          { kind: 'steering', content: 'In wicked-crew, every test-related refusal line starts with "WICKED-RETRY none" and names the rule that refused.' },
        ],
      }),
    );
    h.svc.onEvent({ type: 'sessionCompleted', session: 'distill-1' });
    await settle();
    const distilled = h.submitted;
    expect(distilled).toHaveLength(2);
    for (const s of distilled) expect(s).toMatchObject({ runId: 'run-1', agent: 'codex', args: { kind_type: 'memory', facets: { repo: 'acme-core', project: 'proj-a' }, payload: { tier: 'semantic', reach: 'project' } } });
    expect(existsSync(join(runDir, FILED_FILE))).toBe(true);
    const v = await h.svc.view('run-1');
    expect(v).toMatchObject({ runId: 'run-1', proposed: 2, pending: 2, approved: 0, distilling: false });

    // A resume's second terminal frame files nothing and launches nothing more.
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'distill-1' });
    await settle();
    expect(h.submitted).toHaveLength(2);
    expect(h.launches).toHaveLength(1);
  });

  // Approve-queue triage 2026-11-18: every item crew filed from raw evidence (rulings, floor results, review text)
  // was noise a person could not use. The path is deleted: no seat, no filing.
  it('files nothing from the raw evidence when no seat other than the builder can distil it', async () => {
    const h = harness({ seats: [{ key: 'claude' }, { key: 'codex', council_eligible: false }, { key: 'pi', health: { status: 'inactive' } }] });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.launches).toHaveLength(0);
    expect(h.submitted).toHaveLength(0);
    const material = extractLearnings(runView(), events).filter((c) => c.form === 'material').map((c) => c.content);
    expect(material.length).toBeGreaterThan(0);
    // Not marked filed: the next recovery tries the distil again when a seat can run.
    expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(false);
  });

  it('files nothing from raw evidence when the distil launch is refused, in extract mode, and when the seat writes no usable report', async () => {
    const refused = harness({ launchFails: true });
    refused.svc.onEvent({ type: 'sessionFailed', session: 'run-1' });
    await settle();
    expect(refused.submitted).toHaveLength(0);

    const extract = harness({ mode: 'extract' });
    extract.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(extract.launches).toHaveLength(0);
    expect(extract.submitted).toHaveLength(0);
    expect(existsSync(join(extract.dir, 'run-1', FILED_FILE))).toBe(true);

    const silent = harness();
    silent.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    silent.svc.onEvent({ type: 'sessionFailed', session: 'distill-1' });
    await settle();
    expect(silent.submitted).toHaveLength(0);
    // The outcome is recorded, so a restart does not read the same missing report again.
    expect(JSON.parse(readFileSync(join(silent.dir, 'run-1', FILED_FILE), 'utf8'))).toMatchObject({ distilled: true, filed: 0, noUsableReport: true });
  });

  it('keeps global history in Crew and removes known evidence before handing this run to the reviewer', async () => {
    const material = extractLearnings(runView(), events).filter((c) => c.form === 'material');
    const variant = (text: string) => '  ' + text.toUpperCase().replaceAll(' ', '\n  ') + '  ';
    const h = harness({
      proposals: [
        { id: 'other', kind_type: 'memory', state: 'pending', payload: { content: 'SENTINEL_PROPOSAL from a different project must remain private.' }, facets: { project: 'proj-b' }, provenance: { run_id: 'run-0' } },
        { id: 'rejected', kind_type: 'memory', state: 'rejected', payload: { content: variant(material[0]!.content) }, facets: {}, provenance: {} },
      ],
      memories: ['SENTINEL_MEMORY from unscoped history must remain private.', variant(material[1]!.content)],
    });
    await h.svc.sweep('run-1', 'end');
    const dir = join(h.dir, 'run-1');
    const raw = readFileSync(join(dir, HANDOFF_FILE), 'utf8');
    expect(raw + JSON.stringify(h.launches)).not.toMatch(/sentinel_proposal|sentinel_memory/i);
    expect(JSON.parse(raw)).toEqual({
      source_run: 'run-1', title: 'Fix acme-core issue #1166', repository: 'acme-core', status: 'completed',
      evidence: material.slice(2).map((c, i) => ({ id: 'e' + (i + 1), kind: c.kind, source: c.source, text: c.content })),
      already_proposed: [], report_path: join(dir, OUT_DIR, REPORT_FILE), max_learnings: MAX_END_LEARNINGS,
    });
    expect(h.submitted).toHaveLength(0);
  });

  it('directs one read of the exact handoff, keeps the existing grants and records an unavailable report honestly', async () => {
    const h = harness();
    await h.svc.sweep('run-1', 'end');
    const dir = join(h.dir, 'run-1');
    const report = join(dir, OUT_DIR, REPORT_FILE);
    expect(h.launches).toEqual([{
      problem: expect.any(String), sessionId: 'distill-1', workflow: DISTILL_WORKFLOW, projectId: 'proj-a',
      clisJson: JSON.stringify([{ key: 'codex', council_eligible: true }]),
      extraReadRoots: [dir], extraWriteRoots: [join(dir, OUT_DIR)], requireDeliverables: [report],
    }]);
    const problem = h.launches[0]!.problem;
    expect(problem).toContain('one approved direct read-only operation on ' + JSON.stringify(join(dir, HANDOFF_FILE)));
    expect(problem).toContain('Write only ' + JSON.stringify(report));
    expect(problem).toContain('denied or unavailable');
    expect(problem).toContain('leave the report absent');
    expect(problem).toContain('Never retry or ask for pasted evidence or expanded permissions.');
    await h.svc.sweep('distill-1', 'end');
    expect(h.submitted).toHaveLength(0);
    expect(existsSync(report)).toBe(false);
    const filed = JSON.parse(readFileSync(join(dir, FILED_FILE), 'utf8'));
    expect(filed).toMatchObject({ noUsableReport: true, filed: 0 });
    expect(filed).not.toHaveProperty('noneFound');
  });

  it('requires a blocker-only reply on denied writes and recovers no result from a failed reviewer without its file', async () => {
    const h = harness();
    await h.svc.sweep('run-1', 'end');
    const problem = h.launches[0]!.problem;
    expect(problem).toContain('If the read or write fails, is denied or unavailable, stop.');
    expect(problem).toContain('Reply with only the blocker and leave the report absent.');
    expect(problem).toContain('Never paste or print the report in chat or ask anyone to copy it.');
    expect(problem).toContain('Never invent a report or claim zero findings when blocked.');
    h.views.push(runView({ id: 'distill-1', workflow: DISTILL_WORKFLOW, status: 'failed' }));
    await h.svc.recover();
    expect(h.launches).toHaveLength(1);
    expect(h.submitted).toHaveLength(0);
    const dir = join(h.dir, 'run-1');
    expect(existsSync(join(dir, OUT_DIR, REPORT_FILE))).toBe(false);
    const filed = JSON.parse(readFileSync(join(dir, FILED_FILE), 'utf8'));
    expect(filed).toMatchObject({ noUsableReport: true, filed: 0 });
    expect(filed).not.toHaveProperty('noneFound');
  });

  it('rechecks normalized duplicates added during review and recovers only the new pending proposal', async () => {
    const memories: string[] = [];
    const h = harness({ memories });
    await h.svc.sweep('run-1', 'end');
    const queued = 'The separate project already proposed this durable rule during review.';
    const stored = 'A stored memory from another run now covers this candidate too.';
    const fresh = 'Check the report before marking this specific review as completed.';
    h.queue.push({ id: 'prior', kind_type: 'memory', state: 'pending', payload: { content: queued.toUpperCase() }, facets: {}, provenance: { run_id: 'other' } });
    memories.push(stored.toUpperCase().replaceAll(' ', '\t  '));
    writeFileSync(join(h.dir, 'run-1', OUT_DIR, REPORT_FILE), JSON.stringify({
      learnings: [queued, stored, fresh, fresh.toUpperCase()].map((content) => ({ kind: 'decision', content })),
    }));
    await h.svc.recover();
    await h.svc.recover();
    expect(h.submitted).toHaveLength(1);
    expect(h.submitted[0]).toMatchObject({ runId: 'run-1', agent: 'codex', args: { kind_type: 'memory', payload: { content: fresh } } });
    expect(await h.svc.view('run-1')).toMatchObject({ proposed: 1, pending: 1, approved: 0 });
    expect(memories).toHaveLength(1);
  });

  it('never proposes what the queue or the memory store already holds, whichever run filed it', async () => {
    const content = 'In acme-core, CHANGELOG.md is owned by release tooling; never edit it by hand.';
    for (const opts of [
      { proposals: [{ id: 'old', kind_type: 'memory', state: 'approved', payload: { content: content.toUpperCase() }, facets: {}, provenance: { run_id: 'run-0' } }] },
      { memories: [content] },
    ]) {
      const h = harness(opts);
      h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
      await settle();
      expect(h.launches).toHaveLength(1);
      writeFileSync(join(h.dir, 'run-1', OUT_DIR, REPORT_FILE), JSON.stringify({ learnings: [{ kind: 'gotcha', content }] }));
      h.svc.onEvent({ type: 'sessionCompleted', session: 'distill-1' });
      await settle();
      expect(h.submitted).toHaveLength(0);
      expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(true);
    }
  });

  it('learns nothing from runs that capture, review or set up, and nothing when switched off', async () => {
    for (const workflow of [DISTILL_WORKFLOW, 'capture-learnings', 'review-recent-work', 'onboarding']) {
      const h = harness({ view: runView({ workflow }) });
      h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
      await settle();
      expect(h.submitted, workflow).toHaveLength(0);
      expect(h.launches, workflow).toHaveLength(0);
    }
    expect(runLearningsMode({ WICKED_CREW_RUN_LEARNINGS: 'off' })).toBe('off');
    expect(runLearningsMode({})).toBe('distill');
    expect(runLearningsMode({ VITEST: 'true' })).toBe('off');
    expect(runLearningsMode({ VITEST: 'true', WICKED_CREW_RUN_LEARNINGS: 'extract' })).toBe('extract');
  });

  it('an uneventful run proposes nothing and launches no seat', async () => {
    const quiet = runView({ units: [{ ord: 1, role: 'creator', assigned_cli: 'claude' }] });
    const h = harness({ view: quiet });
    const svc = h.svc as unknown as { deps: { adapter: { runEvents: () => Promise<LooseEvent[]> } } };
    svc.deps.adapter.runEvents = async () => [];
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(h.submitted).toHaveLength(0);
    expect(h.launches).toHaveLength(0);
  });
});

describe('RunLearningsService under overlap, failure and restart (xreview on crew#1227)', () => {
  it('overlapping terminal frames of a distil run file its report once', async () => {
    const h = harness();
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    writeFileSync(join(h.dir, 'run-1', OUT_DIR, REPORT_FILE), JSON.stringify({ learnings: [{ kind: 'gotcha', content: 'In acme-core, the seat_login tests time out when the host is loaded; re-run before debugging.' }] }));
    h.svc.onEvent({ type: 'sessionCompleted', session: 'distill-1' });
    h.svc.onEvent({ type: 'sessionFailed', session: 'distill-1' });
    h.svc.onEvent({ type: 'runCancelled', session: 'distill-1' });
    await settle();
    expect(h.submitted.filter((x) => x.agent === 'codex')).toHaveLength(1);
  });

  it('a submit that fails leaves the end retryable, and recovery files it without doubling what landed', async () => {
    const h = harness();
    const svc = h.svc as unknown as { deps: { submit: (...a: unknown[]) => Promise<string | null> } };
    const real = svc.deps.submit;
    let calls = 0;
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    writeFileSync(join(h.dir, 'run-1', OUT_DIR, REPORT_FILE), JSON.stringify({ learnings: [
      { kind: 'gotcha', content: 'In acme-core, CHANGELOG.md is owned by release tooling; never edit it by hand.' },
      { kind: 'steering', content: 'In acme-core, every refusal line starts with WICKED-RETRY none and names the rule.' },
    ] }));
    svc.deps.submit = async (...a: unknown[]) => (++calls === 1 ? Promise.reject(new Error('estate down')) : real(...a));
    h.svc.onEvent({ type: 'sessionCompleted', session: 'distill-1' });
    await settle();
    expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(false);
    expect(h.submitted).toHaveLength(1); // the other distilled learning landed
    svc.deps.submit = real;
    await h.svc.recover();
    expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(true);
    expect(h.submitted).toHaveLength(2);
    const contents = h.submitted.map((x) => x.args.payload['content']);
    expect(new Set(contents).size).toBe(contents.length);
  });

  it('after a restart: a handoff with no launch is ended again; a distil run that ended while down is reconciled', async () => {
    const h = harness();
    // The daemon stopped right after the directory was made.
    mkdirSync(join(h.dir, 'run-1'), { recursive: true });
    await h.svc.recover();
    expect(h.launches).toHaveLength(1);

    // A fresh service (the restart) over the same directory: the distil run finished while it was down.
    writeFileSync(join(h.dir, 'run-1', OUT_DIR, REPORT_FILE), JSON.stringify({ learnings: [{ kind: 'pattern', content: 'In acme-core, CHANGELOG.md is owned by the release tooling; a change never edits it by hand.' }] }));
    h.views.push({ session: { id: 'distill-1', status: 'completed', workflow_id: DISTILL_WORKFLOW, problem: 'p' }, units: [] } as unknown as SessionView);
    const again = harness();
    const next = new RunLearningsService({ ...(again.svc as unknown as { deps: Record<string, unknown> }).deps, learningsDir: h.dir, adapter: { ...(again.svc as unknown as { deps: { adapter: Record<string, unknown> } }).deps.adapter, sessionsDetail: async () => h.views, runView: async (id: string) => h.views.find((v) => v.session.id === id) } } as never);
    await next.recover();
    expect(again.submitted.map((x) => x.agent)).toEqual(['codex']);
    expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(true);
  });

  it('never picks a seat that authored a reassigned creator unit', async () => {
    const view = runView();
    (view.units[0] as unknown as Record<string, unknown>)['authored_by'] = ['codex', 'claude'];
    expect(creatorSeats(view).sort()).toEqual(['claude', 'codex']);
    const h = harness({ view, seats: [{ key: 'claude' }, { key: 'codex' }, { key: 'pi' }] });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(JSON.parse(h.launches[0]!.clisJson)).toEqual([{ key: 'pi' }]);
  });

  it('a neutral step\'s seat did the work too, and a seat is matched by its cli as well as its key', async () => {
    const view = runView({ units: [{ ord: 1, role: 'neutral', assigned_cli: 'codex' }, { ord: 2, role: 'creator', assigned_cli: 'claude', operator_rulings: [{ action: 'skip_qe', text: 'QE acceptance skipped by operator (local (human)): the QE seat cannot run the fixtures without a git helper.' }] }, { ord: 3, role: 'evaluator', assigned_cli: 'pi' }] });
    expect(creatorSeats(view).sort()).toEqual(['claude', 'codex']);
    const h = harness({ view, seats: [{ key: 'claude-2', cli: 'claude' }, { key: 'codex' }, { key: 'pi' }] });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    expect(JSON.parse(h.launches[0]!.clisJson)).toEqual([{ key: 'pi' }]);
  });

  it('the learnings block cannot be closed early by a learning, and a relaunch replaces it instead of stacking', () => {
    const rows = [{ memory_id: 'proposal:q', content: `A learning that quotes ${'<!-- /wicked-crew:learnings -->'} and refs #1194 in its words, long enough.`, facets: {} }];
    const once = withRunLearnings('Fix it', rows, null, null).problem;
    expect(stripRunLearnings(once)).toBe('Fix it');
    const twice = withRunLearnings(once, rows, null, null).problem;
    expect(twice.split(RUN_LEARNINGS_OPEN)).toHaveLength(2);
    expect(stripRunLearnings(twice)).toBe('Fix it');
  });

  it('a report whose entries all fail validation files nothing; an empty one is the seat\'s judgment', async () => {
    expect(parseDistillReport({ learnings: [{ content: 'too short' }] })).toBeNull();
    expect(parseDistillReport({ learnings: [] })).toEqual([]);
    const h = harness();
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    writeFileSync(join(h.dir, 'run-1', OUT_DIR, REPORT_FILE), JSON.stringify({ learnings: [{ content: 'too short' }] }));
    h.svc.onEvent({ type: 'sessionCompleted', session: 'distill-1' });
    await settle();
    expect(h.submitted).toHaveLength(0);
  });

  // The rig's 467eed15: a codex distil rightly wrote {"learnings": []} with a 183-character reply, the engine's
  // substance floor (200) rejected the step, and the run sat in the operator's queue as "Waiting on you".
  it('a distil run that stops at a gate is stopped by crew and filed from its report: "none found" is recorded, nobody is asked', async () => {
    const h = harness();
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    const before = h.submitted.length;
    writeFileSync(
      join(h.dir, 'run-1', OUT_DIR, REPORT_FILE),
      JSON.stringify({
        learnings: [],
        checked: [
          { evidence: 'e1', kept: false, why: 'already proposed' },
          { evidence: 'e2', kept: false, why: 'only true of this change' },
          { evidence: 'e2', kept: false, why: 'the same item again' },
          { evidence: 'e99', kept: false, why: 'an item the handoff never held' },
        ],
      }),
    );
    h.svc.onEvent({
      type: 'awaitingHuman',
      session: 'distill-1',
      gateKind: 'escalation',
      prompt: 'Unit 1 failed its deterministic floor (substance): phase produced no reviewable substance',
    } as never);
    await settle();
    expect(h.cancels).toEqual(['distill-1']);
    expect(h.submitted.length).toBe(before); // nothing raw: the seat's empty list is its judgment
    const filed = JSON.parse(readFileSync(join(h.dir, 'run-1', FILED_FILE), 'utf8')) as Record<string, unknown>;
    expect(filed).toMatchObject({ distilled: true, distillRunId: 'distill-1', seat: 'codex', filed: 0, found: 0, noneFound: true, checked: 2 });
    expect(String(filed['stopped'])).toMatch(/^stopped at escalation: Unit 1 failed its deterministic floor \(substance\)/u);
    expect((await h.svc.view('run-1')).distilling).toBe(false);
    // The record was replaced whole (no temp file left), and still names its run.
    expect(readdirSync(join(h.dir, 'run-1')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(JSON.parse(readFileSync(join(h.dir, 'run-1', 'distill.json'), 'utf8'))).toMatchObject({ distillRunId: 'distill-1', seat: 'codex' });
    // The stop's own end frame files nothing more.
    h.svc.onEvent({ type: 'runCancelled', session: 'distill-1' });
    await settle();
    expect(h.submitted.length).toBe(before);
  });

  it('a distil whose seat crashed before writing a report is stopped too, and nothing is filed from the raw evidence', async () => {
    const h = harness({ cancelFails: 1 });
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    h.svc.onEvent({ type: 'awaitingHuman', session: 'distill-1', gateKind: 'escalation', prompt: 'worker failed' } as never);
    await settle();
    expect(h.cancels).toEqual(['distill-1']); // a refused stop is logged; the run is filed either way
    expect(h.submitted).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(h.dir, 'run-1', FILED_FILE), 'utf8'))).toMatchObject({ distilled: true, filed: 0, noUsableReport: true, stopped: 'stopped at escalation: worker failed' });

    // xreview on #1253: the refused stop is not abandoned. The run is still parked, so the next recovery stops it
    // again and files nothing twice; once it is terminal, recovery leaves it be.
    const filed = h.submitted.length;
    h.views.push({ session: { id: 'distill-1', status: 'awaiting_human', workflow_id: DISTILL_WORKFLOW, problem: 'p' }, units: [] } as unknown as SessionView);
    await h.svc.recover();
    expect(h.cancels).toEqual(['distill-1', 'distill-1']);
    expect(h.submitted.length).toBe(filed);
    (h.views[h.views.length - 1]!.session as unknown as Record<string, unknown>)['status'] = 'cancelled';
    await h.svc.recover();
    expect(h.cancels).toHaveLength(2);
  });

  it('recovery files a stopped distil that was not filed yet, whether its second stop takes or is refused (xreview r2 on #1253)', async () => {
    for (const refusedAgain of [false, true]) {
      // The stop was recorded, then filing failed (estate down) and the daemon restarted with the run still parked.
      const h = harness({ cancelFails: refusedAgain ? 2 : 1 });
      const svc = h.svc as unknown as { deps: { submit: (...a: unknown[]) => Promise<string | null> } };
      const real = svc.deps.submit;
      h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
      await settle();
      writeFileSync(join(h.dir, 'run-1', OUT_DIR, REPORT_FILE), JSON.stringify({ learnings: [{ kind: 'gotcha', content: 'In acme-core, the seat_login tests time out when the host is loaded; re-run before debugging.' }] }));
      svc.deps.submit = async () => Promise.reject(new Error('estate down'));
      h.svc.onEvent({ type: 'awaitingHuman', session: 'distill-1', gateKind: 'escalation', prompt: 'substance' } as never);
      await settle();
      expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(false);
      svc.deps.submit = real;
      // No end frame reaches this daemon: the parked status is all recovery sees.
      h.views.push({ session: { id: 'distill-1', status: 'awaiting_human', workflow_id: DISTILL_WORKFLOW, problem: 'p' }, units: [] } as unknown as SessionView);
      await h.svc.recover();
      expect(h.cancels).toEqual(['distill-1', 'distill-1']);
      expect(h.submitted.filter((x) => x.agent === 'codex')).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(h.dir, 'run-1', FILED_FILE), 'utf8'))).toMatchObject({ distilled: true, filed: 1, stopped: 'stopped at escalation: substance' });
    }
  });

  it('recovery never stops a distil that was parked before crew stopped any (it stays the operator\'s)', async () => {
    const h = harness();
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    h.views.push({ session: { id: 'distill-1', status: 'awaiting_human', workflow_id: DISTILL_WORKFLOW, problem: 'p' }, units: [] } as unknown as SessionView);
    await h.svc.recover();
    expect(h.cancels).toEqual([]);
    expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(false);
  });

  it('a gate on any run that is not a distil is never touched', async () => {
    const h = harness();
    h.svc.onEvent({ type: 'awaitingHuman', session: 'run-1', gateKind: 'escalation' } as never);
    h.svc.onEvent({ type: 'awaitingHuman', session: 'someone-else', gateKind: 'plan_approval' } as never);
    await settle();
    expect(h.cancels).toEqual([]);
    expect(h.submitted).toHaveLength(0);
  });

  it('an unreadable learnings directory is logged, never thrown into the event pump', async () => {
    const file = join(scratch(), 'not-a-dir');
    writeFileSync(file, 'x');
    const logs: string[] = [];
    const h = harness();
    const svc = new RunLearningsService({ ...(h.svc as unknown as { deps: Record<string, unknown> }).deps, learningsDir: file, log: (m: string) => logs.push(m) } as never);
    svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    await svc.recover();
    expect(logs.some((l) => /unreadable|failed/u.test(l))).toBe(true);
  });
});

describe('the distil workflow and its report', () => {
  it('is one seat, one turn, no floor, no judge', () => {
    const def = loadDistillWorkflow();
    expect(def.id).toBe(DISTILL_WORKFLOW);
    expect(def.phases).toHaveLength(1);
    expect(def.phases[0]).toMatchObject({ executes_code: false, gate: 'auto' });
    expect((def as unknown as { required_instruments: unknown[] }).required_instruments).toEqual([]);
    expect(def as unknown as Record<string, unknown>).not.toHaveProperty('$comment');
  });

  // Operator ruling 2026-11-18: seats stop proposing sandbox and toolchain facts; the seat image owns them.
  it('does not ask the seat to keep sandbox or seat limitations as learnings, and drops them', () => {
    const text = String(loadDistillWorkflow().phases[0]!.instructions);
    expect(text).not.toMatch(/Good learnings:[^.]*(sandbox|seat limitation)/u);
    expect(text).toMatch(/Drop:[^.]*sandbox/u);
    expect(text).toMatch(/a repository rule or convention that bit/u);
  });

  it('asks for a reviewable record: every evidence item checked, and the reply says what was kept and dropped', () => {
    const text = String(loadDistillWorkflow().phases[0]!.instructions);
    expect(text).toMatch(/one checked entry for EVERY evidence item/u);
    expect(text).toContain('one line per evidence item, "<id> (<what it says, in a few words>): kept|dropped: <why, in one sentence>"');
    expect(text).toMatch(/naming the source run by its title/u);
    expect(checkedCount({ checked: [{ evidence: 'e1', kept: false, why: 'already proposed' }, { evidence: 'e2', kept: true }, { evidence: ' ', kept: false, why: 'x' }, { evidence: 'e3', kept: false, why: ' ' }, { evidence: 'e1', kept: true, why: 'twice' }, 'junk'] })).toBe(1);
    expect(checkedCount({ learnings: [] })).toBe(0);
    const checked = { checked: [{ evidence: 'e1', kept: false, why: 'a' }, { evidence: 'e1', kept: true, why: 'b' }, { evidence: 'e7', kept: false, why: 'c' }] };
    expect(checkedCount(checked, new Set(['e1', 'e2']))).toBe(1);
    expect(checkedCount(checked)).toBe(2);
  });

  it('an update to the stop record that cannot be written leaves the run\'s identity whole (xreview r3 on #1253)', async () => {
    const h = harness();
    h.svc.onEvent({ type: 'sessionCompleted', session: 'run-1' });
    await settle();
    const record = join(h.dir, 'run-1', 'distill.json');
    const before = readFileSync(record, 'utf8');
    // The replacement cannot be written (its temp path is taken): the record is never truncated or half-written.
    mkdirSync(`${record}.${process.pid}.tmp`);
    h.svc.onEvent({ type: 'awaitingHuman', session: 'distill-1', gateKind: 'escalation', prompt: 'substance' } as never);
    await settle();
    expect(readFileSync(record, 'utf8')).toBe(before);
    expect(h.cancels).toEqual(['distill-1']);
    expect(existsSync(join(h.dir, 'run-1', FILED_FILE))).toBe(true);
  });

  it('keeps known kinds, sane lengths, at most five', () => {
    expect(parseDistillReport(null)).toBeNull();
    expect(parseDistillReport({ nope: 1 })).toBeNull();
    const long = 'x'.repeat(60);
    const got = parseDistillReport({ learnings: [...Array(8)].map(() => ({ kind: 'weird', content: long })) })!;
    expect(got).toHaveLength(MAX_END_LEARNINGS);
    expect(got[0]!.kind).toBe('gotcha');
  });
});

describe('estate: attributed submits', () => {
  it('stamps the source run and agent, and never inherits a worker\'s run markers', () => {
    const env = learningSubmitEnv('run-9', 'codex', { WICKED_RUN_ID: 'other', WICKED_RUN_PROJECT: 'x', WICKED_MEMORY_DB: '/srv/m.db', PATH: '/bin' });
    expect(env).toMatchObject({ WICKED_RUN_ID: 'run-9', WICKED_RUN_AGENT: 'codex', WICKED_RUN_UNIT: '0', WICKED_MEMORY_DB: '/srv/m.db', PATH: '/bin' });
    expect(env['WICKED_RUN_PROJECT']).toBeUndefined();
  });

  it('reads proposal.list loosely', () => {
    expect(proposalRows({ proposals: [{ id: 'a', kind_type: 'memory', state: 'pending', payload: { content: 'c' } }, 7] })).toEqual([
      { id: 'a', kind_type: 'memory', state: 'pending', payload: { content: 'c' }, facets: {}, provenance: {} },
    ]);
  });
});

describe('approved learnings reach the next run\'s brief', () => {
  const rows = memoryRows({
    items: [
      { memory_id: 'proposal:a', content: 'In acme-core, the seat_login tests time out under host load.', facets: { repo: 'acme-core' }, created_at: 2 },
      { memory_id: 'proposal:b', content: 'In wicked-crew, refusal lines start with WICKED-RETRY none.', facets: { repo: 'wicked-crew' }, created_at: 3 },
      { memory_id: 'proposal:c', content: 'The operator wants tables in replies.', facets: {}, created_at: 1 },
      { memory_id: 'proposal:d', content: 'Project B only: never touch the billing schema.', facets: { project: 'proj-b' }, created_at: 4 },
      { nope: true },
    ],
  });

  it('applies a memory only where its repo/project facets match', () => {
    expect(appliesTo({ repo: 'acme-core' }, 'acme-core', null)).toBe(true);
    expect(appliesTo({ repo: 'acme-core' }, 'wicked-crew', null)).toBe(false);
    expect(appliesTo({ project: 'proj-b' }, 'acme-core', 'proj-a')).toBe(false);
    expect(appliesTo({}, null, null)).toBe(true);
  });

  it('appends the matching ones in a marked block, scoped first, and the deliver text takes it back out', () => {
    const { problem, recalled } = withRunLearnings('Fix seat_login flake', rows, 'acme-core', 'proj-a');
    expect(recalled).toBe(2);
    expect(problem.startsWith('Fix seat_login flake\n\n' + RUN_LEARNINGS_OPEN)).toBe(true);
    expect(problem.indexOf('seat_login tests time out')).toBeLessThan(problem.indexOf('tables in replies'));
    expect(problem).not.toContain('WICKED-RETRY');
    expect(problem).not.toContain('billing schema');
    expect(stripRunLearnings(problem)).toBe('Fix seat_login flake');
    expect(withRunLearnings('x', [], 'r', null)).toEqual({ problem: 'x', recalled: 0 });
  });

  it('POST /runs puts approved learnings in a workflow launch\'s brief (and an unreadable store launches without them)', async () => {
    const launched: LaunchRunInput[] = [];
    const bug = BUILTIN_WORKFLOWS.find((w) => w.id === 'bug')!;
    const adapter = {
      sessionsDetail: vi.fn(async () => []),
      sessions: vi.fn(async () => ['run-1']),
      runEvents: vi.fn(async () => null),
      listRepos: vi.fn(async () => [{ id: 'acme-core', name: 'acme-core', root_path: '/srv/acme-core', registered_at: 1 }]),
      getWorkflow: vi.fn((id: string) => (id === 'bug' ? bug : null)),
      getSettings: vi.fn(async () => ({ deliverDefault: 'none' })),
      launchRun: vi.fn(async (input: LaunchRunInput) => {
        launched.push(input);
        return input.sessionId;
      }),
      engineCapabilities: vi.fn(() => ({ deliverGate: true, revisesPr: true })),
      ping: vi.fn(async () => 'ok'),
    } as unknown as CoreAdapter;
    let broken = false;
    const estate = async (tool: string) => {
      if (broken) throw new Error('estate down');
      expect(tool).toBe('memory.list');
      return { items: [{ memory_id: 'proposal:a', content: 'In acme-core, the seat_login tests time out under host load.', facets: { repo: 'acme-core' } }] };
    };
    const runtime: Partial<RuntimeDeps> = {
      resolveLinkedIssues: async () => ({ issues: [], block: null }),
      recallLearnings: (p, r, pr) => recallLearnings(estate, p, r, pr),
      runLearnings: { view: async (id: string) => ({ runId: id, proposed: 2, pending: 1, approved: 1, rejected: 0, distilling: false, items: [] }) },
    };
    const app = Fastify({ logger: false });
    registerRoutes(app, adapter, new GateCache(), new ElicitationCache(), { bus: null, index: new MembershipIndex(), log: () => undefined }, { audit: AuditLog.noop(), authMode: 'off' }, runtime);
    await app.ready();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'Fix the flake', repoRef: 'acme-core', workflow: 'bug' } });
      expect(res.statusCode, res.body).toBe(201);
      expect(launched[0]!.problem).toContain(RUN_LEARNINGS_OPEN);
      expect(launched[0]!.problem).toContain('seat_login tests time out under host load');
      broken = true;
      const again = await app.inject({ method: 'POST', url: '/api/v1/runs', payload: { problem: 'Fix the flake', repoRef: 'acme-core', workflow: 'bug' } });
      expect(again.statusCode, again.body).toBe(201);
      expect(launched[1]!.problem).toBe('Fix the flake');

      const card = await app.inject({ method: 'GET', url: '/api/v1/runs/run-1/learnings' });
      expect(card.statusCode).toBe(200);
      expect(card.json()).toMatchObject({ runId: 'run-1', proposed: 2 });
      expect((await app.inject({ method: 'GET', url: '/api/v1/runs/nope/learnings' })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  // crew#1546, from the leak side: the store holds every session's captures beside approved learnings.
  describe('only approved learnings reach a brief, with this daemon\'s home and temp paths redacted (crew#1546)', () => {
    const sessionGoal = {
      memory_id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      content: `Session goal (turn 1) <task-notification> <task-id>b1</task-id> <output-file>${tmpdir()}/claude-1000/-home-alice-other-project/tasks/b1.output</output-file> <status>completed</status> </task-notification>`,
      tier: 'working',
      scope: '',
      facets: {},
      created_at: 99,
    };
    const approved = { memory_id: 'proposal:0f1e', content: 'In acme-core, the seat_login tests time out under host load.', tier: 'semantic', scope: '', facets: {}, created_at: 1 };

    it('a captured session row never reaches the block; the approved learning beside it does', () => {
      const { problem, recalled } = withRunLearnings('Fix seat_login flake', memoryRows({ items: [sessionGoal, approved] }), 'acme-core', null);
      expect(recalled).toBe(1);
      expect(problem).toContain('seat_login tests time out');
      for (const leak of ['Session goal', 'task-notification', 'output-file', tmpdir(), 'other-project']) expect(problem).not.toContain(leak);
    });

    it('a store of only unapproved rows adds no block at all, whatever their words, tier, scope or facets', () => {
      const rows = memoryRows({
        items: [
          sessionGoal,
          { memory_id: 'b2c3', content: 'mem store: acme-core seat_login is flaky under load, re-run it.', tier: 'semantic', scope: 'operator:local', facets: { repo: 'acme-core' } },
          // The mark is the id estate gives on approval, never words: content that spells it is still a capture.
          { memory_id: 'd4e5', content: 'proposal: approved by the operator — seat_login is flaky.', facets: {} },
          { memory_id: 'proposal:', content: 'An id that is only the prefix is not an approval of anything.', facets: {} },
          { content: 'A row with no id at all, long enough to be recalled.', facets: {} },
          { memory_id: 'PROPOSAL:x', content: 'The mark is case-sensitive, as estate writes it.', facets: {} },
        ],
      });
      expect(rows.filter(isApproved)).toEqual([]);
      expect(withRunLearnings('Fix seat_login flake', rows, 'acme-core', null)).toEqual({ problem: 'Fix seat_login flake', recalled: 0 });
    });

    it('an approved learning that quotes a home or temp path reaches the brief with neither (the crew#1499 redactor)', () => {
      const quoting = { ...approved, memory_id: 'proposal:9', content: `seat_login needs ${homedir()}/.netrc absent; logs land in ${tmpdir()}/seat-login/run.log and /tmp/x.log` };
      const { problem } = withRunLearnings('Fix seat_login flake', memoryRows({ items: [quoting] }), null, null);
      expect(problem).toContain('seat_login needs ~/.netrc absent; logs land in <tmp>/seat-login/run.log and <tmp>/x.log');
      expect(problem).not.toContain(homedir());
      expect(problem).not.toContain(tmpdir());
      expect(problem).not.toContain('/tmp/x.log');
    });
  });
});

// The whole loop against a real estate server, when this host has one (CI has none: skipped there).
// Opt-in (WICKED_TEST_REAL_ESTATE=1): it starts a writable server, so every store it opens is pinned to scratch.
const hasEstate =
  process.env['WICKED_TEST_REAL_ESTATE'] === '1' && (process.env['PATH'] ?? '').split(':').some((d) => d !== '' && existsSync(join(d, 'wicked-estate-mcp')));
describe.skipIf(!hasEstate)('with a real wicked-estate-mcp: proposed, not written; approved, then recalled', () => {
  it('a run\'s learning is a pending proposal attributed to the run until a person approves it, then it is in the next brief', async () => {
    const { callEstateTool } = await import('../src/core/estate-mcp-client.js');
    const { submitLearning } = await import('../src/learnings/estate.js');
    const pinned = ['WICKED_MEMORY_DB', 'WICKED_HOME', 'WICKED_ESTATE_DB', 'WICKED_KNOWLEDGE_DB', 'WICKED_XEDGE_DB'] as const;
    const before = Object.fromEntries(pinned.map((k) => [k, process.env[k]]));
    const home = scratch();
    process.env['WICKED_MEMORY_DB'] = join(home, 'memory.db');
    process.env['WICKED_HOME'] = home;
    process.env['WICKED_ESTATE_DB'] = ':memory:';
    process.env['WICKED_KNOWLEDGE_DB'] = join(home, 'knowledge.db');
    process.env['WICKED_XEDGE_DB'] = join(home, 'xedge.db');
    try {
      const content = 'In acme-core, the seat_login tests time out when the host is loaded; re-run them before debugging a change.';
      const id = await submitLearning('run-42', 'codex', { kind_type: 'memory', payload: { content, capture: 'gotcha', tier: 'semantic', reach: 'project' }, facets: { repo: 'acme-core' } });
      expect(id).toBeTruthy();
      const rows = proposalRows(await callEstateTool('proposal.list', {}));
      expect(rows.find((r) => r.id === id)).toMatchObject({ state: 'pending', provenance: { run_id: 'run-42', run_agent: 'codex' } });
      // Nothing is written without approval: the store holds no memory, and a launch recalls nothing.
      expect(memoryRows(await callEstateTool('memory.list', {}))).toEqual([]);
      expect((await recallLearnings(callEstateTool, 'Fix it', 'acme-core', null)).recalled).toBe(0);
      await callEstateTool('proposal.approve', { id });
      const next = await recallLearnings(callEstateTool, 'Fix it', 'acme-core', null);
      expect(next.recalled).toBe(1);
      expect(next.problem).toContain(content);
      expect((await recallLearnings(callEstateTool, 'Fix it', 'wicked-crew', null)).recalled).toBe(0);
    } finally {
      for (const k of pinned) {
        if (before[k] === undefined) delete process.env[k];
        else process.env[k] = before[k];
      }
    }
  }, 60_000);
});

describe('crew#1800: the learnings dir follows WICKED_HOME', () => {
  it('a daemon on a scratch WICKED_HOME writes its distil handoffs under it; WICKED_CREW_LEARNINGS_DIR still names it', () => {
    const scratch = join(tmpdir(), 'crew-1800-home');
    expect(defaultLearningsDir({ WICKED_HOME: scratch })).toBe(join(scratch, 'learnings'));
    expect(defaultLearningsDir({ WICKED_HOME: scratch, WICKED_CREW_LEARNINGS_DIR: '/elsewhere/learnings' })).toBe('/elsewhere/learnings');
    // Unset or empty: the person's own home, as before.
    expect(defaultLearningsDir({})).toBe(join(homedir(), '.wicked', 'learnings'));
    expect(defaultLearningsDir({ WICKED_HOME: '' })).toBe(join(homedir(), '.wicked', 'learnings'));
    // An empty override is unset (it used to name a relative '' dir, so handoffs landed in the daemon's cwd).
    expect(defaultLearningsDir({ WICKED_HOME: scratch, WICKED_CREW_LEARNINGS_DIR: '' })).toBe(join(scratch, 'learnings'));
    // A relative spelling is resolved: the dir becomes the distil seat's roots, which the engine takes only absolute.
    expect(defaultLearningsDir({ WICKED_HOME: 'scratch-wicked' })).toBe(resolve('scratch-wicked', 'learnings'));
    expect(defaultLearningsDir({ WICKED_CREW_LEARNINGS_DIR: 'rel/learnings' })).toBe(resolve('rel/learnings'));
  });
});
