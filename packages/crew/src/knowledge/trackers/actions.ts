/**
 * Governed actions on a run's issues (DES-PM-001 §5, §6 step 4; DES-KNOWLEDGE-DATA-001 §11): a comment, a
 * transition, or both on one card, at the deliver gate ("Comment on PROJA-123 and move it to In Review?"). In v1
 * every action ASKS: nothing here runs unasked, and no agent reaches it.
 *
 *   GET  /runs/:id/tracker-actions   HUMAN   the issues the run addresses, each with the link that still admits it
 *   POST /runs/:id/tracker-actions   HUMAN   without `confirm`: the card and its `actionHash`, nothing sent;
 *                                            with `confirm` = that hash: exactly that, as the registered identity
 *
 * The issue must be in the run's tracker set NOW (its project's links and its repos', under the source's switches),
 * read from the registry and the engine's memberships on each call; an issue outside it has no card (404
 * `issue_not_in_tracker_set`). The card names what would be posted, as whom, from and to which state (mapped to
 * todo/doing/done), and the link that admits the issue. A confirm is judged against a card rebuilt NOW: a card that
 * changed (another identity, the state moved, the link removed) is 409 `card_changed` and nothing is sent.
 * Recorded against the run (`<state home>/mcp/tracker-actions.ndjson`) and audited `knowledge.tracker.action`.
 */

import { createHash } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from '../../zod.js';

import { API_PREFIX } from '../../api/api-prefix.js';
import { trustAtLeast } from '../../api/auth.js';
import type { Actor, RunTrackerIssuesResponse, TrackerActionCard, TrackerActionResponse } from '../../core/types.js';
import { canonicalJson } from '../../mcp/classify.js';
import { configOf, pmDescriptorHash } from '../../mcp/registry.js';
import { mcpStateDir, type McpRegistryStore } from '../../mcp/registry-store.js';
import { bindingInForce } from './bindings.js';
import type { TrackerAddresses } from './addresses.js';
import { type PmGate, projectOptsVia } from './gate-pm.js';
import { adoRef, ambiguousWords, candidatesFor, githubRef, gitlabRefs, jiraRefs, pmRegistered, takenRef, type PmRef } from './issues.js';
import { profileFor, readPayload, toolArgs } from './bindings.js';
import { linkedSetOf, type PmEntry, pmEntriesOf, type TrackerSetEntry, trackerSetOf, unitRepos } from './set.js';

const V = API_PREFIX;
export const ACTION_COMMENT_MAX = 8_000;

export interface TrackerActionDeps {
  store?: Pick<McpRegistryStore, 'read'>;
  pm?: Pick<PmGate, 'vendorRead' | 'personOp'>;
  addresses?: Pick<TrackerAddresses, 'of'>;
  /** The run's project and repo, as the engine recorded them; `null` = no such run. */
  runScope: (runId: string) => Promise<{ projectId: string | null; repoId: string | null } | null>;
  members?: (projectId: string) => Promise<string[]>;
  audit: { record(action: string, actor: Actor, fields?: { runId?: string; detail?: Record<string, unknown> }): unknown };
  actorOf: (req: FastifyRequest) => Actor;
  /** Where the action record goes (the fenced `mcp` directory by default). */
  recordDir?: string;
  now?: () => number;
}

export const TrackerActionSchema = z.strictObject({
  // (crew#2011 G1b) A GitLab work item URL `takenRef` answers can be as long as the URLs a launch preview takes.
  issue: z.string().min(2).max(2048),
  comment: z.string().min(1).max(ACTION_COMMENT_MAX).optional(),
  transition: z.string().min(1).max(120).optional(),
  confirm: z.string().regex(/^[0-9a-f]{64}$/).optional(),
})
  .refine((b) => b.comment !== undefined || b.transition !== undefined, { error: 'name a comment, a transition, or both' });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sha = (v: unknown): string => createHash('sha256').update(canonicalJson(v)).digest('hex');
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The single JSON payload of a person read, or `null` (the rule the projectors use). */
function payload(result: Record<string, unknown>): unknown {
  const r = readPayload(result);
  return r.ok ? r.payload : null;
}

/**
 * The account a tracker answers its account tool with: the name the card shows and the id the write is pinned to.
 * GitHub `get_me`: {login}; Atlassian v2 `atlassianUserInfo`: {accountId} (the older shape: {account_id, name});
 * GitLab `get_user {me: true}`: {id, username, name} (tests/fixtures/pm/gitlab/get_user.json).
 */
