/**
 * Profile 1: Jira, on the Atlassian remote MCP server (crew#2011, DES-2011 §2). The tenant is the site's `cloudId`,
 * which the gate sets on every call; an answer proves its site by its own address, or (address-free) only on
 * Atlassian's own server when the credential reaches that one site. Moved from bindings.ts byte-for-byte: every
 * argument object, refusal and answer is pinned by tests/pm-bindings-golden.test.ts.
 */

import { adfText, isObj, type LinkedTracker, listOf, payloadOf, PICKER_PAGE, pickerCursor, type PickerIo, type PmErrorWords, type PmItem, PM_COMMENTS_MAX, PM_PAGE_MAX, type PmToolBinding, type Prepared, readPayloadWith, refuse, str, tenantProves, trackerLabel, unknownShape, vendorText } from '../binding-kit.js';
import { publishWords, sha256Hex } from '../publish-kit.js';
import type { PickerFound, PickerPage, PickerRow, PmProfile, PmPublish, PmTrackerRef, PublishDraft, PublishRead, PublishRef } from './types.js';

/** The Atlassian vendor server's origin: the only one whose answers may prove a site by the `cloudId` crew bound. */
export const ATLASSIAN_MCP_ORIGIN = 'https://mcp.atlassian.com';

/**
 * Atlassian's advice for an error answer. `noSites`: its fixed words when it cannot resolve the sites an API token
 * reaches (atlassian-mcp-server#285), read so only on an in-band 401 (a 429 or 500 with the same words is not a scope
 * problem). Its v2 server resolves them for every site-scoped call under token sign-in, whatever `cloudId` says, and a
 * scoped token needs `read:account` for it (Atlassian's answer on #285).
 */
const JIRA_ERRORS: PmErrorWords = {
  noSites: {
    pattern: /^Failed to fetch accessible products\b/i,
    advice: ': Atlassian could not find the sites this API token reaches, which it checks on every site call. A scoped API token needs the read:account scope for that, beside its Jira scopes: create the token again with read:account and enter it again (if it has read:account, check that your organization allows API-token sign-in to its MCP server)',
  },
  // crew#1901 (t21): recorded live (tests/fixtures/pm/atlassian-v2-live-2026-11-30.json): every Jira read, with no status.
  orgRefused: {
    pattern: /^You don't have permission to connect via API token\b/i,
    advice: ': your Atlassian organization does not allow API-token sign-in to its MCP server. An organization admin turns it on in Atlassian Administration > Connectors > Atlassian MCP server > Authentication > API token; then try again with the same token',
  },
  refused401: ": Atlassian refused this call for the credential, although the sign-in reached its server (check the token's scopes: a scoped API token needs read:account and its Jira scopes; that the token belongs to the account email; and that your organization allows API-token sign-in to its MCP server)",
};

/** A Jira issue key: project key (letters, digits, `_`; Jira keys have no hyphen) and a number. */
export const JIRA_ISSUE_KEY = /^([A-Z][A-Z0-9_]{0,19})-([1-9][0-9]{0,9})$/;

/** The tenant a Jira call goes to: the `cloudId` asked for when it is a linked tenant, else the one linked tenant. */
function jiraTenant(args: Record<string, unknown>, linked: readonly LinkedTracker[], keyFilter?: string): Prepared | { ok: true; tenant: string } {
  const pool = keyFilter === undefined ? linked : linked.filter((t) => t.key === keyFilter);
  const tenants = [...new Set(pool.map((t) => t.tenant))];
  const asked = str(args['cloudId']);
  if (asked !== null) {
    if (!tenants.includes(asked)) return refuse('outside_linked_set', keyFilter === undefined ? 'that Jira site is not linked to this step' : `${keyFilter} is not linked on that Jira site`);
    return { ok: true, tenant: asked };
  }
  if (tenants.length === 1) return { ok: true, tenant: tenants[0]! };
  if (tenants.length === 0) return refuse('outside_linked_set', keyFilter === undefined ? 'no Jira project is linked to this step' : `${keyFilter} is not a Jira project linked to this step`);
  return refuse('tenant_required', `${keyFilter ?? 'the linked projects'} are on ${tenants.length} Jira sites: pass cloudId, one of ${tenants.join(', ')}`);
}

/** The kept fields of one Jira issue (no URLs, no `self`, no site detail). A node with no `fields` keeps its own. */
function jiraIssueValue(issue: Record<string, unknown>, tenant: string, siteHost: string | null | undefined): Record<string, unknown> {
  const f = isObj(issue['fields']) ? issue['fields'] : issue;
  const name = (v: unknown): string | null => (isObj(v) ? str(v['name']) ?? str(v['displayName']) : null);
  const status = isObj(f['status']) ? f['status'] : null;
  const category = status !== null ? jiraCategory(status['statusCategory']) : null;
  const commentsRaw = isObj(f['comment']) && Array.isArray(f['comment']['comments']) ? (f['comment']['comments'] as unknown[]) : [];
  // An embedded comment is kept only when nothing it says contradicts the issue: an address on another site, or a
  // parent issue other than this one.
  const issueId = str(issue['id']) ?? (typeof issue['id'] === 'number' ? String(issue['id']) : null);
  const comments = commentsRaw
    .filter(isObj)
    .filter((c) => jiraProof(c, tenant, siteHost) !== 'contradicted' && commentParents(c).every((x) => x === issueId || x === issue['key']))
    .filter((c) => !jiraCommentRestricted(c))
    .slice(-PM_COMMENTS_MAX)
    .map((c) => ({ author: name(c['author']), created: str(c['created']), body: adfText(c['body'], 1_500) }));
  return {
    key: String(issue['key']),
    summary: vendorText(f['summary'], 400),
    status: name(f['status']),
    statusCategory: category,
    issuetype: name(f['issuetype']),
    // (crew#1901) The parent's key only (never its fields): product publish reads back the link it set.
    parent: isObj(f['parent']) && typeof f['parent']['key'] === 'string' && JIRA_ISSUE_KEY.test(f['parent']['key']) ? f['parent']['key'] : null,
    priority: name(f['priority']),
    assignee: name(f['assignee']),
    reporter: name(f['reporter']),
    labels: Array.isArray(f['labels']) ? (f['labels'] as unknown[]).filter((l): l is string => typeof l === 'string').slice(0, 20) : [],
    created: str(f['created']),
    updated: str(f['updated']),
    description: adfText(f['description']),
    ...(comments.length > 0 ? { comments } : {}),
  };
}

/** A Jira status category (`{key: 'new'}`, or the key alone) as todo/doing/done. */
export function jiraCategory(v: unknown): 'todo' | 'doing' | 'done' | null {
  const k = String(isObj(v) ? (v['key'] ?? '') : (v ?? '')).toLowerCase();
  return k === 'new' || k === 'todo' || k === 'to_do' ? 'todo' : k === 'indeterminate' || k === 'in_progress' ? 'doing' : k === 'done' ? 'done' : null;
}

