/**
 * Azure DevOps work items (Azure Boards), on Microsoft's own MCP server `@azure-devops/mcp` run as an `mcp-stdio`
 * source (crew#2011 A2, DES-2011 §4): `npx -y @azure-devops/mcp@2.11.1 <organization> -a pat -d core work-items search`,
 * its PAT injected as `PERSONAL_ACCESS_TOKEN` with `auth.encode: 'basic-user'` (A1).
 *
 * - The tenant is the organization, fixed when the server starts (`tenant.proof: 'launch'`): the gate reads it from the
 *   entry's own start arguments (`ProjectOpts.launchTenant`), so a source started for organization A never answers for
 *   a tracker of organization B.
 * - The tracker key is the project's name. Work item ids are organization-wide, so an item is admitted only when its
 *   own `System.TeamProject` is a linked project and its own `url` names the organization the source was started for
 *   (DES-2011 §4.3: without it, `AB#5` in a project linked to Fabrikam would read Contoso's item 5).
 * - A reference is `AB#<id>`, the Azure Boards spelling.
 *
 * Tool arguments follow the server's own tools/list schemas, read through crew's probe from the published package
 * 2.11.1 (tests/fixtures/pm/ado/tools-list-subset.json). The answer readers follow the server's own writers (the
 * package's dist/tools/work-items.js, search.js and core.js answer `JSON.stringify` of the Azure DevOps REST answer;
 * every text answer is framed by its Spotlighting envelope, which binding-kit's payload reader takes off).
 *
 * The server names no signed-in account (its `core_get_identity_ids` needs a search filter, and there is no "me"), so
 * no card can say who would post: this profile has no `account`, and crew offers no governed comment or transition on
 * Azure DevOps (actions.ts refuses `pm_writes_unavailable`). Its write tools are still named, so none is ever bound.
 */

import { htmlText, isObj, type LinkedTracker, listOf, payloadOf, PICKER_PAGE, pickerCursor, type PickerIo, type PmItem, PM_COMMENTS_MAX, PM_PAGE_MAX, type PmToolBinding, type ProjectOpts, readPayloadWith, refuse, str, trackerLabel, unknownShape, vendorText } from '../binding-kit.js';
import type { PickerFound, PickerPage, PmProfile, PmTrackerRef } from './types.js';

/** An Azure DevOps organization name: 1-50 letters, digits and hyphens, starting and ending with a letter or digit. */
const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/;

/** The organization as a tracker tenant (lower-case), or `null`. */
export function adoOrg(v: unknown): string | null {
  return typeof v === 'string' && ORG.test(v) ? v.toLowerCase() : null;
}

/**
 * An Azure DevOps project name as a tracker key: 1-64 characters, none of the characters Azure DevOps refuses in a
 * project name, not starting with `_` or `.`, not ending with `.`. Kept as the vendor spells it; compared case-insensitively.
 */
