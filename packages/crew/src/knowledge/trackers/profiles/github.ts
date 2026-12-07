/**
 * GitHub issues, on github/github-mcp-server (crew#2011, DES-2011 §5). The tenant is the host: an item proves its
 * repository by its own `html_url`. Moved from bindings.ts byte-for-byte: every argument object, refusal and answer is
 * pinned by tests/pm-bindings-golden.test.ts.
 */

import { isObj, type LinkedTracker, listOf, outlineOf, payloadOf, PICKER_PAGE, pickerCursor, type PickerIo, type PmItem, PM_COMMENTS_MAX, PM_PAGE_MAX, type PmToolBinding, readPayloadWith, refuse, str, trackerLabel, unknownShape, vendorText } from '../binding-kit.js';
import { normal, sha256Hex } from '../publish-kit.js';
import type { PickerFound, PickerPage, PmProfile, PmPublish, PmTrackerRef, PublishRead, PublishRef } from './types.js';

export const GITHUB_TENANT = 'github.com';
const REPO_PART = /^[A-Za-z0-9_.-]{1,100}$/;

/** `owner/repo` lower-cased, or `null` when it is not one. */
export function repoKey(owner: unknown, repo: unknown): string | null {
  if (typeof owner !== 'string' || typeof repo !== 'string' || !REPO_PART.test(owner) || !REPO_PART.test(repo)) return null;
  return `${owner}/${repo}`.toLowerCase();
}

