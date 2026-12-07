/**
 * Tracker links (DES-PM-001 §3.3): which trackers (one project inside one tenant of a registered PM system) are
 * linked to which studio projects and repos. Every route is a HUMAN's only: any other actor, whatever its trust, gets
 * 403 `tracker_links_human_only` (the rule of `knowledge/gate/routes.ts`): a link says "this work is tracked there",
 * and it widens what a project's agents may read.
 *
 *   GET    /tracker-links?project=&repo=   the links of a project and/or a repo (with both: a run's tracker set)
 *   POST   /tracker-links                  link a tracker (a direct live lookup first); 201, or 200 when it exists
 *   DELETE /tracker-links/:id              unlink; the tracker's last link retires it (its estate documents go)
 *   GET    /sources/:name/trackers         one page of the projects the source lists NOW (a person's live read)
 *
 * The links live on the PM source's registry entry (`trackers[]`), written in one registry mutation (a generation,
 * an atomic rename), audited `knowledge.source.tracker_linked` / `tracker_unlinked`, then projected into estate.
 * Access follows the registry at once (the gate reads it on every call); Understand follows the projection.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from '../../zod.js';

import { API_PREFIX } from '../../api/api-prefix.js';
import { trustAtLeast } from '../../api/auth.js';
import type { Actor, SourceTrackersResponse, TrackerIssuesResponse, TrackerLink, TrackerLinksResponse } from '../../core/types.js';
import { MCP_SERVER_NAME_RE } from '../../mcp/classify.js';
import { configOf, normalizeRegistryFile, pmDescriptorHash } from '../../mcp/registry.js';
import { McpRegistryCorruptError, type McpRegistryStore } from '../../mcp/registry-store.js';
import { DEFAULT_PROJECT_ID } from '../../projects/default-project.js';
import { agentMay } from '../gate/access.js';
import { type PmSystem, type StoredTracker, type TrackerLinkTarget, type TrackerStructure, trackerIdOf, trackerLinkIdOf, trackersOf } from '../registry/entry.js';
import { bindingInForce, type PickerIo, profileFor, toolArgs } from './bindings.js';
import { type PmGate, pickerIo, projectOptsVia } from './gate-pm.js';
import { keyFamily, takenRef } from './issues.js';
import type { PickerFound, PickerPage, PmProfile } from './profiles/types.js';
import { type PmEntry, pmEntriesOf } from './set.js';
import { PROJECTION_UNKNOWN, type TrackerProjectionLookup, trackerLinkView } from './view.js';

const V = API_PREFIX;

export interface TrackerRouteDeps {
  store?: Pick<McpRegistryStore, 'read' | 'mutate'>;
  pm?: Pick<PmGate, 'personCall' | 'personOp' | 'vendorRead' | 'trackerSet'>;
  projects: {
    get(id: string): Promise<{ id: string; name: string; status: string } | null>;
    /** The live `crew.repo` members of a project. */
    repos(projectId: string): Promise<string[]>;
    /** The projects a repo is a live member of. */
    ofRepo(repoId: string): Promise<string[]>;
    /** Every registered repo id. */
    allRepos(): Promise<string[]>;
  };
  audit: { record(action: string, actor: Actor, fields?: { runId?: string; detail?: Record<string, unknown> }): unknown };
  actorOf: (req: FastifyRequest) => Actor;
  /** Whether estate holds each tracker's links (the projector). */
  projection?: TrackerProjectionLookup;
  /** A tracker's links changed: project it (the projector reconciles). */
  changed?: (sourceName: string, trackerId: string) => void;
}

const isHuman = (a: Actor): boolean => a.kind === 'human';
const isHumanOperator = (a: Actor): boolean => a.kind === 'human' && trustAtLeast(a, 'operator');

function humanOnly(reply: FastifyReply, actor: Actor): FastifyReply {
  return reply.code(403).send({ error: `only a person links trackers to projects and repos, or reads a tracker source's projects; you are ${actor.kind}/${actor.trust}`, code: 'tracker_links_human_only' });
}

const TargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project'), id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/) }),
  z.strictObject({ kind: z.literal('repo'), id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/) }),
]);

export const CreateTrackerLinkSchema = z.strictObject({
  source: z.string().min(1).max(63),
  tenant: z.string().min(1).max(256),
  key: z.string().min(1).max(201),
  target: TargetSchema,
});

const ListQuery = z.strictObject({ project: z.string().min(1).max(128).optional(), repo: z.string().min(1).max(128).optional() });
const IssuesQuery = z.strictObject({ project: z.string().min(1).max(128).optional(), repo: z.string().min(1).max(128).optional(), q: z.string().max(200).optional() });
const SourceTrackersQuery = z.strictObject({ q: z.string().max(200).optional(), cursor: z.string().max(400).optional(), tenant: z.string().max(256).optional() });

/** A Jira project key, or a GitHub `owner/repo`: one key names one project (no wildcard, JQL or whole site). */
export function validTrackerKey(system: string, key: string): boolean {
  return profileFor(system as PmSystem)?.picker.validKey(key) ?? false;
}

/** At most this many links per tracker (estate's per-document link bound). */
export const TRACKER_LINKS_MAX = 200;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

type Fail = { ok: false; code: string; reason: string };

/** The picker of `e`'s profile, with the gate's io for it (DES-2011 §1.2): a person's own reads only. */
function pickerOf(pm: Pick<PmGate, 'personCall' | 'personOp'>, e: PmEntry): { picker: PmProfile['picker']; io: PickerIo } | null {
  const io = pickerIo(pm, e);
  const profile = profileFor(e.system);
  return io === null || profile === null ? null : { picker: profile.picker, io };
}

const noProfile = (e: PmEntry): Fail => ({ ok: false, code: 'tracker_unknown', reason: `${e.name} is a ${e.system} source, which crew has no tracker picker for` });

/** The picker route's cursor, decoded to a profile's own position object; `null` when it is none of the shapes a profile pages by. */
export function decodePickerCursor(c: string | undefined): Record<string, unknown> | null {
  if (c === undefined || c === '') return {};
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as unknown;
    if (!isObj(v)) return null;
    // Only this route's own shapes: whole, non-negative offsets (`t`, `s`) or a page from 1 (`p`).
    const keys = Object.keys(v);
    const nat = (x: unknown, min: number): boolean => typeof x === 'number' && Number.isInteger(x) && x >= min && x <= 1_000_000;
    if (keys.every((k) => k === 't' || k === 's') && (v['t'] === undefined || nat(v['t'], 0)) && (v['s'] === undefined || nat(v['s'], 0))) return v;
    if (keys.length === 1 && keys[0] === 'p' && nat(v['p'], 1)) return v;
    // A GitLab page: the vendor's own `after` cursor, bounded as the GitLab picker sends it.
    if (keys.length === 1 && keys[0] === 'after' && typeof v['after'] === 'string' && v['after'].length >= 1 && v['after'].length <= 200) return v;
    return null;
  } catch {
    return null;
  }
}

/** One page of the projects a PM source lists now. */
export async function listSourceTrackers(pm: Pick<PmGate, 'personCall' | 'personOp'>, e: PmEntry, q: string, cursor: Record<string, unknown>, onlyTenant: string | null): Promise<PickerPage> {
  const p = pickerOf(pm, e);
  return p === null ? noProfile(e) : p.picker.list(p.io, q, cursor, onlyTenant);
}

/** The direct live lookup a link needs (§3.3): the tracker's label, or why it cannot be linked. */
export async function lookupTracker(pm: Pick<PmGate, 'personCall' | 'personOp'>, e: PmEntry, tenant: string, key: string): Promise<PickerFound> {
  const p = pickerOf(pm, e);
  return p === null ? { ...noProfile(e), status: 422 } : p.picker.lookup(p.io, tenant, key);
}

/**
 * A tracker's value-free structure (§3.4): its issue types and workflow states, mapped to todo/doing/done. Read at
 * link time, best-effort: a tool the server lacks, or an answer this cannot read, leaves that part empty.
 */
