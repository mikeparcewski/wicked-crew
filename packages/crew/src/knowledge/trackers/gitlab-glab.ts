/**
 * GitLab issues through glab's own sign-in (operator order 2026-12-05): ONE GitLab connection, the one delivery already
 * uses (deliver-adapters.ts GITLAB, `glabSignedIn`). It replaces GitLab's MCP server, which took a hand-built
 * fine-grained personal access token with the MCP Execute and read permissions.
 *
 * A GitLab tracker source is an `mcp-stdio` registry entry whose command is the reserved name `wicked-crew-gitlab`
 * (profiles/gitlab.ts `GITLAB_GLAB_COMMAND`) with exactly `--hostname <host>`. Nothing of that name is ever started:
 * the one transport crew opens to an upstream (`transportFor`, mcp/probe.ts) answers it with the server below, in this
 * process, over the MCP SDK's in-memory pair. So the registry's probe, save, review and grant, and the data gate's scheduler,
 * bindings, projectors and scrub run exactly as for any MCP source.
 *
 * The server lists the tools profiles/gitlab.ts names, and answers them in the shapes GitLab's MCP server answered
 * (captured on GitLab.com, tests/fixtures/pm/gitlab/): the work item's `webUrl`, `iid`, top-level fields and its
 * LABELS / ASSIGNEES / NOTES widgets, `{work_items, pageInfo}`, `{nodes, pageInfo}`. So every admission rule of the
 * profile is unchanged: an item is admitted only by its own `webUrl`, on the host the entry was started for, in a
 * linked project.
 *
 * Each tool is one `glab api --hostname <host>` call: the request body on stdin (`--input -`), never `-f`/`-F`, whose
 * values glab can expand (`@file`, `:placeholder`); the environment is an allowlist (core/glab-env.ts `glabChildEnv`: the
 * MCP SDK's safe variables, where glab keeps its sign-in, and the proxy and CA variables), so no other daemon variable
 * (a forge token, a cloud key, `GLAB_DEBUG_HTTP`) reaches glab, and glab's sign-in is the one credential. crew never reads,
 * holds or prints a GitLab token. An error answers `{status, message}`: the gate shows the status and crew's own advice, never the vendor's
 * other words (binding-kit.ts `vendorErrorReason`).
 */

import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolRequestSchema, type CallToolResult, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

import { glabChildEnv, holdsCredential, holdsLabelledSecret, maskCredentials, maskKnownCredentials, maskStrings } from '../../core/glab-env.js';
import { childEnvWithBootEstateDb } from '../../core/governance-store.js';

/** One glab run: exit code (`null`: it did not finish), stdout, stderr. */
export interface GlabOut {
  code: number | null;
  stdout: string;
  stderr: string;
}
export type GlabRun = (args: readonly string[], input: string | null, timeoutMs: number) => Promise<GlabOut>;

/** An answer bigger than this is no answer (a work item with its notes is a few hundred KB at most). */
const GLAB_MAX_BYTES = 8 * 1024 * 1024;
const GLAB_TIMEOUT_MS = 20_000;

