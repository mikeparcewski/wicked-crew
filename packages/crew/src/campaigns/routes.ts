/**
 * The `/api/v1/campaigns` surface (crew#342 + TH-9; DES-CAMPAIGN-001 §8).
 *
 * Thin by design: validation is zod (strict, unknown keys named — the FINDING-031 doctrine),
 * scenario→node mapping is `plan.ts` (pure), and the scheduler is the ENGINE's (durable,
 * single-writer, crash-resumable) — the daemon keeps no shadow campaign SCHEDULING state, so a
 * restarted daemon and a second daemon over the same db answer the DAG identically. Campaign
 * progress is NOT polled from here: the 11 `campaign*` CoreEvents ride the daemon's existing
 * allowlist-free `/ws` relay the moment the engine emits them.
 *
 * What the GET routes ADD at DTO assembly (wicked-studio#27; api-types 0.19.0, `rollup.ts`) is
 * provenance and derivation, never scheduling state: per-node `node_delivery` (the run wire's
 * own delivery derivation), the ad-hoc `attached_runs` filed onto a campaign at launch, and the
 * `groups` rows — the latter two read from the daemon's audit trail via `GroupIndex`, the same
 * durable-record pattern as retry lineage.
 *
 * Error posture mirrors the chat/elicitation surfaces: a build whose engine addon lacks the
 * campaign bindings answers 501 (`CampaignsUnsupportedError` — "upgrade the engine"), never
 * 400 ("fix your request").
 */

import { defaultLaunchRoster } from '../core/opt-in-seats.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from '../zod.js';

import {
  CampaignsUnsupportedError,
  ProjectsUnsupportedError,
  type CoreAdapter, ENGINE_TOO_OLD_RE } from '../core/adapter.js';
import type { Actor, LaunchCampaignBody } from '../core/types.js';
import type { AuditLog } from '../api/audit.js';
import { API_PREFIX } from '../api/api-prefix.js';
import { hostProgramRefusal, rosterForActor } from '../api/host-program.js';
import { resolveScopeRepos } from '../api/multiscope.js';
import { buildCampaign, fanScenarios } from './plan.js';
import { buildGroups, enrichCampaign, sessionsById, type RollupDeps } from './rollup.js';

const V = API_PREFIX;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Same unknown-key-naming 400 body builder as api/routes.ts (restated because that module
 *  does not export it and importing routes.ts here would be a cycle through registerRoutes). */
