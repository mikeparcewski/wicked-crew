/**
 * crew#2011 (DES-2011 §3.1): the deliver adapter seam. Each provider's code half is ONE adapter with one contract:
 *  - `credentials`: the presence-only preflight, run at launch (the gate card, `GET /repos/:id/deliver-target`) and
 *    again by the deliver script before anything is staged;
 *  - `view`: the pull request a revision targets (DES-L9), answered in gh's JSON shape so one parse serves every
 *    adapter (`resolvePullRequest`);
 *  - `access`: the live access check a person runs after signing in (`GET /repos/:id/access-check`): can the signed-in
 *    account read issues, read the repository, push a branch and open a pull/merge request, checked with reads only;
 *  - in the script: `same` (the origin still names the consented repository), `pr` (create, or adopt the open one for
 *    exactly this source and target), `state` and `comment` (the revision mode). The ADO helper carries them as verbs
 *    (ado-deliver-helper.ts); the gh adapter as shell functions (deliver.ts).
 *
 * A repository resolves its adapter from its origin (`codeHalfOf`, providers.ts). No adapter = gh, tried as before this
 * seam, whose "not a known GitHub host" refusal is the push-only verdict. Each run of an adapter is a fresh child
 * process; nothing here caches a per-tenant answer.
 */

// Function-only imports (no module-evaluation use), so the cycles with deliver.ts and deliver-credentials.ts are inert.
import { adoCredentials, adoRepoOf, githubCredentials, type DeliverCredentials, type DeliverProvider } from './deliver-credentials.js';
import { githubRepoOf, githubRepoOn, gitlabProjectOn, type AdoHelperExec, type GhExec } from './deliver.js';
import { maskCredentials, maskStrings } from './glab-env.js';
import { codeHalfOf, type CodeAdapterId, type CodeHalf, type ForgeHost } from './providers.js';

/** gh's sign-ins for one host: the logins, `'absent'` = gh is not installed, `null` = no answer in time. */
export type GhLoginsProbe = (host: string) => Promise<readonly string[] | 'absent' | null>;

/** (crew#2011 C2) glab's sign-in for one host: `true`, `false`, `'absent'` = glab is not installed, `null` = no answer. */
export type GlabSignInProbe = (host: string) => Promise<boolean | 'absent' | null>;

/** (crew#2011 C2) One `glab` call (argv after `glab`), as {@link GhExec} runs gh. */
export type GlabExec = (args: string[], opts: { cwd?: string; timeoutMs: number }) => Promise<{ stdout: string; stderr: string; code: number | null }>;

export interface ViewExecs {
  gh: GhExec;
  ado: AdoHelperExec;
  glab: GlabExec;
  /** (crew#2105) The Azure DevOps connection's credential reference the helper reads first (core/ado-connection.ts). */
  adoRef?: string | null;
}

export interface CodeAdapter {
  id: CodeAdapterId;
  /** The credential family the wire names (`DeliverCredentials.provider`). */
  provider: DeliverProvider;
  /** Who answers, in a refusal ("gh could not read PR #4: …"). */
  who: string;
  /** The presence-only preflight. `probe` runs only when its answer can matter. */
  credentials(half: CodeHalf, env: NodeJS.ProcessEnv, probe: GhLoginsProbe, account: string | null, glabProbe: GlabSignInProbe): Promise<DeliverCredentials>;
  /** The pull request `n` of the repository at `repoRoot`, in gh's `pr view --json headRefName,state,isCrossRepository,url` shape. */
  view(half: CodeHalf, originUrl: string, repoRoot: string, n: number, execs: ViewExecs): Promise<{ stdout: string; stderr: string; code: number | null }>;
  /** The live access check, by reads only (nothing is pushed or opened); `null` when this forge has none.
   *  `tokenPrefixes`: the instance token prefixes the GitLab sources name (crew#2083), masked in the forge's words. */
  access(half: CodeHalf, originUrl: string, repoRoot: string, execs: ViewExecs, tokenPrefixes: readonly string[]): Promise<AccessCheck | null>;
  /** The one command that signs this machine in to the forge through its own browser sign-in (`null`: none). */
  signIn(half: CodeHalf): string | null;
}

/** One row of the live access check: `ok` true, false, or `null` (it could not be checked), and the words. */
export interface AccessRow {
  check: 'read_issues' | 'read_repository' | 'push_branch' | 'open_change';
  ok: boolean | null;
  words: string;
}

