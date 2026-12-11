/**
 * The estate relay (wicked-core#1018): a governed worker's estate calls, through the broker.
 *
 * # Why
 *
 * A seat on the container floor has no estate. The host's stores (`memory.db`, the knowledge
 * store, the run's code graph) are SQLite files that must not be mounted into the seat's Linux VM
 * (WAL `-shm` across the Docker Desktop file share, with the daemon writing the same file from the
 * host, is a corruption risk), the seat image ships no `wicked-estate-mcp`, and the container
 * passes only the variables the carrier set, so no store pin reaches it. Garden's estate shim
 * therefore failed closed in every container seat: no blast radius, hotspots or recall, and no
 * capture proposal (run b445).
 *
 * The seat already has one way out: the broker, `POST /api/v1/mcp/call {token, subject, args}`,
 * reached through its gateway with a token bound to its unit. So the shim sends its estate calls
 * there as the reserved subject `mcp:estate/<tool>`, and this module answers them on the host.
 *
 * # What it allows, and how it is scoped
 *
 * - **Who**: the unit the token is bound to, resolved by the engine (`Core.resolveEstateScope`),
 *   never anything the worker sends. An unknown or dead token is `invalid_token` (401).
 * - **What**: the read-only lookups garden's skills use ({@link ESTATE_READ_TOOLS}) and
 *   `proposal.submit`, which lands an INERT proposal: nothing is recalled or applied until a human
 *   approves it on the review queue. Every other estate tool is refused. The server is spawned
 *   `--readonly`, so even a tool missing from this list could not write.
 * - **Which store**: graph lookups open the run's own code graph (the one the engine vouched for
 *   and hands a host seat as `WICKED_ESTATE_DB`), and are refused when the run has none; memory,
 *   knowledge and proposals use this daemon's stores, as its own memory surface does.
 * - **Which rules**: `rules.recall` is answered here, not by estate: the steering rules in force for
 *   the run's project (`considerations.inForceFor`, the engine store the rule judge reads), never the
 *   code graph, which holds no steering rules. So a seat pulls exactly the set it is judged on, by id
 *   (`ids`) or whole ({@link rulesRecallAnswer}); garden's shim sends it here from every governed seat.
 * - **Which project**: a proposal's facets are set to the run's project and repo (and a project
 *   or repo the run does not have is removed), so a worker never files a proposal under another
 *   project. `memory.recall` (crew#2135) sends estate the worker's query, seeds and capped
 *   `token_budget` with the run's project and repo as its whole intent (never a worker's `scope`
 *   or `scope_prefix`), and releases only recalled memories in the run's own `memory.list`
 *   ({@link releaseRecalled}): what launch recall could brief the run with. `memory.list`
 *   (crew#2130) is estate's admission without ranking, on the run's project and repo alone
 *   (nothing the worker sent reaches estate), and releases only what launch recall could brief the
 *   run with: approved learnings that apply to it ({@link releaseRunMemories}). `proposal.list` releases only the
 *   proposals this run filed ({@link releaseOwnProposals}); the whole-store coverage counts are
 *   refused, each with the read to use instead. A memory
 *   proposal is filed with reach `project` (only the operator widens one, at accept), and one from a
 *   run with no project and no repo is refused (crew#2099). Provenance
 *   (`run_id`, `run_unit`, `run_agent`) is stamped by the server from the unit, never from args.
 * - **What it may see** (DES-KNOWLEDGE-DATA-001 §4.3): a knowledge read ({@link ESTATE_VISIBLE_TOOLS})
 *   carries `visible`, the `source:<id>` / `repo:<id>` set crew computes for the unit's project from
 *   the registry (the data gate's predicate, `agentMay`); a worker's own `visible` is replaced. Estate
 *   filters before it ranks; the relay then re-checks every item against a FRESH read before release
 *   ({@link releaseVisible}): an item is kept only when every one of its deps is in the set (an item
 *   with no deps is dep-free knowledge, and is kept); one whose deps cannot be read is dropped; a
 *   source catalog outside the set is withheld; a block that is not a JSON object is dropped; the
 *   envelope is rebuilt from the checked blocks alone; and an answer with nothing it can check is
 *   withheld (fail closed).
 * - **How much**: size arguments are clamped and long id lists cut ({@link ARG_CAPS}), each call has a deadline
 *   ({@link ESTATE_RELAY_TIMEOUT_MS}), at most {@link ESTATE_RELAY_CONCURRENCY} run at once, and
 *   a result over {@link ESTATE_RELAY_MAX_RESULT_BYTES} is withheld with a remedy. The broker's
 *   per-unit call budget covers relayed calls too.
 *
 * Every relayed call is recorded like any brokered call (`calls.ndjson`, `/ws`, the bus), and a
 * landed proposal is also written to the audit trail against its run.
 */

import { existsSync } from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';

import { callEstateToolRaw, estateErrorSummary, redactPostgresUrls, estateStoresEnv, estateMcpExe, resolveMemoryDbPath, type EstateMcpIo } from '../core/estate-mcp-client.js';
import { childEnvWithBootEstateDb, classifyEstateStore, estateChildEnv, estateRepoKey, hasExplicitPgSchema, isPostgresStore } from '../core/governance-store.js';
import type { InForceRead } from '../decisions/consider.js';
import { orderBySeverity } from '../decisions/rules-text.js';
import { appliesTo, isApproved } from '../learnings/recall.js';
import type { SourcePicks } from './run-fence.js';

export { ESTATE_SERVER } from './classify.js';