function invalidBody(err: z.ZodError, what: string): { error: string; details: z.ZodIssue[] } {
  const unknown = err.issues.flatMap((i) => (i.code === 'unrecognized_keys' ? i.keys : []));
  const error =
    unknown.length > 0
      ? `${what}: unknown field${unknown.length > 1 ? 's' : ''} ${unknown
          .map((k) => `\`${k}\``)
          .join(', ')} — this endpoint does not accept ${
          unknown.length > 1 ? 'them' : 'it'
        }, and ignoring ${unknown.length > 1 ? 'them' : 'it'} would run a different request than you sent`
      : what;
  return { error, details: err.issues };
}

const ScenarioSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().optional(),
  deps: z.array(z.string()).optional(),
  depsCondition: z.enum(['on_success', 'on_terminal']).optional(),
  tool: z.strictObject({ cmd: z.array(z.string()).min(1) }).optional(),
  agent: z.strictObject({ problem: z.string().min(1), workflow: z.string().optional() })
    .optional(),
  repoRef: z.string().optional(),
});

// Exported for tests/wire-contract.test.ts — the request-direction drift pin (task #84).
export const LaunchCampaignSchema = z.strictObject({
  id: z.string().optional(),
  name: z.string().max(200).optional(),
  scenarios: z.array(ScenarioSchema).min(1),
  policy: z.enum(['fail_fast', 'continue_independent', 'human_gate_on_failure']).optional(),
  maxConcurrency: z.int().min(1).max(64).optional(),
  // (DES-L1 PR-1D / core #484, wicked-core ≥ 0.7.27) What an UNATTENDED campaign does when a node
  // parks at the engine's ESCALATION gate: `hold` (engine default — the node waits for a human) or
  // `auto_reject` (the campaign answers that gate with Reject; the node cancels, dependents follow
  // the edge rule). Def / run-level gates always hold. Passed through to the engine def as
  // `denial_gate`; on an addon < 0.7.27 the adapter REFUSES the launch by name (409) rather than
  // let serde drop the field and hold a campaign that asked not to (review-L1-598 M1).
  denialGate: z.enum(['hold', 'auto_reject']).optional(),
  clisJson: z.string().optional(),
  // The pinned multiscope wire (see api/multiscope.ts): explicit codebase attachments and/or
  // a project whose crew.repo members crew resolves server-side. Neither ⇒ today's behavior.
  projectId: z.string().min(1).optional(),
  repoRefs: z
    .array(z.string().min(1))
    .min(1, 'repoRefs must name at least one registered repo — omit the field to scope by project alone')
    .optional(),
});

export interface CampaignRoutesDeps extends RollupDeps {
  /** Owner-only chat runs: true when the run is a chat's run the requester may not see. Absent = nothing hidden. */
  runHiddenFrom?: (req: FastifyRequest, runId: string) => boolean;
  audit: AuditLog;
  actorOf: (req: FastifyRequest & { actor?: Actor }) => Actor;
  /** The default council roster for agent scenarios (already parsed) — WITH crew's standing
   *  (`council_eligible` …), which the adapter translates into the engine's per-seat `health` at
   *  launch, per node (`core/engine-roster.ts` `engineCampaignDef`, F-086). */
  roster: () => unknown[];
}

export function registerCampaignRoutes(
  app: FastifyInstance,
  adapter: CoreAdapter,
  deps: CampaignRoutesDeps,
): void {
  app.post(
    `${V}/campaigns`,
    {
      config: {
        manifest: {
          requestType: 'LaunchCampaignBody',
          responseType: 'LaunchCampaignResponse',
          // 403: a tool scenario from anyone but a person (crew#1323);
          // 400: zod reject / mapping reject (inline-byte rule, unknown dep, bad repoRef,
          // repo-less project, …) / engine def reject (cycle, empty); 404: unknown projectId;
          // 409: campaign id already exists / archived project; 501: engine addon lacks the
          // campaign bindings (or the project bindings, when projectId is used).
          statusCodes: [201, 400, 403, 404, 409, 501],
        },
      },
    },
    async (req, reply) => {
      const parsed = LaunchCampaignSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      }
      const body = { ...parsed.data } as LaunchCampaignBody;
      const actor = deps.actorOf(req);
      // (crew#1323) A tool scenario's `cmd` runs on this host as sent: only a person names one.
      if (body.scenarios.some((s) => s.tool !== undefined)) {
        const refused = hostProgramRefusal(actor, 'name a program to run on the daemon host (a campaign tool scenario)');
        if (refused !== null) return reply.code(403).send(refused);
      }
      if (body.clisJson !== undefined) {
        const seats = rosterForActor(actor, body.clisJson, deps.roster);
        if ('refusal' in seats) return reply.code(400).send(seats.refusal);
        body.clisJson = seats.clisJson;
      }
      try {
        const clis: unknown[] =
          body.clisJson !== undefined
            ? (JSON.parse(body.clisJson) as unknown[])
            : // (operator ruling 2026-10-11) the default roster leaves opt-in seats (opencode) out.
              defaultLaunchRoster(deps.roster() as Array<{ key?: unknown }>);
        if (!Array.isArray(clis)) {
          return reply
            .code(400)
            .send({ error: 'clisJson must be a JSON array of AgenticCli seats' });
        }
        // The pinned multiscope wire: resolve projectId/repoRefs to registered repos (fail-closed,
        // errors name the bad token), then fan unpinned scenarios — one node per repo, SAME
        // campaign (one engine run is one repo: run_spec.repo_ref is a single ref).
        const scope = await resolveScopeRepos(adapter, {
          projectId: body.projectId,
          repoRefs: body.repoRefs,
        });
        if (!scope.ok) {
          return reply.code(scope.status).send({ error: scope.error, ...(scope.code !== undefined ? { code: scope.code, path: scope.path ?? null } : {}) });
        }
        const multiscope = body.projectId !== undefined || body.repoRefs !== undefined;
        const fanned = fanScenarios(body.scenarios, scope.repos);
        const built = buildCampaign({ ...body, scenarios: fanned.scenarios }, clis);
        const campaignId = await adapter.launchCampaign(built.def, built.workflows);
        // The fanned nodes' attempt-0 run ids — the engine keys node run ids
        // `{campaign}:{node}:a{attempt}` and attempts are 0-based, so these are the ids the
        // scheduler will dispatch (a human Retry mints a1 and the campaign detail carries it).
        const runIds = fanned.runOrder.map((nodeId) => `${campaignId}:${nodeId}:a0`);
        deps.audit.record('campaign.launched', deps.actorOf(req), {
          detail: {
            campaignId,
            nodes: built.def.nodes.length,
            edges: built.def.edges.length,
            policy: built.def.policy,
            maxConcurrency: built.def.max_concurrency,
            ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
            ...(scope.repos.length > 0 ? { repoRefs: scope.repos.map((r) => r.id) } : {}),
          },
        });
        // `runIds` is ADDITIVE: present exactly when the caller used the multiscope fields
        // (a legacy body keeps the legacy `{ campaignId }` answer byte-for-byte).
        return reply.code(201).send(multiscope ? { campaignId, runIds } : { campaignId });
      } catch (err) {
        if (err instanceof CampaignsUnsupportedError) {
          return reply.code(501).send({ error: err.message });
        }
        if (err instanceof ProjectsUnsupportedError) {
          return reply.code(501).send({ error: err.message });
        }
        const msg = message(err);
        // A campaign id that already exists is a state conflict on a real resource; so is an
        // engine that lacks the arm the body asked for (`denialGate` on an addon < 0.7.27) — the
        // request is well-formed, the daemon's engine is what cannot honour it (same 409 the gate
        // route answers for the `action` / `amendScope` arms).
        if (/already exists|already launched/i.test(msg) || ENGINE_TOO_OLD_RE.test(msg)) {
          return reply.code(409).send({ error: msg });
        }
        return reply.code(400).send({ error: msg });
      }
    },
  );

  app.get(
    `${V}/campaigns`,
    {
      config: {
        manifest: { responseType: 'CampaignsListResponse', statusCodes: [200, 501] },
      },
    },
    async (req, reply) => {
      try {
        // ONE campaigns read + ONE sessions read serve the whole grouping surface
        // (wicked-studio#27): each campaign gains its daemon-joined `node_delivery` +
        // `attached_runs`, and the ad-hoc label groups ride beside as `groups` — a delivery
        // rollup never costs a per-node fetch, and never depends on the runs list's
        // archived-run filtering.
        const [campaigns, views] = await Promise.all([
          adapter.campaignList(),
          adapter.sessionsDetail(),
        ]);
        const byId = sessionsById(views.filter((v) => deps.runHiddenFrom?.(req, v.session.id) !== true));
        return {
          campaigns: await Promise.all(campaigns.map((c) => enrichCampaign(c, byId, deps))),
          groups: await buildGroups(byId, deps),
          // Wave 6 (F-7R2-014): the test sets `qe-author-tests` runs registered at completion —
          // what the Test landing counts (tests / test runs / pass rate). Additive, `[]` when none.
          test_sets: deps.testSets?.list() ?? [],
        };
      } catch (err) {
        if (err instanceof CampaignsUnsupportedError) {
          return reply.code(501).send({ error: err.message });
        }
        throw err;
      }
    },
  );

  app.get(
    `${V}/campaigns/:id`,
    {
      config: {
        manifest: { responseType: '{ campaign: Campaign }', statusCodes: [200, 404, 501] },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const campaign = await adapter.campaignDetail(id);
        if (campaign === null) {
          return reply.code(404).send({ error: `unknown campaign: ${id}` });
        }
        // Same 0.19.0 join as the list — detail and list must never disagree on delivery.
        const byId = sessionsById((await adapter.sessionsDetail()).filter((v) => deps.runHiddenFrom?.(req, v.session.id) !== true));
        return { campaign: await enrichCampaign(campaign, byId, deps) };
      } catch (err) {
        if (err instanceof CampaignsUnsupportedError) {
          return reply.code(501).send({ error: err.message });
        }
        throw err;
      }
    },
  );

  // Resume / cancel share one wrapper: both resolve the campaign status token, both 404 on an
  // id the engine does not know, and both are actor-audited state transitions.
  const transition = (
    action: 'resume' | 'cancel',
    run: (id: string) => Promise<string>,
  ) => {
    app.post(
      `${V}/campaigns/:id/${action}`,
      {
        config: {
          manifest: {
            responseType: '{ campaignId: string; status: CampaignStatus }',
            statusCodes: [200, 404, 409, 501],
          },
        },
      },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        try {
          const status = await run(id);
          deps.audit.record(`campaign.${action === 'resume' ? 'resumed' : 'cancelled'}`, deps.actorOf(req), {
            detail: { campaignId: id, status },
          });
          return { campaignId: id, status };
        } catch (err) {
          if (err instanceof CampaignsUnsupportedError) {
            return reply.code(501).send({ error: err.message });
          }
          const msg = message(err);
          if (/not found|unknown campaign/i.test(msg)) {
            return reply.code(404).send({ error: msg });
          }
          return reply.code(409).send({ error: msg });
        }
      },
    );
  };
  transition('resume', (id) => adapter.resumeCampaign(id));
  transition('cancel', (id) => adapter.cancelCampaign(id));
}