/** A comment Jira limits to a role or group, or a JSM internal note: withheld (the token's owner sees it; a project's agents may not). */
function jiraCommentRestricted(c: Record<string, unknown>): boolean {
  return (isObj(c['visibility']) && Object.keys(c['visibility']).length > 0) || c['jsdPublic'] === false;
}

/** The issue an address names: `/browse/<KEY>`, or `/issue/<id or key>` (a REST URL), from the parsed path. */
function addressIssue(a: string): string | null {
  try {
    const path = new URL(a).pathname;
    return /\/browse\/([A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9})\/?$/.exec(path)?.[1] ?? /\/issue\/([A-Za-z0-9_-]{1,40})(?:\/|$)/.exec(path)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Every parent issue a comment names (its `self` path, `issueId`, `issueKey`): all must be the issue asked for. */
function commentParents(c: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof c['self'] === 'string') {
    const m = addressIssue(c['self']);
    if (m !== null) out.push(m);
  }
  for (const k of ['issueId', 'issueKey']) if (typeof c[k] === 'string' || typeof c[k] === 'number') out.push(String(c[k]));
  return out;
}

/** An address on a Jira answer: `self` (a REST URL) and `webUrl` (a browse URL), when the answer carries them. */
function jiraAddresses(x: Record<string, unknown>): string[] {
  return [x['self'], x['webUrl']].filter((v) => v !== undefined && v !== null).map((v) => (typeof v === 'string' ? v : ''));
}

/**
 * Whether an answer's own addresses PROVE it is on the site crew called: the gateway form names the cloudId
 * (`https://api.atlassian.com/ex/jira/<cloudId>/…`), the site form the site's host confirmed at link time
 * (`https://acme.atlassian.net/…`). `absent`: it carries none; `contradicted`: one names another site or cannot be judged.
 */
export function jiraProof(x: Record<string, unknown>, tenant: string, siteHost: string | null | undefined): 'proved' | 'absent' | 'contradicted' {
  const addrs = jiraAddresses(x);
  if (addrs.length === 0) return 'absent';
  for (const a of addrs) {
    // Judged on the parsed URL; a path with dot segments or encoded separators cannot be judged.
    if (/%2e|%2f|%5c|\\|\/\.\.?(?:\/|$)/i.test(a)) return 'contradicted';
    let u: URL;
    try {
      u = new URL(a);
    } catch {
      return 'contradicted';
    }
    if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return 'contradicted';
    const host = u.host.toLowerCase();
    if (host === 'api.atlassian.com') {
      const gw = /^\/ex\/jira\/([A-Za-z0-9-]{1,64})\//.exec(u.pathname);
      if (gw === null || gw[1] !== tenant) return 'contradicted';
      continue;
    }
    if (siteHost == null || host !== siteHost.toLowerCase()) return 'contradicted';
  }
  return 'proved';
}

/**
 * Whether a Jira issue answered for `tenant` is inside the linked set; its tracker when it is. The key's project must be
 * a linked key on `tenant` (and the issue's own `fields.project`, when named, the same project). Then its SITE must be
 * proved, one of two ways (DES-PM-001 §3.1, revised for the Atlassian v2 server, which answers no `self`):
 *
 * - its own address (`self`, `webUrl`) names the site, as {@link jiraProof} reads it; an address that names another
 *   site, or that cannot be judged, is never admitted, whatever else holds;
 * - it carries NO address, and `bound` holds: the call went to Atlassian's own server with the `cloudId` crew set from
 *   the linked tracker, the credential reaches that ONE site and no other (read from the vendor just now: so a server
 *   that ran the call on another site has no other site to have read), and the whole answer carries no address either
 *   (a server that addresses some items and not others is not trusted for the rest).
 *
 * A credential that reaches several sites gets no tenant proof: an address-free answer from it is `site_unproven`.
 * On any other server (a proxy, a fake) an issue without an address proves nothing and is not admitted.
 */
function jiraAdmit(issue: unknown, tenant: string, linked: readonly LinkedTracker[], bound: boolean): { tracker: LinkedTracker; key: string } | { unproven: true } | null {
  if (!isObj(issue)) return null;
  const key = str(issue['key']);
  const m = key === null ? null : JIRA_ISSUE_KEY.exec(key);
  if (m === null || key === null) return null;
  const f = isObj(issue['fields']) ? issue['fields'] : issue;
  // When the answer names the issue's project, it must be the key's own project.
  const pk = isObj(f['project']) ? str(f['project']['key']) : null;
  if (pk !== null && pk !== m[1]) return null;
  const tracker = linked.find((t) => t.tenant === tenant && t.key === m[1]);
  if (tracker === undefined) return null;
  const proof = jiraProof(issue, tenant, tracker.siteHost);
  // An address that names an issue must name THIS one: a key must be its key; an id, its own id (when it says one).
  const id = str(issue['id']) ?? (typeof issue['id'] === 'number' ? String(issue['id']) : null);
  for (const a of jiraAddresses(issue)) {
    const named = addressIssue(a);
    if (named === null || named === key) continue;
    if (JIRA_ISSUE_KEY.test(named) || (id !== null && named !== id)) return null;
  }
  if (proof === 'proved' || (proof === 'absent' && bound)) return { tracker, key };
  return proof === 'absent' ? { unproven: true } : null;
}

/** Why an address-free answer is not shown. */
const UNPROVEN = (what: string): string =>
  `Jira answered ${what} without an address, so crew cannot prove the site; it trusts the site it named only on Atlassian's own server and when the credential reaches that one site (use a token or account that reaches only the linked site); nothing is shown`;

const admitted = (a: ReturnType<typeof jiraAdmit>): a is { tracker: LinkedTracker; key: string } => a !== null && 'tracker' in a;

/** A Jira issue key asked for: one key of a linked project, and the tenant it is linked on. */
function jiraKeyArgs(args: Record<string, unknown>, linked: readonly LinkedTracker[]): { ok: true; key: string; project: string; tenant: string } | { ok: false; code: string; reason: string } {
  const key = str(args['issueIdOrKey']);
  const m = key === null ? null : JIRA_ISSUE_KEY.exec(key);
  if (m === null || key === null) return refuse('bad_request', 'issueIdOrKey is a Jira issue key such as PROJA-12 (a numeric id or a URL cannot be checked against the linked projects)');
  const t = jiraTenant(args, linked, m[1]);
  if (!t.ok) return t;
  return { ok: true, key, project: m[1]!, tenant: t.tenant };
}

const jiraGetIssue: PmToolBinding = {
  system: 'jira',
  tool: 'getJiraIssue',
  disclosure: 'rows',
  bindArgs(args, linked) {
    const k = jiraKeyArgs(args, linked);
    if (!k.ok) return k;
    const out: Record<string, unknown> = { cloudId: k.tenant, issueIdOrKey: k.key };
    if (Array.isArray(args['fields']) && (args['fields'] as unknown[]).every((x) => typeof x === 'string')) out['fields'] = (args['fields'] as string[]).slice(0, 50);
    return { ok: true, args: out, tenant: k.tenant, trackers: linked.filter((x) => x.tenant === k.tenant && x.key === k.project) };
  },
  project(result, prepared, opts) {
    const p = payloadOf(result, JIRA_ERRORS);
    if (!p.ok) return p;
    if (!isObj(p.payload) || str(p.payload['key']) === null) return unknownShape('the tracker', 'the issue', p.payload);
    const a = jiraAdmit(p.payload, prepared.tenant, prepared.trackers, tenantProves(opts, prepared.tenant));
    // Said apart, so a server that answers no address at all is seen at once: nothing can prove its site.
    if (a !== null && 'unproven' in a) return refuse('site_unproven', UNPROVEN('the issue'));
    // The issue asked for is not the one answered, or not a linked one: nothing of it is shown.
    if (!admitted(a) || a.key !== prepared.args['issueIdOrKey']) return refuse('outside_linked_set', 'the tracker answered an issue outside the projects linked to this step, so nothing is shown');
    return { ok: true, items: [{ trackerId: a.tracker.trackerId, ref: a.key, value: jiraIssueValue(p.payload, prepared.tenant, a.tracker.siteHost) }], next: null };
  },
};

/** The JQL a unit may run: `project in (<linked keys>) AND (<its JQL>)`, its ORDER BY kept last. */
export function boundJql(jql: string, keys: readonly string[]): string {
  // Found on a copy with quoted strings blanked (same length), so `"order by milk"` is text, not the clause.
  const blanked = jql.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, (m) => ' '.repeat(m.length));
  const at = blanked.search(/\border\s+by\b(?![\s\S]*\border\s+by\b)/i);
  const where = (at === -1 ? jql : jql.slice(0, at)).trim();
  const order = at === -1 ? '' : ` ${jql.slice(at).trim()}`;
  const inList = `project in (${keys.map((k) => `"${k}"`).join(', ')})`;
  return `${where === '' ? inList : `${inList} AND (${where})`}${order}`;
}