/** The real glab: `execFile` (no shell), glab's sign-in only, outside any repository. */
export const runGlab: GlabRun = (args, input, timeoutMs) =>
  new Promise((resolve) => {
    const child = execFile('glab', [...args], { timeout: timeoutMs, maxBuffer: GLAB_MAX_BYTES, encoding: 'utf8', cwd: tmpdir(), env: glabChildEnv(childEnvWithBootEstateDb(process.env)) }, (err, stdout, stderr) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'ENOENT') return resolve({ code: null, stdout: '', stderr: 'glab is not installed on this computer' });
      resolve({ code: err === null ? 0 : typeof code === 'number' ? code : null, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
    // glab may exit before it reads all of a long body (signed out, bad config): the pipe's EPIPE is the run's failure,
    // which the callback above reports, never an unhandled stream error that would end the daemon.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input ?? '');
  });

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const projectId = { type: 'string', description: 'The project full path (group/project, subgroups kept).' } as const;
const iid = { type: 'integer', minimum: 1, description: 'The work item (issue) iid in its project.' } as const;

/** The tools, as tools/list answers them. Their names and arguments are the ones profiles/gitlab.ts binds. */
export const GITLAB_GLAB_TOOLS = [
  {
    name: 'get_work_item',
    description: 'One work item of a project, with its notes when include names notes.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'work_item_iid'], properties: { project_id: projectId, work_item_iid: iid, include: { type: 'array', items: { type: 'string', enum: ['notes'] } }, notes_first: { type: 'integer', minimum: 1, maximum: 100, description: 'How many comment threads (each with all its replies), as GitLab pages them.' }, notes_after: { type: 'string', maxLength: 200, description: "The threads' endCursor to read on from." } } },
    annotations: READ,
  },
  {
    name: 'list_work_items',
    description: "A project's work items, newest first.",
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'], properties: { project_id: projectId, first: { type: 'integer', minimum: 1, maximum: 100 }, search: { type: 'string', maxLength: 400 }, state: { type: 'string', enum: ['opened', 'closed', 'all'] }, types: { type: 'array', maxItems: 10, items: { type: 'string', pattern: '^[A-Z_]{1,40}$' } } } },
    annotations: READ,
  },
  {
    name: 'list_projects',
    description: 'The projects the signed-in account is a member of.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { first: { type: 'integer', minimum: 1, maximum: 100 }, search: { type: 'string', maxLength: 100 }, after: { type: 'string', maxLength: 200 } } },
    annotations: READ,
  },
  {
    name: 'get_project',
    description: 'One project by its full path.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'], properties: { project_id: projectId } },
    annotations: READ,
  },
  {
    name: 'get_user',
    description: 'The signed-in account.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['me'], properties: { me: { type: 'boolean', const: true } } },
    annotations: READ,
  },
  {
    name: 'save_note',
    description: 'Add a comment to a work item.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'work_item_iid', 'body'], properties: { project_id: projectId, work_item_iid: iid, body: { type: 'string', minLength: 1, maxLength: 1_000_000, description: 'The comment. No line may start with / (a GitLab quick action).' } } },
    annotations: WRITE,
  },
  {
    name: 'save_work_item',
    description: 'Close or reopen a work item.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id', 'work_item_iid', 'state'], properties: { project_id: projectId, work_item_iid: iid, state: { type: 'string', enum: ['opened', 'closed'] } } },
    annotations: WRITE,
  },
] as const;

/** A project full path as GitLab takes it (the profile checks it too; this server takes nothing looser). */
const PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}(\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}){1,20}$/;

class BadArgs extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const pathArg = (a: Record<string, unknown>): string => {
  const p = a['project_id'];
  if (typeof p !== 'string' || p.length > 255 || !PATH.test(p)) throw new BadArgs('project_id is a project full path (group/project)');
  return p;
};
const intArg = (a: Record<string, unknown>, k: string, max: number, required: boolean): number | undefined => {
  const v = a[k];
  if (v === undefined && !required) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) throw new BadArgs(`${k} is an integer from 1 to ${max}`);
  return v;
};
const strArg = (a: Record<string, unknown>, k: string, max: number): string | undefined => {
  const v = a[k];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length > max) throw new BadArgs(`${k} is text of at most ${max} characters`);
  return v;
};
const only = (a: Record<string, unknown>, keys: readonly string[]): void => {
  for (const k of Object.keys(a)) if (!keys.includes(k)) throw new BadArgs(`${k} is not an argument of this tool`);
};