/**
 * The graph lookups a seat may make (read-only; each reads the run's code graph). `ExportScope`
 * (wicked-garden#1652) is the complete, revision-checked scope of one name that garden's patch flow
 * builds its db from on a container seat. Estate refuses a stale or oversized scope and pages a large
 * one under its reply budget. The relay's rules still apply to it: `depth` is capped at 12 (estate
 * echoes the depth it served, and garden refuses an answer for another depth), the scrub can mark a
 * secret-shaped value (garden refuses a redacted scope), and a page whose result is over the bound
 * is withheld. Estate's pages hold about 25,000 characters, so only a page that carries one very
 * wide record, or echoes a very large request, can reach the bound (how far depends on how much of
 * it the envelope escapes). Each of these reaches garden as a refusal, never as a partial scope.
 *
 * `FetchContent` and `ContextBundle` (crew#2130) are graph reads like the rest: garden's `repo-learn` reads a
 * symbol's source with `FetchContent`, and its `context` action packs a seed's neighbourhood with `ContextBundle`.
 * Both answer from the run's graph only. `FetchContent` returns the source slice the indexer STORED in the graph
 * (estate `symbol_source` over the graph's `content` table), never a file on disk; estate's argument check
 * (`validate_arguments`, `additionalProperties: false`) refuses anything but `symbol`, so no path reaches it.
 * `ContextBundle` renders signatures and first doc lines, and its `budget` is capped by {@link ARG_CAPS}. What
 * keeps a secret out of the slice is estate's store-time redaction; the broker's result scrub adds token shapes
 * only. The text comes from the graph the engine bound to the run: the run's repo, or for a project run the
 * project's co-located graph, which also holds its member repos (the same reach as every other graph lookup).
 */
export const ESTATE_GRAPH_TOOLS: ReadonlySet<string> = new Set([
  'SearchEntity',
  'RetrieveEntity',
  'TraverseGraph',
  'ExportScope',
  'FetchContent',
  'ContextBundle',
  'Path',
  'BlastRadius',
  'Lineage',
  'RankHotspots',
  'Communities',
  'RulesInventory',
]);

/** The steering rules in force for the run's project, answered by crew itself (module doc: which rules). */
export const RULES_RECALL_TOOL = 'rules.recall';

/**
 * The knowledge reads that carry `visible` (DES-KNOWLEDGE-DATA-001 §4.3): recall, recall about code symbols
 * (crew#2130: estate filters it by the same `visible` rule and answers recall's item shape), a source's typed catalog
 * and the combined view's neighbourhood. Each is filtered by estate before ranking and re-checked here before release.
 */
export const ESTATE_VISIBLE_TOOLS: ReadonlySet<string> = new Set(['knowledge.recall', 'knowledge.recall_about_code', 'knowledge.source_catalog', 'knowledge.neighbors']);

/** The memory list (crew#2130): only the memories recall would admit for the run ({@link scopeEstateArgs}). */
export const MEMORY_LIST_TOOL = 'memory.list';
/** Memory recall (crew#2135): ranked, on the run's facets alone, and released only within {@link releaseRecalled}'s set. */
export const MEMORY_RECALL_TOOL = 'memory.recall';

/** The proposal list (crew#2130): only this run's own proposals leave ({@link releaseOwnProposals}). */
export const PROPOSAL_LIST_TOOL = 'proposal.list';

/** Every read-only tool the relay answers: the graph lookups, the rules in force, memory recall and list, the knowledge
 *  reads and the run's own proposals. */
export const ESTATE_READ_TOOLS: ReadonlySet<string> = new Set([
  ...ESTATE_GRAPH_TOOLS,
  RULES_RECALL_TOOL,
  MEMORY_RECALL_TOOL,
  MEMORY_LIST_TOOL,
  PROPOSAL_LIST_TOOL,
  ...ESTATE_VISIBLE_TOOLS,
]);

/**
 * Reads the relay never makes, each with its own remedy (crew#2130). The coverage counts are taken over the whole
 * store, with no facet or `visible` filter, so they would tell a seat how much other projects hold.
 */
const REFUSED_WITH_REMEDY: ReadonlyMap<string, { reason: string; remedy: string }> = new Map([
  ['memory.coverage', { reason: "its counts cover every project's memories", remedy: 'list what this run may see with memory.list' }],
  ['knowledge.coverage', { reason: 'its counts cover every source', remedy: 'read what this run may see with knowledge.recall' }],
]);

/** The one write: an inert proposal for human review. */
export const ESTATE_PROPOSAL_TOOL = 'proposal.submit';

export const ESTATE_RELAY_TIMEOUT_MS = 30_000;
export const ESTATE_RELAY_CONCURRENCY = 4;
export const ESTATE_RELAY_MAX_RESULT_BYTES = 512 * 1024;

/** The upper bound for each size argument a worker may pass: a larger number is lowered, a longer array is cut. */
export const ARG_CAPS: Readonly<Record<string, number>> = {
  limit: 200,
  depth: 12,
  max_depth: 12,
  top_k: 200,
  token_budget: 16_000,
  budget: 16_000,
  // An array argument is cut to this many entries (crew#2130: knowledge.recall_about_code).
  code_ids: 200,
};

/** What the engine resolved a token to (`Core.resolveEstateScope`). */
export interface EstateUnitScope {
  unit: { runId: string; ord: number; attempt: number; phase: string; seat: string };
  projectId: string | null;
  repoId: string | null;
  codeGraphDb: string | null;
  /** Derived by Crew from the engine repo's git remote, never accepted from a worker or resolver payload. */
  repoKey?: string | null;
}

/** One relayed call as the estate server answered it: its MCP envelope, or its JSON-RPC error. */
export type EstateRelayAnswer = { result: Record<string, unknown> } | { rpcError: { code: number | null; message: string } };