/** The issue list of a Jira search answer: `issues: [...]` (REST, the v2 text) or `issues: {nodes: [...]}` (the v2 envelope). */
function jiraIssueList(p: unknown): unknown[] | null {
  if (!isObj(p)) return null;
  const i = p['issues'];
  if (Array.isArray(i)) return i;
  if (isObj(i) && Array.isArray(i['nodes'])) return i['nodes'] as unknown[];
  return null;
}

const jiraSearch: PmToolBinding = {
  system: 'jira',
  tool: 'searchJiraIssuesUsingJql',
  disclosure: 'rows',
  bindArgs(args, linked) {
    const jql = typeof args['jql'] === 'string' ? args['jql'] : '';
    if (jql.length > 4_000) return refuse('bad_request', 'jql is at most 4000 characters');
    const t = jiraTenant(args, linked);
    if (!t.ok) return t;
    const trackers = linked.filter((x) => x.tenant === t.tenant);
    const keys = [...new Set(trackers.map((x) => x.key))].sort();
    const max = typeof args['maxResults'] === 'number' && Number.isInteger(args['maxResults']) && args['maxResults'] > 0 ? Math.min(args['maxResults'], PM_PAGE_MAX) : 20;
    const out: Record<string, unknown> = { cloudId: t.tenant, jql: boundJql(jql, keys), maxResults: max };
    if (Array.isArray(args['fields']) && (args['fields'] as unknown[]).every((x) => typeof x === 'string')) out['fields'] = (args['fields'] as string[]).slice(0, 50);
    return { ok: true, args: out, tenant: t.tenant, trackers };
  },
  project(result, prepared, opts) {
    const p = payloadOf(result, JIRA_ERRORS);
    if (!p.ok) return p;
    const list = jiraIssueList(p.payload);
    if (list === null) return unknownShape('the tracker', 'its search', p.payload);
    // The tenant proof holds only for an answer with no address anywhere: one that addresses some items proves each.
    const bound = tenantProves(opts, prepared.tenant) && !list.some((i) => isObj(i) && jiraAddresses(i).length > 0);
    const items: PmItem[] = [];
    let unproven = 0;
    for (const issue of list) {
      const a = jiraAdmit(issue, prepared.tenant, prepared.trackers, bound);
      if (!admitted(a)) {
        if (a !== null) unproven++;
        continue;
      }
      items.push({ trackerId: a.tracker.trackerId, ref: a.key, value: jiraIssueValue(issue as Record<string, unknown>, prepared.tenant, a.tracker.siteHost) });
    }
    // Nothing admitted, and the linked items were answered without an address: say so, rather than an empty page that
    // reads as "no issues".
    if (items.length === 0 && unproven > 0) return refuse('site_unproven', UNPROVEN('its issues'));
    // Vendor cursors are not passed on: a cursor is the vendor's text, which nothing here can judge (narrow the JQL).
    return { ok: true, items: items.slice(0, PM_PAGE_MAX), next: null };
  },
};

/**
 * An issue's comments (`listJiraIssueComments`): bound like `getJiraIssue` (the key's project linked, crew sets the
 * site), one item per call (the issue) carrying its comments. A comment's own address, when it has one, must name the
 * site; one Jira limits to a role or group, or a JSM internal note, is withheld and counted.
 */
