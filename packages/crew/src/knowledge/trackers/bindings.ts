/**
 * Resource bindings with response projectors (DES-PM-001 §3.1): what keeps every agent call to a PM system's own MCP
 * server inside the unit's linked set L(u, S), whatever the credential can reach.
 *
 * One credential usually reads every project on a Jira site, and often several sites; a GitHub token reads every repo
 * its owner can. So a source-level switch is not enough. For each PM tool crew knows, a binding says:
 *
 * - `bindArgs`: which arguments name the tenant and the project or repo. The gate SETS the tenant itself (Jira's
 *   `cloudId`; GitHub's host is the server's), and REWRITES or REFUSES the project argument so it stays inside L:
 *   a key must be a linked key, a repo a linked repo; a JQL query gets `project in (<linked keys>) AND (<jql>)`; a
 *   GitHub issue search gets the linked `repo:` qualifiers when it names none, and is refused when it names another.
 *   Arguments a binding does not name are dropped, never sent (an allowlist). JQL functions such as
 *   `projectsLeadByUser()` cannot be judged without a full parser, so the rewrite is defence in depth only.
 * - `project`: the RESPONSE PROJECTOR, which is the boundary. The answer is rebuilt from admitted items only: an item
 *   whose identity (the Jira issue key's project on the tenant crew set; a GitHub `html_url`'s owner/repo) is outside
 *   L is dropped; totals are recomputed from what was admitted, pagination is kept only when nothing was dropped,
 *   every other field is left out unless the binding keeps it, and an answer whose shape the projector does not know
 *   is refused. Text and structured copies are never passed through: the one answer is built from the items.
 *
 * A tool with no binding here (Rovo `search`, `executeRead`, Confluence, Teamwork Graph, every write, `get_me`, …) is
 * unavailable to agents. Jira's account metadata (`atlassianUserInfo`, `getAccessibleAtlassianResources`) is bound as
 * `structure`: the account id, and the sites of the linked trackers only.
 * Vendor text (titles, bodies, comments, labels) is untrusted: it rides inside the gate's envelope as data.
 *
 * (crew#2011) Each vendor's bindings live in its PROFILE (./profiles/<system>.ts), and `PROFILES` (./profiles/index.ts)
 * is the one list of PM systems: `bindingFor`, `boundToolNames` and the policy version read it. This file keeps the
 * generic parts every profile uses: the payload reader, vendor text, outlines and error words.
 */

import type { PmSystem, ToolBinding } from '../registry/entry.js';
import { PROFILES } from './profiles/index.js';
import type { PmProfile } from './profiles/types.js';

// The vendor halves moved to their profiles (crew#2011 P1): re-exported here, so no importer changes.
export { ATLASSIAN_MCP_ORIGIN, atlassianSiteIdsOf, boundJql, JIRA_ISSUE_KEY, jiraCategory, jiraProof, jiraSitesOf } from './profiles/jira.js';
export { GITHUB_TENANT, githubUrlIdentity, repoKey, searchQualifiers } from './profiles/github.js';

/** One tracker of L(u, S): a linked (tenant, key) of one source. */
export interface LinkedTracker {
  trackerId: string;
  tenant: string;
  key: string;
  /** Jira: the site's host (`acme.atlassian.net`), confirmed at link time; an issue's own address must name it. */
  siteHost?: string | null;
}

/** A unit asks for at most this many issues per call. */
export const PM_PAGE_MAX = 50;
/** An issue body, a description or a comment is cut to this many characters. */
export const PM_TEXT_MAX = 6_000;
/** At most this many comments per issue are kept. */
export const PM_COMMENTS_MAX = 20;

export type Prepared =
  | { ok: true; args: Record<string, unknown>; tenant: string; trackers: LinkedTracker[] }
  | { ok: false; code: string; reason: string };

/** One admitted item: the tracker it belongs to, its reference (`PROJA-1`, `owner/repo#42`) and the kept fields. */
export interface PmItem {
  trackerId: string;
  ref: string;
  value: Record<string, unknown>;
}

export type Projected = { ok: true; items: PmItem[]; next: string | null } | { ok: false; code: string; reason: string };