export function accountOf(me: unknown): { identity: string | null; principal: string | null } {
  if (!isObj(me)) return { identity: null, principal: null };
  const identity = String(me['login'] ?? me['username'] ?? me['name'] ?? me['displayName'] ?? me['nickname'] ?? me['account_id'] ?? me['accountId'] ?? '') || null;
  const principal = String(me['account_id'] ?? me['accountId'] ?? me['id'] ?? me['login'] ?? '') || null;
  return { identity, principal };
}

/**
 * A reference as a card takes it: `PROJA-1`, `<source>:PROJA-1`, `owner/repo#42`, `#42`, and (crew#2011 G1b) a GitLab
 * project's `group/sub/project#42` or work item URL.
 */
export function parseActionIssue(raw: string, jiraKeys: ReadonlySet<string>, gitlabKeys: ReadonlySet<string> = new Set()): PmRef | null {
  const t = raw.trim();
  const j = jiraRefs(t, jiraKeys);
  if (j.length === 1 && j[0]!.ref === t) return j[0]!;
  const a = adoRef(t);
  if (a !== null) return a;
  const g = gitlabRefs(t, gitlabKeys);
  if (g.length === 1 && g[0]!.ref === t) return g[0]!;
  // (crew#2011 G1b) A github.com issue URL, the form `takenRef` answers for a GitHub issue whose path GitLab shares.
  const u = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9][0-9]{0,9})$/i.exec(t);
  if (u !== null) return { system: 'github', ref: t, repo: u[1]!.toLowerCase(), number: Number(u[2]), source: null, githubOnly: true };
  return githubRef(t);
}

/** The run's tracker set and the one tracker an issue reference names in it, or why there is none. */
async function admit(
  deps: TrackerActionDeps,
  runId: string,
  issue: string,
): Promise<{ ok: true; entries: PmEntry[]; set: TrackerSetEntry[]; t: TrackerSetEntry; e: PmEntry; ref: PmRef; scope: { projectId: string | null; repoId: string | null } } | { ok: false; status: number; code: string; error: string }> {
  const scope = await deps.runScope(runId);
  if (scope === null) return { ok: false, status: 404, code: 'run_not_found', error: `no run ${runId}` };
  const entries = pmEntriesOf(await deps.store!.read());
  const known = pmRegistered(entries);
  const ref = parseActionIssue(issue, known.jiraKeys, known.gitlabKeys);
  if (ref === null) return { ok: false, status: 404, code: 'issue_not_in_tracker_set', error: `${issue} is not an issue of this run's trackers` };
  const set = trackerSetOf(entries, scope.projectId, await unitRepos(scope, deps.members));
  const cands = candidatesFor(ref, set, scope.repoId);
  if (cands.length === 0) return { ok: false, status: 404, code: 'issue_not_in_tracker_set', error: `${issue} is not in this run's tracker set (its project's links and its repositories'), so it has no card` };
  if (cands.length > 1) return { ok: false, status: 409, code: 'ambiguous', error: ref.system === 'jira' ? `${cands.length} linked trackers have ${issue}: name it as <source>:${issue} or <source>@<site>:${issue}` : ref.system === 'ado' ? `${cands.length} Azure DevOps projects are linked to this run's project and repositories: a person unlinks all but one` : ambiguousWords(cands) };
  const t = cands[0]!;
  const e = entries.find((x) => x.id === t.sourceId)!;
  return { ok: true, entries, set, t, e, ref, scope };
}

/** Whether a stored tool can be called by the person now (saved, its schema the one last seen). */
function registered(e: PmEntry, tool: string): boolean {
  const t = e.record.tools.find((x) => x.name === tool && x.present);
  // A write tool a person left off at registration (G1: writes register disabled until granted) is not called.
  return t !== undefined && t.enabled && t.schemaHash !== null && t.schemaHash === t.observedSchemaHash;
}

type Plan = { card: TrackerActionCard; hash: string; transitionId: string | null; credential: string | null };