/** The live access check of one repository: the account it ran as, and its rows. */
export interface AccessCheck {
  /** The repository or project as the forge names it (`owner/repo`, `group/sub/project`). */
  target: string;
  /** The account the reads ran as, when the forge said. */
  account: string | null;
  rows: AccessRow[];
}

type Out = { stdout: string; stderr: string; code: number | null };

/** The forge's own words for a failed read: its JSON `message` (or `error_description`, `error`), else the CLI's first
 *  stderr line. One line; credentials masked (`maskCredentials`, with an instance's own token `prefixes`), then cut to
 *  240 characters. */
export function forgeWords(out: Out, prefixes: readonly string[] = []): string {
  const mask = (x: string): string => maskCredentials(x, prefixes);
  let said: string | null = null;
  try {
    const v = JSON.parse(out.stdout) as unknown;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const raw = o['message'] ?? o['error_description'] ?? o['error'];
      // Each string is masked before an object is stringified: a token after an escaped newline would hide from the mask.
      if (raw !== undefined && raw !== null) said = typeof raw === 'string' ? mask(raw) : JSON.stringify(maskStrings(raw, mask));
    }
  } catch {
    said = null;
  }
  const line = said ?? out.stderr.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? (out.code === null ? 'no answer in time' : 'the read failed');
  return mask(line.replace(/\s+/g, ' ')).slice(0, 240);
}

/** A failed read the forge itself refused (401, 403, 404, 410 or 451 on gh's or glab's stderr, `(HTTP <status>)`). Any
 *  other failure (no answer in time, a 408 or 429, a 5xx, a network error) proves nothing about access: `ok: null`. */
const refused = (out: Out): boolean => out.code !== 0 && out.code !== null && /\(HTTP (?:401|403|404|410|451)\)/.test(out.stderr);

/** A list read's answer is a JSON array (`issues?per_page=1`, `branches?per_page=1` on both forges); anything else (an
 *  SSO page a proxy answered with 200) proves nothing. */
const listed = (out: Out): boolean => {
  try {
    return Array.isArray(JSON.parse(out.stdout));
  } catch {
    return false;
  }
};

/** A list read's row: OK, refused in the forge's words, or not checked (`null`) with what was said. */
const readRow = (check: AccessRow['check'], forge: string, out: Out, okWords: string, prefixes: readonly string[] = []): AccessRow =>
  out.code === 0 ? (listed(out) ? { check, ok: true, words: okWords } : { check, ok: null, words: `Not known: ${forge} answered something that is not a list.` })
    : refused(out) ? { check, ok: false, words: `${forge}: ${forgeWords(out, prefixes)}` } : { check, ok: null, words: `Not checked: ${forgeWords(out, prefixes)}` };

/** The repository read's verdict when it gave no repository with its permissions: refused (false) or not known (null). */
const unread = (check: AccessRow['check'], forge: string, out: Out, prefixes: readonly string[] = []): AccessRow =>
  out.code === 0 ? { check, ok: null, words: `Not known: ${forge} did not answer the repository with its permissions.` }
    : refused(out) ? { check, ok: false, words: `${forge}: ${forgeWords(out, prefixes)}` } : { check, ok: null, words: `Not checked: ${forgeWords(out, prefixes)}` };

/** Opening a change follows the push row: not known while push is not known. */
const openRow = (push: AccessRow, ok: AccessRow): AccessRow =>
  push.ok === true ? ok : push.ok === null ? { check: 'open_change', ok: null, words: 'Not known until the push check answers.' } : { check: 'open_change', ok: false, words: 'Needs a branch it can push first.' };