export function adoProjectKey(v: unknown): string | null {
  if (typeof v !== 'string' || v.length < 1 || v.length > 64 || v !== v.trim()) return null;
  if (/[\u0000-\u001f\u007f\\/:*?"'<>;#$%{},+=[\]|&@~^`!]/.test(v) || /^[_.]/.test(v) || v.endsWith('.')) return null;
  return v;
}

/** The package or bin a start argument names: `@azure-devops/mcp`, `@azure-devops/mcp@2.11.1`, `mcp-server-azuredevops`. */
const PACKAGE = /^@azure-devops\/mcp(?:@[0-9A-Za-z.+-]{1,40})?$/;
const BIN = /(?:^|[/\\])mcp-server-azuredevops(?:\.cmd)?$/;

/**
 * The organization an `mcp-stdio` entry starts `@azure-devops/mcp` for: the argument right after the package (`npx -y
 * @azure-devops/mcp[@v] <org> …`) or, run by its bin, the first argument (`mcp-server-azuredevops <org> …`). Anything
 * else (an option first, another launcher, an http entry) names none crew can read, so it proves none.
 */
export function adoLaunchOrg(config: { kind: string; command?: string | null; args?: readonly string[] | null }): string | null {
  if (config.kind !== 'mcp-stdio') return null;
  const args = Array.isArray(config.args) ? config.args : [];
  if (typeof config.command === 'string' && BIN.test(config.command)) return adoOrg(args[0]);
  const at = args.findIndex((a) => PACKAGE.test(a));
  if (at === -1 || args.findIndex((a, i) => i > at && PACKAGE.test(a)) !== -1) return null;
  return adoOrg(args[at + 1]);
}

/**
 * The organization a REST address names: `https://dev.azure.com/<org>/…` (the server's own base, dist/index.js
 * `orgUrl`) or `https://<org>.visualstudio.com/…`; `null` for any other.
 */
export function adoUrlOrg(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') return null;
  const host = u.hostname.toLowerCase();
  if (host === 'dev.azure.com') return adoOrg(u.pathname.split('/')[1]);
  const m = /^([a-z0-9-]+)\.visualstudio\.com$/.exec(host);
  return m === null ? null : adoOrg(m[1]);
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The one linked tracker of `org` whose key is `project`. */
function adoTracker(org: string, project: string, linked: readonly LinkedTracker[]): LinkedTracker | null {
  return linked.find((t) => same(t.tenant, org) && same(t.key, project)) ?? null;
}

/** Whether the entry's own start arguments name this tracker's organization (the gate's `launchTenant`). */
const launchProven = (opts: ProjectOpts | undefined, org: string): boolean => typeof opts?.launchTenant === 'string' && opts.launchTenant === org;

/** The linked tracker a call's `project` names (a project name of the linked set; never omitted: an id alone reaches the organization). */
function adoProjectArg(v: unknown, linked: readonly LinkedTracker[]): { ok: true; tracker: LinkedTracker } | { ok: false; code: string; reason: string } {
  if (v === undefined) return refuse('bad_request', 'name the project (a linked Azure DevOps project): a work item id alone reaches the whole organization');
  const key = adoProjectKey(v);
  if (key === null) return refuse('bad_request', 'project is an Azure DevOps project name');
  const hits = linked.filter((t) => same(t.key, key));
  if (hits.length === 0) return refuse('outside_linked_set', `${key} is not an Azure DevOps project linked to this step`);
  if (hits.length > 1) return refuse('tracker_key_ambiguous', `${key} is linked in more than one Azure DevOps organization: link one`);
  return { ok: true, tracker: hits[0]! };
}

/** An identity field's display name (`System.CreatedBy`: {displayName, uniqueName, …}); never the e-mail. */
const person = (v: unknown): string | null => (isObj(v) ? str(v['displayName']) : null);

// The work item as the server answers wit_work_item {action: 'get'} (dist/tools/work-items.js:152-153: JSON.stringify of
// the REST `GET _apis/wit/workitems/{id}`): {id, rev, fields: {"System.TeamProject", "System.Title", "System.State",
// "System.WorkItemType", "System.Description" (HTML), "System.CreatedBy" (an identity), …}, _links, url}, as the live REST
// capture tests/fixtures/ado/wi-1-get.json shows.
function adoItemValue(w: Record<string, unknown>, f: Record<string, unknown>, id: number): Record<string, unknown> {
  const text = (k: string): string => (typeof f[k] === 'string' ? htmlText(f[k] as string) : '');
  const description = text('System.Description');
  const repro = text('Microsoft.VSTS.TCM.ReproSteps');
  const body = [description, ...(repro !== '' ? ['Repro steps:', repro] : [])].filter((x) => x !== '').join('\n\n');
  const tags = typeof f['System.Tags'] === 'string' ? (f['System.Tags'] as string).split(';').map((x) => x.trim()).filter((x) => x !== '').slice(0, 20) : [];
  const assigned = person(f['System.AssignedTo']);
  return {
    id,
    title: vendorText(f['System.Title'], 400),
    state: str(f['System.State']),
    type: str(f['System.WorkItemType']),
    project: str(f['System.TeamProject']),
    author: person(f['System.CreatedBy']),
    labels: tags,
    assignees: assigned === null ? [] : [assigned],
    created: str(f['System.CreatedDate']),
    updated: str(f['System.ChangedDate']),
    body: body === '' ? null : vendorText(body),
    url: String(w['url']),
  };
}

/**
 * One work item admitted by its own fields: its id (the one asked for, when one was), its `System.TeamProject` a linked
 * project of the organization its own `url` names, and that organization the one the entry was started for.
 */
function adoAdmit(w: unknown, linked: readonly LinkedTracker[], opts: ProjectOpts | undefined, wantId?: number): PmItem | null {
  if (!isObj(w) || !isObj(w['fields'])) return null;
  const id = w['id'];
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || (wantId !== undefined && id !== wantId)) return null;
  const f = w['fields'];
  const org = adoUrlOrg(w['url']);
  const project = adoProjectKey(f['System.TeamProject']);
  if (org === null || project === null || !launchProven(opts, org)) return null;
  const t = adoTracker(org, project, linked);
  if (t === null) return null;
  return { trackerId: t.trackerId, ref: `AB#${id}`, value: adoItemValue(w, f, id) };
}

const adoWorkItem: PmToolBinding = {
  system: 'ado',
  tool: 'wit_work_item',
  disclosure: 'rows',
  bindArgs(args, linked) {
    // `get` only: `my`, `get_batch`, `list_for_iteration` and `list_revisions` reach past one admitted item, and a
    // comments list carries no project crew could check (crew reads them itself, after the item: `tools.comments`).
    if (args['action'] !== 'get') return refuse('bad_request', 'wit_work_item is bound for action get only (one work item of a linked project)');
    for (const k of Object.keys(args)) if (!['action', 'id', 'project'].includes(k)) return refuse('bad_request', `wit_work_item is bound for action, id and project (not ${k.slice(0, 40)})`);
    const r = adoProjectArg(args['project'], linked);
    if (!r.ok) return r;
    const id = args['id'];
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) return refuse('bad_request', 'id is a positive integer (the work item id)');
    return { ok: true, args: { action: 'get', id, project: r.tracker.key }, tenant: r.tracker.tenant, trackers: [r.tracker] };
  },
  project(result, prepared, opts) {
    const p = payloadOf(result, ADO_ERRORS);
    if (!p.ok) return p;
    const w = p.payload;
    if (!isObj(w) || !isObj(w['fields']) || typeof w['id'] !== 'number') return unknownShape('the tracker', 'the work item', w);
    const item = adoAdmit(w, prepared.trackers, opts, prepared.args['id'] as number);
    if (item === null) return refuse('outside_linked_set', 'the tracker answered a work item outside the projects linked to this step, or from another organization than the source is started for, so nothing is shown');
    return { ok: true, items: [item], next: null };
  },
};

/** A search result's field (the search API's lower-case names: `system.id`, `system.title`, …). */
const sfield = (r: Record<string, unknown>, k: string): unknown => (isObj(r['fields']) ? r['fields'][k] : undefined);

const adoSearch: PmToolBinding = {
  system: 'ado',
  tool: 'search_workitem',
  disclosure: 'rows',
  bindArgs(args, linked) {
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined && !['searchText', 'project', 'workItemType', 'state', 'top', 'skip'].includes(k)) return refuse('bad_request', `search_workitem takes searchText, project, workItemType, state, top and skip only (${k.slice(0, 40)} is not bound)`);
    }
    const text = args['searchText'];
    if (typeof text !== 'string' || text.trim() === '' || text.length > 400) return refuse('bad_request', 'searchText is text of 1 to 400 characters');
    // The linked projects, or the ones named (each linked); never the whole organization.
    const named = args['project'];
    let trackers: LinkedTracker[];
    if (named === undefined) trackers = [...linked];
    else {
      if (!Array.isArray(named) || named.length === 0 || named.length > 20) return refuse('bad_request', 'project is a list of 1 to 20 linked Azure DevOps project names');
      trackers = [];
      for (const n of named) {
        const r = adoProjectArg(n, linked);
        if (!r.ok) return r;
        if (!trackers.includes(r.tracker)) trackers.push(r.tracker);
      }
    }
    const orgs = new Set(trackers.map((t) => t.tenant.toLowerCase()));
    if (orgs.size !== 1) return refuse('tracker_key_ambiguous', 'the linked projects are in more than one Azure DevOps organization: name projects of one');
    const out: Record<string, unknown> = { searchText: text, project: trackers.map((t) => t.key) };
    for (const k of ['workItemType', 'state'] as const) {
      const v = args[k];
      if (v === undefined) continue;
      if (!Array.isArray(v) || v.length > 10 || !v.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 80)) return refuse('bad_request', `${k} is a list of at most 10 names`);
      out[k] = v;
    }
    const top = args['top'];
    if (top !== undefined && (typeof top !== 'number' || !Number.isInteger(top) || top < 1)) return refuse('bad_request', 'top is a positive integer');
    out['top'] = typeof top === 'number' ? Math.min(top, PM_PAGE_MAX) : 20;
    const skip = args['skip'];
    if (skip !== undefined && (typeof skip !== 'number' || !Number.isInteger(skip) || skip < 0 || skip > 10_000)) return refuse('bad_request', 'skip is a whole number of at most 10000');
    if (typeof skip === 'number') out['skip'] = skip;
    return { ok: true, args: out, tenant: trackers[0]!.tenant, trackers };
  },
  project(result, prepared, opts) {
    const p = payloadOf(result, ADO_ERRORS);
    if (!p.ok) return p;
    // The work item search API's answer (dist/tools/search.js: its text as the REST answered it):
    // {count, results: [{project: {id, name}, fields: {"system.id", "system.title", …}, hits, url}]}.
    const w = p.payload;
    if (!isObj(w) || !Array.isArray(w['results'])) return unknownShape('the tracker', 'its work items', w);
    const org = prepared.tenant.toLowerCase();
    if (!launchProven(opts, org)) return refuse('outside_linked_set', 'the source is not started for the organization of the linked projects, so nothing is shown');
    const items: PmItem[] = [];
    for (const r of w['results'] as unknown[]) {
      if (!isObj(r)) continue;
      const project = isObj(r['project']) ? adoProjectKey(r['project']['name']) : null;
      const raw = sfield(r, 'system.id');
      const id = typeof raw === 'string' && /^[1-9][0-9]{0,9}$/.test(raw) ? Number(raw) : typeof raw === 'number' ? raw : null;
      // An address, when the answer carries one, must name the same organization.
      if (project === null || id === null || !Number.isInteger(id) || id < 1 || (r['url'] !== undefined && adoUrlOrg(r['url']) !== org)) continue;
      const t = adoTracker(org, project, prepared.trackers);
      if (t === null) continue;
      items.push({
        trackerId: t.trackerId,
        ref: `AB#${id}`,
        value: { id, title: vendorText(sfield(r, 'system.title'), 400), state: str(sfield(r, 'system.state')), type: str(sfield(r, 'system.workitemtype')), project: t.key, updated: str(sfield(r, 'system.changeddate')) },
      });
    }
    return { ok: true, items: items.slice(0, PM_PAGE_MAX), next: null };
  },
};