const jiraComments: PmToolBinding = {
  system: 'jira',
  tool: 'listJiraIssueComments',
  disclosure: 'rows',
  bindArgs(args, linked) {
    const k = jiraKeyArgs(args, linked);
    if (!k.ok) return k;
    const out: Record<string, unknown> = { cloudId: k.tenant, issueIdOrKey: k.key };
    out['maxResults'] = typeof args['maxResults'] === 'number' && Number.isInteger(args['maxResults']) && args['maxResults'] > 0 ? Math.min(args['maxResults'], PM_COMMENTS_MAX) : PM_COMMENTS_MAX;
    if (typeof args['startAt'] === 'number' && Number.isInteger(args['startAt']) && args['startAt'] >= 0 && args['startAt'] <= 100_000) out['startAt'] = args['startAt'];
    if (args['orderBy'] === 'created' || args['orderBy'] === '-created' || args['orderBy'] === '+created') out['orderBy'] = args['orderBy'];
    return { ok: true, args: out, tenant: k.tenant, trackers: linked.filter((x) => x.tenant === k.tenant && x.key === k.project) };
  },
  project(result, prepared, opts) {
    const p = payloadOf(result, JIRA_ERRORS);
    if (!p.ok) return p;
    const list = Array.isArray(p.payload) ? p.payload : isObj(p.payload) && Array.isArray(p.payload['comments']) ? (p.payload['comments'] as unknown[]) : null;
    if (list === null) return unknownShape('the tracker', 'the comments', p.payload);
    const tracker = prepared.trackers[0];
    const key = String(prepared.args['issueIdOrKey']);
    if (tracker === undefined) return refuse('outside_linked_set', `${key} is not a Jira project linked to this step`);
    // Every place the answer names its issue must name the one asked for.
    for (const k of ['issueKey', 'key']) {
      const named = isObj(p.payload) ? p.payload[k] : undefined;
      if (named !== undefined && named !== key) return refuse('outside_linked_set', 'the tracker answered the comments of another issue, so nothing is shown');
    }
    // crew asks for at most 20: an answer this long is not the page asked for, and is not read in part.
    if (list.length > 200) return refuse('unknown_shape', `the tracker answered ${list.length} comments for a page of ${String(prepared.args['maxResults'])}, so nothing is shown`);
    const bound = tenantProves(opts, prepared.tenant) && !list.some((c) => isObj(c) && jiraAddresses(c).length > 0);
    // Every comment that names its issue (`.../issue/<id>/comment/<id>`, an `issueId`) must name the same one: an answer
    // that mixes issues is not the one issue crew asked for.
    const parents = new Set<string>();
    const comments: Array<Record<string, unknown>> = [];
    let withheld = 0;
    let cut = 0;
    for (const c of list) {
      if (!isObj(c)) continue;
      const proof = jiraProof(c, prepared.tenant, tracker.siteHost);
      if (proof === 'contradicted') return refuse('outside_linked_set', 'the tracker answered a comment from another site, so nothing is shown');
      if (proof === 'absent' && !bound) return refuse('site_unproven', UNPROVEN('the comments'));
      // Every parent a comment names, by id or key: one issue across the answer, and a key named must be the one asked.
      for (const x of commentParents(c)) {
        if (JIRA_ISSUE_KEY.test(x) ? x !== key : false) return refuse('outside_linked_set', 'the tracker answered comments of another issue, so nothing is shown');
        if (!JIRA_ISSUE_KEY.test(x)) parents.add(x);
      }
      if (parents.size > 1) return refuse('outside_linked_set', 'the tracker answered comments of more than one issue, so nothing is shown');
      if (jiraCommentRestricted(c)) {
        withheld++;
        continue;
      }
      if (comments.length >= PM_COMMENTS_MAX) {
        cut++;
        continue;
      }
      const author = isObj(c['author']) ? str(c['author']['displayName']) ?? str(c['author']['name']) : null;
      comments.push({ author, created: str(c['created']), updated: str(c['updated']), body: adfText(c['body'], 1_500), ...(str(c['parentId']) !== null || typeof c['parentId'] === 'number' ? { reply: true } : {}) });
    }
    const pl = isObj(p.payload) ? p.payload : {};
    const total = typeof pl['total'] === 'number' && Number.isInteger(pl['total']) ? pl['total'] : null;
    // A page crew cut is not the last one, whatever the vendor said.
    const isLast = cut > 0 ? false : typeof pl['isLast'] === 'boolean' ? pl['isLast'] : null;
    return { ok: true, items: [{ trackerId: tracker.trackerId, ref: key, value: { key, comments, total, isLast, ...(withheld > 0 ? { withheld } : {}), ...(cut > 0 ? { cut } : {}) } }], next: null };
  },
};

/** The account a Jira credential belongs to (`atlassianUserInfo`): its `accountId` alone, no issue rows. */
const jiraAccount: PmToolBinding = {
  system: 'jira',
  tool: 'atlassianUserInfo',
  disclosure: 'structure',
  bindArgs(_args, linked) {
    const tenants = [...new Set(linked.map((t) => t.tenant))];
    if (tenants.length === 0) return refuse('outside_linked_set', 'no Jira project is linked to this step');
    return { ok: true, args: {}, tenant: tenants[0]!, trackers: [...linked] };
  },
  project(result, prepared) {
    const p = payloadOf(result, JIRA_ERRORS);
    if (!p.ok) return p;
    const id = isObj(p.payload) ? str(p.payload['accountId']) ?? str(p.payload['account_id']) : null;
    if (id === null || id.length > 128) return unknownShape('the tracker', 'its account', p.payload);
    return { ok: true, items: [{ trackerId: prepared.trackers[0]!.trackerId, ref: 'account', value: { accountId: id } }], next: null };
  },
};

/** The Jira sites of an answer to `getAccessibleAtlassianResources` (v2 `{resources}`, REST array); `null`: not that shape. */
export function jiraSitesOf(p: unknown): Array<{ id: string; label: string; host: string | null }> | null {
  const list = siteListOf(p);
  if (list === null) return null;
  const host = (u: unknown): string | null => {
    try {
      const x = new URL(String(u));
      return x.protocol === 'https:' && x.username === '' && x.password === '' ? x.host.toLowerCase() : null;
    } catch {
      return null;
    }
  };
  const out = new Map<string, { id: string; label: string; host: string | null }>();
  // Every host each site id is named at, across ALL entries (whatever their products): two hosts confirm none.
  const hosts = new Map<string, Set<string | null>>();
  for (const s of list) {
    const id = isObj(s) ? siteIdOf(s) : null;
    if (id !== null && id !== false) hosts.set(id, (hosts.get(id) ?? new Set()).add(host((s as Record<string, unknown>)['url'])));
  }
  let readable = 0;
  for (const s of list) {
    if (!isObj(s)) continue;
    const id = siteIdOf(s);
    if (id === false) return null;
    if (id === null) continue;
    readable++;
    // A site the answer says has no Jira (a Confluence-only site, an empty product list; the REST shape's entry whose
    // scopes are all another product's) is no tracker's site.
    const products = Array.isArray(s['products']) ? (s['products'] as unknown[]) : null;
    if (products !== null && !products.some((x) => /^jira/i.test(String(isObj(x) ? x['id'] ?? x['key'] ?? x['name'] ?? '' : x)))) continue;
    const scopes = products === null && Array.isArray(s['scopes']) ? (s['scopes'] as unknown[]) : null;
    if (scopes !== null && scopes.length > 0 && !scopes.some((x) => typeof x === 'string' && /jira/i.test(x))) continue;
    const named = [...(hosts.get(id) ?? [])];
    // One site named at two hosts (or once without one): no host is confirmed; a site-form address then proves nothing.
    const h = named.length === 1 ? named[0]! : null;
    const was = out.get(id);
    const name = typeof s['name'] === 'string' && s['name'].trim() !== '' ? vendorText(s['name'], 100) : null;
    out.set(id, { id, label: name ?? was?.label ?? h ?? named.find((x) => x !== null) ?? id, host: h });
  }
  // Entries, none of them readable as a site: not a shape crew knows.
  if (list.length > 0 && readable === 0) return null;
  return [...out.values()];
}

