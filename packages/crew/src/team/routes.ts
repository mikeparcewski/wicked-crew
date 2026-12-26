/**
 * The crew team surface (DES-TEAMING-002 T8): reads and commands over the engine. Commands go
 * through the API, facts go on the bus (§4.0); crew publishes no team row.
 *
 *   GET  /runs/:id/team         the engine's persisted team state (`Core.runTeam`) joined with the
 *                               run's `wicked.team.*` bus rows and the folded ledger each gate read
 *   POST /runs/:id/plan         a plan edit: at a `plan_approval` gate the gate answer
 *                               (`confirmGate … edit_plan`), otherwise a mid-run edit (`Core.proposePlan`)
 *   POST /team/outbox/replay    `Core.replayTeamOutbox`: the team outbox onto the bus
 *   GET  /catalog               the engine's phase catalog
 *   POST /plans/preview         the launch's decision over a draft plan (`Core.previewPlan`)
 *
 * The live stream is the relay (`team/ws-relay.ts`). An addon without a binding answers 501.
 */

import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from '../zod.js';
import type { CoreAdapter } from '../core/adapter.js';
import { PlanLaunchUnsupportedError, TeamUnsupportedError } from '../core/adapter.js';
import { readBus } from '../core/bus.js';
import type {
  Actor,
  SessionStatus,
  CatalogResponse,
  EditPlanResponse,
  RunTeamResponse,
  RunTeamUnit,
  RunTeamView,
  TeamLedger,
  TeamRow,
} from '../core/types.js';
import { API_PREFIX } from '../api/api-prefix.js';
import { AuditLog } from '../api/audit.js';
import { LOCAL_ACTOR } from '../api/auth.js';
import { PlanSchema, toLaunchPlan } from '../api/plan-schema.js';
import { planProgramRefusal } from '../api/host-program.js';

const V = API_PREFIX;

// Exported for tests/wire-contract.test.ts (the request-direction drift guard).
export const EditPlanSchema = z.strictObject({ plan: PlanSchema, ord: z.int().nonnegative().optional(), requestId: z.string().min(1).max(128).optional() });

/** The engine's refusal of a gate edit when the paused run's open gate is not a plan approval:
 *  the run is paused at another gate, so the edit is a mid-run one. */
const NO_PLAN_GATE = /no plan_approval gate open/;
export const PlanPreviewSchema = z.strictObject({
  plan: PlanSchema,
  projectId: z.string().min(1).optional(),
  humanConfirm: z.string().min(1).optional(),
  repoRef: z.string().min(1).optional(),
  deliver: z.enum(['pr', 'none']).optional(),
});

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const TERMINAL: ReadonlySet<SessionStatus> = new Set<SessionStatus>(['completed', 'cancelled', 'failed']);

/** A run that is not a team run: no transport at all (not the "none" fallback), nothing to join. */
function unteamed(runId: string, status: SessionStatus): RunTeamResponse {
  return {
    runId,
    teamed: false,
    transport: null,
    reason: null,
    streamFloor: null,
    planRev: null,
    pending: null,
    ended: TERMINAL.has(status),
    units: [],
    rows: [],
  };
}

/** The run's `wicked.team.*` rows, by `event_id`, read through the engine that holds the bus
 *  (core/bus.ts); `[]` when the bus is absent or unreadable. */
export async function busRows(busDbPath: string | undefined, runId: string): Promise<TeamRow[]> {
  if (busDbPath === undefined) return [];
  try {
    // History: a finished run's rows stay readable past the bus TTL (nothing sweeps the daemon's bus).
    const rows = await readBus(busDbPath, 'wicked.team.', { history: true });
    return rows
      .filter((r) => (r.payload as { run_id?: unknown } | null)?.run_id === runId)
      .map(
        (r) =>
          ({
            event_id: r.event_id,
            event_type: r.event_type,
            payload: r.payload,
            emitted_at: r.emitted_at,
          }) as TeamRow,
      );
  } catch {
    // No engine bus / an unreadable one: the engine's snapshot still answers.
    return [];
  }
}

/**
 * (DES-CATALOG-002 §2.5) Whether a WORK plan was accepted on this run (a `plan.accepted` with any step beyond a PA's
 * scope-only `understand`): past that, a run is not reshaped.
 */
export function workPlanAccepted(rows: readonly TeamRow[]): boolean {
  return rows.some((r) => {
    if (r.event_type !== 'wicked.team.plan.accepted') return false;
    const steps = (r.payload as unknown as { steps?: Array<{ catalog?: unknown }> } | null)?.steps ?? [];
    return steps.some((st) => st.catalog !== 'understand');
  });
}