const ADO_ERRORS = {
  refused401: ': Azure DevOps refused this call for the credential (the source takes a personal access token with Work Items (Read), sent as user:token)',
};

/**
 * The comments of an admitted work item, from wit_work_item {action: 'list_comments'} (dist/tools/work-items.js:203-204:
 * JSON.stringify of the REST comments list `{totalCount, count, comments: [{workItemId, id, text (HTML), createdBy,
 * createdDate, isDeleted, url}]}`): only comments on `id`, never a deleted one, at most {@link PM_COMMENTS_MAX}.
 */
export function adoComments(payload: unknown, id: number): Array<{ author: string | null; created: string | null; body: string | null }> | null {
  if (!isObj(payload) || !Array.isArray(payload['comments'])) return null;
  return (payload['comments'] as unknown[])
    .filter(isObj)
    .filter((c) => c['workItemId'] === id && c['isDeleted'] !== true)
    .slice(0, PM_COMMENTS_MAX)
    .map((c) => ({ author: person(c['createdBy']), created: str(c['createdDate']), body: typeof c['text'] === 'string' ? vendorText(htmlText(c['text']), 1_500) : null }));
}

/** A project of core_list_projects' answer (dist/tools/core.js: JSON.stringify of the REST project list, an array of
 *  {id, name, url: `https://dev.azure.com/<org>/_apis/projects/<id>`, state, …}). */