/** Every distinct site id an answer to `getAccessibleAtlassianResources` names, whatever its products; `null`: not that shape. */
export function atlassianSiteIdsOf(p: unknown): string[] | null {
  const list = siteListOf(p);
  if (list === null) return null;
  const ids = new Set<string>();
  for (const s of list) {
    const id = isObj(s) ? siteIdOf(s) : null;
    if (id === null || id === false) return null;
    ids.add(id);
  }
  return [...ids];
}

/** The ONE site list of an answer (an array, or `resources` / `sites` / `accessibleResources`); two lists = `null`. */
function siteListOf(p: unknown): unknown[] | null {
  if (Array.isArray(p)) return p;
  if (!isObj(p)) return null;
  const lists = [p['resources'], p['sites'], p['accessibleResources']].filter(Array.isArray);
  return lists.length === 1 ? (lists[0] as unknown[]) : null;
}

/** A site entry's id (`cloudId`, or `id`); `false` when both are named and disagree, `null` when neither is one. */
function siteIdOf(s: Record<string, unknown>): string | null | false {
  const a = str(s['cloudId']);
  const b = str(s['id']);
  if (a !== null && b !== null && a !== b) return false;
  const id = a ?? b;
  return id !== null && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : null;
}

/** The sites of `getAccessibleAtlassianResources`, cut to the tenants linked to this step: `{cloudId, url}` each. */
const jiraSites: PmToolBinding = {
  system: 'jira',
  tool: 'getAccessibleAtlassianResources',
  disclosure: 'structure',
  bindArgs(_args, linked) {
    const tenants = [...new Set(linked.map((t) => t.tenant))];
    if (tenants.length === 0) return refuse('outside_linked_set', 'no Jira project is linked to this step');
    return { ok: true, args: {}, tenant: tenants[0]!, trackers: [...linked] };
  },
  project(result, prepared) {
    const p = payloadOf(result, JIRA_ERRORS);
    if (!p.ok) return p;
    const sites = jiraSitesOf(p.payload);
    if (sites === null) return unknownShape('the tracker', 'its sites', p.payload);
    const items: PmItem[] = [];
    for (const s of sites) {
      const t = prepared.trackers.find((x) => x.tenant === s.id);
      // A site no tracker of this step is linked on is not shown (the credential may reach many).
      if (t === undefined) continue;
      // The site's address must be the host confirmed at link time, when one was.
      const host = t.siteHost != null ? (s.host === t.siteHost.toLowerCase() ? t.siteHost : null) : s.host;
      if (t.siteHost != null && host === null) continue;
      items.push({ trackerId: t.trackerId, ref: `site:${s.id}`, value: { cloudId: s.id, ...(host !== null ? { url: `https://${host}` } : {}) } });
    }
    return { ok: true, items, next: null };
  },
};

const jiraKey = (n: number, t: PmTrackerRef): string => `${t.key}-${n}`;

/** A Jira tracker is one project key, such as `PROJA`. */
const validJiraKey = (key: string): boolean => /^[A-Z][A-Z0-9_]{0,19}$/.test(key);

type Fail = { ok: false; code: string; reason: string };

/** Jira sites the credential reaches (`getAccessibleAtlassianResources`): v2 `{resources: [{cloudId, url, products}]}`. */
async function pickerSites(io: PickerIo): Promise<{ ok: true; sites: Array<{ id: string; label: string; host: string | null }> } | Fail> {
  const r = await io.call('getAccessibleAtlassianResources', {});
  if (!r.ok) return r;
  const p = readPayloadWith(r.result, `${io.source} (getAccessibleAtlassianResources)`, JIRA_ERRORS);
  if (!p.ok) return p;
  const sites = jiraSitesOf(p.payload);
  if (sites === null) return unknownShape(io.source, 'its sites', p.payload);
  return { ok: true, sites: sites.map((s) => ({ ...s, label: trackerLabel(s.label, s.id) })) };
}

/** One page of a Jira site's projects (`listJiraProjects`). */
async function pickerProjects(io: PickerIo, cloudId: string, q: string, startAt: number): Promise<{ ok: true; rows: Array<{ key: string; label: string }>; more: boolean } | Fail> {
  // A non-primary operation on the Atlassian v2 server: by name, or through its executeRead meta-tool.
  const r = await io.op('listJiraProjects', cloudId, { ...(q !== '' ? { query: q } : {}), startAt, maxResults: PICKER_PAGE });
  if (!r.ok) return r;
  const pr = readPayloadWith(r.result, `${io.source} (listJiraProjects)`, JIRA_ERRORS);
  if (!pr.ok) return pr;
  const p = pr.payload;
  const list = Array.isArray(p) ? p : isObj(p) && Array.isArray(p['values']) ? (p['values'] as unknown[]) : isObj(p) && Array.isArray(p['projects']) ? (p['projects'] as unknown[]) : null;
  if (list === null) return unknownShape(io.source, 'its projects', p);
  const rows = list.filter(isObj).filter((x) => typeof x['key'] === 'string' && validJiraKey(x['key'])).map((x) => ({ key: x['key'] as string, label: trackerLabel(x['name'], x['key'] as string) }));
  const more = isObj(p) && p['isLast'] === false ? true : isObj(p) && typeof p['total'] === 'number' ? startAt + list.length < p['total'] : list.length >= PICKER_PAGE;
  return { ok: true, rows, more };
}

/** One page of the projects a Jira source lists now, site by site (`t`: the site, `s`: the offset in it). */
async function pickerList(io: PickerIo, q: string, cursor: Readonly<Record<string, unknown>>, onlyTenant: string | null): Promise<PickerPage> {
  const sites = await pickerSites(io);
  if (!sites.ok) return sites;
  const pool = onlyTenant === null ? sites.sites : sites.sites.filter((s) => s.id === onlyTenant);
  let t = typeof cursor['t'] === 'number' ? Math.trunc(cursor['t']) : 0;
  let s = typeof cursor['s'] === 'number' ? Math.trunc(cursor['s']) : 0;
  const rows: PickerRow[] = [];
  while (t < pool.length && rows.length === 0) {
    const site = pool[t]!;
    const r = await pickerProjects(io, site.id, q.trim(), s);
    if (!r.ok) return r;
    rows.push(...r.rows.map((x) => ({ tenant: site.id, tenantLabel: site.label, key: x.key, label: x.label })));
    if (r.more) {
      s += PICKER_PAGE;
      return { ok: true, rows, next: pickerCursor({ t, s }) };
    }
    t += 1;
    s = 0;
  }
  return { ok: true, rows, next: t < pool.length ? pickerCursor({ t, s: 0 }) : null };
}

