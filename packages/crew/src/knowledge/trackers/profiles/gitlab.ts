/**
 * GitLab issues (work items) through glab's own sign-in (operator order 2026-12-05; was GitLab's MCP server, crew#2011
 * G1): crew's in-process server (../gitlab-glab.ts), started for one host by the entry `wicked-crew-gitlab --hostname
 * <host>`. ONE GitLab credential, the one delivery uses; no token is built by hand, read or stored by crew.
 *
 * - The tenant is the host (gitlab.com, or a self-managed host), fixed when the entry is started (`tenant.proof:
 *   'launch'`, `ProjectOpts.launchTenant`): a source started for host A never answers for a tracker on host B.
 * - The tracker key is the project's full path, lower-cased, subgroups kept (`group/sub/project`).
 * - An item is admitted only by its own `webUrl`: `https://<tenant>/<key>/-/(issues|work_items)/<iid>`.
 *
 * Tool arguments are the server's own tools/list schemas (../gitlab-glab.ts `GITLAB_GLAB_TOOLS`), and the answers keep
 * the shapes GitLab's MCP server answered, captured on GitLab.com (tests/fixtures/pm/gitlab/), so the readers below are
 * the ones that read those.
 */

import { isObj, type LinkedTracker, listOf, payloadOf, PICKER_PAGE, pickerCursor, type PickerIo, type PmItem, PM_COMMENTS_MAX, PM_PAGE_MAX, type PmToolBinding, type ProjectOpts, readPayloadWith, refuse, str, trackerLabel, unknownShape, vendorText } from '../binding-kit.js';
import type { PickerFound, PickerPage, PmProfile, PmTrackerRef } from './types.js';

/** A host as a tracker tenant: lower-case, no port, no userinfo. */
const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * The reserved command a GitLab tracker entry names: crew answers it in process (knowledge/trackers/gitlab-glab.ts) and
 * never starts a program by it. The profile owns its tenant proof (as ado.ts `adoLaunchOrg`), so it imports nothing
 * that runs glab.
 */
export const GITLAB_GLAB_COMMAND = 'wicked-crew-gitlab';

/**
 * (crew#2083) A token prefix a self-managed GitLab's administrator set in place of `glpat-` (project and group access
 * tokens inherit it). GitLab shows it to administrators only (`GET /application/settings`), so the source names it.
 * Two to 20 characters, starting with a letter or digit.
 */
export const TOKEN_PREFIX = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,19}$/;

/**
 * A GitLab tracker entry: an `mcp-stdio` entry of {@link GITLAB_GLAB_COMMAND} with exactly `--hostname <host>`, then
 * optionally `--token-prefix <p>` (crew#2083: the instance's own token prefix, a {@link TOKEN_PREFIX}, masked and refused
 * with the built-in `gl*-` ones); `null` for anything else (it then proves no host, and no item is admitted).
 */
export function gitlabGlabEntry(config: { kind: string; command?: string | null; args?: readonly string[] | null }): { host: string; tokenPrefix: string | null } | null {
  if (config.kind !== 'mcp-stdio' || config.command !== GITLAB_GLAB_COMMAND) return null;
  const args = Array.isArray(config.args) ? config.args : [];
  if (args[0] !== '--hostname' || typeof args[1] !== 'string' || !HOST.test(args[1])) return null;
  if (args.length === 2) return { host: args[1], tokenPrefix: null };
  return args.length === 4 && args[2] === '--token-prefix' && typeof args[3] === 'string' && TOKEN_PREFIX.test(args[3]) ? { host: args[1], tokenPrefix: args[3] } : null;
}

/** (crew#2083) The instance token prefixes the registered GitLab sources name, once each: what the access check masks
 *  too. Every host's prefix is masked in every check's words: hiding more in error words costs nothing. */
export function gitlabTokenPrefixes(entries: ReadonlyArray<{ kind: string; command?: string | null; args?: readonly string[] | null }>): string[] {
  return [...new Set(entries.flatMap((e) => {
    const p = gitlabGlabEntry(e)?.tokenPrefix ?? null;
    return p === null ? [] : [p];
  }))];
}

