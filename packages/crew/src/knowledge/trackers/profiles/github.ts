/**
 * GitHub issues, on github/github-mcp-server (crew#2011, DES-2011 §5). The tenant is the host: an item proves its
 * repository by its own `html_url`. Moved from bindings.ts byte-for-byte: every argument object, refusal and answer is
 * pinned by tests/pm-bindings-golden.test.ts.
 */

import { isObj, type LinkedTracker, payloadOf, type PmItem, PM_COMMENTS_MAX, PM_PAGE_MAX, type PmToolBinding, refuse, str, unknownShape, vendorText } from '../binding-kit.js';
import type { PmProfile } from './types.js';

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
    const p = payloadOf(result, 'github');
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
    const p = payloadOf(result, 'github');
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
export const githubProfile: PmProfile = {
  system: 'github',
  version: 1,
  tenant: { proof: 'origin' },
  bindings: [githubIssueRead, githubSearchIssues],
};