/** Build the card from the tracker NOW (module doc). */
async function plan(deps: TrackerActionDeps, runId: string, body: z.infer<typeof TrackerActionSchema>): Promise<{ ok: true; plan: Plan; a: Extract<Awaited<ReturnType<typeof admit>>, { ok: true }> } | { ok: false; status: number; code: string; error: string }> {
  const a = await admit(deps, runId, body.issue);
  if (!a.ok) return a;
  const pm = deps.pm!;
  const { e, t, ref } = a;
  const profile = profileFor(e.system)!;
  // (crew#2011 A2) A system whose server names no signed-in account (Azure DevOps) offers no card: none could say who posts.
  const account = profile.tools.account;
  if (account === undefined) return { ok: false, status: 409, code: 'pm_writes_unavailable', error: `${e.name}: its MCP server names no signed-in account, so no card can say who would post: crew offers no governed comment or transition on it yet` };
  const key = profile.issue.key(ref.number, t);
  const linked = linkedSetOf(a.set, e.id);
  // The issue's title and state, through the bound read and its projector (the same reading an agent gets).
  const readTool = profile.tools.read.tool;
  const stored = e.record.tools.find((x) => x.name === readTool && x.present);
  const binding = stored === undefined ? null : bindingInForce(e.system, stored);
  let title: string | null = null;
  let state: string | null = null;
  let category: 'todo' | 'doing' | 'done' | null = null;
  const readArgs = toolArgs(profile.tools.read, profile.issue.readArgs(ref.number, t));
  if (binding !== null && readArgs.ok) {
    const prepared = binding.bindArgs(readArgs.args, linked);
    if (prepared.ok) {
      const r = await pm.vendorRead(e, readTool, prepared.args, 'person');
      const p = r.ok ? binding.project(r.result, prepared, await projectOptsVia(pm, e, r.credential)) : null;
      const one = p !== null && p.ok && p.items.length === 1 ? p.items[0]!.value : null;
      const v = one !== null && r.ok ? (r.scrub?.(one) ?? one) : one;
      if (v !== null) {
        const shown = profile.issue.view(v);
        title = String(shown.title ?? '') || null;
        state = shown.state;
        category = shown.category;
      }
    }
  }
  // Who the tracker will say did it.
  const whoArgs = toolArgs(account, {});
  const who = whoArgs.ok ? await pm.vendorRead(e, account.tool, whoArgs.args, 'person') : null;
  const me = who !== null && who.ok ? payload(who.result) : null;
  const { identity, principal } = accountOf(me);
  // The credential the posting account was read with: the write is sent only with the same one.
  const credential = who !== null && who.ok ? who.credential : null;
  // A card is offered only when crew could read what it acts on and as whom: nothing is approved blind.
  if (title === null || identity === null || principal === null) {
    return { ok: false, status: 503, code: 'source_unavailable', error: `${e.name} could not be read now (the issue, or the account it posts as), so no card is offered` };
  }
  let transition: TrackerActionCard['transition'];
  let transitionId: string | null = null;
  if (body.transition !== undefined) {
    // The transitions the tracker allows now, when its profile lists them (Jira); else the profile's own (GitHub).
    let listed: unknown;
    const list = profile.tools.transitions;
    if (list !== undefined && profile.actions.transitionsArgs !== undefined) {
      const built = toolArgs(list, profile.actions.transitionsArgs(ref.number, t));
      const r = !built.ok ? null : list.via === 'op' ? await pm.personOp(e, list.tool, t.tenant, built.args) : await pm.vendorRead(e, list.tool, built.args, 'person');
      listed = r !== null && r.ok ? payload(r.result) : null;
    }
    const pick = profile.actions.pickTransition(body.transition, listed, { issue: key, source: e.name });
    if (!pick.ok) return { ok: false, status: pick.status, code: pick.code, error: pick.error };
    transition = { from: state, to: pick.to, mapped: { from: category, to: pick.category } };
    transitionId = pick.id;
  }
  const via = t.via.find((v) => v.kind === 'project') ?? t.via[0]!;
  const card: TrackerActionCard = {
    runId,
    source: e.name,
    system: e.system,
    tenant: t.tenant,
    ...(t.tenantLabel !== null ? { tenantLabel: t.tenantLabel } : {}),
    issue: key,
    title,
    identity,
    ...(body.comment !== undefined ? { comment: body.comment } : {}),
    ...(transition !== undefined ? { transition } : {}),
    admittedBy: via.kind === 'project' ? { kind: 'project', id: a.scope.projectId ?? '' } : { kind: 'repo', id: via.id },
  };
  // Bound to what would act: the card, the tracker, the source's execution descriptor and the vendor principal.
  const hash = sha({ v: 1, card, sourceId: e.id, trackerId: t.trackerId, transitionId, descriptor: pmDescriptorHash(configOf(e.record)), principal, credential });
  return { ok: true, plan: { card, hash, transitionId, credential }, a };
}