export interface EstateRelayInvocation {
  tool: string;
  args: Record<string, unknown>;
  scope: EstateUnitScope;
  timeoutMs: number;
}

/** Runs one call against the estate server. Throws on a transport fault or the deadline. */
export type EstateInvoker = (call: EstateRelayInvocation) => Promise<EstateRelayAnswer>;

/** Why a call is refused before it reaches estate. */
export interface EstateRefusal {
  ruleId: string;
  reason: string;
  remedy: string;
}

export function isEstateTool(tool: string): boolean {
  return ESTATE_READ_TOOLS.has(tool) || tool === ESTATE_PROPOSAL_TOOL;
}

/** Refuse a call the relay never makes, or one the run's scope cannot answer; `null` = relay it. */
export function estateRefusal(
  tool: string,
  scope: EstateUnitScope,
  memoryDb: string,
  exists: (p: string) => boolean = existsSync,
  args: Record<string, unknown> = {},
): EstateRefusal | null {
  const named = REFUSED_WITH_REMEDY.get(tool);
  if (named !== undefined) return { ruleId: 'estate:not-relayed', reason: `mcp:estate/${tool} is not relayed: ${named.reason}`, remedy: named.remedy };
  if (!isEstateTool(tool)) {
    return {
      ruleId: 'estate:not-relayed',
      reason: `mcp:estate/${tool} is not relayed: a seat may make the read-only lookups ${[...ESTATE_READ_TOOLS].join(', ')} and ${ESTATE_PROPOSAL_TOOL}`,
      remedy: 'use one of those; anything else (a write, an approval) is the operator\'s, on the host',
    };
  }
  if (ESTATE_GRAPH_TOOLS.has(tool) && scope.codeGraphDb === null) {
    return {
      ruleId: 'estate:no-code-graph',
      reason: `this run has no code graph (its repo was never indexed, or it targets no repo), so mcp:estate/${tool} has nothing to read`,
      remedy: 'continue without graph lookups; the operator indexes the repo for later runs',
    };
  }
  // crew#2099: a memory from a run with no project and no repo has nothing to scope it to, so once approved it would
  // apply in every project (or in whichever project the worker named).
  if (tool === ESTATE_PROPOSAL_TOOL && args['kind_type'] === 'memory' && scope.projectId === null && scope.repoId === null) {
    return {
      ruleId: 'estate:unscoped-memory',
      reason: 'this run is filed into no project and targets no repo, so a learning from it has no project or repo to be kept in',
      remedy: 'keep the learning in your output; the operator can file it from there',
    };
  }
  if (tool === ESTATE_PROPOSAL_TOOL && !isPostgresStore(memoryDb) && !exists(memoryDb)) {
    return {
      ruleId: 'estate:no-memory-store',
      reason: 'this daemon has no memory store yet, so a proposal has no queue to land in',
      remedy: 'keep the proposal in your output; the operator opens Steering → Proposals once to create the store',
    };
  }
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Lower every capped numeric argument to its cap (top level only: that is where estate reads them). */
function clampArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args };
  for (const [key, cap] of Object.entries(ARG_CAPS)) {
    const v = out[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > cap) out[key] = cap;
    else if (Array.isArray(v) && v.length > cap) out[key] = v.slice(0, cap);
  }
  return out;
}

/** Set `project` / `repo` on a facet map to the run's, removing the axis the run has no value for. */
function scopeFacets(facets: unknown, scope: EstateUnitScope): Record<string, unknown> {
  const out: Record<string, unknown> = isRecord(facets) ? { ...facets } : {};
  for (const [axis, value] of [['project', scope.projectId], ['repo', scope.repoId]] as const) {
    if (value !== null) out[axis] = value;
    else delete out[axis];
  }
  return out;
}

/** The run's own facets and nothing else: its project and repo, each only when the run has one. */
const runFacets = (scope: EstateUnitScope): Record<string, unknown> => scopeFacets(undefined, scope);

/**
 * The arguments estate is actually sent: capped, and scoped to the run (module doc). A worker's own
 * `provenance` is dropped: the server stamps it from the unit.
 *
 * A proposal for a run with no project keeps the worker's own `facets.project` (garden requires
 * one), since there is no run project to set; only `repo` is then the run's. Except a memory from
 * such a run on a repo (a repository's capture, crew#2096): it is keyed on the run's repo alone, as
 * the daemon's own learnings filer keys one, because launch recall admits a project facet only when
 * it is the run's project id, so a worker's name for its project would leave the approved learning
 * recalled nowhere. A memory from a run with neither never gets here: {@link estateRefusal} refuses
 * it (crew#2099); any other proposal from such a run is left as the worker filed it. A policy's
 * project facet is resolved when it lands (policy-landing.ts, crew#1774).
 */