async function pickerLookup(io: PickerIo, tenant: string, key: string): Promise<PickerFound> {
  if (!validJiraKey(key)) return { ok: false, status: 422, code: 'tracker_unknown', reason: 'a Jira tracker is one project key, such as PROJA' };
  const sites = await pickerSites(io);
  if (!sites.ok) return { ...sites, status: 503, code: 'source_unavailable', cause: sites.code };
  const site = sites.sites.find((s) => s.id === tenant);
  if (site === undefined) return { ok: false, status: 422, code: 'tracker_unknown', reason: `${io.source}'s credential reaches no Jira site ${tenant}` };
  // Every page of the key's search, until the exact key is found or the site says it was the last page.
  for (let page = 0; page < 20; page++) {
    const r = await pickerProjects(io, tenant, key, page * PICKER_PAGE);
    if (!r.ok) return { ...r, status: 503, code: 'source_unavailable', cause: r.code };
    const hit = r.rows.find((x) => x.key === key);
    if (hit !== undefined) return { ok: true, key: hit.key, label: hit.label, tenantLabel: site.label, siteHost: site.host };
    if (!r.more) return { ok: false, status: 422, code: 'tracker_unknown', reason: `${site.label} has no project ${key}` };
  }
  // Pages left that were not read: not a "no such project", which this could not tell.
  return { ok: false, status: 503, code: 'source_unavailable', reason: `${site.label} answered more projects matching ${key} than crew reads at once; try again with the exact key` };
}

/** A best-effort answer's payload (a refusal or a failed call is `null`: that part of the structure stays empty). */
const answered = (r: Awaited<ReturnType<PickerIo['op']>> | null): unknown => {
  if (r === null || !r.ok) return null;
  const p = payloadOf(r.result);
  return p.ok ? p.payload : null;
};

// ── Product publish (crew#1901, DES-1901; a profile's `publish` since crew#2011 P3) ─────────────────────────────────

/** (crew#1901) What a Jira summary holds. */
const JIRA_SUMMARY_MAX = 255;
/**
 * (crew#1901) A Jira description's budget: under what the read-back keeps of it (`PM_TEXT_MAX`), with room for the
 * escapes and markup the server's conversion to and from ADF may add.
 */
const JIRA_BODY_MAX = 5_000;

/**
 * (crew#1901) The footer a Jira description ends with: one visible line naming the run and the item, and a check word
 * (hex of sha256 over the exact run id and key) that survives the word comparison: words alone would make runs `r-1`
 * and `r.1` one footer (codex on #1997). No HTML comment (ADF has no form for one) and no rule: the read-back finds it
 * by its words (`publishWords`).
 */
export function jiraFooter(runId: string, key: string): string {
  const check = sha256Hex(`${runId}\u0000${key}`).slice(0, 20);
  return `\n\nPublished by wicked-crew from run ${runId} (item ${key}, check ${check})`;
}

/** (crew#1901) Whether a Jira issue is THIS item: its summary, and a description that ends with the item's footer words. */
function jiraIsItem(read: PublishRead, runId: string, it: PublishDraft): boolean {
  const tail = publishWords(jiraFooter(runId, it.key));
  const w = publishWords(read.body);
  return read.title === it.title && (w === tail || w.endsWith(` ${tail}`));
}

/**
 * (crew#1901) Whether a Jira issue reads back as approved: summary, the description's words, and, when the answer is
 * Jira's full view, the issue type and the parent. Every Jira issue has a type, so an answer that names none is the
 * Atlassian v2 primary tool's compact view, which leaves out `issuetype` and `parent` whatever `fields` asks for
 * (atlassian-mcp-server#256; the R-B check on #1997): there the type and the parent are not judged, never read as wrong.
 */
function jiraReadsAs(read: PublishRead, it: PublishDraft, parent: PublishRef | null): boolean {
  const full = read.type !== null;
  return read.title === it.title && publishWords(read.body) === publishWords(it.body) && (!full || (read.type === (it.issueType ?? null) && read.parent === parent));
}

/**
 * (crew#1901) The key a `createJiraIssue` answer names, when crew can take it as a key of the tracker's project: one
 * JSON answer (bare or in the v2 server's `{data: …}`), a `key` of the linked project, and an address, when it carries
 * one, that names the site crew called. This proves only what the answer SAYS: the read-back proves it is the item.
 * `vendorError`: the closed-set words of an error the vendor answered (its status and vetted scopes, never its text).
 */
export function jiraCreatedKey(result: Record<string, unknown>, who: string, t: { key: string; tenant: string; siteHost: string | null }): { ok: true; key: string } | { ok: false; vendorError: string | null } {
  const a = readPayloadWith(result, who, JIRA_ERRORS);
  if (!a.ok) return { ok: false, vendorError: a.code === 'vendor_error' ? a.reason : null };
  const p = typeof a.payload === 'object' && a.payload !== null && !Array.isArray(a.payload) ? (a.payload as Record<string, unknown>) : null;
  const m = p !== null && typeof p['key'] === 'string' ? JIRA_ISSUE_KEY.exec(p['key']) : null;
  if (m === null || m[1] !== t.key || jiraProof(p!, t.tenant, t.siteHost) === 'contradicted') return { ok: false, vendorError: null };
  return { ok: true, key: m[0] };
}

const validHost = (h: string | null): h is string => h !== null && /^[a-z0-9.-]{1,253}$/i.test(h);

/**
 * (crew#1901) How a card names a Jira site: the host link time confirmed, or its cloudId; never the site's label, which
 * is the vendor's text (codex on #1997).
 */
const jiraSiteOf = (t: { siteHost: string | null; tenant: string }): string => (validHost(t.siteHost) ? t.siteHost : t.tenant);

/** (crew#1901) A Jira issue's address, built by crew from the site's host confirmed at link time (never the answer's). */
const jiraUrl = (t: { siteHost: string | null }, key: string): string | null => (validHost(t.siteHost) ? `https://${t.siteHost}/browse/${key}` : null);

/** (crew#1901) The issue types of a Jira project, as `listJiraProjectIssueTypesMetadata` answers them. */
type JiraType = { name: string; level: number | null; subtask: boolean | null };

/** The issue types of an answer (`{issueTypes: […]}` or `{values: […]}`), or `null` for a shape crew does not know. */
function jiraTypesOf(payload: unknown): JiraType[] | null {
  const o = typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
  const list = o === null ? null : Array.isArray(o['issueTypes']) ? o['issueTypes'] : Array.isArray(o['values']) ? o['values'] : null;
  if (list === null) return null;
  const out: JiraType[] = [];
  for (const x of list as unknown[]) {
    if (typeof x !== 'object' || x === null) continue;
    const r = x as Record<string, unknown>;
    // Only Jira's standard names are ever taken ({@link jiraTypeFor}); any other is not read at all.
    if (typeof r['name'] !== 'string' || !/^(?:epic|story|task|sub-task|subtask)$/i.test(r['name'])) continue;
    const level = typeof r['hierarchyLevel'] === 'number' && Number.isInteger(r['hierarchyLevel']) ? r['hierarchyLevel'] : null;
    out.push({ name: r['name'], level, subtask: typeof r['subtask'] === 'boolean' ? r['subtask'] : null });
  }
  return out;
}