/** The host a GitLab tracker entry is started for ({@link gitlabGlabEntry}), or `null`. */
export function gitlabGlabHost(config: { kind: string; command?: string | null; args?: readonly string[] | null }): string | null {
  return gitlabGlabEntry(config)?.host ?? null;
}

/** One path segment of a GitLab namespace or project (GitLab allows letters, digits, `_`, `-`, `.`). */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/;

/**
 * A GitLab project's full path (at least `group/project`, subgroups kept) lower-cased, or `null` when it is not one.
 * At most 201 characters, the link API's key bound (`CreateTrackerLinkSchema`), so the picker never offers a project
 * that cannot be linked.
 */
export function gitlabProjectKey(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 201) return null;
  const parts = v.split('/');
  if (parts.length < 2 || parts.length > 21 || !parts.every((p) => SEGMENT.test(p) && !p.endsWith('.git') && !p.endsWith('.atom'))) return null;
  return parts.join('/').toLowerCase();
}

/**
 * The host, project path and iid a GitLab work item URL names (`https://gitlab.com/g/sub/p/-/issues/42`, also
 * `/-/work_items/42`, with an optional `#note_1` or query). The path before `/-/` is the whole project path: a subgroup
 * is never dropped.
 */
export function gitlabUrlIdentity(url: unknown): { host: string; key: string; iid: number } | null {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') return null;
  const m = /^\/(.+?)\/-\/(?:issues|work_items)\/([1-9][0-9]{0,9})\/?$/.exec(u.pathname);
  if (m === null) return null;
  let path: string;
  try {
    path = decodeURIComponent(m[1]!);
  } catch {
    // A broken %-escape in the project path (`decodeURIComponent` throws a URIError): not a work item URL.
    return null;
  }
  const key = gitlabProjectKey(path);
  const host = u.hostname.toLowerCase();
  if (key === null || !HOST.test(host)) return null;
  return { host, key, iid: Number(m[2]) };
}

function gitlabTracker(host: string, key: string, linked: readonly LinkedTracker[]): LinkedTracker | null {
  return linked.find((t) => t.tenant.toLowerCase() === host && t.key.toLowerCase() === key) ?? null;
}

/** The linked tracker a call's `project_id` names. `url` and `group_id` are refused: either reaches past the set. */
function gitlabProjectArgs(args: Record<string, unknown>, linked: readonly LinkedTracker[]): { ok: true; tracker: LinkedTracker } | { ok: false; code: string; reason: string } {
  if (args['url'] !== undefined) return refuse('bad_request', 'name the project with project_id (its full path), not url');
  if (args['group_id'] !== undefined) return refuse('outside_linked_set', 'group_id reaches every project of a group: name one linked project with project_id');
  const key = gitlabProjectKey(args['project_id']);
  if (key === null) return refuse('bad_request', 'project_id is a GitLab project full path (group/project, subgroups kept)');
  const hits = linked.filter((t) => t.key.toLowerCase() === key);
  if (hits.length === 0) return refuse('outside_linked_set', `${key} is not a GitLab tracker linked to this step`);
  if (hits.length > 1) return refuse('tracker_key_ambiguous', `${key} is linked on more than one GitLab host: link one`);
  return { ok: true, tracker: hits[0]! };
}

/** The host the entry was started for, and that it is this tracker's (GitLab's tenant is its server's own host). */
function hostProven(opts: ProjectOpts | undefined, tracker: LinkedTracker): boolean {
  return typeof opts?.launchTenant === 'string' && opts.launchTenant === tracker.tenant.toLowerCase();
}