function projectRow(x: Record<string, unknown>): { org: string; key: string; label: string } | null {
  const key = adoProjectKey(x['name']);
  const org = adoUrlOrg(x['url']);
  if (key === null || org === null) return null;
  return { org, key, label: trackerLabel(x['name'], key) };
}

async function adoList(io: PickerIo, q: string, cursor: Readonly<Record<string, unknown>>, onlyTenant: string | null): Promise<PickerPage> {
  const skip = typeof cursor['s'] === 'number' ? cursor['s'] : 0;
  const args: Record<string, unknown> = { top: PICKER_PAGE, skip };
  const text = q.trim().replace(/[^\w .-]/g, ' ').slice(0, 64).trim();
  if (text !== '') args['projectNameFilter'] = text;
  const r = await io.call('core_list_projects', args);
  if (!r.ok) return r;
  const pr = readPayloadWith(r.result, `${io.source} (core_list_projects)`, ADO_ERRORS);
  if (!pr.ok) return pr;
  const listed = listOf(pr.payload, 'value', 'projects');
  const rows = listed.map(projectRow).filter((x): x is NonNullable<typeof x> => x !== null && (onlyTenant === null || x.org === onlyTenant));
  // The server pages by top/skip over the organization's projects (its name filter is applied after): a full page has more.
  return { ok: true, rows: rows.map((x) => ({ tenant: x.org, key: x.key, label: x.label })), next: listed.length >= PICKER_PAGE ? pickerCursor({ s: skip + PICKER_PAGE }) : null };
}