async function act(deps: TrackerActionDeps, runId: string, issue: string, p: Plan, a: Extract<Awaited<ReturnType<typeof admit>>, { ok: true }>): Promise<TrackerActionResponse & { done: true }> {
  const pm = deps.pm!;
  const { e, t, ref } = a;
  /**
   * Run with the source's slot taken, immediately before a write is sent: the issue is still admitted by the same
   * tracker of the same, unchanged source, and its write tool is still saved and switched on. Sent with that entry.
   */
  const admittedFor = (tool: string) => async (): Promise<PmEntry | null> => {
    const again = await admit(deps, runId, issue).catch(() => null);
    if (again === null || !again.ok || again.t.trackerId !== t.trackerId) return null;
    if (pmDescriptorHash(configOf(again.e.record)) !== pmDescriptorHash(configOf(e.record)) || !registered(again.e, tool)) return null;
    return again.e;
  };
  const profile = profileFor(e.system)!;
  const results: Array<{ part: 'comment' | 'transition'; ok: boolean; error?: string }> = [];
  const send = async (part: 'comment' | 'transition', built: Record<string, unknown>): Promise<void> => {
    const use = profile.tools[part];
    const tool = use.tool;
    if (!registered(e, tool)) {
      results.push({ part, ok: false, error: `${e.name} has no saved, switched-on ${tool} tool: a person grants it on the source's sheet` });
      return;
    }
    const args = toolArgs(use, built);
    if (!args.ok) {
      results.push({ part, ok: false, error: args.reason });
      return;
    }
    const r = await pm.vendorRead(e, tool, args.args, 'person', admittedFor(tool), p.credential ?? undefined);
    // Done only on an answer crew can read as one: an error answered as data (the Atlassian server's `{error: true,
    // statusCode}`, often without `isError`) is a refusal, and an answer crew cannot read leaves the outcome unknown;
    // either way, nothing after it is sent.
    const answered = r.ok ? readPayload(r.result, e.name, e.system) : null;
    if (!r.ok) results.push({ part, ok: false, error: r.reason });
    else if (answered !== null && answered.ok) results.push({ part, ok: true });
    else if (answered !== null && answered.code === 'vendor_error') results.push({ part, ok: false, error: `the tracker refused the ${part} (${answered.reason})` });
    else results.push({ part, ok: false, error: `the tracker's answer to the ${part} could not be read, so crew cannot say whether it landed: check the issue` });
  };
  if (p.card.comment !== undefined) {
    await send('comment', profile.actions.commentArgs(ref.number, t, p.card.comment));
  }
  if (p.card.transition !== undefined && results.every((x) => x.ok)) {
    await send('transition', profile.actions.transitionArgs(ref.number, t, p.transitionId ?? ''));
  }
  return { done: true, card: p.card, at: new Date((deps.now ?? Date.now)()).toISOString(), results };
}