// The work item as get_work_item answers it (the shape GitLab's MCP server answered, captured live on GitLab.com
// 2026-11-29; tests/fixtures/pm/gitlab/get_work_item.json): one JSON text block (equal to structuredContent) with
// `iid` as a string, `state` OPEN/CLOSED, `webUrl` `/-/work_items/<iid>`, `description` and `author` at the top, and
// labels, assignees and notes inside `widgets[]` by `type` (LABELS, ASSIGNEES, NOTES), each a `nodes` connection.
const nodes = (v: unknown): unknown[] => (Array.isArray(v) ? v : isObj(v) && Array.isArray(v['nodes']) ? (v['nodes'] as unknown[]) : []);
const username = (v: unknown): string | null => (isObj(v) ? str(v['username']) : null);
/** The work item's widget of `type` (`LABELS`, `ASSIGNEES`, `NOTES`), or `null` when the answer has none. */
const widgetOrNull = (i: Record<string, unknown>, type: string): Record<string, unknown> | null =>
  (Array.isArray(i['widgets']) ? ((i['widgets'] as unknown[]).find((w) => isObj(w) && w['type'] === type) as Record<string, unknown> | undefined) : undefined) ?? null;
/** The work item's widget of `type`, or `{}`. */
const widget = (i: Record<string, unknown>, type: string): Record<string, unknown> => widgetOrNull(i, type) ?? {};

// A list_work_items row has no widgets at all: its labels and assignees are `null` (not read).
function gitlabItemValue(i: Record<string, unknown>, iid: number): Record<string, unknown> {
  const labelsWidget = widgetOrNull(i, 'LABELS');
  const titles = nodes(labelsWidget?.['labels']).map((l) => (isObj(l) ? str(l['title']) : null)).filter((l): l is string => l !== null).slice(0, 20);
  const labels = labelsWidget === null ? null : titles;
  const assigneesWidget = widgetOrNull(i, 'ASSIGNEES');
  const state = str(i['state']);
  return {
    iid,
    title: vendorText(i['title'], 400),
    state: state === null ? null : state.toLowerCase(),
    type: isObj(i['workItemType']) ? str(i['workItemType']['name']) : null,
    author: username(i['author']),
    labels,
    assignees: assigneesWidget === null ? null : nodes(assigneesWidget['assignees']).map(username).filter((x): x is string => x !== null).slice(0, 20),
    created: str(i['createdAt']),
    updated: str(i['updatedAt']),
    closed: str(i['closedAt']),
    body: vendorText(i['description']),
    url: String(i['webUrl']),
  };
}

/** One work item admitted by its own `webUrl` on a proven host, in a linked project. */
function gitlabAdmit(i: unknown, linked: readonly LinkedTracker[], opts: ProjectOpts | undefined, want?: { key: string; iid?: number }): PmItem | null {
  if (!isObj(i)) return null;
  const id = gitlabUrlIdentity(i['webUrl']);
  if (id === null) return null;
  const iid = typeof i['iid'] === 'string' ? Number(i['iid']) : i['iid'];
  if (iid !== undefined && iid !== id.iid) return null;
  if (want !== undefined && (want.key !== id.key || (want.iid !== undefined && want.iid !== id.iid))) return null;
  const t = gitlabTracker(id.host, id.key, linked);
  if (t === null || !hostProven(opts, t)) return null;
  return { trackerId: t.trackerId, ref: `${t.key}#${id.iid}`, value: gitlabItemValue(i, id.iid) };
}