async function adoLookup(io: PickerIo, tenant: string, key: string): Promise<PickerFound> {
  const k = adoProjectKey(key);
  if (k === null) return { ok: false, status: 422, code: 'tracker_unknown', reason: 'an Azure DevOps tracker is one project name' };
  // The link route stores the tenant as given, so only the canonical lower-case organization is linked.
  if (adoOrg(tenant) !== tenant) return { ok: false, status: 422, code: 'tracker_unknown', reason: `an Azure DevOps tenant is its organization name in lower case, not ${tenant}` };
  const r = await io.call('core_list_projects', { projectNameFilter: k, top: 100 });
  if (!r.ok) return { ...r, status: 503, code: 'source_unavailable', cause: r.code };
  const pr = readPayloadWith(r.result, `${io.source} (core_list_projects)`, ADO_ERRORS);
  if (!pr.ok) return { ...pr, status: 503, code: 'source_unavailable', cause: pr.code } as PickerFound;
  const row = listOf(pr.payload, 'value', 'projects').map(projectRow).find((x) => x !== null && same(x.key, k)) ?? null;
  if (row === null) return { ok: false, status: 422, code: 'tracker_unknown', reason: `${io.source} finds no project ${k}` };
  if (row.org !== tenant) return { ok: false, status: 422, code: 'tracker_unknown', reason: `${io.source} is started for ${row.org}, not ${tenant}` };
  return { ok: true, key: row.key, label: row.label, tenantLabel: null };
}

const projectOf = (t: PmTrackerRef): { project: string } => ({ project: t.key });

export const adoProfile: PmProfile = {
  system: 'ado',
  version: 1,
  tenant: { proof: 'launch', of: adoLaunchOrg },
  bindings: [adoWorkItem, adoSearch],
  tools: {
    read: { tool: 'wit_work_item', fixed: { action: 'get' } },
    comments: { tool: 'wit_work_item', fixed: { action: 'list_comments' } },
    search: { tool: 'search_workitem' },
    // No account (module doc): no governed write is offered. The writes are named so none is ever bound for agents.
    comment: { tool: 'wit_work_item_comment_write', fixed: { action: 'add' } },
    transition: { tool: 'wit_work_item_write', fixed: { action: 'update' } },
  },
  issue: {
    key: (n) => `AB#${n}`,
    readArgs: (n, t) => ({ ...projectOf(t), id: n }),
    commentsArgs: (n, t) => ({ ...projectOf(t), workItemId: n, top: PM_COMMENTS_MAX }),
    commentsOf: adoComments,
    searchArgs: (text, t) => ({ searchText: text, project: [t.key], top: 20 }),
    view(v) {
      const state = typeof v['state'] === 'string' ? v['state'] : null;
      return { title: v['title'], state, category: adoCategory(state), body: v['body'] };
    },
  },
  actions: {
    commentArgs: (n, t, body) => ({ ...projectOf(t), workItemId: n, text: body }),
    transitionArgs: (n, t, id) => ({ ...projectOf(t), id: n, updates: [{ op: 'add', path: '/fields/System.State', value: id }] }),
    // Never reached: with no account, actions.ts refuses the card first (pm_writes_unavailable).
    pickTransition: () => ({ ok: false, status: 409, code: 'pm_writes_unavailable', error: 'crew offers no governed transition on Azure DevOps yet' }),
  },
  picker: {
    tools: ['core_list_projects'],
    validKey: (key) => adoProjectKey(key) !== null,
    list: (io, q, cursor, onlyTenant) => adoList(io, q, cursor, onlyTenant),
    lookup: adoLookup,
    structure: async () => ({ issueTypes: [], states: [], fields: [] }),
  },
  errors: ADO_ERRORS,
};

/**
 * The state's category by the Azure Boards process templates' own state names (Basic, Agile, Scrum, CMMI); a custom
 * state is `null` (unknown), never guessed.
 */
function adoCategory(state: string | null): 'todo' | 'doing' | 'done' | null {
  if (state === null) return null;
  const s = state.toLowerCase();
  if (['to do', 'new', 'proposed', 'approved'].includes(s)) return 'todo';
  if (['doing', 'active', 'committed', 'in progress', 'resolved'].includes(s)) return 'doing';
  if (['done', 'closed', 'removed', 'completed'].includes(s)) return 'done';
  return null;
}