/** The owner/repo and issue number an `html_url` names (`https://github.com/o/r/issues/7`, `…#issuecomment-1`). */
export function githubUrlIdentity(url: unknown): { repo: string; number: number } | null {
  if (typeof url !== 'string') return null;
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/(?:issues|pull)\/([1-9][0-9]{0,9})(?:[#?].*)?$/.exec(url);
  return m === null ? null : { repo: `${m[1]}/${m[2]}`.toLowerCase(), number: Number(m[3]) };
}

function githubTracker(repo: string | null, linked: readonly LinkedTracker[]): LinkedTracker | null {
  if (repo === null) return null;
  return linked.find((t) => t.tenant === GITHUB_TENANT && t.key.toLowerCase() === repo) ?? null;
}

function githubIssueValue(i: Record<string, unknown>, number: number): Record<string, unknown> {
  const login = (v: unknown): string | null => (isObj(v) ? str(v['login']) : str(v));
  const labels = Array.isArray(i['labels']) ? (i['labels'] as unknown[]).map((l) => (isObj(l) ? str(l['name']) : str(l))).filter((l): l is string => l !== null).slice(0, 20) : [];
  return {
    number,
    title: vendorText(i['title'], 400),
    state: str(i['state']),
    ...(str(i['state_reason']) !== null ? { stateReason: str(i['state_reason']) } : {}),
    author: login(i['user']),
    labels,
    assignees: Array.isArray(i['assignees']) ? (i['assignees'] as unknown[]).map(login).filter((x): x is string => x !== null).slice(0, 20) : [],
    created: str(i['created_at']),
    updated: str(i['updated_at']),
    closed: str(i['closed_at']),
    comments: typeof i['comments'] === 'number' ? i['comments'] : null,
    body: vendorText(i['body']),
    url: String(i['html_url']),
  };
}

/** One GitHub issue admitted by its own `html_url`; a pull request in an issue list is not an issue of the tracker. */
function githubAdmit(i: unknown, linked: readonly LinkedTracker[], want?: { repo: string; number?: number }): PmItem | null {
  if (!isObj(i)) return null;
  const id = githubUrlIdentity(i['html_url']);
  if (id === null || !/\/issues\//.test(String(i['html_url']))) return null;
  if (i['number'] !== undefined && i['number'] !== id.number) return null;
  if (want !== undefined && (want.repo !== id.repo || (want.number !== undefined && want.number !== id.number))) return null;
  const t = githubTracker(id.repo, linked);
  if (t === null) return null;
  return { trackerId: t.trackerId, ref: `${t.key}#${id.number}`, value: githubIssueValue(i, id.number) };
}

function githubRepoArgs(args: Record<string, unknown>, linked: readonly LinkedTracker[]): { ok: true; repo: string; tracker: LinkedTracker } | { ok: false; code: string; reason: string } {
  const repo = repoKey(args['owner'], args['repo']);
  if (repo === null) return refuse('bad_request', 'owner and repo name a GitHub repository');
  const t = githubTracker(repo, linked);
  if (t === null) return refuse('outside_linked_set', `${repo} is not a GitHub tracker linked to this step`);
  return { ok: true, repo, tracker: t };
}

const githubIssueRead: PmToolBinding = {
  system: 'github',
  tool: 'issue_read',
  disclosure: 'rows',
  bindArgs(args, linked) {
    const method = args['method'];
    if (method !== 'get' && method !== 'get_comments') return refuse('method_unbound', 'issue_read is bound for method get and get_comments only');
    const r = githubRepoArgs(args, linked);
    if (!r.ok) return r;
    const n = args['issue_number'];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return refuse('bad_request', 'issue_number is a positive integer');
    const [owner, repo] = r.tracker.key.split('/');
    const out: Record<string, unknown> = { method, owner, repo, issue_number: n };
    if (method === 'get_comments') out['perPage'] = typeof args['perPage'] === 'number' && args['perPage'] > 0 ? Math.min(Math.trunc(args['perPage']), PM_COMMENTS_MAX) : PM_COMMENTS_MAX;
    if (method === 'get_comments' && typeof args['page'] === 'number' && Number.isInteger(args['page']) && args['page'] > 0) out['page'] = args['page'];
    return { ok: true, args: out, tenant: GITHUB_TENANT, trackers: [r.tracker] };
  },
  project(result, prepared) {
    const p = payloadOf(result, null);
    if (!p.ok) return p;
    const repo = prepared.trackers[0]!.key.toLowerCase();
    const number = prepared.args['issue_number'] as number;
    if (prepared.args['method'] === 'get') {
      if (!isObj(p.payload)) return unknownShape('the tracker', 'the issue', p.payload);
      const item = githubAdmit(p.payload, prepared.trackers, { repo, number });
      if (item === null) return refuse('outside_linked_set', 'the tracker answered an issue outside the repositories linked to this step, so nothing is shown');
      return { ok: true, items: [item], next: null };
    }
    const list = Array.isArray(p.payload) ? p.payload : isObj(p.payload) && Array.isArray(p.payload['comments']) ? (p.payload['comments'] as unknown[]) : null;
    if (list === null) return unknownShape('the tracker', 'the comments', p.payload);
    const comments: Array<Record<string, unknown>> = [];
    let dropped = 0;
    for (const c of list.slice(0, 200)) {
      if (comments.length >= PM_COMMENTS_MAX) break;
      const id = isObj(c) ? githubUrlIdentity(c['html_url']) : null;
      if (!isObj(c) || id === null || id.repo !== repo || id.number !== number) {
        dropped++;
        continue;
      }
      comments.push({ author: isObj(c['user']) ? str(c['user']['login']) : null, created: str(c['created_at']), body: vendorText(c['body'], 1_500), url: String(c['html_url']) });
    }
    void dropped;
    return { ok: true, items: [{ trackerId: prepared.trackers[0]!.trackerId, ref: `${prepared.trackers[0]!.key}#${number}`, value: { number, comments } }], next: null };
  },
};

/**
 * The scope qualifiers of a GitHub search query (`repo:`, `org:`, `user:`, `owner:`), anywhere: quoted values and
 * negations included (`-repo:x`, `repo:"x"`), so the caller can refuse what it cannot bound. A qualifier inside a
 * quoted phrase is text, not a qualifier, but GitHub's parser is not ours to guess: it is reported too.
 */
export function searchQualifiers(q: string): Array<{ kind: string; value: string; negated: boolean; quoted: boolean }> {
  const out: Array<{ kind: string; value: string; negated: boolean; quoted: boolean }> = [];
  for (const m of q.matchAll(/(-)?\b(repo|org|user|owner)\s*:\s*("?)([^\s"]*)/gi)) out.push({ kind: m[2]!.toLowerCase(), value: m[4]!.toLowerCase(), negated: m[1] === '-', quoted: m[3] === '"' });
  return out;
}

const githubSearchIssues: PmToolBinding = {
  system: 'github',
  tool: 'search_issues',
  disclosure: 'rows',
  bindArgs(args, linked) {
    const q = typeof args['query'] === 'string' ? args['query'].trim() : '';
    if (q === '' || q.length > 1_000) return refuse('bad_request', 'query is a GitHub issue search of at most 1000 characters');
    const repos = linked.filter((t) => t.tenant === GITHUB_TENANT);
    const keys = repos.map((t) => t.key.toLowerCase());
    if (keys.length === 0) return refuse('outside_linked_set', 'no GitHub repository is linked to this step');
    const quals = searchQualifiers(q);
    if (quals.some((x) => x.kind !== 'repo')) return refuse('outside_linked_set', 'a search here names repositories with repo: only (org:, user: and owner: reach past the linked set)');
    if (quals.some((x) => x.negated || x.quoted || x.value === '')) return refuse('outside_linked_set', 'a search here names its repositories as plain repo:owner/name qualifiers (no negation, no quotes)');
    if (quals.some((x) => !keys.includes(x.value))) return refuse('outside_linked_set', 'the query names a repository that is not linked to this step');
    // `owner`/`repo` arguments become a qualifier on the server: judged the same way, then folded into the query.
    const add = new Set<string>();
    if (args['owner'] !== undefined || args['repo'] !== undefined) {
      const r = githubRepoArgs(args, linked);
      if (!r.ok) return r;
      if (!quals.some((x) => x.value === r.repo)) add.add(r.tracker.key.toLowerCase());
    }
    // A query that names no repository gets every linked one (GitHub ORs repo: qualifiers, ANDs the rest).
    if (quals.length === 0 && add.size === 0) for (const k of keys) add.add(k);
    const query = [q, ...[...add].map((k) => `repo:${k}`)].join(' ');
    const out: Record<string, unknown> = { query, perPage: typeof args['perPage'] === 'number' && args['perPage'] > 0 ? Math.min(Math.trunc(args['perPage']), PM_PAGE_MAX) : 20 };
    for (const k of ['sort', 'order'] as const) if (typeof args[k] === 'string' && (args[k] as string).length <= 40) out[k] = args[k];
    if (typeof args['page'] === 'number' && Number.isInteger(args['page']) && args['page'] > 0) out['page'] = args['page'];
    return { ok: true, args: out, tenant: GITHUB_TENANT, trackers: repos };
  },
  project(result, prepared) {
    const p = payloadOf(result, null);
    if (!p.ok) return p;
    if (!isObj(p.payload) || !Array.isArray(p.payload['items'])) return unknownShape('the tracker', 'its search', p.payload);
    const items: PmItem[] = [];
    for (const i of p.payload['items'] as unknown[]) {
      const item = githubAdmit(i, prepared.trackers);
      if (item !== null) items.push(item);
    }
    return { ok: true, items: items.slice(0, PM_PAGE_MAX), next: null };
  },
};

// `list_issues` is NOT bound: the server's GraphQL path answers issues without `html_url` (its MinimalIssue leaves it
// empty), so no item could prove its repository; `search_issues` (repo: qualifiers, `html_url`) serves listing.
const ownerRepo = (t: PmTrackerRef): { owner: string | undefined; repo: string | undefined } => {
  const [owner, repo] = t.key.split('/');
  return { owner, repo };
};

/** A GitHub tracker is one `owner/repo`. */
const validGithubKey = (key: string): boolean => /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(key);

type Fail = { ok: false; code: string; reason: string };

/** One page of GitHub repositories (`search_repositories`). */
async function githubRepos(io: PickerIo, query: string, page: number): Promise<{ ok: true; rows: Array<{ key: string; label: string }>; more: boolean } | Fail> {
  const r = await io.call('search_repositories', { query, page, perPage: PICKER_PAGE });
  if (!r.ok) return r;
  const pr = readPayloadWith(r.result, `${io.source} (search_repositories)`, null);
  if (!pr.ok) return pr;
  const p = pr.payload;
  if (!isObj(p) || !Array.isArray(p['items'])) return unknownShape(io.source, 'its repositories', p);
  const rows = (p['items'] as unknown[]).filter(isObj).filter((x) => typeof x['full_name'] === 'string' && validGithubKey(x['full_name'])).map((x) => ({ key: x['full_name'] as string, label: trackerLabel(x['full_name'], x['full_name'] as string) }));
  const total = typeof p['total_count'] === 'number' ? p['total_count'] : 0;
  return { ok: true, rows, more: page * PICKER_PAGE < Math.min(total, 1000) };
}

/** One page of the repositories a GitHub source lists now: the person's own with no search text. */
async function githubList(io: PickerIo, q: string, cursor: Readonly<Record<string, unknown>>): Promise<PickerPage> {
  const page = typeof cursor['p'] === 'number' && cursor['p'] >= 1 ? Math.trunc(cursor['p']) : 1;
  let query = q.trim();
  if (query === '') {
    const me = await io.call('get_me', {});
    if (!me.ok) return me;
    const pr = readPayloadWith(me.result, `${io.source} (get_me)`, null);
    if (!pr.ok) return pr;
    const p = pr.payload;
    const login = isObj(p) && typeof p['login'] === 'string' ? p['login'] : null;
    if (login === null) return refuse('unknown_shape', `${io.source} did not say whose credential it holds (get_me answered ${outlineOf(p)})`);
    query = `user:${login}`;
  } else {
    query = `${query.replace(/[^\w./ -]/g, ' ')} in:name`;
  }
  const r = await githubRepos(io, `${query} fork:true`, page);
  if (!r.ok) return r;
  return { ok: true, rows: r.rows.map((x) => ({ tenant: GITHUB_TENANT, key: x.key, label: x.label })), next: r.more ? pickerCursor({ p: page + 1 }) : null };
}

async function githubLookup(io: PickerIo, tenant: string, key: string): Promise<PickerFound> {
  if (!validGithubKey(key)) return { ok: false, status: 422, code: 'tracker_unknown', reason: 'a GitHub tracker is one owner/repo' };
  if (tenant !== GITHUB_TENANT) return { ok: false, status: 422, code: 'tracker_unknown', reason: `a GitHub source's tenant is ${GITHUB_TENANT}` };
  const r = await githubRepos(io, `repo:${key}`, 1);
  if (!r.ok) return { ...r, status: 503, code: 'source_unavailable', cause: r.code };
  const hit = r.rows.find((x) => x.key.toLowerCase() === key.toLowerCase());
  if (hit === undefined) return { ok: false, status: 422, code: 'tracker_unknown', reason: `${io.source} finds no repository ${key}` };
  return { ok: true, key: hit.key, label: hit.label, tenantLabel: null };
}

// ── Product publish (crew#372; a profile's `publish` since crew#2011 P3) ─────────────────────────────────────────────

/** What the GitHub projector keeps of a body (`PM_TEXT_MAX`): a body is budgeted whole against it. */
const PUBLISH_BODY_MAX = 6_000;
/** A parent reference at its widest: `#` and ten digits. */
const PARENT_REF_MAX = '#9999999999';
const PARENT = '{{parent}}';

/** The footer every body ends with: a visible line and a marker naming the run and the item. */
function publishFooter(runId: string, key: string): string {
  return `\n\n---\nPublished by wicked-crew from run ${runId}\n<!-- wicked-publish run=${runId} key=${key} -->`;
}

/**
 * Why a title would not read back as written, or `null`, beyond an invisible character (publish checks that first, for
 * every profile). The server's `sanitize.PlainText` drops HTML tags and code-fence info from a title, decodes character
 * references, and escapes `&`, `<` and `>` (crew reads those back decoded).
 */
function titleRefusal(t: string): string | null {
  if (/<[A-Za-z/!?]/.test(t)) return 'has text GitHub reads as an HTML tag (a "<" before a letter)';
  // PlainText decodes an entity before it escapes the text again, so `&lt;` (or `&#60`, `&amp`) would come back as
  // another character. Every entity name has at least two characters, so `Q&A` and `R&D` stay as written.
  if (/&(#|[A-Za-z]{2})/.test(t)) return 'has "&" right before "#" or a word, which GitHub reads as an HTML character reference';
  // The projector keeps 400 characters of the title as the server answers it, escaped.
  if (t.replace(/&/g, '&amp;').replace(/[<>]/g, '&lt;').length > 400) return 'is too long once GitHub escapes its "&", "<" and ">"';
  if (/^\s*```/.test(t)) return 'starts with a code fence';
  if (t.includes(PARENT)) return `has the text ${PARENT}, which crew uses for the parent issue`;
  return null;
}

/** The server's title escaping, read back (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`, `&#34;`, `&#x27;`), once. */
const decodeTitle = (s: string): string =>
  s.replace(/&(amp|lt|gt|quot|#39|#34|#x27);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#34': '"', '#x27': "'" })[e] ?? `&${e};`);

/** A body with its parent reference resolved. */
const bodyWith = (body: string, parent: PublishRef | null): string => (parent === null ? body : body.split(PARENT).join(`#${parent}`));

/** An issue reads back as approved: its title, and its body as the projector keeps it, the parent's number in it. */
const readsAs = (read: PublishRead, it: { title: string; body: string }, parent: PublishRef | null): boolean => read.title === it.title && read.body === normal(bodyWith(it.body, parent));

const GITHUB_ISSUE_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/[1-9][0-9]{0,9}$/;

/** (crew#372) A plan becomes GitHub issues in one repository: `owner/repo`, issues named by number. */
const githubPublish: PmPublish = {
  ref: 'number',
  named: false,
  words: { vendor: 'GitHub', noun: 'GitHub repository', hint: 'owner/repo, or <source>:owner/repo', refHint: () => 'its number', fields: 'title or body' },
  target: {
    parse(raw) {
      const m = /^(?:([^\s:/]{1,100}):)?([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/.exec(raw.trim());
      return m === null ? null : { source: m[1] ?? null, key: `${m[2]}/${m[3]}`.toLowerCase(), tenant: GITHUB_TENANT };
    },
    name: (key) => key.toLowerCase(),
    reaches: (t) => t.tenant === GITHUB_TENANT,
    matches: (t, sel) => t.key.toLowerCase() === sel.key,
    listed: () => ({}),
  },
  text: {
    box: '- [ ] ',
    invisible: "GitHub's server removes",
    title: titleRefusal,
    line: (t) => (t.includes(PARENT) ? `has the text ${PARENT}, which crew uses for the parent issue` : null),
    body(lines, runId, key, parentKey) {
      const body = `${lines.join('\n')}${parentKey !== null ? `\n\nPart of ${PARENT}` : ''}${publishFooter(runId, key)}`;
      return body.split(PARENT).join(PARENT_REF_MAX).length > PUBLISH_BODY_MAX ? null : body;
    },
  },
  write: {
    tool: 'issue_write',
    shape: () => ({ ok: true, w: null }),
    needsRead: false,
    args: (t, it, parent) => ({ method: 'create', ...ownerRepo(t), title: it.title, body: bodyWith(it.body, parent) }),
    created(result, who, t) {
      const a = readPayloadWith(result, who, {});
      const p = a.ok && isObj(a.payload) ? a.payload : null;
      const url = p === null ? null : p['url'];
      const id = githubUrlIdentity(url);
      if (id !== null && GITHUB_ISSUE_URL.test(String(url)) && id.repo === t.key.toLowerCase()) return { ok: true, ref: id.number, url: url as string };
      return {
        ok: false,
        why: !a.ok && a.code === 'vendor_error' ? `GitHub answered an error, which it also does after it created an issue (${a.reason})` : "GitHub answered in a shape crew could not read as this repository's new issue",
      };
    },
    prove: false,
  },
  identity(payload) {
    const m = isObj(payload) ? payload : null;
    const login = m !== null && typeof m['login'] === 'string' && m['login'] !== '' ? m['login'] : null;
    return login === null ? null : { identity: login, principal: String(m!['id'] ?? login) };
  },
  card: () => ({}),
  read: {
    number: (ref) => (typeof ref === 'number' ? ref : null),
    view: (v) => (typeof v['title'] === 'string' && typeof v['url'] === 'string' ? { title: decodeTitle(v['title']), body: typeof v['body'] === 'string' ? v['body'] : '', url: v['url'], type: null, parent: null } : null),
    show: (ref) => `#${ref}`,
  },
  readBack: {
    expect: (it, parent) => sha256Hex(`${it.title}\u0000${normal(bodyWith(it.body, parent))}`),
    judge: readsAs,
    isItem: (read, _runId, it, parent) => readsAs(read, it, parent),
    url: (_t, _ref, read) => read?.url ?? null,
  },
};

export const githubProfile: PmProfile = {
  system: 'github',
  version: 1,
  tenant: { proof: 'origin', host: GITHUB_TENANT },
  bindings: [githubIssueRead, githubSearchIssues],
  tools: {
    read: { tool: 'issue_read' },
    search: { tool: 'search_issues' },
    account: { tool: 'get_me' },
    comment: { tool: 'add_issue_comment' },
    transition: { tool: 'issue_write' },
  },
  issue: {
    key: (n, t) => `${t.key}#${n}`,
    readArgs: (n, t) => ({ method: 'get', ...ownerRepo(t), issue_number: n }),
    // (crew#2108) GitHub's hosted MCP server answers `search_issues` with its semantic search (REST `search_type=semantic`,
    // recorded 2026-12-07 in tests/fixtures/pm/github-search-issues-remote-2026-12-07.json's test): a sentence finds an
    // issue by meaning, a single keyword next to the qualifiers usually nothing. The picker sends the words as before (20)
    // and also lists the open issues (one page of 50, no text) and matches the words in their titles and bodies; the
    // semantic hits come first, uncut, then the word matches not among them fill up to 20.
    searchArgs: (text, t) => ({ query: `${text} is:issue is:open`.trim(), ...ownerRepo(t), perPage: text === '' ? PM_PAGE_MAX : 20 }),
    wordsMatchedHere: true,
    view(v) {
      const state = typeof v['state'] === 'string' ? v['state'] : null;
      return { title: v['title'], state, category: state === 'closed' ? 'done' : state === 'open' ? 'todo' : null, body: v['body'] };
    },
  },
  actions: {
    commentArgs: (n, t, body) => ({ ...ownerRepo(t), issue_number: n, body }),
    transitionArgs: (n, t, id) => ({ method: 'update', ...ownerRepo(t), issue_number: n, state: id }),
    pickTransition(want) {
      const to = want.toLowerCase();
      if (to !== 'closed' && to !== 'open') return { ok: false, status: 409, code: 'transition_unavailable', error: 'a GitHub issue moves to closed or open' };
      return { ok: true, to, category: to === 'closed' ? 'done' : 'todo', id: to };
    },
  },
  picker: {
    tools: ['get_me', 'search_repositories', 'list_issue_types'],
    validKey: validGithubKey,
    list: (io, q, cursor) => githubList(io, q, cursor),
    lookup: githubLookup,
    async structure(io, _tenant, key) {
      const [owner] = key.split('/');
      const r = await io.call('list_issue_types', { owner }).catch(() => null);
      const p = r !== null && r.ok ? payloadOf(r.result) : null;
      const types = p !== null && p.ok ? listOf(p.payload, 'issue_types', 'types').map((x) => trackerLabel(x['name'], '?')) : [];
      return { issueTypes: types, states: [{ name: 'open', category: 'todo' }, { name: 'closed', category: 'done' }], fields: [] };
    },
  },
  publish: githubPublish,
  // `Fixes #N` / `Refs:` are the intent's own words; a bare `#N` the launch resolved through the run repo's tracker is
  // written as that tracker's `owner/repo#N`, so a tracker in another repository is named, never guessed.
  link: { family: 'path', isRef: (ref) => /^[\w.-]+\/[\w.-]+#\d+$/.test(ref), titleKey: false, trackLine: null, bareAs: true },
  errors: {},
};
