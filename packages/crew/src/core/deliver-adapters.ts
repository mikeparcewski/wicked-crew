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
import { githubRepoOn, type AdoHelperExec, type GhExec } from './deliver.js';
import { codeHalfOf, type CodeAdapterId, type CodeHalf, type ForgeHost } from './providers.js';

/** gh's sign-ins for one host: the logins, `'absent'` = gh is not installed, `null` = no answer in time. */
export type GhLoginsProbe = (host: string) => Promise<readonly string[] | 'absent' | null>;

export interface ViewExecs {
  gh: GhExec;
  ado: AdoHelperExec;
}

export interface CodeAdapter {
  id: CodeAdapterId;
  /** The credential family the wire names (`DeliverCredentials.provider`). */
  provider: DeliverProvider;
  /** Who answers, in a refusal ("gh could not read PR #4: …"). */
  who: string;
  /** The presence-only preflight. `probe` runs only when its answer can matter. */
  credentials(half: CodeHalf, env: NodeJS.ProcessEnv, probe: GhLoginsProbe, account: string | null): Promise<DeliverCredentials>;
  /** The pull request `n` of the repository at `repoRoot`, in gh's `pr view --json headRefName,state,isCrossRepository,url` shape. */
  view(half: CodeHalf, originUrl: string, repoRoot: string, n: number, execs: ViewExecs): Promise<{ stdout: string; stderr: string; code: number | null }>;
}

function present(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = env[name];
  return typeof v === 'string' && v.trim() !== '';
}

/**
 * A GitHub Enterprise Server host the operator declared (`forgeHosts`): gh's own sign-in for that host, or an exported
 * `GH_ENTERPRISE_TOKEN` (gh reads it for any host but github.com). The github.com push identity and `GH_TOKEN` do not
 * apply there, so neither is read.
 */
export function githubEnterpriseCredentials(env: NodeJS.ProcessEnv, logins: readonly string[] | 'absent' | null, host: string): DeliverCredentials {
  if (present(env, 'GH_ENTERPRISE_TOKEN')) {
    return { provider: 'github', status: 'configured', source: 'gh_token', missing: [], message: `GitHub credentials: GH_ENTERPRISE_TOKEN in the daemon environment (for ${host}).` };
  }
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
    missing: [`gh auth login --hostname ${host}`, 'GH_ENTERPRISE_TOKEN'],
    message:
      `GitHub credentials not configured: ${logins === 'absent' ? 'gh is not installed' : `gh is not signed in to ${host}`} and no GH_ENTERPRISE_TOKEN is exported. ` +
      `Run \`gh auth login --hostname ${host}\` on this machine or export GH_ENTERPRISE_TOKEN in the daemon's environment. The deliver phase refuses before anything is staged and the run waits at the deliver gate with its work kept.`,
  };
}

const GITHUB: CodeAdapter = {
  id: 'github',
  provider: 'github',
  who: 'gh',
  async credentials(half, env, probe, account) {
    if (half.declared) {
      if (present(env, 'GH_ENTERPRISE_TOKEN')) return githubEnterpriseCredentials(env, null, half.host);
      return githubEnterpriseCredentials(env, await probe(half.host).catch(() => null), half.host);
    }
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
    const pin = repo === null ? [] : ['--repo', `${half.host}/${repo}`];
    return execs.gh(['pr', 'view', String(n), ...pin, '--json', 'headRefName,state,isCrossRepository,url'], { cwd: repoRoot, timeoutMs: 5000 });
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
export const DELIVER_ADAPTERS: Readonly<Record<CodeAdapterId, CodeAdapter>> = Object.freeze({ github: GITHUB, ado: ADO });

/**
 * The adapter a delivery to `originUrl` uses, with the code half it resolved, or `null` (no code half: gh is tried and
 * its refusal is push-only). An Azure DevOps host whose URL is not one Azure DevOps hands out has no adapter, as before.
 */
export function deliverAdapterFor(originUrl: string | null | undefined, forgeHosts: readonly ForgeHost[] = []): { adapter: CodeAdapter; half: CodeHalf } | null {
  const half = codeHalfOf(originUrl, forgeHosts);
  if (half === null) return null;
  if (half.adapter === 'ado' && adoRepoOf(originUrl) === null) return null;
  return { adapter: DELIVER_ADAPTERS[half.adapter], half };
}