const gitlabGetWorkItem: PmToolBinding = {
  system: 'gitlab',
  tool: 'get_work_item',
  disclosure: 'rows',
  bindArgs(args, linked) {
    const r = gitlabProjectArgs(args, linked);
    if (!r.ok) return r;
    const n = args['work_item_iid'];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return refuse('bad_request', 'work_item_iid is a positive integer');
    const include = args['include'] ?? [];
    if (!Array.isArray(include) || include.some((x) => x !== 'notes')) return refuse('bad_request', 'include may name notes only (discussions and related merge requests are not bound)');
    for (const k of Object.keys(args)) if (!['project_id', 'work_item_iid', 'include', 'notes_first', 'notes_after'].includes(k)) return refuse('bad_request', `get_work_item is bound for project_id, work_item_iid, include, notes_first and notes_after (not ${k})`);
    // A notes page argument is bound or refused, never dropped (a dropped cursor would answer the first page as if asked).
    const nf = args['notes_first'];
    if (nf !== undefined && (typeof nf !== 'number' || !Number.isInteger(nf) || nf < 1)) return refuse('bad_request', 'notes_first is a positive integer');
    const na = args['notes_after'];
    if (na !== undefined && (typeof na !== 'string' || na.length > 200 || include.length === 0)) return refuse('bad_request', 'notes_after is a notes cursor of at most 200 characters, with include notes');
    const out: Record<string, unknown> = { project_id: r.tracker.key, work_item_iid: n };
    if (include.length > 0) {
      out['include'] = ['notes'];
      out['notes_first'] = typeof args['notes_first'] === 'number' && args['notes_first'] > 0 ? Math.min(Math.trunc(args['notes_first']), PM_COMMENTS_MAX) : PM_COMMENTS_MAX;
      if (typeof args['notes_after'] === 'string' && args['notes_after'].length <= 200) out['notes_after'] = args['notes_after'];
    }
    return { ok: true, args: out, tenant: r.tracker.tenant, trackers: [r.tracker] };
  },
  project(result, prepared, opts) {
    const p = payloadOf(result, GITLAB_ERRORS);
    if (!p.ok) return p;
    const w = p.payload;
    if (!isObj(w) || typeof w['webUrl'] !== 'string') return unknownShape('the tracker', 'the work item', w);
    const t = prepared.trackers[0]!;
    const item = gitlabAdmit(w, prepared.trackers, opts, { key: t.key.toLowerCase(), iid: prepared.args['work_item_iid'] as number });
    if (item === null) return refuse('outside_linked_set', 'the tracker answered a work item outside the projects linked to this step, or from a server that is not its host, so nothing is shown');
    if (prepared.args['include'] !== undefined) {
      // The NOTES widget's connection: system notes ("assigned to …") are activity, not comments.
      const notes = nodes(widget(w, 'NOTES')['notes']).filter(isObj).filter((n) => n['system'] !== true).slice(0, PM_COMMENTS_MAX);
      item.value['comments'] = notes.map((n) => ({ author: username(n['author']), created: str(n['createdAt']), body: vendorText(n['body'], 1_500) }));
    }
    return { ok: true, items: [item], next: null };
  },
};

const gitlabListWorkItems: PmToolBinding = {
  system: 'gitlab',
  tool: 'list_work_items',
  disclosure: 'rows',
  bindArgs(args, linked) {
    const r = gitlabProjectArgs(args, linked);
    if (!r.ok) return r;
    // Every argument is bound or refused, never dropped: a filter left out would answer as if it had been applied. No
    // `after`: the answer's cursor is never passed on to an agent (PmReadEnvelope.next), so it has none to send.
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined && !['project_id', 'first', 'search', 'state', 'types'].includes(k)) return refuse('bad_request', `list_work_items takes project_id, first, search, state and types only (${k.slice(0, 40)} is not bound)`);
    }
    const first = args['first'];
    if (first !== undefined && (typeof first !== 'number' || !Number.isInteger(first) || first < 1)) return refuse('bad_request', 'first is a positive integer');
    const out: Record<string, unknown> = { project_id: r.tracker.key, first: typeof first === 'number' ? Math.min(first, PM_PAGE_MAX) : 20 };
    const { search, state, types } = args;
    if (search !== undefined) {
      if (typeof search !== 'string' || search.length > 400) return refuse('bad_request', 'search is text of at most 400 characters');
      out['search'] = search;
    }
    if (state !== undefined) {
      if (state !== 'opened' && state !== 'closed' && state !== 'all') return refuse('bad_request', 'state is opened, closed or all');
      out['state'] = state;
    }
    if (types !== undefined) {
      if (!Array.isArray(types) || types.length > 10 || !types.every((x) => typeof x === 'string' && /^[A-Z_]{1,40}$/.test(x))) return refuse('bad_request', 'types is a list of at most 10 work item type names such as ISSUE');
      out['types'] = types;
    }
    return { ok: true, args: out, tenant: r.tracker.tenant, trackers: [r.tracker] };
  },
  project(result, prepared, opts) {
    const p = payloadOf(result, GITLAB_ERRORS);
    if (!p.ok) return p;
    // The captured answer (tests/fixtures/pm/gitlab/list_work_items.json): `{work_items: [...], pageInfo}`, each item
    // the get_work_item fields without description or widgets.
    const w = p.payload;
    if (!isObj(w) || !Array.isArray(w['work_items'])) return unknownShape('the tracker', 'its work items', w);
    const list = w['work_items'] as unknown[];
    const items: PmItem[] = [];
    for (const i of list) {
      const item = gitlabAdmit(i, prepared.trackers, opts, { key: prepared.trackers[0]!.key.toLowerCase() });
      if (item !== null) items.push(item);
    }
    // GitLab's `pageInfo.endCursor` is vendor text and is never passed on (PmReadEnvelope.next): narrow the query instead.
    return { ok: true, items: items.slice(0, PM_PAGE_MAX), next: null };
  },
};