const WORK_ITEM_FIELDS = 'id iid title state createdAt updatedAt closedAt webUrl reference workItemType { name }';
const WIDGETS = 'widgets { type ... on WorkItemWidgetLabels { labels { nodes { title } } } ... on WorkItemWidgetAssignees { assignees { nodes { username } } } ... on WorkItemWidgetNotes @include(if: $notes) { discussions(first: $nf, after: $na, filter: ONLY_COMMENTS) { pageInfo { hasNextPage endCursor } nodes { notes { nodes { id body system internal createdAt author { username } } } } } } }';
const GET_WORK_ITEM = `query($p: ID!, $iid: String!, $notes: Boolean!, $nf: Int, $na: String) { project(fullPath: $p) { workItems(iid: $iid, first: 1) { nodes { ${WORK_ITEM_FIELDS} description confidential author { username } ${WIDGETS} } } } }`;
const LIST_WORK_ITEMS = `query($p: ID!, $first: Int!, $search: String, $state: IssuableState, $types: [IssueType!]) { project(fullPath: $p) { workItems(first: $first, search: $search, state: $state, types: $types) { pageInfo { hasNextPage endCursor } nodes { ${WORK_ITEM_FIELDS} } } } }`;
const LIST_PROJECTS = 'query($first: Int!, $search: String, $after: String) { projects(membership: true, first: $first, search: $search, after: $after, searchNamespaces: true) { pageInfo { hasNextPage endCursor } nodes { id fullPath name nameWithNamespace webUrl visibility archived } } }';

/** (crew#2082) A GitLab user object's id, or `null` when the answer names none. */
const actorId = (u: unknown): number | null => (isObj(u) && typeof u['id'] === 'number' && Number.isSafeInteger(u['id']) ? u['id'] : null);
/** How many pages of an issue's state events a state change reads, before and after, to find its actor (100 each). */
const STATE_EVENT_PAGES = 10;
/** The most a state change spends reading the history before its PUT (the caller's own deadline is 30 s). */
const PRE_WRITE_BUDGET_MS = 8_000;
/**
 * (crew#2082) The tools that change GitLab. Each answer carries `acted_as`, the account GitLab recorded doing it, or
 * `null` when GitLab's answer does not prove one; a state change that changed nothing says `unchanged: true` instead.
 */
export const GITLAB_GLAB_WRITES: ReadonlySet<string> = new Set(['save_note', 'save_work_item']);

/**
 * (crew#2089) Where a tool's answer carries a project's or a work item's own identity, by its place in the answer (an
 * array of object keys, with `0` for any array index), and what shape it must have there: `path` a project full path
 * ({@link PATH}), `project` that project's URL `https://<host>/<path>`, `item` a work item's URL
 * `https://<host>/<path>/-/(issues|work_items)/<iid>`. GitLab generates these from paths it validated, so the instance's
 * own token prefix is not masked in them: a project `eng/acme-Customer-Billing-Service2` on an instance whose prefix is
 * `acme-` is listed, linked and read (the profile admits a project by its path and an item by its own `webUrl`). A value
 * at any other place, or not of its exact shape (another host, a query, userinfo, a dot segment), keeps the full mask;
 * the built-in credential shapes are masked in every value.
 */
type IdentityKind = 'path' | 'project' | 'item';
type IdentityAt = ReadonlyMap<string, IdentityKind>;
const place = (...at: Array<string | 0>): string => JSON.stringify(at);
const IDENTITY_AT: ReadonlyMap<string, IdentityAt> = new Map([
  ['list_projects', new Map<string, IdentityKind>([[place('nodes', 0, 'fullPath'), 'path'], [place('nodes', 0, 'webUrl'), 'project']])],
  ['get_project', new Map<string, IdentityKind>([[place('path_with_namespace'), 'path'], [place('web_url'), 'project']])],
  ['get_work_item', new Map<string, IdentityKind>([[place('webUrl'), 'item']])],
  ['list_work_items', new Map<string, IdentityKind>([[place('work_items', 0, 'webUrl'), 'item']])],
]);
const NO_IDENTITY: IdentityAt = new Map();
function identityShaped(kind: IdentityKind, v: string, host: string): boolean {
  if (kind === 'path') return PATH.test(v);
  if (host === '') return false;
  const origin = `https://${host.toLowerCase()}/`;
  if (v.slice(0, origin.length).toLowerCase() !== origin) return false;
  const tail = v.slice(origin.length);
  const path = kind === 'project' ? tail : kind === 'item' ? /^(.+)\/-\/(?:issues|work_items)\/[1-9][0-9]{0,9}$/.exec(tail)?.[1] : undefined;
  return path !== undefined && PATH.test(path);
}
/** Every string in `v` masked for known credential formats and the instance's `prefixes`, except a value at one of
 *  `identity`'s places and of its shape, which keeps the built-in shapes only. `at` is the value's place in the answer. */