const json = (out: Out): Record<string, unknown> | null => {
  if (out.code !== 0) return null;
  try {
    const v = JSON.parse(out.stdout) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** GitLab's roles by access level (docs.gitlab.com, `access_level`). */
const GITLAB_ROLES: ReadonlyArray<[number, string]> = [[50, 'Owner'], [40, 'Maintainer'], [30, 'Developer'], [20, 'Reporter'], [15, 'Planner'], [10, 'Guest'], [5, 'Minimal Access']];
const gitlabRole = (level: number): string => GITLAB_ROLES.find(([l]) => level >= l)?.[1] ?? 'no role';

/** (operator order 2026-12-05) GitLab's live access check: four reads (project, issues, branches, account) through
 *  glab's sign-in for the host. Push is judged by role: protected-branch rules are not read, and the words say so. */
async function gitlabAccess(host: string, project: string, repoRoot: string, glab: GlabExec, prefixes: readonly string[]): Promise<AccessCheck> {
  const p = encodeURIComponent(project);
  const call = (path: string): Promise<Out> => glab(['api', '--hostname', host, path], { cwd: repoRoot, timeoutMs: 15_000 });
  const [proj, issues, branches, user] = await Promise.all([call(`projects/${p}`), call(`projects/${p}/issues?per_page=1`), call(`projects/${p}/repository/branches?per_page=1`), call('user')]);
  const me = json(user);
  // A project without its `permissions` object (an unexpected answer) proves no role: its push row is not known.
  const read = json(proj);
  const v = read !== null && typeof read['permissions'] === 'object' && read['permissions'] !== null ? read : null;
  const level = (k: string): number => {
    const perms = v?.['permissions'];
    const a = typeof perms === 'object' && perms !== null ? (perms as Record<string, unknown>)[k] : null;
    const n = typeof a === 'object' && a !== null ? (a as Record<string, unknown>)['access_level'] : null;
    return typeof n === 'number' ? n : 0;
  };
  const role = Math.max(level('project_access'), level('group_access'));
  const off = (k: string): boolean => v?.[k] === 'disabled';
  const archived = v?.['archived'] === true;
  const rows: AccessRow[] = [];
  rows.push(off('issues_access_level') ? { check: 'read_issues', ok: false, words: 'GitLab: issues are turned off for this project.' } : readRow('read_issues', 'GitLab', issues, 'Reads issues.', prefixes));
  rows.push(readRow('read_repository', 'GitLab', branches, 'Reads the repository.', prefixes));
  const push: AccessRow = v === null ? unread('push_branch', 'GitLab', proj, prefixes)
    : archived ? { check: 'push_branch', ok: false, words: 'GitLab: this project is archived, so it is read-only.' }
      : off('repository_access_level') ? { check: 'push_branch', ok: false, words: 'GitLab: the repository is turned off for this project.' }
        : role >= 30 ? { check: 'push_branch', ok: true, words: `Your role (${gitlabRole(role)}) can push a branch; protected-branch rules are not checked.` }
          : { check: 'push_branch', ok: false, words: `GitLab: ${role === 0 ? `you are not a member of ${project}` : `your role on ${project} is ${gitlabRole(role)}`}; pushing a branch needs Developer or above.` };
  rows.push(push);
  rows.push(openRow(push, off('merge_requests_access_level') ? { check: 'open_change', ok: false, words: 'GitLab: merge requests are turned off for this project.' }
    : { check: 'open_change', ok: true, words: 'Can open a merge request.' }));
  return { target: project, account: me !== null && typeof me['username'] === 'string' ? me['username'] : null, rows };
}

/** (operator order 2026-12-05) GitHub's live access check: four reads (repository, issues, branches, account) through
 *  gh's sign-in (the push identity's). Push is judged by permission: branch rules are not read, and the words say so. */
async function githubAccess(half: CodeHalf, repo: string, repoRoot: string, gh: GhExec, prefixes: readonly string[]): Promise<AccessCheck> {
  // Every read names its host, so an ambient GH_HOST never sends a github.com check elsewhere. On a declared host the
  // reads go to it, through gh's own sign-in there alone (as `view` does).
  const pin = half.declared ? { env: { GH_ENTERPRISE_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '', GH_HOST: half.host } } : { env: { GH_HOST: 'github.com' } };
  const host = ['--hostname', half.declared ? half.host : 'github.com'];
  const call = (path: string): Promise<Out> => gh(['api', ...host, path], { cwd: repoRoot, timeoutMs: 15_000, ...pin });
  const [r, issues, branches, user] = await Promise.all([call(`repos/${repo}`), call(`repos/${repo}/issues?per_page=1`), call(`repos/${repo}/branches?per_page=1`), call('user')]);
  const me = json(user);
  // A repository without a boolean `permissions.push` (an unexpected answer) proves no role: its push row is not known.
  const read = json(r);
  const v = read !== null && typeof read['permissions'] === 'object' && read['permissions'] !== null && typeof (read['permissions'] as Record<string, unknown>)['push'] === 'boolean' ? read : null;
  const perms = typeof v?.['permissions'] === 'object' && v['permissions'] !== null ? (v['permissions'] as Record<string, unknown>) : {};
  const roleName = typeof v?.['role_name'] === 'string' ? (v['role_name'] as string) : perms['push'] === true ? 'write' : 'read';
  const rows: AccessRow[] = [];
  rows.push(v?.['has_issues'] === false ? { check: 'read_issues', ok: false, words: 'GitHub: issues are turned off for this repository.' } : readRow('read_issues', 'GitHub', issues, 'Reads issues.', prefixes));
  rows.push(readRow('read_repository', 'GitHub', branches, 'Reads the repository.', prefixes));
  const push: AccessRow = v === null ? unread('push_branch', 'GitHub', r, prefixes)
    : v['archived'] === true ? { check: 'push_branch', ok: false, words: 'GitHub: this repository is archived, so it is read-only.' }
      : perms['push'] === true ? { check: 'push_branch', ok: true, words: `Your role (${roleName}) can push a branch; branch protection rules are not checked.` }
        : { check: 'push_branch', ok: false, words: `GitHub: your role on ${repo} is ${roleName}; pushing a branch needs write or above.` };
  rows.push(push);
  rows.push(openRow(push, { check: 'open_change', ok: true, words: 'Can open a pull request.' }));
  return { target: repo, account: me !== null && typeof me['login'] === 'string' ? me['login'] : null, rows };
}

function present(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = env[name];
  return typeof v === 'string' && v.trim() !== '';
}

/**
 * A GitHub Enterprise Server host the operator declared (`forgeHosts`): gh's own sign-in for that host is the one
 * credential. An exported `GH_ENTERPRISE_TOKEN` is not read: the deliver script unsets it before anything runs (a
 * token in the environment reaches every hook and npm script the phase runs, and the checks helper's gh calls follow
 * links to other hosts), and the github.com push identity and `GH_TOKEN` do not apply there.
 */
export function githubEnterpriseCredentials(_env: NodeJS.ProcessEnv, logins: readonly string[] | 'absent' | null, host: string): DeliverCredentials {
  if (logins === null) {
    return { provider: 'github', status: 'unknown', source: null, missing: [], message: `GitHub credentials: gh did not answer in time for ${host}; the deliver phase checks again before it stages anything.` };
  }
  if (logins !== 'absent' && logins.length > 0) {
    return { provider: 'github', status: 'configured', source: 'gh_login', missing: [], message: `GitHub credentials: gh is signed in to ${host} (${logins.join(', ')}).` };
  }
  return {
    provider: 'github',
    status: 'missing',
    source: null,
    missing: [`gh auth login --hostname ${host}`],
    message:
      `GitHub credentials not configured: ${logins === 'absent' ? 'gh is not installed' : `gh is not signed in to ${host}`}. ` +
      `Run \`gh auth login --hostname ${host}\` on this machine (an exported GH_ENTERPRISE_TOKEN is not used). The deliver phase refuses before anything is staged and the run waits at the deliver gate with its work kept.`,
  };
}

/**
 * (crew#2011 C2) A GitLab host (gitlab.com, or a self-managed host the operator declared): glab's own sign-in for that
 * host is the one credential, presence-checked by exit status (crew never reads or prints a GitLab token; glab holds
 * it). A forge token in the daemon's environment is not used: the deliver script unsets it before anything runs.
 * `signedIn`: `true`, `false`, `'absent'` (glab not installed) or `null` (no answer in time).
 */
export function gitlabCredentials(signedIn: boolean | 'absent' | null, host: string): DeliverCredentials {
  if (signedIn === null) {
    return { provider: 'gitlab', status: 'unknown', source: null, missing: [], message: `GitLab credentials: glab did not answer in time for ${host}; the deliver phase checks again before it stages anything.` };
  }
  if (signedIn === true) {
    return { provider: 'gitlab', status: 'configured', source: 'glab_login', missing: [], message: `GitLab credentials: glab is signed in to ${host}.` };
  }
  return {
    provider: 'gitlab',
    status: 'missing',
    source: null,
    missing: [`glab auth login --hostname ${host} --web --setup-git-credential-helper`],
    message:
      `GitLab credentials not configured: ${signedIn === 'absent' ? 'glab is not installed' : `glab is not signed in to ${host}`}. ` +
      `Run \`glab auth login --hostname ${host} --web --setup-git-credential-helper\` on this machine: it signs in through GitLab in your browser (a GITLAB_TOKEN in the daemon's environment is not used). The deliver phase refuses before anything is staged and the run waits at the deliver gate with its work kept.`,
  };
}

/** GitLab's merge request in gh's `pr view --json headRefName,state,isCrossRepository,url` shape, so the one parse in
 *  `resolvePullRequest` serves it: opened → OPEN, merged → MERGED, closed (and locked) → CLOSED; a source project other
 *  than the target is a fork. The answer must be merge request `n` of `project` on `host` (its web URL, as the deliver
 *  script checks it), with numeric project ids: anything else is no answer. */
function ghShapeOfMergeRequest(stdout: string, host: string, project: string, n: number): string | null {
  try {
    const mr = JSON.parse(stdout) as Record<string, unknown>;
    const state = mr['state'] === 'opened' ? 'OPEN' : mr['state'] === 'merged' ? 'MERGED' : typeof mr['state'] === 'string' ? 'CLOSED' : null;
    if (state === null || typeof mr['source_project_id'] !== 'number' || typeof mr['target_project_id'] !== 'number') return null;
    const url = mr['web_url'];
    if (typeof url !== 'string' || url.toLowerCase() !== `https://${host}/${project}/-/merge_requests/${n}`.toLowerCase()) return null;
    return JSON.stringify({ headRefName: mr['source_branch'], state, isCrossRepository: mr['source_project_id'] !== mr['target_project_id'], url });
  } catch {
    return null;
  }
}

const GITLAB: CodeAdapter = {
  id: 'gitlab',
  provider: 'gitlab',
  who: 'glab',
  async credentials(half, _env, _probe, _account, glabProbe) {
    return gitlabCredentials(await glabProbe(half.host).catch(() => null), half.host);
  },
  async access(half, originUrl, repoRoot, execs, tokenPrefixes) {
    const project = gitlabProjectOn(originUrl, half.host);
    return project === null ? null : gitlabAccess(half.host, project, repoRoot, execs.glab, tokenPrefixes);
  },
  signIn: (half) => `glab auth login --hostname ${half.host} --web --setup-git-credential-helper`,
  // The merge request `n` (its iid) of the project the origin names on its host, through glab's sign-in for that host.
  async view(half, originUrl, repoRoot, n, execs) {
    const project = gitlabProjectOn(originUrl, half.host);
    if (project === null) return { stdout: '', stderr: `the origin names no project on ${half.host}`, code: 1 };
    const out = await execs.glab(['api', '--hostname', half.host, `projects/${encodeURIComponent(project)}/merge_requests/${n}`], { cwd: repoRoot, timeoutMs: 10_000 });
    if (out.code !== 0) return out;
    const shaped = ghShapeOfMergeRequest(out.stdout, half.host, project, n);
    return shaped === null ? { stdout: '', stderr: `its answer was not merge request !${n} of ${project} on ${half.host}`, code: 1 } : { stdout: shaped, stderr: '', code: 0 };
  },
};

const GITHUB: CodeAdapter = {
  id: 'github',
  provider: 'github',
  who: 'gh',
  async credentials(half, env, probe, account) {
    if (half.declared) return githubEnterpriseCredentials(env, await probe(half.host).catch(() => null), half.host);
    if (present(env, 'GH_TOKEN')) return githubCredentials(env, null, account);
    return githubCredentials(env, await probe('github.com').catch(() => null), account);
  },
  async access(half, originUrl, repoRoot, execs, tokenPrefixes) {
    // A github.com origin is read as delivery reads it (`githubRepoOf`: github.com and its ssh-over-443 ssh.github.com).
    const repo = half.declared ? githubRepoOn(originUrl, half.host) : githubRepoOf(originUrl);
    return repo === null ? null : githubAccess(half, repo, repoRoot, execs.gh, tokenPrefixes);
  },
  signIn: (half) => (half.declared ? `gh auth login --hostname ${half.host} --web` : 'gh auth login --hostname github.com --web'),
  // On a declared host the read is pinned to the repository the origin names there (`--repo host/owner/repo`), as the
  // script's `gh pr create` is; on github.com the caller's exec pins it (`pinnedGhExec`).
  view(half, originUrl, repoRoot, n, execs) {
    const repo = half.declared ? githubRepoOn(originUrl, half.host) : null;
    if (half.declared && repo === null) {
      return Promise.resolve({ stdout: '', stderr: `the origin names no owner/repository on ${half.host}`, code: 1 });
    }
    if (repo === null) return execs.gh(['pr', 'view', String(n), '--json', 'headRefName,state,isCrossRepository,url'], { cwd: repoRoot, timeoutMs: 5000 });
    // gh's own sign-in for the declared host alone, as in the deliver script: an exported enterprise token is blanked for
    // this call (gh reads an empty one as unset), so it can never ride a read to any host.
    return execs.gh(['pr', 'view', String(n), '--repo', `${half.host}/${repo}`, '--json', 'headRefName,state,isCrossRepository,url'], {
      cwd: repoRoot,
      timeoutMs: 5000,
      env: { GH_ENTERPRISE_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '', GH_HOST: half.host },
    });
  },
};

const ADO: CodeAdapter = {
  id: 'ado',
  provider: 'azure_devops',
  who: 'Azure DevOps',
  async credentials(_half, env) {
    return adoCredentials(env);
  },
  // (crew#2105) Azure DevOps delivers with its connection's credential, else a service principal or a PAT in the daemon's
  // environment: no browser sign-in here, no check.
  access: () => Promise.resolve(null),
  signIn: () => null,
  // (crew#933) Asked through its REST API with the daemon's own credential (the deliver helper's `view`).
  view(_half, originUrl, _repoRoot, n, execs) {
    const ado = adoRepoOf(originUrl);
    if (ado === null) return Promise.resolve({ stdout: '', stderr: 'the origin is not an Azure DevOps repository URL', code: 1 });
    return execs.ado(['view', ado.loginBase, ado.apiBase, ado.webUrl, String(n), ...(execs.adoRef ? [execs.adoRef] : [])], { timeoutMs: 30_000 });
  },
};

/** The adapters, by id. Frozen: no per-tenant state. */
export const DELIVER_ADAPTERS: Readonly<Record<CodeAdapterId, CodeAdapter>> = Object.freeze({ github: GITHUB, ado: ADO, gitlab: GITLAB });

/**
 * The adapter a delivery to `originUrl` uses, with the code half it resolved, or `null` (no code half: gh is tried and
 * its refusal is push-only). An Azure DevOps host whose URL is not one Azure DevOps hands out has no adapter, as before.
 */
export function deliverAdapterFor(originUrl: string | null | undefined, forgeHosts: readonly ForgeHost[] = []): { adapter: CodeAdapter; half: CodeHalf } | null {
  const half = codeHalfOf(originUrl, forgeHosts);
  if (half === null) return null;
  if (half.adapter === 'ado' && adoRepoOf(originUrl) === null) return null;
  // (crew#2011 C2) A GitLab origin whose URL names no project still routes to the adapter: the card and the script
  // refuse it by name rather than fall back to gh.
  return { adapter: DELIVER_ADAPTERS[half.adapter], half };
}

/** `GET /repos/:id/access-check`'s answer, without the repository id (api-types `RepoAccessCheckResponse`). */
export interface RepoAccess {
  provider: DeliverProvider | null;
  host: string | null;
  credentials: DeliverCredentials | null;
  /** The browser sign-in command for this forge, shown while it is not signed in (and to switch accounts). */
  signIn: string | null;
  /** The rows, run only while the forge's own sign-in is configured; `null` otherwise, or when the forge has none. */
  check: AccessCheck | null;
}

/**
 * (operator order 2026-12-05) A person connects a forge by its own browser sign-in, then sees what works: the origin's
 * adapter, its sign-in state (`credentials`, the deliver preflight), and while signed in the live rows (reads only).
 */
export async function repoAccessCheck(originUrl: string | null, forgeHosts: readonly ForgeHost[], repoRoot: string, credentials: DeliverCredentials | null, execs: ViewExecs, tokenPrefixes: readonly string[] = []): Promise<RepoAccess> {
  const found = deliverAdapterFor(originUrl, forgeHosts);
  if (found === null) return { provider: null, host: null, credentials, signIn: null, check: null };
  const signIn = found.adapter.signIn(found.half);
  const check = credentials?.status === 'configured' ? await found.adapter.access(found.half, originUrl ?? '', repoRoot, execs, tokenPrefixes) : null;
  return { provider: found.adapter.provider, host: found.half.host, credentials, signIn, check };
}