export function scopeEstateArgs(tool: string, args: Record<string, unknown>, scope: EstateUnitScope, visible: readonly string[] = []): Record<string, unknown> {
  const out = clampArgs(args);
  // crew's set, never the worker's (an absent set is estate's empty one: dep-free knowledge only).
  if (ESTATE_VISIBLE_TOOLS.has(tool)) out['visible'] = [...visible];
  if (tool === MEMORY_RECALL_TOOL) {
    // crew#2135: what to recall is the worker's (query, seeds, a capped token_budget); whose memories is the run's alone.
    // A worker's scope or scope_prefix ("" = every scope) and any intent axis of its own never reach estate.
    const recall: Record<string, unknown> = { intent: runFacets(scope) };
    for (const key of ['query', 'seeds', 'token_budget']) if (out[key] !== undefined) recall[key] = out[key];
    return recall;
  } else if (tool === MEMORY_LIST_TOOL) {
    // crew#2130: the list is recall's admission without ranking, built from the run alone: its project and repo, and
    // nothing the worker sent (no scope, no other axis, no scope_prefix or retired flag). The whole-store inventory is
    // the operator's, on the host. What comes back is checked again before release ({@link releaseRunMemories}).
    return { admit_for: { intent: runFacets(scope) } };
  } else if (tool === ESTATE_PROPOSAL_TOOL) {
    delete out['provenance'];
    // crew#2099: what a memory is about is the run's scope; only the operator widens it, at accept (capture.ts).
    if (out['kind_type'] === 'memory' && isRecord(out['payload'])) out['payload'] = { ...out['payload'], reach: 'project' };
    const own = isRecord(out['facets']) ? out['facets']['project'] : undefined;
    const facets = scopeFacets(out['facets'], scope);
    const repoMemory = out['kind_type'] === 'memory' && scope.repoId !== null;
    if (scope.projectId === null && own !== undefined && !repoMemory) facets['project'] = own;
    out['facets'] = facets;
  }
  return out;
}

const stringList = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : null;

/**
 * `rules.recall`, answered from the rules in force for the run's project (module doc: which rules): severity first,
 * narrowed by `ids` (or `id`), `rule_type`, `steering_type` and `severity` when given, then paged by `offset` and
 * `limit` (`next_offset` names the next page, `null` on the last). An id asked for that is not in force is named in
 * `missing`, so a seat can tell "not in force" from "not answered". The shape is estate's own (`rules`, `returned`,
 * `total`) plus `missing`, `next_offset` and `source`. An unreadable store throws: the broker answers it as a failure
 * with its reason, never as an empty set a seat could read as "no rules". The statements are released verbatim (the
 * broker does not scrub this answer): they are the operator's rule text, the same words the judge reads.
 */
export function rulesRecallAnswer(read: InForceRead, args: Record<string, unknown>): Record<string, unknown> {
  if (read.source === 'unavailable') throw new Error('the steering rules in force could not be read from the engine store');
  const ids = stringList(args['ids']) ?? stringList(args['id']);
  const want = ids === null ? null : new Set(ids);
  const eq = (key: string, v: unknown): boolean => typeof args[key] !== 'string' || args[key] === v;
  const matched = orderBySeverity(read.rules).filter(
    (r) => (want === null || want.has(r.id)) && eq('rule_type', r.rule_type) && eq('steering_type', r.steering_type ?? 'architecture') && eq('severity', r.severity),
  );
  const count = (key: string, fallback: number): number => {
    const v = args[key];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
  };
  const offset = count('offset', 0);
  const rules = matched.slice(offset, offset + count('limit', matched.length));
  const next = offset + rules.length;
  const found = new Set(read.rules.map((r) => r.id));
  const payload = {
    rules,
    returned: rules.length,
    total: matched.length,
    missing: ids === null ? [] : [...new Set(ids)].filter((id) => !found.has(id)),
    next_offset: next < matched.length ? next : null,
    source: read.source,
  };
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false };
}

/**
 * The estate server's environment for one relayed call (module doc: which store, whose provenance),
 * built on `base`, the daemon's env as every crew child gets it (`childEnvWithBootEstateDb`).
 */
export function estateRelayEnv(scope: EstateUnitScope, base: NodeJS.ProcessEnv = childEnvWithBootEstateDb(process.env)): NodeJS.ProcessEnv {
  const env = estateChildEnv(base, scope.codeGraphDb ?? ':memory:', scope.repoKey);
  for (const k of Object.keys(env)) if (k.startsWith('WICKED_RUN_')) delete env[k];
  return {
    ...env,
    ...estateStoresEnv(base),
    // Never the daemon's boot store (its governance store): the run's graph, or nothing.
    WICKED_RUN_ID: scope.unit.runId,
    WICKED_RUN_UNIT: String(scope.unit.ord),
    WICKED_RUN_AGENT: scope.unit.seat,
  };
}

/** A counting gate: at most `max` callers hold it at once; the rest wait in order. */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiters.push(r));
    else this.active += 1;
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next !== undefined) next(); // Hand off the occupied slot; a newcomer cannot take it before the waiter resumes.
      else this.active -= 1;
    }
  }
}

/** The real invocation: a spawn-per-call `wicked-estate-mcp --readonly` with {@link estateRelayEnv}. */
export function defaultEstateInvoker(io: Pick<EstateMcpIo, 'spawn'> = {}): EstateInvoker {
  return async ({ tool, args, scope, timeoutMs }) => {
    const env = estateRelayEnv(scope, childEnvWithBootEstateDb(process.env));
    const spawn =
      io.spawn ??
      (() =>
        nodeSpawn(estateMcpExe(), env['WICKED_STORE_URL'] ? ['--readonly'] : ['--readonly', '--db', env['WICKED_ESTATE_DB']!], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
          windowsHide: true,
        }));
    const msg = await callEstateToolRaw(tool, args, { spawn, timeoutMs });
    const error = msg['error'];
    if (isRecord(error)) {
      return {
        rpcError: {
          code: typeof error['code'] === 'number' ? error['code'] : null,
          message: typeof error['message'] === 'string' ? estateErrorSummary(error['message']) : 'estate error',
        },
      };
    }
    const result = msg['result'];
    if (!isRecord(result)) throw new Error('estate answered with no result');
    // Successful tool payloads remain untouched. Failure envelopes retain their shape while
    // every text field (including inner JSON strings) loses connection credentials.
    return { result: result['isError'] === true
      ? JSON.parse(JSON.stringify(result), (_key: string, value: unknown) => typeof value === 'string' ? redactPostgresUrls(value) : value) as Record<string, unknown>
      : result };
  };
}