export function registerTrackerActionRoutes(app: FastifyInstance, deps: TrackerActionDeps): void {
  const humanOnly = (actor: Actor) => ({
    error: actor.kind === 'human' ? `approving an action on a tracker needs operator trust; you are ${actor.trust}` : `only a person approves an action on a tracker; you are ${actor.kind}/${actor.trust}`,
    code: 'tracker_actions_human_only',
  });
  /** Confirmations already spent (10 minutes): a double submission sends nothing twice. */
  const spent = new Map<string, { at: number; done: TrackerActionResponse }>();
  /** Confirmations being acted on now: taken before the first await, so two at once cannot both send. */
  const inFlight = new Set<string>();
  const ready = (): boolean => deps.store !== undefined && deps.pm !== undefined;

  app.get<{ Params: { id: string } }>(
    `${V}/runs/:id/tracker-actions`,
    { config: { manifest: { responseType: 'RunTrackerIssuesResponse', statusCodes: [200, 403, 404, 503] } } },
    async (req, reply) => {
      const actor = deps.actorOf(req);
      if (actor.kind !== 'human') return reply.code(403).send(humanOnly(actor));
      if (!ready() || deps.addresses === undefined) return reply.code(503).send({ error: 'this daemon has no tracker registry', code: 'registry_unavailable' });
      const scope = await deps.runScope(req.params.id);
      if (scope === null) return reply.code(404).send({ error: `no run ${req.params.id}`, code: 'run_not_found' });
      const entries = pmEntriesOf(await deps.store!.read());
      const set = trackerSetOf(entries, scope.projectId, await unitRepos(scope, deps.members));
      const body: RunTrackerIssuesResponse = {
        runId: req.params.id,
        issues: (await deps.addresses.of(req.params.id)).map((x) => {
          const t = set.find((s) => s.trackerId === x.trackerId);
          const via = t === undefined ? null : (t.via.find((v) => v.kind === 'project') ?? t.via[0] ?? null);
          return {
            issue: x.ref,
            // The reference POST takes for it: qualified when two trackers of this run's set share the key.
            ref: t === undefined ? x.ref : takenRef(t, set, x.ref),
            source: x.source,
            system: x.system,
            trackerId: x.trackerId,
            admittedBy: via === null ? null : via.kind === 'project' ? { kind: 'project' as const, id: scope.projectId ?? '' } : { kind: 'repo' as const, id: via.id },
          };
        }),
      };
      return body;
    },
  );

  app.post<{ Params: { id: string } }>(
    `${V}/runs/:id/tracker-actions`,
    { config: { manifest: { requestType: 'TrackerActionBody', responseType: 'TrackerActionResponse', statusCodes: [200, 400, 403, 404, 409, 503] } } },
    async (req, reply) => {
      const actor = deps.actorOf(req);
      if (!(actor.kind === 'human' && trustAtLeast(actor, 'operator'))) return reply.code(403).send(humanOnly(actor));
      const parsed = TrackerActionSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' });
      if (!ready()) return reply.code(503).send({ error: 'this daemon has no tracker registry', code: 'registry_unavailable' });
      const confirm = parsed.data.confirm;
      const nowMs = (deps.now ?? Date.now)();
      for (const [h, v] of spent) if (nowMs - v.at > 10 * 60_000) spent.delete(h);
      if (confirm !== undefined) {
        // Reserved synchronously, before any await: a second request with the same confirmation is refused here.
        if (inFlight.has(confirm) || spent.has(confirm)) return reply.code(409).send({ error: 'this card was already confirmed; nothing was sent again', code: 'already_done', ...(spent.has(confirm) ? { done: spent.get(confirm)!.done } : {}) });
        inFlight.add(confirm);
      }
      try {
        return await confirmOrCard(req, reply, parsed.data, actor);
      } finally {
        if (confirm !== undefined) inFlight.delete(confirm);
      }
    },
  );

  async function confirmOrCard(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, body: z.infer<typeof TrackerActionSchema>, actor: Actor): Promise<unknown> {
      const parsed = { data: body };
      const planned = await plan(deps, req.params.id, parsed.data);
      if (!planned.ok) return reply.code(planned.status).send({ error: planned.error, code: planned.code });
      if (parsed.data.confirm === undefined) {
        const answer: TrackerActionResponse = { done: false, card: planned.plan.card, actionHash: planned.plan.hash };
        return answer;
      }
      const now = (deps.now ?? Date.now)();
      for (const [h, v] of spent) if (now - v.at > 10 * 60_000) spent.delete(h);
      if (parsed.data.confirm !== planned.plan.hash) {
        return reply.code(409).send({ error: 'the card changed since it was shown (the issue, its state, the identity or the link); nothing was sent: look at it again', code: 'card_changed', card: planned.plan.card, actionHash: planned.plan.hash });
      }
      spent.set(planned.plan.hash, { at: now, done: { done: false, card: planned.plan.card, actionHash: planned.plan.hash } });
      // The approved card is recorded BEFORE anything is sent; a record that cannot be written sends nothing.
      const dir = deps.recordDir ?? mcpStateDir();
      const record = async (line: Record<string, unknown>): Promise<void> => {
        await mkdir(dir, { recursive: true });
        await appendFile(join(dir, 'tracker-actions.ndjson'), `${JSON.stringify({ runId: req.params.id, by: actor.id, actionHash: planned.plan.hash, ...line })}\n`, { mode: 0o600 });
      };
      try {
        await record({ at: new Date(now).toISOString(), state: 'approved', card: planned.plan.card });
      } catch (err) {
        spent.delete(planned.plan.hash);
        req.log.warn(`[trackers] the action record for ${req.params.id} could not be written: ${message(err)}`);
        return reply.code(503).send({ error: 'crew could not record the approval, so nothing was sent', code: 'record_unavailable' });
      }
      const done = await act(deps, req.params.id, parsed.data.issue, planned.plan, planned.a);
      spent.set(planned.plan.hash, { at: now, done });
      const detail = { source: done.card.source, system: done.card.system, issue: done.card.issue, parts: done.results, identity: done.card.identity, admittedBy: done.card.admittedBy };
      deps.audit.record('knowledge.tracker.action', actor, { runId: req.params.id, detail });
      await record({ at: done.at, state: 'done', parts: done.results }).catch((err: unknown) => req.log.warn(`[trackers] the outcome record for ${req.params.id} could not be written: ${message(err)}`));
      return done;
  }
}