/**
 * What the projector may lean on besides the answer itself (see {@link jiraAdmit}): `vendorBindsTenant`, the entry talks
 * to the vendor's own server (`https://mcp.atlassian.com`), which runs each call against the `cloudId` crew set; and
 * `soleSite`, the one site the entry's credential reaches, read from the vendor just now (`null`: several, or unknown).
 */
export interface ProjectOpts {
  vendorBindsTenant?: boolean;
  soleSite?: string | null;
}

/** Whether an item without an address may be admitted on the tenant crew bound (both conditions of {@link ProjectOpts}). */
export const tenantProves = (opts: ProjectOpts | undefined, tenant: string): boolean => opts?.vendorBindsTenant === true && typeof opts.soleSite === 'string' && opts.soleSite === tenant;

export interface PmToolBinding {
  system: PmSystem;
  tool: string;
  /** What the answer discloses: issue content is `rows` (needs "query"); account metadata is `structure` ("see"). */
  disclosure: 'rows' | 'structure';
  bindArgs(args: Record<string, unknown>, linked: readonly LinkedTracker[]): Prepared;
  project(result: Record<string, unknown>, prepared: Extract<Prepared, { ok: true }>, opts?: ProjectOpts): Projected;
}

/**
 * Whether an entry's server is its vendor's own remote MCP server (an https `mcp-http` entry on one of the profile's
 * `tenant.vendorOrigins`, Atlassian's for Jira): the only kind that runs each call against the tenant crew set.
 */
export function vendorBindsTenant(config: { kind: string; url?: string | null }, system: PmSystem): boolean {
  const origins = profileFor(system)?.tenant.vendorOrigins ?? [];
  if (origins.length === 0 || config.kind !== 'mcp-http' || typeof config.url !== 'string') return false;
  try {
    const u = new URL(config.url);
    return origins.includes(u.origin) && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
export const refuse = (code: string, reason: string): { ok: false; code: string; reason: string } => ({ ok: false, code, reason });

/** Vendor text as kept: control characters out (newlines stay), cut to `max`. */
export function vendorText(v: unknown, max = PM_TEXT_MAX): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');
  return t.length <= max ? t : `${t.slice(0, max)}… (cut at ${max} characters)`;
}

/** The text of an Atlassian document (ADF): its `text` nodes in order, paragraphs on their own lines. No attrs, no URLs. */
export function adfText(doc: unknown, max = PM_TEXT_MAX): string | null {
  if (typeof doc === 'string') return vendorText(doc, max);
  if (!isObj(doc)) return null;
  const out: string[] = [];
  let len = 0;
  const walk = (n: unknown, depth: number): void => {
    if (len > max || depth > 64 || !isObj(n)) return;
    if (n['type'] === 'text' && typeof n['text'] === 'string') {
      out.push(n['text']);
      len += n['text'].length;
    }
    if (n['type'] === 'hardBreak') out.push('\n');
    if (Array.isArray(n['content'])) {
      for (const c of n['content']) {
        if (len > max) break;
        walk(c, depth + 1);
      }
    }
    if (n['type'] === 'paragraph' || n['type'] === 'heading' || n['type'] === 'listItem') out.push('\n');
  };
  walk(doc, 0);
  return vendorText(out.join('').replace(/\n{3,}/g, '\n\n').trim(), max);
}

/**
 * The Atlassian v2 server wraps an answer as `{data: …}`, sometimes with metadata beside it (`appliedContentFormat`,
 * `context`): the payload is what `data` holds. Anything else is its own payload. Siblings are dropped, never read:
 * every projector rebuilds its answer from the items it admits.
 */
export function unwrapData(p: unknown): unknown {
  if (!isObj(p) || !('data' in p) || isErrorEnvelope(p)) return p;
  return isObj(p['data']) || Array.isArray(p['data']) ? p['data'] : p;
}

/**
 * The field names an outline may print: the schema of the answers crew reads (MCP, Atlassian v2 and REST, GitHub). Any
 * other key may be vendor data (a custom field's label, a customer's name, an issue key), so it is only counted.
 */
const KNOWN_KEYS: ReadonlySet<string> = new Set([
  'content', 'type', 'text', 'isError', 'structuredContent', 'data', 'error', 'message', 'statusCode', 'status', 'errorMessages', 'errors', 'context', 'appliedContentFormat',
  'resources', 'sites', 'accessibleResources', 'cloudId', 'id', 'url', 'name', 'products', 'access', 'scopes', 'avatarUrl', 'accountId', 'account_id',
  'issues', 'nodes', 'totalCount', 'total', 'remainingCount', 'pageInfo', 'hasNextPage', 'endCursor', 'isLast', 'nextPageToken', 'startAt', 'maxResults', 'values', 'projects',
  'key', 'self', 'webUrl', 'fields', 'summary', 'description', 'issuetype', 'priority', 'assignee', 'reporter', 'labels', 'created', 'updated', 'project', 'statusCategory', 'customFields', 'attachment', 'comment',
  'comments', 'author', 'body', 'displayName', 'visibility', 'jsdPublic', 'parentId', 'issueKey', 'issueId', 'transitions', 'to',
  'items', 'total_count', 'incomplete_results', 'number', 'title', 'state', 'html_url', 'user', 'login', 'full_name', 'result', 'results', 'warnings',
]);
const BLOCK_TYPES: ReadonlySet<string> = new Set(['text', 'image', 'audio', 'resource', 'resource_link']);
const OUTLINE_MAX = 700;
const cap = (s: string): string => (s.length <= OUTLINE_MAX ? s : `${s.slice(0, OUTLINE_MAX)}…`);

/**
 * The value-free outline of a JSON value, for a diagnosis: its type, its plain field names and array lengths, a few
 * levels deep. Never a value: a string is `string`, a number `number`, and a key that is not a plain field name is
 * only counted.
 */
export function outlineOf(v: unknown, depth = 3): string {
  return cap(outline(v, depth));
}

function outline(v: unknown, depth: number): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return `array(${v.length})${v.length > 0 && depth > 0 ? `[${outline(v[0], depth - 1)}]` : ''}`;
  if (typeof v !== 'object') return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? typeof v : 'other';
  const keys = Object.keys(v);
  const shown = keys.filter((k) => KNOWN_KEYS.has(k)).slice(0, 12);
  const more = keys.length - shown.length;
  const parts = shown.map((k) => (depth > 0 ? `${k}:${outline((v as Record<string, unknown>)[k], depth - 1)}` : k));
  if (more > 0) parts.push(`+${more} other key${more === 1 ? '' : 's'}`);
  // Bounded as it is built: a wide tree stops growing once the outline is longer than any reason shows.
  const out = `object{${parts.join(',')}}`;
  return out.length <= OUTLINE_MAX * 2 ? out : `${out.slice(0, OUTLINE_MAX * 2)}…}`;
}