/** A landed proposal, for the audit trail (run, unit, the queue id, never the payload). */
export interface EstateProposalLanded {
  runId: string;
  ord: number;
  attempt: number;
  seat: string;
  proposalId: string;
  kindType: string;
  callId: string;
}

export interface EstateRelayDeps {
  /** `Core.resolveEstateScope`, read per call; `null` = the linked engine predates it. */
  resolver: () => ((requestJson: string) => Promise<string>) | null;
  /** Engine repo registry lookup; needed only to derive a schema for a bare PG run graph. */
  repoRemote?: (repoId: string) => Promise<string | null>;
  invoke?: EstateInvoker;
  /** The daemon's memory store path (proposals land there). Default {@link resolveMemoryDbPath}. */
  memoryDb?: () => string;
  exists?: (path: string) => boolean;
  timeoutMs?: number;
  concurrency?: number;
  maxResultBytes?: number;
  /** Called once per landed proposal. Never throws into the call. */
  onProposal?: (landed: EstateProposalLanded) => void;
  /**
   * (DES-KNOWLEDGE-DATA-001 §4.3) The deps the unit may see (`source:<id>`, `repo:<id>`), read anew per call from
   * the registry. Absent = the empty set: only dep-free knowledge reaches a worker. Throws = the call is refused.
   */
  visible?: (scope: EstateUnitScope) => Promise<string[]>;
  /**
   * (CS10, DES-CATALOG-002 §2.d) The run's source pick, read per call. Read ONCE per call, before `sourceNames`
   * (so a no-pick run never acquires `sourceNames` as a new failure dependency): `null` (no pick) leaves the set
   * alone and never reads the mapping; an EXPLICIT pick narrows the set through {@link narrowVisibleToPick}, so a
   * recalled item derived from an unpicked source is dropped by {@link releaseVisible}. A pick store that throws
   * refuses the call (fail closed), like a `visible` that throws. `picks` ABSENT leaves the set unchanged.
   */
  picks?: SourcePicks;
  /**
   * (CS10) The name of every `source:<id>` the visible set can carry, read per call: every registered SQL source
   * (the gate's `sources()`, `{id: registryId, name}`) AND every PM tracker id mapped to its owning PM entry name
   * (PM projections spell a tracker's dep `source:<trackerId>`, not the owner's registry id). Under an EXPLICIT
   * pick, a `source:<id>` whose id this mapping does not resolve fails closed (it is dropped) — so a tracker whose
   * owner is not supplied here never slips past the pick. When `picks` yields an explicit pick but this dep is
   * absent, no `source:` entry can be resolved and every one is dropped (fail closed).
   */
  sourceNames?: () => Promise<Array<{ id: string; name: string }>>;
  /**
   * The steering rules in force for a project, read per call: `considerations.inForceFor`, the engine store the rule
   * judge reads. Absent = `rules.recall` is refused (never answered from the code graph).
   */
  rules?: (projectId: string | null) => Promise<InForceRead>;
}

/**
 * (CS10, DES-CATALOG-002 §2.d piece 4 ·3) Narrow a visible set to an EXPLICIT source pick (`pickedNames`, the names
 * the run's pick carries). The owner of each `source:<id>` is resolved through `sources` (id -> name), which covers
 * every registered SQL source AND every PM tracker id mapped to its owning PM entry name; a `source:<id>` is kept
 * only when its owner is in the pick, so {@link releaseVisible} drops a recalled item derived from an unpicked
 * source. FAIL CLOSED: a `source:<id>` whose id resolves to no known owner is DROPPED, not preserved — an unmapped
 * source (a PM tracker whose owner was not supplied, or an entry removed between the visible and mapping snapshots)
 * must not slip past an explicit pick. `repo:` and every non-source entry is kept untouched. Pure: the caller has
 * already resolved the pick (the null/absent cases, and a throwing store, are {@link EstateRelay.visibleFor}'s).
 */
export function narrowVisibleToPick(
  visible: readonly string[],
  pickedNames: readonly string[],
  sources: ReadonlyArray<{ id: string; name: string }>,
): string[] {
  const picked = new Set(pickedNames);
  const nameOf = new Map(sources.map((s) => [s.id, s.name]));
  return visible.filter((entry) => {
    if (!entry.startsWith('source:')) return true;
    const name = nameOf.get(entry.slice('source:'.length));
    return name === undefined ? false : picked.has(name); // unmapped owner -> dropped (fail closed)
  });
}

/** The relay's resolved dependencies, as the broker drives them. */
export class EstateRelay {
  readonly invoke: EstateInvoker;
  readonly timeoutMs: number;
  readonly maxResultBytes: number;
  private readonly gate: Semaphore;

  constructor(private readonly deps: EstateRelayDeps) {
    this.invoke = deps.invoke ?? defaultEstateInvoker();
    this.timeoutMs = deps.timeoutMs ?? ESTATE_RELAY_TIMEOUT_MS;
    this.maxResultBytes = deps.maxResultBytes ?? ESTATE_RELAY_MAX_RESULT_BYTES;
    this.gate = new Semaphore(deps.concurrency ?? ESTATE_RELAY_CONCURRENCY);
  }

