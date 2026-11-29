/**
 * crew#2011 (DES-2011 §3.1): the deliver adapter seam. Each provider's code half is ONE adapter with one contract:
 *  - `credentials`: the presence-only preflight, run at launch (the gate card, `GET /repos/:id/deliver-target`) and
 *    again by the deliver script before anything is staged;
 *  - `view`: the pull request a revision targets (DES-L9), answered in gh's JSON shape so one parse serves every
 *    adapter (`resolvePullRequest`);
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
import { githubRepoOn, gitlabProjectOn, type AdoHelperExec, type GhExec } from './deliver.js';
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
    missing: [`glab auth login --hostname ${host}`],
    message:
      `GitLab credentials not configured: ${signedIn === 'absent' ? 'glab is not installed' : `glab is not signed in to ${host}`}. ` +
      `Run \`glab auth login --hostname ${host}\` on this machine (a GITLAB_TOKEN in the daemon's environment is not used). The deliver phase refuses before anything is staged and the run waits at the deliver gate with its work kept.`,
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
  // (crew#933) Asked through its REST API with the daemon's own credential (the deliver helper's `view`).
  view(_half, originUrl, _repoRoot, n, execs) {
    const ado = adoRepoOf(originUrl);
    if (ado === null) return Promise.resolve({ stdout: '', stderr: 'the origin is not an Azure DevOps repository URL', code: 1 });
    return execs.ado(['view', ado.loginBase, ado.apiBase, ado.webUrl, String(n)], { timeoutMs: 30_000 });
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