export async function readStructure(pm: Pick<PmGate, 'personCall' | 'personOp'>, e: PmEntry, tenant: string, key: string): Promise<TrackerStructure> {
  const p = pickerOf(pm, e);
  return p === null ? { issueTypes: [], states: [], fields: [] } : p.picker.structure(p.io, tenant, key);
}

/** Every link of every PM entry, as stored, with its entry and tracker. */
function allLinks(entries: readonly PmEntry[]): Array<{ e: PmEntry; t: StoredTracker; l: StoredTracker['links'][number] }> {
  const out: Array<{ e: PmEntry; t: StoredTracker; l: StoredTracker['links'][number] }> = [];
  for (const e of entries) for (const t of e.trackers) for (const l of t.links) out.push({ e, t, l });
  return out;
}


export function registerTrackerRoutes(app: FastifyInstance, deps: TrackerRouteDeps): void {
  const projection = deps.projection ?? PROJECTION_UNKNOWN;
  const view = (x: { e: PmEntry; t: StoredTracker; l: StoredTracker['links'][number] }): TrackerLink => trackerLinkView({ id: x.e.id, name: x.e.name, system: x.e.system }, x.t, x.l, projection);
  const entries = async (): Promise<PmEntry[]> => pmEntriesOf(await deps.store!.read());

  app.get(
    `${V}/tracker-links`,
    { config: { manifest: { responseType: 'TrackerLinksResponse', statusCodes: [200, 400, 403, 503] } } },
    async (req, reply) => {
      const actor = deps.actorOf(req);
      if (!isHuman(actor)) return humanOnly(reply, actor);
      const q = ListQuery.safeParse(req.query ?? {});
      if (!q.success || (q.data.project === undefined && q.data.repo === undefined)) return reply.code(400).send({ error: 'name ?project=<id>, ?repo=<id>, or both', code: 'bad_request' });
      if (deps.store === undefined) return reply.code(503).send({ error: 'the connector registry is not available on this daemon', code: 'registry_unavailable' });
      let es: PmEntry[];
      try {
        es = await entries();
      } catch (err) {
        if (err instanceof McpRegistryCorruptError) return reply.code(503).send({ error: err.message, code: 'registry_corrupt' });
        throw err;
      }
      const { project, repo } = q.data;
      const all = allLinks(es);
      const own = (t: TrackerLinkTarget): boolean => (project !== undefined ? t.kind === 'project' && t.id === project : t.kind === 'repo' && t.id === repo);
      const links = all.filter((x) => own(x.l.target)).map(view);
      const viaRepos: TrackerLinksResponse['viaRepos'] = [];
      const projects: TrackerLinksResponse['projects'] = [];
      const agents: TrackerLinksResponse['agents'] = [];
      if (project !== undefined) {
        const repos = new Set<string>();
        try {
          for (const r of await deps.projects.repos(project)) repos.add(r);
        } catch {
          // a membership read that fails shows the project's own links only
        }
        if (repo !== undefined) repos.add(repo);
        for (const x of all) if (x.l.target.kind === 'repo' && repos.has(x.l.target.id)) viaRepos.push({ ...view(x), viaRepo: x.l.target.id });
        const named = new Set([...links, ...viaRepos].map((l) => l.source));
        for (const e of es.filter((x) => named.has(x.name))) {
          const src = { enabled: e.enabled, queryable: true };
          agents.push({ source: e.name, see: agentMay(e.access, src, project, 'see'), query: agentMay(e.access, src, project, 'query') });
        }
      } else if (repo !== undefined) {
        try {
          for (const id of await deps.projects.ofRepo(repo)) {
            const p = await deps.projects.get(id).catch(() => null);
            if (p !== null) projects.push({ id: p.id, name: p.name });
          }
        } catch {
          // the reverse read is unavailable: the card says nothing about reach
        }
      }
      const body: TrackerLinksResponse = { target: { ...(project !== undefined ? { project } : {}), ...(repo !== undefined ? { repo } : {}) }, links, viaRepos, projects, agents };
      return body;
    },
  );

  /** (crew#2108) Whether every word of `text` is in the issue's title or body (any letter case: GitHub's own search reads
   *  both) or names it: its key as the picker shows it (`owner/app#12`), or its number (`12`; `#12` names only the
   *  number, so `#1` is not `#10`). A quoted phrase counts as its words. `text` is the person's words as typed: nothing
   *  of it is sent, so it keeps the `/` and `:` the query sanitizer drops (`owner/app#12`, `node:test`). */
  const wordsMatch = (key: string, words: string, text: string): boolean => {
    const number = /#(\d+)$/.exec(key)?.[1] ?? null;
    const lower = words.toLowerCase();
    return text
      .toLowerCase()
      .replace(/"/g, ' ')
      .split(/\s+/)
      .filter((w) => w !== '')
      .every((w) => w === key.toLowerCase() || (/^#\d+$/.test(w) ? w.slice(1) === number : lower.includes(w) || w === number));
  };

  // §6 step 1: the issues of a launch's tracker set, for "Start a job from an issue" (a person's live read, bound).
  app.get(
    `${V}/tracker-links/issues`,
    { config: { manifest: { responseType: 'TrackerIssuesResponse', statusCodes: [200, 400, 403, 503] } } },
    async (req, reply) => {
      const actor = deps.actorOf(req);
      // A live read with the source's credential, like the picker and the link lookup: a human operator's.
      if (!isHumanOperator(actor)) return humanOnly(reply, actor);
      const q = IssuesQuery.safeParse(req.query ?? {});
      if (!q.success || (q.data.project === undefined && q.data.repo === undefined)) return reply.code(400).send({ error: 'name ?project=<id>, ?repo=<id>, or both', code: 'bad_request' });
      if (deps.store === undefined || deps.pm === undefined) return reply.code(503).send({ error: 'the connector registry is not available on this daemon', code: 'registry_unavailable' });
      const pm = deps.pm;
      const es = await entries();
      const set = await pm.trackerSet({ projectId: q.data.project ?? null, repoId: q.data.repo ?? null }, es);
      const text = (q.data.q ?? '').replace(/[^\w\s.#-]/g, ' ').replace(/\s+/g, ' ').trim();
      const out: TrackerIssuesResponse['trackers'] = [];
      for (const t of set.slice(0, 10)) {
        const e = es.find((x) => x.id === t.sourceId)!;
        const row: TrackerIssuesResponse['trackers'][number] = {
          trackerId: t.trackerId,
          source: t.source,
          system: t.system,
          tenant: t.tenant,
          key: t.key,
          label: t.label,
          ...(t.tenantLabel !== null ? { tenantLabel: t.tenantLabel } : {}),
          via: t.via.find((v) => v.kind === 'project') ?? t.via[0]!,
          issues: [],
        };
        out.push(row);
        if (!agentMay(e.access, { enabled: e.enabled, queryable: true }, q.data.project ?? null, 'query')) {
          row.error = 'query_off';
          continue;
        }
        const profile = profileFor(e.system)!;
        const tool = profile.tools.search.tool;
        const stored = e.record.tools.find((x) => x.name === tool && x.present);
        const binding = stored === undefined ? null : bindingInForce(e.system, stored);
        if (binding === null) {
          row.error = 'tool_unbound';
          continue;
        }
        // One read of the search tool, projected to the picker's issues with the words each can be matched on.
        const read = async (words: string) => {
          const args = toolArgs(profile.tools.search, profile.issue.searchArgs(words, t));
          const prepared = args.ok ? binding.bindArgs(args.args, [{ trackerId: t.trackerId, tenant: t.tenant, key: t.key, siteHost: t.siteHost }]) : args;
          if (!prepared.ok) return { error: prepared.code };
          const r = await pm.vendorRead(e, tool, prepared.args, 'person');
          const answered = r.ok ? binding.project(r.result, prepared, await projectOptsVia(pm, e, r.credential)) : null;
          if (answered === null || !answered.ok) return { error: 'unavailable' };
          const p = r.ok && r.scrub !== undefined ? { ...answered, items: r.scrub(answered.items) } : answered;
          // A key two trackers of this set share is qualified, so the reference a launch takes is never ambiguous.
          return {
            listed: p.items.map((i) => {
              const shown = profile.issue.view(i.value);
              const issue = { key: i.ref, ref: takenRef(t, set, i.ref), title: String(shown.title ?? ''), state: shown.state };
              return { issue, words: `${issue.title}\n${typeof shown.body === 'string' ? shown.body : ''}` };
            }),
          };
        };
        // (crew#2108) A profile whose search tool is no keyword search (GitHub's is semantic) still sends the words to it,
        // as before, and also lists with no text and matches the words here: the search's own hits first, all of them in
        // its order (main's answer), then the word matches not among them, up to 20.
        const here = profile.issue.wordsMatchedHere === true;
        const asked = here && text === '' ? null : await read(text);
        if (asked !== null && 'error' in asked) {
          row.error = asked.error;
          continue;
        }
        if (!here) {
          row.issues = asked!.listed.map((i) => i.issue);
          continue;
        }
        const all = await read('');
        const sem = (asked?.listed ?? []).map((i) => i.issue);
        if ('error' in all) {
          // The semantic read is main's answer: kept, and the row says the rest could not be listed.
          row.error = all.error;
          row.issues = sem;
          continue;
        }
        const seen = new Set(sem.map((i) => i.key));
        const matched = all.listed.filter((i) => !seen.has(i.issue.key) && wordsMatch(i.issue.key, i.words, q.data.q ?? '')).map((i) => i.issue);
        row.issues = [...sem, ...matched.slice(0, Math.max(0, 20 - sem.length))];
      }
      const body: TrackerIssuesResponse = { trackers: out };
      return body;
    },
  );

  app.post(
    `${V}/tracker-links`,
    { config: { manifest: { requestType: 'CreateTrackerLinkBody', responseType: 'TrackerLink', statusCodes: [200, 201, 400, 403, 404, 409, 422, 503] } } },
    async (req, reply) => {
      const actor = deps.actorOf(req);
      if (!isHumanOperator(actor)) return humanOnly(reply, actor);
      const parsed = CreateTrackerLinkSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), code: 'bad_request' });
      if (deps.store === undefined || deps.pm === undefined) return reply.code(503).send({ error: 'the connector registry is not available on this daemon', code: 'registry_unavailable' });
      const b = parsed.data;
      if (!MCP_SERVER_NAME_RE.test(b.source)) return reply.code(404).send({ error: `no source named ${b.source}`, code: 'source_not_found' });
      const file = normalizeRegistryFile(await deps.store.read());
      const rec = file.servers.find((s) => s.name === b.source);
      if (rec === undefined) return reply.code(404).send({ error: `no source named ${b.source}`, code: 'source_not_found' });
      const e = pmEntriesOf(file).find((x) => x.name === b.source);
      if (e === undefined) return reply.code(409).send({ error: `${b.source} is not a project-management source`, code: 'not_a_tracker' });
      if (b.target.kind === 'project') {
        if (b.target.id === DEFAULT_PROJECT_ID) return reply.code(409).send({ error: 'trackers link to a real project, not the synthesised Unfiled one', code: 'default_project' });
        const p = await deps.projects.get(b.target.id).catch(() => null);
        if (p === null) return reply.code(404).send({ error: `no project ${b.target.id}`, code: 'project_not_found' });
        if (p.status === 'archived') return reply.code(409).send({ error: `${p.name} is archived`, code: 'project_archived' });
      } else if (!(await deps.projects.allRepos()).includes(b.target.id)) {
        return reply.code(404).send({ error: `no repo ${b.target.id}`, code: 'repo_not_found' });
      }
      const found = await lookupTracker(deps.pm, e, b.tenant, b.key);
      if (!found.ok) return reply.code(found.status).send({ error: found.reason, code: found.code, ...(found.cause !== undefined ? { cause: found.cause } : {}) });
      const structure = await readStructure(deps.pm, e, b.tenant, found.key);
      const trackerId = trackerIdOf(e.id, b.tenant, found.key);
      const target: TrackerLinkTarget = b.target.kind === 'project' ? { kind: 'project', id: b.target.id } : { kind: 'repo', id: b.target.id };
      const linkId = trackerLinkIdOf(trackerId, target);
      const stamp = new Date().toISOString();
      let out: { created: boolean; tracker: StoredTracker; link: StoredTracker['links'][number] } | { gone: true } | { full: true } | { clash: string };
      try {
        out = await deps.store.mutate((f) => {
          const s = f.servers.find((x) => x.name === b.source);
          // Saved again as another entry (a new id), or re-pointed at another server, since the lookup: nothing is linked.
          if (s === undefined || s.id !== e.id || pmDescriptorHash(configOf(s)) !== pmDescriptorHash(configOf(e.record))) return { gone: true as const };
          // (crew#2011 P4, DES-2011 §6) Every key-family system reads the same `KEY-N`: a key another family's tracker
          // already links to this target would make one reference name two issues. Two trackers of ONE system (one
          // key on two Jira sites) stay allowed: a launch qualifies those (`<source>@<site>:KEY-N`).
          if (keyFamily(e.system)) {
            const other = pmEntriesOf(f).find((x) => x.system !== e.system && keyFamily(x.system) && x.trackers.some((t) => t.key === found.key && t.links.some((l) => l.target.kind === target.kind && l.target.id === target.id)));
            if (other !== undefined) return { clash: other.name };
          }
          const trackers = trackersOf(s);
          let t = trackers.find((x) => x.id === trackerId);
          if (t === undefined) {
            t = { id: trackerId, tenant: b.tenant, tenantLabel: found.tenantLabel, siteHost: found.siteHost ?? null, key: found.key, label: found.label, links: [], structure };
            trackers.push(t);
          } else {
            t.structure = structure;
            t.label = found.label;
            if (found.tenantLabel !== null) t.tenantLabel = found.tenantLabel;
            if (found.siteHost != null) t.siteHost = found.siteHost;
          }
          // estate bounds a document's links (200): one tracker holds at most TRACKER_LINKS_MAX.
          if (!t.links.some((l) => l.id === linkId) && t.links.length >= TRACKER_LINKS_MAX) return { full: true as const };
          let link = t.links.find((l) => l.id === linkId);
          const created = link === undefined;
          if (link === undefined) {
            link = { id: linkId, target, linkedAt: stamp, linkedBy: actor.id };
            t.links.push(link);
          }
          s.trackers = trackers;
          if (s.retired !== undefined) s.retired = s.retired.filter((r) => r.id !== trackerId);
          s.updatedAt = stamp;
          return { created, tracker: structuredClone(t), link: structuredClone(link) };
        });
      } catch (err) {
        if (err instanceof McpRegistryCorruptError) return reply.code(503).send({ error: err.message, code: 'registry_corrupt' });
        throw err;
      }
      if ('gone' in out) return reply.code(409).send({ error: `${b.source} was removed or saved again while linking; nothing was linked: try again`, code: 'source_changed' });
      if ('full' in out) return reply.code(409).send({ error: `${found.key} already has ${TRACKER_LINKS_MAX} links`, code: 'too_many_links' });
      if ('clash' in out) {
        return reply.code(409).send({ error: `${out.clash} already links ${found.key} to this ${target.kind}, so a reference like ${found.key}-1 would name an issue of both: ${b.source} cannot link ${found.key} here`, code: 'tracker_key_ambiguous' });
      }
      if (out.created) deps.audit.record('knowledge.source.tracker_linked', actor, { detail: { source: b.source, tenant: b.tenant, key: found.key, target } });
      // Projected either way: a link made again may carry a new label.
      deps.changed?.(b.source, trackerId);
      return reply.code(out.created ? 201 : 200).send(view({ e, t: out.tracker, l: out.link }));
    },
  );

  app.delete<{ Params: { id: string } }>(
    `${V}/tracker-links/:id`,
    { config: { manifest: { statusCodes: [204, 403, 404, 503] } } },
    async (req, reply) => {
      const actor = deps.actorOf(req);
      if (!isHumanOperator(actor)) return humanOnly(reply, actor);
      if (deps.store === undefined) return reply.code(503).send({ error: 'the connector registry is not available on this daemon', code: 'registry_unavailable' });
      const id = req.params.id;
      if (!/^tl_[0-9a-f]{16}$/.test(id)) return reply.code(404).send({ error: `no tracker link ${id}`, code: 'not_found' });
      const stamp = new Date().toISOString();
      let out: { source: string; tenant: string; key: string; target: TrackerLinkTarget; trackerId: string } | null;
      try {
        out = await deps.store.mutate((f) => {
          for (const s of normalizeRegistryFile(f).servers) {
            const trackers = trackersOf(s);
            for (const t of trackers) {
              const l = t.links.find((x) => x.id === id);
              if (l === undefined) continue;
              t.links = t.links.filter((x) => x.id !== id);
              const kept = trackers.filter((x) => x.links.length > 0);
              s.trackers = kept;
              // The tracker's last link: it is retired until estate takes its empty generation (its documents go).
              if (t.links.length === 0) s.retired = [...(s.retired ?? []).filter((r) => r.id !== t.id), { id: t.id, since: stamp }];
              s.updatedAt = stamp;
              return { source: s.name, tenant: t.tenant, key: t.key, target: l.target, trackerId: t.id };
            }
          }
          return null;
        });
      } catch (err) {
        if (err instanceof McpRegistryCorruptError) return reply.code(503).send({ error: err.message, code: 'registry_corrupt' });
        throw err;
      }
      if (out === null) return reply.code(404).send({ error: `no tracker link ${id}`, code: 'not_found' });
      deps.audit.record('knowledge.source.tracker_unlinked', actor, { detail: { source: out.source, tenant: out.tenant, key: out.key, target: out.target } });
      deps.changed?.(out.source, out.trackerId);
      return reply.code(204).send();
    },
  );

  app.get<{ Params: { name: string } }>(
    `${V}/sources/:name/trackers`,
    { config: { manifest: { responseType: 'SourceTrackersResponse', statusCodes: [200, 400, 403, 404, 409, 503] } } },
    async (req, reply) => {
      const actor = deps.actorOf(req);
      if (!isHumanOperator(actor)) return humanOnly(reply, actor);
      const q = SourceTrackersQuery.safeParse(req.query ?? {});
      const cursor = q.success ? decodePickerCursor(q.data.cursor) : null;
      if (!q.success || cursor === null) return reply.code(400).send({ error: 'q is at most 200 characters; cursor is a cursor this route answered', code: 'bad_request' });
      if (deps.store === undefined || deps.pm === undefined) return reply.code(503).send({ error: 'the connector registry is not available on this daemon', code: 'registry_unavailable' });
      if (!MCP_SERVER_NAME_RE.test(req.params.name)) return reply.code(404).send({ error: `no source named ${req.params.name}`, code: 'source_not_found' });
      const file = normalizeRegistryFile(await deps.store.read());
      if (!file.servers.some((s) => s.name === req.params.name)) return reply.code(404).send({ error: `no source named ${req.params.name}`, code: 'source_not_found' });
      const e = pmEntriesOf(file).find((x) => x.name === req.params.name);
      if (e === undefined) return reply.code(409).send({ error: `${req.params.name} is not a project-management source`, code: 'not_a_tracker' });
      const page = await listSourceTrackers(deps.pm, e, q.data.q ?? '', cursor, q.data.tenant ?? null);
      // `cause` is the lister's own class (vendor_error, unknown_shape, unavailable, secret_missing, …): the reason names it.
      if (!page.ok) return reply.code(503).send({ error: page.reason, code: 'source_unavailable', cause: page.code });
      const links = allLinks([e]);
      const body: SourceTrackersResponse = {
        name: e.name,
        trackers: page.rows.map((r) => ({
          ...r,
          links: links.filter((x) => x.t.tenant === r.tenant && x.t.key.toLowerCase() === r.key.toLowerCase()).map(view),
        })),
        next: page.next,
      };
      return body;
    },
  );
}