  /** The token's unit and scope. Throws the engine's `invalid_token:` / `bad_request:` / other errors. */
  async resolve(token: string): Promise<EstateUnitScope | null> {
    const resolver = this.deps.resolver();
    if (resolver === null) return null;
    const parsed = JSON.parse(await resolver(JSON.stringify({ token }))) as EstateUnitScope;
    const scope: EstateUnitScope = {
      unit: parsed.unit,
      projectId: typeof parsed.projectId === 'string' ? parsed.projectId : null,
      repoId: typeof parsed.repoId === 'string' ? parsed.repoId : null,
      codeGraphDb: typeof parsed.codeGraphDb === 'string' ? classifyEstateStore(parsed.codeGraphDb).spec : null,
    };
    if (scope.codeGraphDb !== null && isPostgresStore(scope.codeGraphDb)) {
      const explicit = hasExplicitPgSchema(scope.codeGraphDb);
      if (!explicit) {
        scope.repoKey = estateRepoKey(scope.repoId !== null && this.deps.repoRemote
          ? await this.deps.repoRemote(scope.repoId) : null);
      }
    }
    return scope;
  }

  /**
   * The unit's visible set (module doc), read now, then narrowed to the run's source pick (CS10): a source the run
   * did not pick is dropped before release. The pick is read ONCE, before the mapping: a no-pick run returns its
   * ordinary visibility immediately and never reads `sourceNames` (so a mapping fault cannot refuse a call that a
   * null pick does not need). An explicit pick requires the mapping to resolve owners; when `sourceNames` is absent
   * no owner resolves and every `source:` entry fails closed. A `visible`, `sourceNames` or pick store that throws
   * propagates, so the broker refuses the call (fail closed).
   */
  async visibleFor(scope: EstateUnitScope): Promise<string[]> {
    const visible = this.deps.visible === undefined ? [] : [...(await this.deps.visible(scope))];
    if (this.deps.picks === undefined) return visible;
    // Read the pick first (fail closed on a throw); a null/absent pick needs no mapping read.
    const pickedNames = this.deps.picks.get(scope.unit.runId);
    if (pickedNames === null) return visible;
    // An explicit pick: resolve owners to enforce it. No mapping dep -> no owner resolves -> every source: drops.
    const sources = this.deps.sourceNames === undefined ? [] : await this.deps.sourceNames();
    return narrowVisibleToPick(visible, pickedNames, sources);
  }

  refusal(tool: string, scope: EstateUnitScope, args: Record<string, unknown>): EstateRefusal | null {
    if (tool === RULES_RECALL_TOOL && this.deps.rules === undefined) {
      return {
        ruleId: 'estate:no-rules-source',
        reason: 'this daemon has no read of the steering rules in force, so mcp:estate/rules.recall has nothing to answer from',
        remedy: 'mark each rule you were asked to check UNASSESSED (its statement could not be read), and report it',
      };
    }
    return estateRefusal(tool, scope, (this.deps.memoryDb ?? resolveMemoryDbPath)(), this.deps.exists, args);
  }

  run(call: EstateRelayInvocation): Promise<EstateRelayAnswer> {
    if (call.tool === RULES_RECALL_TOOL) {
      // Never the estate spawn: its store is the code graph, which holds no steering rules.
      const rules = this.deps.rules;
      return this.gate.run(async () => {
        if (rules === undefined) throw new Error('this daemon has no read of the steering rules in force');
        return { result: rulesRecallAnswer(await rules(call.scope.projectId), call.args) };
      });
    }
    return this.gate.run(() => this.invoke(call));
  }

  landed(landed: EstateProposalLanded): void {
    try {
      this.deps.onProposal?.(landed);
    } catch {
      // The proposal landed; a failed audit write is the audit log's to report.
    }
  }
}

/** The MCP envelope a relayed JSON-RPC error is handed back as: a tool error carrying its code. */
export function rpcErrorEnvelope(error: { code: number | null; message: string }): Record<string, unknown> {
  return { content: [{ type: 'text', text: error.message }], isError: true, rpcError: error };
}

/** The proposal id in a `proposal.submit` envelope (`content[0].text` is `{"id": …}`), or `null`. */
export function proposalIdOf(result: Record<string, unknown>): string | null {
  const content = result['content'];
  const first = Array.isArray(content) ? content[0] : undefined;
  if (!isRecord(first) || typeof first['text'] !== 'string') return null;
  try {
    const payload = JSON.parse(first['text']) as unknown;
    return isRecord(payload) && typeof payload['id'] === 'string' && payload['id'] !== '' ? payload['id'] : null;
  } catch {
    return null;
  }
}

/** A dep no visible set holds: a record whose `deps` the relay cannot read is never released. */
export const UNREADABLE_DEPS = 'deps:unreadable';

/**
 * The deps an estate knowledge record stands on: its own `deps`, plus the source its scope or its citation names
 * (`source:<id>`, `source:<id>/<key>…`). Only `source:` is reconstructed from a scope or a citation.
 *
 * `deps` present but not an array of strings is unreadable, so the record is withheld. `deps` ABSENT is an estate
 * that predates the knowledge plane (estate#389 always writes the field), which can hold no dep-bearing record of
 * its own: its records are gated by the source their scope or citation names, and are otherwise dep-free. (A store
 * a knowledge-plane estate wrote shapes into, read back by an older binary, is the one case this cannot see; crew
 * ships with the knowledge-plane estate.)
 */