function maskAnswer(v: unknown, prefixes: readonly string[], identity: IdentityAt, host: string, at: ReadonlyArray<string | 0> = []): unknown {
  if (typeof v === 'string') {
    const kind = identity.get(JSON.stringify(at));
    return maskKnownCredentials(v, kind !== undefined && identityShaped(kind, v, host) ? [] : prefixes);
  }
  if (Array.isArray(v)) return v.map((x) => maskAnswer(x, prefixes, identity, host, [...at, 0]));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [maskKnownCredentials(k, prefixes), maskAnswer(x, prefixes, identity, host, [...at, k])]));
  return v;
}

/** A tool answer. Every string in it is masked for known credential formats (a token someone pasted into an issue, or
 *  one a GitLab server echoes back), since crew never holds glab's token to scrub it by value ({@link maskAnswer}). */
const text = (v: unknown, isError = false, prefixes: readonly string[] = [], identity: IdentityAt = NO_IDENTITY, host = ''): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(maskAnswer(v, prefixes, identity, host)) }], ...(isError ? { isError: true } : {}) });

/**
 * A failed glab run as `{status, message}` (an HTTP status read from glab's own `(HTTP <status>)` line, and GitLab's
 * message), or glab's sign-in refusal as 401. The gate reads the status only; the message is for a person's own read.
 */
export function glabFailure(out: GlabOut, host: string, prefixes: readonly string[] = []): CallToolResult {
  const err = out.stderr.trim();
  if (out.code === null && /not installed/.test(err)) return text({ status: 503, message: 'glab is not installed on the computer crew runs on' }, true, prefixes);
  if (out.code === null) return text({ status: 504, message: 'glab did not answer in time' }, true, prefixes);
  if (/has not been authenticated|not logged in|glab auth login/i.test(err)) return text({ status: 401, message: `glab is not signed in to ${host}` }, true, prefixes);
  const m = /\(HTTP (\d{3})\)/.exec(err);
  const status = m === null ? 502 : Number(m[1]);
  // A credential-shaped run of characters is never passed on (as forgeWords, core/deliver-adapters.ts): masked, then cut.
  const said = vendorMessage(out.stdout, prefixes) ?? maskCredentials(err.split('\n').find((l) => l.trim() !== '') ?? 'glab failed', prefixes).slice(0, 300);
  return text({ status, message: said }, true, prefixes);
}

/** GitLab's own words in an error body (`message`, `error_description`, `error`, GraphQL `errors[].message`), or `null`:
 *  credentials masked, then cut to 300 characters. */
export function vendorMessage(stdout: string, prefixes: readonly string[] = []): string | null {
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObj(body)) return null;
  const errors = Array.isArray(body['errors']) ? (body['errors'] as unknown[]).map((e) => (isObj(e) && typeof e['message'] === 'string' ? e['message'] : null)).filter((x): x is string => x !== null) : [];
  const raw = body['message'] ?? body['error_description'] ?? body['error'] ?? (errors.length > 0 ? errors.join('; ') : undefined);
  if (raw === undefined || raw === null) return null;
  const mask = (x: string): string => maskCredentials(x, prefixes);
  return (typeof raw === 'string' ? mask(raw) : JSON.stringify(maskStrings(raw, mask))).slice(0, 300);
}