/**
 * (crew#1901, DES-1901) The Jira type each level of the plan is created as: an epic the project's Epic type, a feature a
 * standard type under it (Story, else Task), a story the project's subtask type under its feature. Only Jira's standard
 * names are taken (a closed set: a type's name goes on the card and into the journal, so no other vendor text does;
 * codex on #1997), at the hierarchy level Jira says (1, 0, -1) or, when it says none, by the subtask flag. `null`: the
 * project has no such type.
 */
function jiraTypeFor(types: readonly JiraType[], kind: PublishDraft['kind']): string | null {
  const named = (list: readonly JiraType[], ...names: string[]): string | null => {
    for (const n of names) {
      const hit = list.find((t) => t.name.toLowerCase() === n);
      if (hit !== undefined) return hit.name;
    }
    return null;
  };
  if (kind === 'epic') return named(types.filter((t) => t.level === 1 || (t.level === null && t.subtask !== true)), 'epic');
  if (kind === 'feature') return named(types.filter((t) => t.level === 0 || (t.level === null && t.subtask !== true)), 'story', 'task');
  return named(types.filter((t) => t.level === -1 || (t.level === null && t.subtask === true)), 'sub-task', 'subtask');
}

/** (crew#1901) The names the saved `createJiraIssue` takes for what publishing sends: from its stored input schema. */
const JIRA_WRITE_BASE = ['cloudId', 'projectKey', 'summary', 'description'] as const;
const jiraWriteOf: PmPublish['write']['shape'] = (tool, needParent) => {
  const props = tool.inputSchema !== null && typeof tool.inputSchema['properties'] === 'object' && tool.inputSchema['properties'] !== null ? Object.keys(tool.inputSchema['properties'] as Record<string, unknown>) : [];
  const has = (n: string): boolean => props.includes(n);
  const missing: string[] = JIRA_WRITE_BASE.filter((n) => !has(n));
  const issueType = has('issueTypeName') ? 'issueTypeName' : has('issueType') ? 'issueType' : null;
  if (issueType === null) missing.push('issueTypeName');
  if (needParent && !has('parent')) missing.push('parent');
  return missing.length > 0 || issueType === null ? { ok: false, missing } : { ok: true, w: { issueType, parent: has('parent') ? 'parent' : null, schemaHash: tool.schemaHash } };
};

/**
 * (crew#1901, DES-1901) A plan becomes Jira issues in one project on one site (`KEY@<cloudId>`): each item through the
 * source's saved `createJiraIssue` (its argument names from the saved schema, the `cloudId` crew's own), an epic as the
 * project's Epic type, a feature as a standard type under it (Story, else Task), a story as the project's subtask type
 * under its feature, each linked by Jira's `parent` field. An item is created only once reading the answered key back
 * shows THIS item; the read-back compares the summary, the type, the parent and the description's words.
 */
const jiraPublish: PmPublish = {
  ref: 'key',
  named: true,
  words: {
    vendor: 'Jira',
    noun: 'Jira project',
    hint: 'a Jira project as KEY@<cloudId>, or <source>:KEY@<cloudId>',
    refHint: (sel) => `its key (${sel.key}-12)`,
    fields: 'summary or description',
  },
  target: {
    parse(raw) {
      const m = /^(?:([^\s:/@]{1,100}):)?([A-Z][A-Z0-9_]{0,19})@([A-Za-z0-9-]{1,64})$/.exec(raw.trim());
      return m === null ? null : { source: m[1] ?? null, key: m[2]!, tenant: m[3]! };
    },
    name: (key, tenant) => `${key}@${tenant}`,
    reaches: () => true,
    matches: (t, sel) => t.key === sel.key && t.tenant === sel.tenant,
    // Named by the host link time confirmed, or the cloudId: never the site's label, which is the vendor's text.
    listed: (t) => ({ system: 'jira', label: `${t.key} on ${validHost(t.siteHost) ? t.siteHost : `site ${t.tenant}`}` }),
  },
  text: {
    // A plain list item: Jira's conversion owns the task form.
    box: '- ',
    invisible: 'crew cannot read back from Jira',
    title: (t) => (t.length > JIRA_SUMMARY_MAX ? `is longer than the ${JIRA_SUMMARY_MAX} characters a Jira summary holds` : null),
    line: () => null,
    // The parent is Jira's own field, never a line of the description.
    body(lines, runId, key) {
      const body = `${lines.join('\n')}${jiraFooter(runId, key)}`;
      return body.length > JIRA_BODY_MAX ? null : body;
    },
  },
  write: {
    tool: 'createJiraIssue',
    shape: jiraWriteOf,
    needsRead: true,
    args(t, it, parent, w) {
      const issueType = String(w!['issueType']);
      const args: Record<string, unknown> = { cloudId: t.tenant, projectKey: t.key, summary: it.title, description: it.body, [issueType]: it.issueType };
      if (typeof parent === 'string' && typeof w!['parent'] === 'string') args[w!['parent']] = parent;
      return args;
    },
    created(result, who, t) {
      const a = jiraCreatedKey(result, who, t);
      if (a.ok) return { ok: true, ref: a.key, url: jiraUrl(t, a.key) };
      return { ok: false, why: a.vendorError !== null ? `Jira answered an error, which it may also do after it created an issue (${a.vendorError})` : `Jira answered in a shape crew could not read as ${t.key}'s new issue` };
    },
    prove: true,
  },
  types: {
    tool: 'listJiraProjectIssueTypesMetadata',
    args: (t) => ({ projectIdOrKey: t.key }),
    of: jiraTypesOf,
    pick: (types, kind) => jiraTypeFor(types as JiraType[], kind),
    missing(kind, key) {
      const level = kind === 'epic' ? 'an Epic type' : kind === 'feature' ? 'a Story or Task type' : 'a subtask type, Sub-task or Subtask';
      return `${key} has no issue type for the plan's ${kind}s (${level}, by Jira's standard name); a Jira admin adds one, or compose without that level`;
    },
  },
  identity(payload) {
    const m = isObj(payload) ? payload : null;
    // The Atlassian account id only: a display name is the vendor's text, never shown on the card.
    const acct = m === null ? null : (m['accountId'] ?? m['account_id']);
    return typeof acct === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(acct) ? { identity: acct, principal: acct } : null;
  },
  card: (t) => ({ site: jiraSiteOf(t) }),
  read: {
    number(ref, t) {
      const m = typeof ref === 'string' ? JIRA_ISSUE_KEY.exec(ref) : null;
      return m !== null && m[1] === t.key ? Number(m[2]) : null;
    },
    view: (v, ref) =>
      v['key'] !== ref || typeof v['summary'] !== 'string'
        ? null
        : {
            title: v['summary'],
            body: typeof v['description'] === 'string' ? v['description'] : '',
            url: null,
            type: typeof v['issuetype'] === 'string' ? v['issuetype'] : null,
            parent: typeof v['parent'] === 'string' ? v['parent'] : null,
          },
    show: (ref) => String(ref),
  },
  readBack: {
    expect: (it, parent) => JSON.stringify({ jira: 1, title: it.title, type: it.issueType ?? null, parent, words: publishWords(it.body) }),
    judge: jiraReadsAs,
    isItem: (read, runId, it) => jiraIsItem(read, runId, it),
    url: (t, ref) => (t === null ? null : jiraUrl(t, String(ref))),
  },
};