const GITLAB_ERRORS = {
  refused401: ': GitLab refused glab\'s sign-in for this host. Sign in again on the computer crew runs on: glab auth login --hostname <host> --web --setup-git-credential-helper',
};

const projectOf = (t: PmTrackerRef): { project_id: string } => ({ project_id: t.key });

/** A GitLab tracker is one project full path. */
const validGitlabKey = (key: string): boolean => gitlabProjectKey(key) !== null;


// One project row from list_projects' `nodes[]` ({fullPath, name, nameWithNamespace, webUrl}) or get_project's answer
// ({path_with_namespace, name_with_namespace, web_url}).
function projectRow(x: Record<string, unknown>): { host: string; key: string; label: string } | null {
  const key = gitlabProjectKey(x['fullPath'] ?? x['path_with_namespace']);
  const web = str(x['webUrl'] ?? x['web_url']);
  let host: string | null = null;
  try {
    host = web === null ? null : new URL(web).hostname.toLowerCase();
  } catch {
    host = null;
  }
  if (key === null || host === null || !HOST.test(host)) return null;
  return { host, key, label: trackerLabel(x['nameWithNamespace'] ?? x['name_with_namespace'] ?? x['name'], key) };
}

/** The host the entry is started for, which its picker lists and links (never one a vendor answer names). */
function pickerHost(io: PickerIo): { ok: true; host: string } | { ok: false; code: string; reason: string } {
  return typeof io.launchTenant === 'string' ? { ok: true, host: io.launchTenant }
    : { ok: false, code: 'tracker_unknown', reason: `${io.source} is not a GitLab source crew started (wicked-crew-gitlab --hostname <host>), so crew lists and links none of its projects: connect GitLab again` };
}

async function gitlabList(io: PickerIo, q: string, cursor: Readonly<Record<string, unknown>>, onlyTenant: string | null): Promise<PickerPage> {
  const at = pickerHost(io);
  if (!at.ok) return at;
  const args: Record<string, unknown> = { first: Math.min(PICKER_PAGE, 100) };
  const text = q.trim().replace(/[^\w./ -]/g, ' ').slice(0, 100);
  if (text !== '') args['search'] = text;
  if (typeof cursor['after'] === 'string' && cursor['after'].length <= 200) args['after'] = cursor['after'];
  const r = await io.call('list_projects', args);
  if (!r.ok) return r;
  const pr = readPayloadWith(r.result, `${io.source} (list_projects)`, GITLAB_ERRORS);
  if (!pr.ok) return pr;
  const rows = listOf(pr.payload, 'nodes', 'projects', 'items').map(projectRow).filter((x): x is NonNullable<typeof x> => x !== null && x.host === at.host && (onlyTenant === null || x.host === onlyTenant));
  const page = isObj(pr.payload) && isObj(pr.payload['pageInfo']) ? pr.payload['pageInfo'] : null;
  const after = page !== null && page['hasNextPage'] === true ? str(page['endCursor']) : null;
  return { ok: true, rows: rows.map((x) => ({ tenant: x.host, key: x.key, label: x.label })), next: after === null ? null : pickerCursor({ after }) };
}