/** The value-free outline of a whole tool result: its error flag, its content blocks (type; JSON outline or text length). */
export function resultOutline(result: unknown): string {
  if (!isObj(result)) return `result: ${outlineOf(result, 0)}`;
  const parts: string[] = [];
  if (result['isError'] !== undefined) parts.push(`isError ${result['isError'] === true ? 'true' : 'false'}`);
  const content = result['content'];
  if (!Array.isArray(content)) parts.push(`content ${content === undefined ? 'absent' : outlineOf(content, 0)}`);
  else {
    const blocks = content.slice(0, 4).map((c) => {
      if (!isObj(c)) return outlineOf(c, 0);
      const type = typeof c['type'] === 'string' && BLOCK_TYPES.has(c['type']) ? c['type'] : 'other';
      if (type !== 'text') return type;
      const text = typeof c['text'] === 'string' ? c['text'] : null;
      if (text === null) return 'text without text';
      try {
        return `text JSON ${outlineOf(JSON.parse(text) as unknown)}`;
      } catch {
        return `text, not JSON (${text.length} chars)`;
      }
    });
    parts.push(`content ${content.length} block${content.length === 1 ? '' : 's'}: [${blocks.join('; ')}${content.length > 4 ? '; …' : ''}]`);
  }
  parts.push(`structuredContent ${result['structuredContent'] === undefined ? 'absent' : 'present (not read)'}`);
  return cap(parts.join(', '));
}

