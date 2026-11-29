/**
 * `/api/v1/testing/default-evals*` (DES-DEFAULT-EVALS-001 §7): run the default evals over this daemon's own run
 * store, per project or across projects, and read the history.
 *
 *   GET  /testing/default-evals/suites  what each suite checks, and whether crew can replay it
 *   POST /testing/default-evals/run     {project?: string | "all", suites?: SuiteId[], baseline?: boolean}
 *   GET  /testing/default-evals         the history, newest first
 *   GET  /testing/default-evals/:id     one run's report and its cases
 *
 * Everything is read from the run store (sessions, events, decisions, QE ledgers, the latest steering eval); the
 * only write is the report itself, under `<home>/evals/default/`.
 */

import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { z } from '../zod.js';

import { API_PREFIX } from '../api/api-prefix.js';
import type { EvalRunStore } from '../api/eval-store.js';
import { readRunVerdicts, runQeLedgerRoot } from '../qe/ledger.js';
import { captureAll, type CaptureInput, type DecisionLike, type EventLike, type QeVerdictLike, type RunLike } from './capture.js';
import type { ReplaySet } from './replay.js';
import { runDefaultEvals, SUITE_TITLES } from './runner.js';
import { auditSample, captureShapeCases, shapeCorpusCases, shapeLabelCounts, shapeLaunchesOf } from './shape.js';
import { needsYouSeed } from './seed-needs-you.js';
import { RIG_SEED } from './seed-rig.js';
import { steeringCasesFrom } from './steering.js';
import type { DefaultEvalStore } from './store.js';
import { syntheticSuites } from './synthetic.js';
import { SUITE_IDS, type DefaultEvalReport, type EvalCase, type SuiteId } from './types.js';
import { lostFrom, readRunHistory, RunHistoryUnreadable } from '../core/run-history.js';

const V = API_PREFIX;

export interface DefaultEvalDeps {
  /** Where runs are kept. Absent (a directly-driven route set): a run is computed and answered, never stored. */
  store?: DefaultEvalStore;
  /** Every run with its units (`adapter.sessionsDetail()`). */
  runs: () => Promise<RunLike[]>;
  /** One run's recorded events (`adapter.runEvents(id)`); `null` when the engine predates the binding. */
  events: (runId: string) => Promise<EventLike[] | null>;
  /** The operator's gate decisions (the decision ledger); empty when decision capture is off. */
  decisions: () => DecisionLike[];
  /** The steering evals' run history, for S5. */
  steeringEvals?: EvalRunStore;
  replay: ReplaySet;
  now?: () => Date;
  newId?: () => string;
}

const RunBody = z.strictObject({
  project: z.string().trim().min(1).max(200).optional(),
  suites: z.array(z.enum(SUITE_IDS)).min(1).optional(),
  baseline: z.boolean().optional(),
});

/** The cases this daemon's own store yields right now (and the baseline, when asked for). */
export async function gatherCases(deps: DefaultEvalDeps, opts: { baseline: boolean }): Promise<EvalCase[]> {
  const all = await deps.runs();
  const runs: RunLike[] = [];
  const events = new Map<string, EventLike[]>();
  const qeVerdicts: QeVerdictLike[] = [];
  for (const run of all) {
    const id = typeof run.session['id'] === 'string' ? run.session['id'] : null;
    if (id === null) {
      runs.push(run);
      continue;
    }
    // crew#2024: a log the engine cannot vouch for stops the gather (no report is scored or kept from a part of it).
    const read = (await readRunHistory(id, deps.events)) ?? [];
    // crew#2044: a run whose log lost records takes no part in the capture (no case from it, its QE verdicts unpaired):
    // a case from a part could be mislabeled, and an empty log would read as "nothing happened". It never fails the eval
    // (the loss is permanent, unlike a rejection).
    if (lostFrom(read).length > 0) continue;
    runs.push(run);
    events.set(id, read);
    const root = runQeLedgerRoot(run.session, null);
    if (root === null) continue;
    try {
      for (const v of readRunVerdicts(root, id)) qeVerdicts.push({ runId: id, ...v });
    } catch {
      // an unreadable ledger is that run's QE cases missing, never the eval failing
    }
  }
  const input: CaptureInput = { runs, events: (id) => events.get(id) ?? [], decisions: deps.decisions(), qeVerdicts };
  // DES-CATALOG-002 §9: the shape corpus (replayed through today's detection) and this daemon's corrected launches.
  const live = [...captureAll(input), ...captureShapeCases(runs)];
  let steering: EvalCase[] = [];
  if (deps.steeringEvals !== undefined) {
    const latest = (await deps.steeringEvals.list())[0];
    if (latest !== undefined) steering = steeringCasesFrom(await deps.steeringEvals.get(latest.id));
  }
  const baseline = opts.baseline ? [...RIG_SEED, ...needsYouSeed()] : [];
  // Live cases come last: a live capture of a baseline case replaces it (same id), so nothing counts twice.
  const liveIds = new Set(live.map((c) => c.id));
  return [...baseline.filter((c) => !liveIds.has(c.id)), ...shapeCorpusCases(), ...live, ...steering];
}