/**
 * (DES-CATALOG-002 §4.6) The plan revision the OPEN plan gate holds (`gate.opened{kind:"plan_approval"}.plan_rev`, the
 * newest no `gate.decided` answered), or `undefined` when no plan gate is open or its row names no revision.
 */
export function openPlanGateRev(rows: readonly TeamRow[]): number | undefined {
  const sorted = [...rows].sort((a, b) => a.event_id - b.event_id);
  const payload = (r: TeamRow): Record<string, unknown> => (r.payload ?? {}) as unknown as Record<string, unknown>;
  const decided = new Set(sorted.filter((r) => r.event_type === 'wicked.team.gate.decided').map((r) => payload(r)['gate_id']));
  const open = sorted
    .filter((r) => r.event_type === 'wicked.team.gate.opened' && payload(r)['kind'] === 'plan_approval')
    .filter((r) => !decided.has(payload(r)['gate_id']))
    .pop();
  const rev = open === undefined ? undefined : payload(open)['plan_rev'];
  return typeof rev === 'number' && Number.isInteger(rev) ? rev : undefined;
}

/**
 * The OPEN plan gate's own reading of the plan it holds: the newest `gate.opened{kind:"plan_approval"}`
 * no `gate.decided` answered, with its `band` and `high_risk` (brainstorm idea 13 — a plan-approval
 * trust order re-reads these before it answers). `undefined` when no plan gate is open or the row
 * does not state both its band and a boolean `high_risk`: the caller fails closed.
 */
export function openPlanGateRisk(rows: readonly TeamRow[]): { band: string; highRisk: boolean } | undefined {
  const sorted = [...rows].sort((a, b) => a.event_id - b.event_id);
  const payload = (r: TeamRow): Record<string, unknown> => (r.payload ?? {}) as unknown as Record<string, unknown>;
  const decided = new Set(
    sorted.filter((r) => r.event_type === 'wicked.team.gate.decided').map((r) => payload(r)['gate_id']),
  );
  const open = sorted
    .filter((r) => r.event_type === 'wicked.team.gate.opened' && payload(r)['kind'] === 'plan_approval')
    .filter((r) => !decided.has(payload(r)['gate_id']))
    .pop();
  if (open === undefined) return undefined;
  const band = payload(open)['band'];
  const highRisk = payload(open)['high_risk'];
  // Fail closed: a row that does not SAY its band and its risk is not a reading of them.
  if (typeof band !== 'string' || band === '' || typeof highRisk !== 'boolean') return undefined;
  return { band, highRisk };
}

const fold = (ord: unknown, attempt: unknown) => `ledger.folded#${String(ord)}:${String(attempt)}`;

/**
 * Join the bus rows onto the engine's snapshot. Rows with `ord: null` are the run's; the rest go
 * to their unit. `gate.opened{kind:"unit_review"}.ledger_ref` is the only authority on which
 * ledger a gate read: the `ledger.folded` row it names is the unit's `ledger`, and a fold for an
 * attempt whose gate named another ledger is labelled `unused`.
 */
export function joinTeam(view: RunTeamView, rows: TeamRow[]): RunTeamResponse {
  const read = new Map<string, string | null>(); // "<ord>:<attempt>" → the ledger_ref its gate read
  for (const r of rows) {
    if (r.event_type === 'wicked.team.gate.opened' && r.payload.kind === 'unit_review') {
      read.set(`${String(r.payload.ord)}:${String(r.payload.attempt)}`, r.payload.ledger_ref);
    }
  }
  const labelled = rows.map((r): TeamRow => {
    if (r.event_type !== 'wicked.team.ledger.folded') return r;
    const key = `${String(r.payload.ord)}:${String(r.payload.attempt)}`;
    return read.has(key) && read.get(key) !== fold(r.payload.ord, r.payload.attempt) ? { ...r, unused: true } : r;
  });
  const units: RunTeamUnit[] = view.units.map((u) => {
    const own = labelled.filter((r) => r.payload.ord === u.ord);
    const used = own.find(
      (r) => r.event_type === 'wicked.team.ledger.folded' && fold(r.payload.ord, r.payload.attempt) === u.ledgerRef,
    );
    const ledger: TeamLedger | null =
      used !== undefined && used.event_type === 'wicked.team.ledger.folded' ? used.payload.ledger : null;
    return { ...u, rows: own, ledger };
  });
  return { ...view, teamed: true, units, rows: labelled.filter((r) => r.payload.ord === null) };
}