/**
 * The GitLab account glab is signed in to for `host`, as `<host>:<numeric user id>` (`glab api user`), or `null` when
 * glab cannot say (signed out, not installed, no answer). The data gate pins a person's call to it as its credential
 * (gate-pm.ts `vendorRead`): a governed write is sent only while glab is still signed in to the account its card named.
 */
export async function glabIdentity(host: string, run: GlabRun = runGlab): Promise<string | null> {
  const out = await run(['api', '--hostname', host, 'user'], null, GLAB_TIMEOUT_MS);
  if (out.code !== 0) return null;
  try {
    const v = JSON.parse(out.stdout) as unknown;
    return isObj(v) && typeof v['id'] === 'number' && Number.isSafeInteger(v['id']) ? `${host}:${v['id']}` : null;
  } catch {
    return null;
  }
}

/** The GitLab tracker server for one host. `run` is glab (tests give a stub); `tokenPrefix` is the instance's own token
 *  prefix the entry names (crew#2083), masked in every answer and refused in a comment with the built-in ones. */
export function gitlabGlabServer(host: string, run: GlabRun = runGlab, tokenPrefix: string | null = null): Server {
  const prefixes = tokenPrefix === null ? [] : [tokenPrefix];
  const say = (v: unknown, isError = false): CallToolResult => text(v, isError, prefixes);
  /** A tool's successful answer, its own identity values ({@link IDENTITY_AT}) kept for the instance's prefix. */
  const sayAs = (tool: string, v: unknown): CallToolResult => text(v, false, prefixes, IDENTITY_AT.get(tool) ?? NO_IDENTITY, host);
  const server = new Server({ name: 'wicked-crew-gitlab', version: '1' }, { capabilities: { tools: {} } });
  const api = (args: readonly string[], input: string | null): Promise<GlabOut> => run(['api', '--hostname', host, ...args], input, GLAB_TIMEOUT_MS);
  const graphql = async (query: string, variables: Record<string, unknown>): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; result: CallToolResult }> => {
    const out = await api(['graphql', '--input', '-'], JSON.stringify({ query, variables }));
    if (out.code !== 0) return { ok: false, result: glabFailure(out, host, prefixes) };
    let body: unknown;
    try {
      body = JSON.parse(out.stdout);
    } catch {
      return { ok: false, result: say({ status: 502, message: 'GitLab answered something that is not JSON' }, true) };
    }
    if (!isObj(body) || !isObj(body['data'])) return { ok: false, result: say({ status: 502, message: vendorMessage(out.stdout, prefixes) ?? 'GitLab answered no data' }, true) };
    // GraphQL answers HTTP 200 with `errors` when it refused all or part of a read (permission, complexity, a resolver):
    // `{data: {project: null}, errors}`, or a null `workItems` or notes inside. Any error is GitLab's refusal of the read,
    // never an empty or partial answer.
    if (Array.isArray(body['errors']) && body['errors'].length > 0) return { ok: false, result: say({ status: 502, message: vendorMessage(out.stdout, prefixes) ?? 'GitLab answered errors' }, true) };
    return { ok: true, data: body['data'] };
  };
  const rest = async (args: readonly string[], input: Record<string, unknown> | null, pick: (v: Record<string, unknown>) => Record<string, unknown>, tool = ''): Promise<CallToolResult> => {
    const out = await api(input === null ? args : [...args, '--header', 'Content-Type: application/json', '--input', '-'], input === null ? null : JSON.stringify(input));
    if (out.code !== 0) return glabFailure(out, host, prefixes);
    try {
      const v = JSON.parse(out.stdout) as unknown;
      return isObj(v) ? sayAs(tool, pick(v)) : say({ status: 502, message: 'GitLab answered an unexpected shape' }, true);
    } catch {
      return say({ status: 502, message: 'GitLab answered something that is not JSON' }, true);
    }
  };
  const noProject = (p: string): CallToolResult => say({ status: 404, message: `GitLab answered no project ${p}: it does not exist, or this sign-in cannot see it` }, true);
  const enc = encodeURIComponent;
  /** An issue's state events, oldest first, read whole; `null` when a page failed or there are more than the cap. */
  const stateEvents = async (p: string, n: number): Promise<Array<Record<string, unknown>> | null> => {
    const all: Array<Record<string, unknown>> = [];
    for (let page = 1; page <= STATE_EVENT_PAGES; page++) {
      const out = await api([`projects/${enc(p)}/issues/${n}/resource_state_events?per_page=100&page=${page}`], null);
      let list: unknown = null;
      try { list = out.code === 0 ? JSON.parse(out.stdout) : null; } catch { list = null; }
      if (!Array.isArray(list)) return null;
      for (const ev of list) if (isObj(ev)) all.push(ev);
      if (list.length < 100) return all;
    }
    return null;
  };

  // Listing the tools is the registry's Test: it says first whether glab is signed in to the host (exit status only,
  // nothing glab prints is read), so a person connecting GitLab sees the one command to run, not a later 401.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const st = await run(['auth', 'status', '--hostname', host], null, GLAB_TIMEOUT_MS);
    if (st.code !== 0) {
      const how = `glab auth login --hostname ${host} --web --setup-git-credential-helper`;
      throw new McpError(ErrorCode.InvalidRequest, st.code === null && /not installed/.test(st.stderr)
        ? `glab is not installed on the computer crew runs on: install the GitLab CLI, then run ${how} and test again`
        : st.code === null ? `glab did not answer in time for ${host}: test again`
          : `glab is not signed in to ${host} on the computer crew runs on: run ${how} (GitLab asks you in your browser), then test again`);
    }
    return { tools: GITLAB_GLAB_TOOLS.map((t) => ({ ...t })) as never };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const a = isObj(req.params.arguments) ? req.params.arguments : {};
    try {
      switch (req.params.name) {
        case 'get_work_item': {
          only(a, ['project_id', 'work_item_iid', 'include', 'notes_first', 'notes_after']);
          const p = pathArg(a);
          const n = intArg(a, 'work_item_iid', 9_999_999_999, true)!;
          const include = a['include'] ?? [];
          if (!Array.isArray(include) || include.some((x) => x !== 'notes')) throw new BadArgs('include may name notes only');
          const notes = include.length > 0;
          const nf = intArg(a, 'notes_first', 100, false) ?? 20;
          const na = strArg(a, 'notes_after', 200);
          const r = await graphql(GET_WORK_ITEM, { p, iid: String(n), notes, nf, na: na ?? null });
          if (!r.ok) return r.result;
          const project = r.data['project'];
          if (!isObj(project)) return noProject(p);
          const nodes = isObj(project['workItems']) && Array.isArray(project['workItems']['nodes']) ? (project['workItems']['nodes'] as unknown[]) : [];
          const item = nodes[0];
          if (!isObj(item)) return say({ status: 404, message: `GitLab answered no work item ${n} in ${p}` }, true);
          // GitLab's MCP server answered the NOTES widget as `notes { pageInfo, nodes }`: here the threads' notes, flattened.
          // GitLab pages a work item's comments by thread (the widget has no note-level connection), so `notes_first`
          // counts threads and `pageInfo` is the threads' page: reading on from its endCursor skips no reply.
          const widgets = Array.isArray(item['widgets']) ? (item['widgets'] as unknown[]).filter(isObj).map((w) => {
            if (w['type'] !== 'NOTES' || !isObj(w['discussions'])) return w;
            const d = w['discussions'];
            const flat = (Array.isArray(d['nodes']) ? (d['nodes'] as unknown[]) : []).flatMap((x) => (isObj(x) && isObj(x['notes']) && Array.isArray(x['notes']['nodes']) ? (x['notes']['nodes'] as unknown[]) : []));
            return { type: 'NOTES', notes: { pageInfo: d['pageInfo'] ?? null, nodes: flat } };
          }) : [];
          return sayAs('get_work_item', { ...item, widgets });
        }
        case 'list_work_items': {
          only(a, ['project_id', 'first', 'search', 'state', 'types']);
          const p = pathArg(a);
          const state = a['state'];
          if (state !== undefined && state !== 'opened' && state !== 'closed' && state !== 'all') throw new BadArgs('state is opened, closed or all');
          const types = a['types'];
          if (types !== undefined && (!Array.isArray(types) || types.length > 10 || !types.every((x) => typeof x === 'string' && /^[A-Z_]{1,40}$/.test(x)))) throw new BadArgs('types is a list of work item type names');
          const r = await graphql(LIST_WORK_ITEMS, { p, first: intArg(a, 'first', 100, false) ?? 20, search: strArg(a, 'search', 400) ?? null, state: state ?? null, types: types ?? null });
          if (!r.ok) return r.result;
          const project = r.data['project'];
          if (!isObj(project) || !isObj(project['workItems'])) return noProject(p);
          return sayAs('list_work_items', { work_items: Array.isArray(project['workItems']['nodes']) ? project['workItems']['nodes'] : [], pageInfo: project['workItems']['pageInfo'] ?? null });
        }
        case 'list_projects': {
          only(a, ['first', 'search', 'after']);
          const r = await graphql(LIST_PROJECTS, { first: intArg(a, 'first', 100, false) ?? 50, search: strArg(a, 'search', 100) ?? null, after: strArg(a, 'after', 200) ?? null });
          if (!r.ok) return r.result;
          const projects = r.data['projects'];
          return sayAs('list_projects', { pageInfo: isObj(projects) ? projects['pageInfo'] ?? null : null, nodes: isObj(projects) && Array.isArray(projects['nodes']) ? projects['nodes'] : [] });
        }
        case 'get_project': {
          only(a, ['project_id']);
          const p = pathArg(a);
          return rest([`projects/${enc(p)}`], null, (v) => ({ id: v['id'], path_with_namespace: v['path_with_namespace'], name_with_namespace: v['name_with_namespace'], default_branch: v['default_branch'], visibility: v['visibility'], web_url: v['web_url'] }), 'get_project');
        }
        case 'get_user': {
          only(a, ['me']);
          if (a['me'] !== true) throw new BadArgs('get_user reads the signed-in account only (me: true)');
          return rest(['user'], null, (v) => ({ id: v['id'], username: v['username'], name: v['name'], state: v['state'], web_url: v['web_url'] }));
        }
        case 'save_note': {
          only(a, ['project_id', 'work_item_iid', 'body']);
          const p = pathArg(a);
          const n = intArg(a, 'work_item_iid', 9_999_999_999, true)!;
          const body = a['body'];
          if (typeof body !== 'string' || body === '' || body.length > 1_000_000) throw new BadArgs('body is the comment text');
          // A line starting with `/` is a GitLab quick action (/close, /move, /label, /confidential...): GitLab would run it
          // as the signed-in account. The person approved a comment, so a quick action is refused before glab runs.
          // Leading whitespace or control and invisible characters before the `/` count too (GitLab strips them).
          if (/^[\s\0-\x1f\x7f\u00a0\u200b-\u200f\u2028\u2029\u2060\ufeff]*\//m.test(body)) throw new BadArgs('body has a line starting with / (a GitLab quick action, which GitLab would run): a comment only adds text');
          // (crew#2083) A credential-shaped value (a token prefix, an auth header, a 64-hex OAuth token) is never posted:
          // crew cannot tell glab's own token from another, and a comment is no place for either.
          if (holdsCredential(body, prefixes) || holdsLabelledSecret(body)) throw new BadArgs('body holds a credential-shaped value (a token, an auth header, a 64-character hex key, or a value named as a token, secret, password or key): crew does not post it');
          // (crew#2082) `acted_as`: the account GitLab itself recorded as the comment's author; the gate checks it.
          return rest(['--method', 'POST', `projects/${enc(p)}/issues/${n}/notes`], { body }, (v) => ({ id: v['id'], body: v['body'], author: isObj(v['author']) ? { username: v['author']['username'] } : null, created_at: v['created_at'], noteable_iid: v['noteable_iid'], acted_as: actorId(v['author']) }));
        }
        case 'save_work_item': {
          only(a, ['project_id', 'work_item_iid', 'state']);
          const p = pathArg(a);
          const n = intArg(a, 'work_item_iid', 9_999_999_999, true)!;
          const state = a['state'];
          if (state !== 'opened' && state !== 'closed') throw new BadArgs('state is opened or closed');
          // (crew#2082) Who made a state change is read from the issue's state events (a reopen's answer names no actor, and
          // a close's `closed_by` is the earlier closer when the issue was already closed). They are read whole before the
          // PUT (its newest id is the mark) and after it: only events newer than the mark can be this change.
          const began = Date.now();
          const before = await stateEvents(p, n);
          // Room for this change's event in the read after it (a history at the cap could not be read in full then).
          if (before === null || before.length >= STATE_EVENT_PAGES * 100 - 1) return say({ status: 502, message: `crew could not read issue ${n}'s state history in full (a failed read, or 999 or more state events), so it could not check which account would move it; nothing was sent` }, true);
          // The caller waits a bounded time: a PUT started after a slow history read could land after the caller gave up.
          if (Date.now() - began > PRE_WRITE_BUDGET_MS) return say({ status: 504, message: `reading issue ${n}'s state history took too long; nothing was sent` }, true);
          const mark = before.reduce((m, ev) => Math.max(m, typeof ev['id'] === 'number' ? ev['id'] : 0), 0);
          const last = before.reduce<Record<string, unknown> | null>((m, ev) => (typeof ev['id'] === 'number' && (m === null || ev['id'] > (m['id'] as number)) ? ev : m), null);
          const already = (state === 'closed') === (last?.['state'] === 'closed');
          const moved = await rest(['--method', 'PUT', `projects/${enc(p)}/issues/${n}`], { state_event: state === 'closed' ? 'close' : 'reopen' }, (v) => ({ iid: v['iid'], state: v['state'], web_url: v['web_url'] }));
          if (moved.isError === true) return moved;
          const said = JSON.parse((moved.content[0] as { text: string }).text) as Record<string, unknown>;
          const after = await stateEvents(p, n);
          const fresh = after === null ? null : after.filter((ev) => typeof ev['id'] === 'number' && ev['id'] > mark);
          // No new event is "changed nothing" only when the issue already was in that state; otherwise the change's event
          // is missing from the read (a lagging replica), which proves no actor.
          if (fresh !== null && fresh.length === 0 && already) return say({ ...said, acted_as: null, unchanged: true });
          // Exactly one new event, of this change's kind, is this change. Several (another client moved it meanwhile), a
          // different kind, or a history crew could not read in full proves no actor: `null`, which the gate refuses.
          const one = fresh !== null && fresh.length === 1 && fresh[0]!['state'] === (state === 'closed' ? 'closed' : 'reopened') ? fresh[0]! : null;
          return say({ ...said, acted_as: one === null ? null : actorId(one['user']) });
        }
        default:
          return say({ status: 400, message: `no tool ${String(req.params.name).slice(0, 64)}` }, true);
      }
    } catch (err) {
      if (err instanceof BadArgs) return say({ status: 400, message: err.message }, true);
      throw err;
    }
  });
  return server;
}

/** The client end of a fresh in-process GitLab tracker server for `host` (one per call, as a stdio server is). */
export function gitlabGlabTransport(host: string, run: GlabRun = runGlab, tokenPrefix: string | null = null): Transport {
  const [client, served] = InMemoryTransport.createLinkedPair();
  const server = gitlabGlabServer(host, run, tokenPrefix);
  void server.connect(served).catch(() => undefined);
  // The client closing (the call's `finally`) closes the server's end with it.
  const close = client.close.bind(client);
  client.close = async () => {
    await close();
    await server.close().catch(() => undefined);
  };
  return client;
}