/** Run the default evals over this daemon's store and keep the report: the one path the route, the `run-evals`
 *  workflow's launch and the schedule share. */
export async function runAndRecord(
  deps: DefaultEvalDeps,
  opts: { project: string | null; baseline: boolean; suites?: SuiteId[]; id: string; now: Date },
): Promise<DefaultEvalReport> {
  const cases = await gatherCases(deps, { baseline: opts.baseline });
  const { report, cases: scored } = await runDefaultEvals({
    id: opts.id,
    now: opts.now,
    project: opts.project,
    cases,
    replay: deps.replay,
    previous: deps.store !== undefined ? await deps.store.previous(opts.project) : {},
    ...(opts.suites !== undefined ? { suites: opts.suites } : {}),
  });
  if (deps.store !== undefined) await deps.store.record({ report, cases: scored });
  return report;
}

export function registerDefaultEvalRoutes(app: FastifyInstance, deps: DefaultEvalDeps): void {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => randomUUID());

  app.get(
    `${V}/testing/default-evals/suites`,
    { config: { manifest: { responseType: 'DefaultEvalSuitesResponse', statusCodes: [200] } } },
    async () => {
      const synth = new Set<SuiteId>(syntheticSuites());
      return {
        suites: SUITE_IDS.map((id) => ({
          id,
          title: SUITE_TITLES[id],
          replay: deps.replay.adapters[id] !== undefined || id === 'steering',
          synthetic: synth.has(id),
          note: deps.replay.missing[id] ?? null,
        })),
      };
    },
  );

  app.post(
    `${V}/testing/default-evals/run`,
    { config: { manifest: { requestType: 'RunDefaultEvalsBody', responseType: 'DefaultEvalReport', statusCodes: [200, 400, 503] } } },
    async (req, reply) => {
      const parsed = RunBody.safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: 'invalid default-evals run body', details: parsed.error.issues });
      const project = parsed.data.project === undefined || parsed.data.project === 'all' ? null : parsed.data.project;
      try {
        return await runAndRecord(deps, {
          project,
          baseline: parsed.data.baseline === true,
          ...(parsed.data.suites !== undefined ? { suites: parsed.data.suites } : {}),
          id: newId(),
          now: now(),
        });
      } catch (err) {
        if (err instanceof RunHistoryUnreadable) return reply.code(503).send({ code: err.code, error: `the default evals did not run: ${err.message}` });
        throw err;
      }
    },
  );

  app.get(
    `${V}/testing/default-evals`,
    { config: { manifest: { responseType: 'ListDefaultEvalRunsResponse', statusCodes: [200] } } },
    async () => ({ runs: deps.store !== undefined ? await deps.store.list() : [] }),
  );

  // DES-CATALOG-002 §9.1: the audited random sample of shaped launches, for a person to label: stratified by card,
  // repeats of the same words in the same place counted once, the denominator reported; and the label counts.
  const SampleQuery = z.object({ n: z.coerce.number().int().min(1).max(200).optional(), seed: z.coerce.number().int().min(0).max(2 ** 31).optional() });
  app.get(
    `${V}/testing/default-evals/shape-sample`,
    { config: { manifest: { responseType: 'ShapeAuditSampleResponse', statusCodes: [200, 400] } } },
    async (req, reply) => {
      const q = SampleQuery.safeParse(req.query ?? {});
      if (!q.success) return reply.code(400).send({ error: '`n` is 1-200 and `seed` a whole number' });
      const runs = await deps.runs();
      const s = auditSample(shapeLaunchesOf(runs), q.data.n ?? 50, q.data.seed ?? 1);
      // The wire shape only (codex r4): the display words, never the internal whole-input key or text.
      const sample = s.sample.map((l) => ({ runId: l.runId, place: l.place, card: l.card, option: l.option, by: l.by, words: l.words.slice(0, 500), corrected: l.corrected }));
      return { sample, denominator: s.denominator, size: s.size, counts: shapeLabelCounts(runs) };
    },
  );

  app.get(
    `${V}/testing/default-evals/:id`,
    { config: { manifest: { responseType: 'DefaultEvalDetail', statusCodes: [200, 404] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const detail = deps.store !== undefined ? await deps.store.get(id) : null;
      if (detail === null) return reply.code(404).send({ error: `no default-eval run ${id}` });
      return detail;
    },
  );
}