async function gitlabLookup(io: PickerIo, tenant: string, key: string): Promise<PickerFound> {
  const k = gitlabProjectKey(key);
  if (k === null) return { ok: false, status: 422, code: 'tracker_unknown', reason: 'a GitLab tracker is one project full path (group/project, subgroups kept)' };
  // The link route stores the tenant as given, so only the canonical lower-case host is linked: `GITLAB.COM` and
  // `gitlab.com` never become two trackers of one project (which would make its key ambiguous for every call).
  if (tenant !== tenant.toLowerCase() || !HOST.test(tenant)) return { ok: false, status: 422, code: 'tracker_unknown', reason: `a GitLab tenant is its lower-case host name, not ${tenant}` };
  const at = pickerHost(io);
  if (!at.ok) return { ...at, status: 422 };
  if (at.host !== tenant) return { ok: false, status: 422, code: 'tracker_unknown', reason: `${io.source} is started for ${at.host}, not ${tenant}` };
  const r = await io.call('get_project', { project_id: k });
  if (!r.ok) return { ...r, status: 503, code: 'source_unavailable', cause: r.code };
  const pr = readPayloadWith(r.result, `${io.source} (get_project)`, GITLAB_ERRORS);
  if (!pr.ok) return { ...pr, status: 503, code: 'source_unavailable', cause: pr.code } as PickerFound;
  const p = isObj(pr.payload) && isObj(pr.payload['project']) ? pr.payload['project'] : pr.payload;
  const row = isObj(p) ? projectRow(p) : null;
  if (row === null || row.key !== k) return { ok: false, status: 422, code: 'tracker_unknown', reason: `${io.source} finds no project ${k}` };
  if (row.host !== tenant.toLowerCase()) return { ok: false, status: 422, code: 'tracker_unknown', reason: `${io.source} is on ${row.host}, not ${tenant}` };
  return { ok: true, key: row.key, label: row.label, tenantLabel: null };
}

export const gitlabProfile: PmProfile = {
  system: 'gitlab',
  // 2: read through glab's sign-in (the MCP-token era's stored bindings are no longer in force).
  version: 2,
  tenant: { proof: 'launch', of: gitlabGlabHost },
  bindings: [gitlabGetWorkItem, gitlabListWorkItems],
  tools: {
    read: { tool: 'get_work_item' },
    search: { tool: 'list_work_items' },
    // get_user's captured schema: `me: true` reads the authenticated user (no args reads no one).
    account: { tool: 'get_user', fixed: { me: true } },
    comment: { tool: 'save_note' },
    transition: { tool: 'save_work_item' },
  },
  issue: {
    key: (n, t) => `${t.key}#${n}`,
    readArgs: (n, t) => ({ ...projectOf(t), work_item_iid: n, include: ['notes'] }),
    searchArgs: (text, t) => ({ ...projectOf(t), search: text, state: 'opened', first: 20 }),
    view(v) {
      const state = typeof v['state'] === 'string' ? v['state'] : null;
      return { title: v['title'], state, category: state === 'closed' ? 'done' : state === 'opened' || state === 'open' ? 'todo' : null, body: v['body'] };
    },
  },
  actions: {
    commentArgs: (n, t, body) => ({ ...projectOf(t), work_item_iid: n, body }),
    // save_work_item's captured tools/list schema: `state` enum [opened, closed], update only.
    transitionArgs: (n, t, id) => ({ ...projectOf(t), work_item_iid: n, state: id }),
    pickTransition(want) {
      const to = want.toLowerCase();
      if (to === 'closed' || to === 'close' || to === 'done') return { ok: true, to: 'closed', category: 'done', id: 'closed' };
      if (to === 'open' || to === 'opened' || to === 'reopen') return { ok: true, to: 'opened', category: 'todo', id: 'opened' };
      return { ok: false, status: 409, code: 'transition_unavailable', error: 'a GitLab work item moves to closed or opened' };
    },
  },
  picker: {
    tools: ['list_projects', 'get_project'],
    validKey: validGitlabKey,
    list: (io, q, cursor, onlyTenant) => gitlabList(io, q, cursor, onlyTenant),
    lookup: gitlabLookup,
    structure: async () => ({ issueTypes: [], states: [{ name: 'opened', category: 'todo' }, { name: 'closed', category: 'done' }], fields: [] }),
  },
  errors: GITLAB_ERRORS,
};