/** `{"error": true, "message", "statusCode"}` (the Atlassian server, often without `isError`) or Jira's `{errorMessages}`. */
function isErrorEnvelope(p: unknown): p is Record<string, unknown> {
  if (!isObj(p)) return false;
  // An error beside data is an error: a contradictory answer is not read as a success.
  if (p['error'] === true || isObj(p['error'])) return true;
  // Jira's own error shape dominates whatever else the answer carries.
  return Array.isArray(p['errorMessages']) && p['errorMessages'].length > 0;
}

/**
 * The Atlassian scopes crew may repeat from an error (a fixed, vetted set): any other word of the vendor's sentence,
 * scope-shaped or not, is not repeated.
 */
const SCOPES: ReadonlySet<string> = new Set([
  'read:me', 'read:account', 'offline_access', 'read:jira-work', 'write:jira-work', 'read:jira-user', 'manage:jira-project', 'manage:jira-configuration',
  'read:jira:agent-interface', 'search:jira:agent-interface', 'write:jira:agent-interface', 'read:servicedesk-request', 'write:servicedesk-request',
  'read:page:confluence', 'write:page:confluence', 'read:space:confluence', 'search:confluence', 'read:confluence-user', 'read:comment:confluence', 'write:comment:confluence',
]);

/**
 * Atlassian's fixed words when it cannot resolve the sites an API token reaches (atlassian-mcp-server#285): matched,
 * never repeated, and read so only on a Jira source's in-band 401 (a 429 or 500 with the same words is not a scope
 * problem). Its v2 server resolves them for every site-scoped call under token sign-in, whatever `cloudId` says, and
 * a scoped token needs `read:account` for it (Atlassian's answer on #285).
 */
const NO_SITES = /^Failed to fetch accessible products\b/i;

/**
 * What an error answer may say: its HTTP status, and the scopes the vendor says are missing (each checked to be a
 * scope name), or what Atlassian's fixed "no sites" words mean. The vendor's other words are not shown: they can echo
 * a request. Atlassian's advice is given only for a Jira source (`system`); any other gets the vendor-neutral words.
 */
function vendorErrorReason(who: string, p: unknown, system: PmSystem | null): string {
  const env = isObj(p) ? p : {};
  const raw = env['statusCode'] ?? env['status'] ?? (isObj(env['error']) ? (env['error'] as Record<string, unknown>)['status'] : undefined);
  const status = typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : null;
  const msg = typeof env['message'] === 'string' ? env['message'] : '';
  const m = /Insufficient scopes?\.?\s*Required:\s*([^\n]{1,300})$/i.exec(msg.trim());
  const scopes = m === null ? [] : m[1]!.replace(/\.$/, '').split(/[\s,]+/).filter((x) => x !== '');
  const named = scopes.length > 0 && scopes.length <= 10 && scopes.every((x) => SCOPES.has(x)) ? scopes : [];
  const jira = system === 'jira';
  const hint =
    named.length > 0
      ? `: it says the token needs the scope${named.length === 1 ? '' : 's'} ${named.join(', ')}`
      : jira && status === 401 && NO_SITES.test(msg.trim())
        ? ': Atlassian could not find the sites this API token reaches, which it checks on every site call. A scoped API token needs the read:account scope for that, beside its Jira scopes: create the token again with read:account and enter it again (if it has read:account, check that your organization allows API-token sign-in to its MCP server)'
        : status === 401
          ? jira
            ? ': Atlassian refused this call for the credential, although the sign-in reached its server (check the token\'s scopes: a scoped API token needs read:account and its Jira scopes; that the token belongs to the account email; and that your organization allows API-token sign-in to its MCP server)'
            : ': the server refused this call for the credential, although the sign-in reached it (check the token and its scopes)'
        : status === 403
          ? ': the credential is not allowed this (a scoped API token may lack a scope, or your organization has not allowed the tool)'
          : status === 404
            ? ': not found'
            : '';
  return `${who} answered an error${status !== null ? ` (HTTP ${status})` : ''}${hint}; its other words are not shown`;
}

export type PayloadRead = { ok: true; payload: unknown } | { ok: false; code: string; reason: string };