export const jiraProfile: PmProfile = {
  system: 'jira',
  version: 1,
  tenant: { proof: 'arg', arg: 'cloudId', vendorOrigins: [ATLASSIAN_MCP_ORIGIN] },
  bindings: [jiraGetIssue, jiraSearch, jiraComments, jiraAccount, jiraSites],
  // The narrowest of the 40 the server lists (coord ruling 2026-12-05): Jira read and search (issues, comments, projects,
  // statuses, issue types), Jira write (createJiraIssue, comment, transition), the account (atlassianUserInfo), the
  // sites (getAccessibleAtlassianResources: read:account, Atlassian's answer on atlassian-mcp-server#285) and a refresh
  // token (offline_access).
  oauthScopes: ['read:jira:agent-interface', 'search:jira:agent-interface', 'write:jira:agent-interface', 'read:me', 'read:account', 'offline_access'],
  tools: {
    read: { tool: 'getJiraIssue' },
    search: { tool: 'searchJiraIssuesUsingJql' },
    account: { tool: 'atlassianUserInfo' },
    comment: { tool: 'addOrEditJiraIssueComment' },
    transition: { tool: 'transitionJiraIssue' },
    transitions: { tool: 'listJiraIssueTransitions', via: 'op' },
  },
  issue: {
    key: jiraKey,
    readArgs: (n, t) => ({ cloudId: t.tenant, issueIdOrKey: jiraKey(n, t) }),
    searchArgs: (text, t) => ({ cloudId: t.tenant, jql: `${text !== '' ? `text ~ "${text}" ` : ''}ORDER BY updated DESC`, maxResults: 20 }),
    view: (v) => ({ title: v['summary'], state: typeof v['status'] === 'string' ? v['status'] : null, category: (v['statusCategory'] as 'todo' | 'doing' | 'done' | null) ?? null, body: v['description'] }),
  },
  actions: {
    commentArgs: (n, t, body) => ({ cloudId: t.tenant, issueIdOrKey: jiraKey(n, t), commentBody: body }),
    transitionArgs: (n, t, id) => ({ cloudId: t.tenant, issueIdOrKey: jiraKey(n, t), transition: { id } }),
    transitionsArgs: (n, t) => ({ issueIdOrKey: jiraKey(n, t) }),
    pickTransition(want, listed, words) {
      const list = isObj(listed) && Array.isArray(listed['transitions']) ? (listed['transitions'] as unknown[]).filter(isObj) : null;
      if (list === null) return { ok: false, status: 503, code: 'source_unavailable', error: `${words.source} could not list ${words.issue}'s transitions now` };
      const lower = want.toLowerCase();
      const hit = list.find((x) => (isObj(x['to']) && String(x['to']['name'] ?? '').toLowerCase() === lower) || String(x['name'] ?? '').toLowerCase() === lower);
      if (hit === undefined) {
        const names = list.map((x) => (isObj(x['to']) ? String(x['to']['name'] ?? '') : String(x['name'] ?? ''))).filter((n) => n !== '');
        return { ok: false, status: 409, code: 'transition_unavailable', error: `${words.issue} cannot move to ${want} now; it can move to ${names.join(', ') || 'nothing'}` };
      }
      const to = isObj(hit['to']) ? hit['to'] : {};
      const id = String(hit['id'] ?? '');
      if (id === '') return { ok: false, status: 503, code: 'source_unavailable', error: `${words.source} answered a transition with no id` };
      return { ok: true, to: String(to['name'] ?? hit['name'] ?? want), category: jiraCategory(to['statusCategory']), id };
    },
  },
  picker: {
    tools: ['getAccessibleAtlassianResources', 'listJiraProjects', 'listJiraProjectIssueTypesMetadata', 'listJiraStatuses', 'getJiraIssueTypeMetaWithFields'],
    validKey: validJiraKey,
    list: pickerList,
    lookup: pickerLookup,
    async structure(io, tenant, key) {
      const t = await io.op('listJiraProjectIssueTypesMetadata', tenant, { projectIdOrKey: key }).catch(() => null);
      // The live operation answers three questions; `project` is a project's statuses (crew#1901, t21).
      const st = await io.op('listJiraStatuses', tenant, { mode: 'project', projectKey: key }).catch(() => null);
      const types = t !== null && t.ok ? listOf(answered(t), 'issueTypes', 'values') : [];
      // The fields of the first issue type: identifiers, names and value types only (never a value or a default).
      const first = types.find((x) => typeof x['id'] === 'string');
      const f = first === undefined ? null : await io.op('getJiraIssueTypeMetaWithFields', tenant, { projectIdOrKey: key, issueTypeId: first['id'] }).catch(() => null);
      return {
        issueTypes: types.map((x) => trackerLabel(x['name'], '?')),
        // The live v2 answer names it `category` (crew#1901, t21); Jira's REST statuses, `statusCategory`.
        states: st !== null && st.ok ? listOf(answered(st), 'values', 'statuses').map((x) => ({ name: trackerLabel(x['name'], '?'), category: jiraCategory(x['statusCategory'] ?? x['category']) })) : [],
        fields:
          f !== null && f.ok
            ? listOf(answered(f), 'fields', 'values').map((x) => ({ id: trackerLabel(x['fieldId'] ?? x['key'] ?? x['id'], '?'), name: trackerLabel(x['name'], '?'), type: isObj(x['schema']) ? trackerLabel(x['schema']['type'], '?') : null }))
            : [],
      };
    },
  },
  publish: jiraPublish,
  // A Jira key leads the PR title (Jira links a pull request whose title names the key) and rides a `Tracks:` line.
  link: {
    family: 'key',
    isRef: (ref) => /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$/.test(ref),
    titleKey: true,
    trackLine: (refs) => `Tracks: ${refs.join(', ')} (Jira)`,
    bareAs: false,
  },
  errors: JIRA_ERRORS,
};