export function effectiveDeps(rec: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const deps = rec['deps'];
  if (deps !== undefined) {
    if (!Array.isArray(deps) || !deps.every((d) => typeof d === 'string')) return [UNREADABLE_DEPS];
    for (const d of deps as string[]) out.add(d);
  }
  for (const field of ['scope', 'source']) {
    const v = rec[field];
    if (typeof v !== 'string' || !v.startsWith('source:')) continue;
    const id = v.slice('source:'.length).split(/[/#]/, 1)[0] ?? '';
    if (id !== '') out.add(`source:${id}`);
  }
  return [...out];
}

const within = (rec: Record<string, unknown>, visible: ReadonlySet<string>): boolean => effectiveDeps(rec).every((d) => visible.has(d));

/**
 * (crew#2130) `memory.list` releases exactly what launch recall could put in the run's brief, checked here and not only
 * by estate's `admit_for` (an estate that predates `admit_for` ignores it and lists the whole store; R-A). An item is
 * kept when it is an approved learning ({@link isApproved}: the id estate gives a memory `proposal.approve` wrote) whose
 * `facets` are a JSON object that applies to the run ({@link appliesTo}: a `project` or `repo` facet, where set, is the
 * run's own). Anything else is dropped, a block that is not JSON `{items: [...]}` is dropped, and an answer with nothing
 * it can check is withheld (fail closed). The envelope is rebuilt from the checked blocks alone. A tool error passes.
 */
export function releaseRunMemories(result: Record<string, unknown>, scope: EstateUnitScope): VisibleRelease {
  if (result['isError'] === true) return { ok: true, result, dropped: 0, withheld: 0 };
  const content = result['content'];
  if (!Array.isArray(content)) return { ok: false, reason: 'mcp:estate/memory.list answered no content the relay can check' };
  const mayList = (m: unknown): boolean => isRecord(m) && isApproved(m) && isRecord(m['facets']) && appliesTo(m['facets'], scope.repoId, scope.projectId);
  let dropped = 0;
  let withheld = 0;
  const checked: unknown[] = [];
  for (const block of content) {
    const payload = jsonBlock(block);
    const items = isRecord(payload) && Array.isArray(payload['items']) ? payload['items'] : null;
    if (items === null) {
      dropped += 1;
      continue;
    }
    const kept = items.filter(mayList);
    dropped += items.length - kept.length;
    withheld += items.length - kept.length;
    checked.push({ type: 'text', text: JSON.stringify({ items: kept }) });
  }
  if (checked.length === 0) return { ok: false, reason: 'mcp:estate/memory.list answered nothing the relay can check, so the answer is withheld' };
  return { ok: true, result: { content: checked, isError: false }, dropped, withheld };
}

/**
 * The id estate's `memory.recall` gives a memory: its graph node id, `mem synthetic <memory_id>:`, where `memory.list`
 * answers the bare `memory_id` (estate 0.39.2 on the wire; tests/estate-relay-real-binary.test.ts pins it). Only these
 * exact forms of an allowed id match, so a form estate changes releases nothing rather than something unchecked.
 */
const recallNodeId = (memoryId: string): string => `mem synthetic ${memoryId}:`;

/**
 * (crew#2135) `memory.recall` releases only memories launch recall could brief the run with. Estate's recall items carry
 * no facets, so the check is made against the run's own `memory.list` (`listed`, the answer to {@link scopeEstateArgs}'s
 * run-only `admit_for`), passed through {@link releaseRunMemories}: a recalled item leaves only when its `memory_id` is in
 * that set (as the bare id or its recall node id), so it is approved and applies to the run whatever estate's recall admitted (an estate that ignores `intent`
 * included). No list (`null`: it failed or answered an error), a list the relay cannot check, a recall block that is not
 * JSON `{items: [...]}`, or nothing checkable: withheld (fail closed). A recall tool error passes as it is.
 */
export function releaseRecalled(result: Record<string, unknown>, listed: Record<string, unknown> | null, scope: EstateUnitScope): VisibleRelease {
  if (result['isError'] === true) return { ok: true, result, dropped: 0, withheld: 0 };
  const content = result['content'];
  if (!Array.isArray(content)) return { ok: false, reason: 'mcp:estate/memory.recall answered no content the relay can check' };
  if (listed === null || listed['isError'] === true) return { ok: false, reason: "mcp:estate/memory.recall cannot be checked: the run's memory list did not answer, so the answer is withheld" };
  const mine = releaseRunMemories(listed, scope);
  if (!mine.ok) return { ok: false, reason: `mcp:estate/memory.recall cannot be checked: ${mine.reason}` };
  const allowed = new Set<string>();
  for (const block of mine.result['content'] as unknown[]) {
    const payload = jsonBlock(block);
    const items = isRecord(payload) && Array.isArray(payload['items']) ? payload['items'] : [];
    for (const m of items) {
      if (!isRecord(m) || typeof m['memory_id'] !== 'string') continue;
      allowed.add(m['memory_id']);
      allowed.add(recallNodeId(m['memory_id']));
    }
  }
  let dropped = 0;
  let withheld = 0;
  const checked: unknown[] = [];
  for (const block of content) {
    const payload = jsonBlock(block);
    const items = isRecord(payload) && Array.isArray(payload['items']) ? payload['items'] : null;
    if (items === null) {
      dropped += 1;
      continue;
    }
    const kept = items.filter((m) => isRecord(m) && typeof m['memory_id'] === 'string' && allowed.has(m['memory_id']));
    dropped += items.length - kept.length;
    withheld += items.length - kept.length;
    checked.push({ type: 'text', text: JSON.stringify({ items: kept }) });
  }
  if (checked.length === 0) return { ok: false, reason: 'mcp:estate/memory.recall answered nothing the relay can check, so the answer is withheld' };
  return { ok: true, result: { content: checked, isError: false }, dropped, withheld };
}

/** A content block's JSON payload, or null when it is not a text block holding JSON. */
function jsonBlock(block: unknown): unknown {
  if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') return null;
  try {
    return JSON.parse(block['text']);
  } catch {
    return null;
  }
}

/**
 * (crew#2130) `proposal.list` releases only the proposals this run filed: an item whose `provenance.run_id` (stamped by
 * the estate server from the unit, never from args) is `runId`. Every other item is dropped, a block that is not a
 * JSON `{proposals: [...]}` is dropped, and an answer with nothing it can check is withheld (fail closed). The envelope
 * is rebuilt from the checked blocks alone. A tool error passes as it is.
 */
export function releaseOwnProposals(result: Record<string, unknown>, runId: string): VisibleRelease {
  if (result['isError'] === true) return { ok: true, result, dropped: 0, withheld: 0 };
  const content = result['content'];
  if (!Array.isArray(content)) return { ok: false, reason: 'mcp:estate/proposal.list answered no content the relay can check' };
  let dropped = 0;
  let withheld = 0;
  const checked: unknown[] = [];
  for (const block of content) {
    const payload = jsonBlock(block);
    const items = isRecord(payload) && Array.isArray(payload['proposals']) ? payload['proposals'] : null;
    if (items === null) {
      dropped += 1;
      continue;
    }
    const kept = items.filter((p) => isRecord(p) && isRecord(p['provenance']) && p['provenance']['run_id'] === runId);
    dropped += items.length - kept.length;
    withheld += items.length - kept.length;
    checked.push({ type: 'text', text: JSON.stringify({ proposals: kept }) });
  }
  if (checked.length === 0) return { ok: false, reason: 'mcp:estate/proposal.list answered nothing the relay can check, so the answer is withheld' };
  return { ok: true, result: { content: checked, isError: false }, dropped, withheld };
}

/** What {@link releaseVisible} decided: the result to hand back (possibly narrowed), or a withhold. */
/** `dropped` counts every block and record left out; `withheld` only the records (items, nodes, edges) the visible set
 *  left out, never a diagnostics block the relay cannot check (crew#1442: what a call record reports as withheld). */
export type VisibleRelease = { ok: true; result: Record<string, unknown>; dropped: number; withheld: number } | { ok: false; reason: string };

/**
 * The release re-check of a knowledge read (module doc): every record is checked against `visible`, read again just
 * before release. A tool error (estate's own words, no record) passes as it is.
 */
export function releaseVisible(tool: string, result: Record<string, unknown>, visible: ReadonlySet<string>): VisibleRelease {
  if (!ESTATE_VISIBLE_TOOLS.has(tool) || result['isError'] === true) return { ok: true, result, dropped: 0, withheld: 0 };
  const content = result['content'];
  if (!Array.isArray(content)) return { ok: false, reason: `mcp:estate/${tool} answered no content the relay can check` };
  let dropped = 0;
  let withheld = 0;
  const checked: unknown[] = [];
  for (const block of content) {
    // A block the relay cannot check (not JSON text, or not an object: a diagnostics line) is dropped, never passed.
    let payload: unknown = null;
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      try {
        payload = JSON.parse(block['text']);
      } catch {
        payload = null;
      }
    }
    if (!isRecord(payload)) {
      dropped += 1;
      continue;
    }
    if (tool === 'knowledge.recall' || tool === 'knowledge.recall_about_code') {
      const items = Array.isArray(payload['items']) ? payload['items'] : null;
      if (items === null) return { ok: false, reason: `mcp:estate/${tool} answered no items list, so the answer is withheld` };
      const kept = items.filter((i) => isRecord(i) && within(i, visible));
      dropped += items.length - kept.length;
      withheld += items.length - kept.length;
      // Only the checked list leaves: any other field estate might add is not passed unchecked.
      payload = { items: kept };
    } else if (tool === 'knowledge.source_catalog') {
      const id = payload['sourceId'];
      if (typeof id !== 'string' || !visible.has(`source:${id}`)) {
        return { ok: false, reason: 'no visible catalog for that source: a person has not let this project see it' };
      }
    } else {
      const nodes = Array.isArray(payload['nodes']) ? payload['nodes'] : null;
      const edges = Array.isArray(payload['edges']) ? payload['edges'] : null;
      if (nodes === null || edges === null) return { ok: false, reason: 'mcp:estate/knowledge.neighbors answered no nodes and edges, so the answer is withheld' };
      // A node is addressed by (store, id); one with either missing is dropped, never aliased.
      const key = (n: unknown): string | null => (isRecord(n) && typeof n['store'] === 'string' && typeof n['id'] === 'string' ? `${n['store']}\u0000${n['id']}` : null);
      const keptNodes = nodes.filter((n) => isRecord(n) && key(n) !== null && within(n, visible));
      const ids = new Set(keptNodes.map((n) => key(n) as string));
      const linked = (e: unknown): boolean => {
        const k = key(e);
        return k !== null && ids.has(k);
      };
      const keptEdges = edges.filter((e) => isRecord(e) && linked(e['from']) && linked(e['to']) && (!isRecord(e['meta']) || within({ deps: e['meta']['deps'] ?? [] }, visible)));
      dropped += nodes.length - keptNodes.length + edges.length - keptEdges.length;
      withheld += nodes.length - keptNodes.length + edges.length - keptEdges.length;
      payload = { nodes: keptNodes, edges: keptEdges, truncated: payload['truncated'] === true };
    }
    checked.push({ type: 'text', text: JSON.stringify(payload) });
  }
  if (checked.length === 0) return { ok: false, reason: `mcp:estate/${tool} answered nothing the relay can check, so the answer is withheld` };
  // The released envelope is built, not copied: a second copy of the records (`structuredContent`, or any field
  // the relay does not know) never rides along unchecked.
  return { ok: true, result: { content: checked, isError: false }, dropped, withheld };
}