/**
 * The ONE payload of a tool answer: the single text block holding JSON (other blocks, and text that is not JSON, are
 * left out, never passed on), `{data}` unwrapped. `structuredContent` is never read or passed on. An error, flagged by
 * `isError` or answered as an error envelope, is `vendor_error` with its HTTP status; a shape no reader knows is
 * `unknown_shape` with the answer's outline (block types, field names, array lengths; never a value).
 */
export function readPayload(result: Record<string, unknown>, who = 'the tracker', system: PmSystem | null = null): PayloadRead {
  const content = result['content'];
  const jsons: unknown[] = [];
  if (Array.isArray(content)) {
    for (const c of content) {
      if (!isObj(c) || c['type'] !== 'text' || typeof c['text'] !== 'string') continue;
      try {
        jsons.push(JSON.parse(c['text']) as unknown);
      } catch {
        // not JSON: left out
      }
    }
  }
  if (result['isError'] === true) {
    const j = jsons.length === 1 ? jsons[0] : null;
    const inner = unwrapData(j);
    return refuse('vendor_error', vendorErrorReason(who, isErrorEnvelope(j) ? j : isErrorEnvelope(inner) ? inner : j, system));
  }
  if (!Array.isArray(content) || jsons.length !== 1) return refuse('unknown_shape', `${who} answered a shape crew does not know (${resultOutline(result)})`);
  const p = jsons[0];
  if (isErrorEnvelope(p)) return refuse('vendor_error', vendorErrorReason(who, p, system));
  const inner = unwrapData(p);
  // An error wrapped in `data` is an error too.
  if (inner !== p && isErrorEnvelope(inner)) return refuse('vendor_error', vendorErrorReason(who, inner, system));
  return { ok: true, payload: inner };
}

/** {@link readPayload} for the projectors, with the binding's system (whose advice an error may carry). */
export function payloadOf(result: Record<string, unknown>, system: PmSystem | null = null): PayloadRead {
  return readPayload(result, 'the tracker', system);
}

/** A refusal for a payload that parsed, but not as the shape `what` needs: names its outline, never a value. */
export function unknownShape(who: string, what: string, payload: unknown): { ok: false; code: string; reason: string } {
  return refuse('unknown_shape', `${who} answered ${what} in a shape crew does not know (got ${outlineOf(payload)})`);
}

/** The profile of a PM system, or `null`: a system with no profile is no PM system. */
export function profileFor(system: PmSystem): PmProfile | null {
  return PROFILES.find((p) => p.system === system) ?? null;
}

/** Crew's binding for a PM tool, or `null`: such a tool is unavailable to agents. */
export function bindingFor(system: PmSystem, tool: string): PmToolBinding | null {
  return profileFor(system)?.bindings.find((b) => b.system === system && b.tool === tool) ?? null;
}

/** The policy string a binding is stored under (`jira/getJiraIssue@1`): its profile's version. */
export function bindingPolicy(b: Pick<PmToolBinding, 'system' | 'tool'>): string {
  const p = profileFor(b.system);
  // A binding with no profile has no policy in force: a version no profile has, so no stored binding matches it.
  return `${b.system}/${b.tool}@${p === null ? 'none' : p.version}`;
}

/** The binding a save stores for a tool of a PM entry: crew's current one, bound to the saved schema; `null` = none. */
export function bindingOnSave(system: PmSystem, tool: { name: string; schemaHash: string }): ToolBinding | null {
  const b = bindingFor(system, tool.name);
  return b === null ? null : { policy: bindingPolicy(b), schemaHash: tool.schemaHash };
}

/** The binding in force for a stored tool: crew's binding, when the stored one is its current policy on the saved schema. */
export function bindingInForce(system: PmSystem, t: { name: string; schemaHash: string | null; binding?: ToolBinding | null }): PmToolBinding | null {
  const b = bindingFor(system, t.name);
  const stored = t.binding ?? null;
  if (b === null || stored === null || t.schemaHash === null) return null;
  return stored.policy === bindingPolicy(b) && stored.schemaHash === t.schemaHash ? b : null;
}

/** Every tool name crew binds for `system` (the sheet and the tests). */
export function boundToolNames(system: PmSystem): string[] {
  return (profileFor(system)?.bindings ?? []).filter((b) => b.system === system).map((b) => b.tool);
}