type SessionView = import('../core/types.js').SessionView;

export function registerTeamRoutes(
  app: FastifyInstance,
  adapter: CoreAdapter,
  // Defaulted to a NOOP trail so a directly-driven route set never writes the real audit log.
  security: { audit: AuditLog },
  // The per-run gate-decision lock (`decideExclusively`) and the record's judgment of the open gate
  // (`gateForDecision`) from api/routes.ts (crew#1083 rounds 5–7). `judge` takes no lock of its own:
  // it runs inside `exclusive`, so nothing acquires the lock twice.
  gateDecisions: {
    exclusive: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
    judge: (run: SessionView, namedOrd: number | undefined, actor: Actor) => Promise<{ refusal: { code: number; body: unknown } } | { ord: number | undefined; gateSeq?: number }>;
    /** (crew#1698) `gateSeq`: the opening the record showed, so the engine refuses an answer to a later one. */
    expect: (ord: number | undefined, gateSeq?: number) => { ord: number; gateSeq?: number } | undefined;
    changed: (id: string, err: unknown) => Promise<{ code: number; body: unknown } | null>;
    /** crew#1157: a refusal when `plan` would let a read-only (analysis) run write; `null` otherwise. */
    readOnlyRefusal?: (runId: string, plan: { steps: Array<{ catalog: string; [k: string]: unknown }> }) => { code: number; body: unknown } | null;
  },
): void {
  const { audit } = security;
  const actorOf = (req: { actor?: Actor }): Actor => req.actor ?? LOCAL_ACTOR;
  const unsupported = (err: unknown) => err instanceof TeamUnsupportedError || err instanceof PlanLaunchUnsupportedError;
  // crew#1775: studio reads a run's team on every page that shows it; one run, never a fold of the store.
  const findRun = (id: string) => adapter.runView(id);

  app.get<{ Params: { id: string } }>(
    `${V}/runs/:id/team`,
    { config: { manifest: { responseType: 'RunTeamResponse', statusCodes: [200, 404, 501] } } },
    async (req, reply) => {
      const { id } = req.params;
      try {
        const run = await findRun(id);
        if (run === undefined) return reply.code(404).send({ error: 'Run not found' });
        const view = await adapter.runTeam(id);
        if (view === null) return unteamed(id, run.session.status);
        return joinTeam(view, await busRows(adapter.busDbPath, id));
      } catch (err) {
        return reply.code(unsupported(err) ? 501 : 500).send({ error: message(err) });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    `${V}/runs/:id/plan`,
    {
      config: {
        manifest: {
          requestType: 'EditPlanBody',
          responseType: 'EditPlanResponse',
          // 409: the engine refused the edit (its reason); 501: the addon lacks the gate edit or
          // Core.proposePlan; 503: the open gate cannot be told now (its run's log is unreadable, crew#2024).
          statusCodes: [200, 400, 403, 404, 409, 501, 503],
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const parsed = EditPlanSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid request body', details: parsed.error.issues });
      }
      const program = planProgramRefusal(actorOf(req), parsed.data.plan.steps);
      if (program !== null) return reply.code(403).send(program);
      // A plan edit at a gate confirms it: under the per-run decision lock from this first read of
      // the run, and judged by the record before anything is proposed or confirmed (crew#1083 round 7).
      return gateDecisions.exclusive(id, async () => {
      const run = await findRun(id);
      if (run === undefined) return reply.code(404).send({ error: 'Run not found' });
      const plan = toLaunchPlan(parsed.data.plan);
      const readOnly = gateDecisions.readOnlyRefusal?.(id, parsed.data.plan as { steps: Array<{ catalog: string; [k: string]: unknown }> }) ?? null;
      if (readOnly !== null) return reply.code(readOnly.code).send(readOnly.body);
      if (run.session.status === 'awaiting_human') {
        const decided = await gateDecisions.judge(run, parsed.data.ord, actorOf(req));
        if ('refusal' in decided) return reply.code(decided.refusal.code).send(decided.refusal.body);
        try {
          // The edit IS the gate answer (T3): the engine proposes it (`plan.proposed{by:"human",
          // kind:"edit"}`), floor-fills and accepts it, or refuses it and re-opens the gate.
          const status = await adapter.confirmGate(id, true, undefined, 'edit_plan', undefined, plan, gateDecisions.expect(decided.ord, decided.gateSeq));
          // WHO answered the gate, like every other gate answer (POST /runs/:id/gate).
          audit.record('gate.decided', actorOf(req), {
            runId: id,
            detail: { approve: true, action: 'edit_plan', planSteps: parsed.data.plan.steps.length, status },
          });
          // confirmGate resolves the engine's status token, a SessionStatus spelling.
          const body: EditPlanResponse = { status: status as SessionStatus };
          return body;
        } catch (err) {
          // Paused at another gate (a unit gate, a team pause): no plan gate to answer, so the edit
          // is a mid-run one, below. Every other refusal is the answer.
          const changed = await gateDecisions.changed(id, err);
          if (changed !== null) return reply.code(changed.code).send(changed.body);
          if (!NO_PLAN_GATE.test(message(err))) {
            return reply.code(unsupported(err) ? 501 : 409).send({ error: message(err) });
          }
        }
      }
      // T8 (c): a mid-run edit. The engine holds it for the run's next step boundary (ratchet and
      // floor fill apply) and its author approved it, so no gate opens; the proposal says what it
      // does to the run (band, high risk, the floor steps it adds). Idempotent by requestId: a body
      // without one gets a fresh id minted for this POST, so only a caller-sent id makes a retry
      // safe. The engine refuses a plan awaiting approval (edit it at the gate), a started deliver
      // step, and a finished or unplanned run: each is a 409 carrying its reason.
      const requestId = parsed.data.requestId ?? randomUUID();
      try {
        const proposal = await adapter.proposePlan(id, plan, requestId);
        audit.record('plan.edit.proposed', actorOf(req), {
          runId: id,
          detail: {
            requestId,
            proposalId: proposal.proposal_id,
            duplicate: proposal.duplicate,
            planSteps: parsed.data.plan.steps.length,
            band: proposal.band,
            highRisk: proposal.high_risk,
            floorAdded: proposal.floor_added,
          },
        });
        const body: EditPlanResponse = proposal;
        return body;
      } catch (err) {
        return reply.code(unsupported(err) ? 501 : 409).send({ error: message(err) });
      }
      });
    },
  );

  app.post(
    `${V}/team/outbox/replay`,
    { config: { manifest: { responseType: 'TeamOutboxReplayReport', statusCodes: [200, 409, 501] } } },
    async (req, reply) => {
      try {
        const report = await adapter.replayTeamOutbox();
        audit.record('team.outbox.replayed', actorOf(req), {
          detail: { published: report.published.length, remaining: report.remaining },
        });
        return report;
      } catch (err) {
        // The engine refuses when it has no bus or no state home: a state, not a bad request.
        return reply.code(unsupported(err) ? 501 : 409).send({ error: message(err) });
      }
    },
  );

  app.get(
    `${V}/catalog`,
    { config: { manifest: { responseType: 'CatalogResponse', statusCodes: [200, 501] } } },
    async (_req, reply) => {
      try {
        const body: CatalogResponse = { entries: await adapter.catalog() };
        return body;
      } catch (err) {
        return reply.code(unsupported(err) ? 501 : 500).send({ error: message(err) });
      }
    },
  );

  app.post(
    `${V}/plans/preview`,
    {
      config: {
        manifest: { requestType: 'PlanPreviewBody', responseType: 'PlanPreviewResponse', statusCodes: [200, 400, 501] },
      },
    },
    async (req, reply) => {
      const parsed = PlanPreviewSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid request body', details: parsed.error.issues });
      }
      try {
        // The preview is the launch's own decision, so it takes what the launch would: the repo
        // (its graph scores the touch set) and, for a delivering launch, the deliver step. A plan
        // launch delivers only on an explicit `deliver: "pr"` (POST /runs defaults a plan to none).
        const d = parsed.data;
        return await adapter.previewPlan(toLaunchPlan(d.plan), {
          ...(d.projectId !== undefined ? { projectId: d.projectId } : {}),
          ...(d.humanConfirm !== undefined ? { humanConfirm: d.humanConfirm } : {}),
          ...(d.repoRef !== undefined ? { repoRef: d.repoRef } : {}),
          deliver: d.deliver === 'pr',
        });
      } catch (err) {
        // The engine's refusal of the draft (compose, the override in auto mode, an unregistered
        // repo, …) is the answer.
        return reply.code(unsupported(err) ? 501 : 400).send({ error: message(err) });
      }
    },
  );
}
