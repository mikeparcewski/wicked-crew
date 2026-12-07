/**
 * crew#720: the deliver phase's provider credentials — ONE preflight shape for GitHub and Azure
 * DevOps — and the Azure DevOps repository a remote URL names.
 *
 * Only PRESENCE is read here, never a value: the credential stays in the daemon's environment
 * (or gh's keyring) and is consumed by the deliver script alone, inside the deliver phase (the
 * engine strips every forge credential from worker seats, wicked-core#671).
 *
 * The same check runs twice: at launch (so the deliver gate card says "<provider> credentials not
 * configured" BEFORE approval, and `GET /repos/:id/deliver-target` reports it) and in the deliver
 * script itself before anything is staged, whose refusal parks the run at the engine's
 * deliver-refusal gate with the work kept ({@link DELIVER_CREDENTIALS_MISSING_MARKER}).
 */

// A function-only import (no module-evaluation use), so the cycle with deliver.ts is inert.
import { execFile } from 'node:child_process';
import type { McpGhCliState } from './types.js';
import { originRemoteHost, parseGhActiveLogin, parseGhAuthStatusLogins } from './deliver.js';
import { childEnvWithBootEstateDb } from './governance-store.js';
import { glabChildEnv } from './glab-env.js';
import { deliverAdapterFor, githubEnterpriseCredentials, gitlabCredentials, type GlabSignInProbe } from './deliver-adapters.js';
import type { ForgeHost } from './providers.js';

/** The forge a delivery goes to. `null` from {@link deliverProviderOf} = none (a local path, Gitea, an undeclared
 *  host, …): the push-only path, which needs no provider credential of crew's. */
export type DeliverProvider = 'github' | 'azure_devops' | 'gitlab';

/** api-types `DeliverCredentials` (crew#720) — the one preflight shape every provider shares. */
export interface DeliverCredentials {
  provider: DeliverProvider;
  /** `unknown` = the probe could not answer (gh timed out); never read as `missing`. */
  status: 'configured' | 'missing' | 'unknown';
  /** Where the credential comes from when configured; `null` otherwise. */
  source: 'gh_token' | 'gh_login' | 'glab_login' | 'service_principal' | 'pat' | null;
  /** What to set when `missing`, in the order the phase tries them (env var names, commands). */
  missing: string[];
  /** One sentence for the gate card and the run record. */
  message: string;
}

/** The env var names the Azure DevOps delivery reads (service principal first, then the PAT). */
export const ADO_SP_ENV = ['CREW_ADO_TENANT_ID', 'CREW_ADO_CLIENT_ID', 'CREW_ADO_CLIENT_SECRET'] as const;
export const ADO_PAT_ENV = 'AZURE_DEVOPS_EXT_PAT';

/** (crew#2105) The Azure DevOps connection a delivery pushes with (core/ado-connection.ts): a reference, never a value. */
export interface AdoConnection {
  /** The source's name, for the card and the refusal. */
  name: string;
  /** Where its credential lives: `keychain:wicked-mcp/<account>`. */
  ref: string;
  /** The organization it was started for, lowercased: a credential is only ever sent to that organization. */
  org: string;
}

/**
 * The one reference shape the deliver helper resolves: the OS secret store entry the connection was saved to (secrets.ts
 * `parseSecretRef`'s keychain kind). An `env:<NAME>` connection is not used: its variable sits in the daemon's environment,
 * where the script cannot keep it from the children that do not talk to Azure DevOps; the daemon's own
 * `AZURE_DEVOPS_EXT_PAT` serves that case.
 */
export const ADO_CONNECTION_REF = /^keychain:wicked-mcp\/[a-z0-9][a-z0-9_-]{0,62}$/;

/**
 * The line the deliver script prints when the provider credential is absent:
 * `deliver: CREDENTIALS-MISSING <provider>` — before anything is staged, followed by the
 * push-refused marker so the engine parks the run at its deliver-refusal gate.
 */
export const DELIVER_CREDENTIALS_MISSING_MARKER = 'deliver: CREDENTIALS-MISSING';

function present(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = env[name];
  return typeof v === 'string' && v.trim() !== '';
}

/** (crew#2105) What to do when no Azure DevOps credential is there: the connection first, the environment as the fallback. */
export const ADO_CREDENTIALS_MISSING_WHY =
  `Azure DevOps credentials not configured: no Azure DevOps connection for this organization holds a credential on this machine, and neither ${ADO_SP_ENV.join(', ')} (a service principal) nor ${ADO_PAT_ENV} is set in the daemon's environment. ` +
  'Connect Azure DevOps for the organization under Data sources, or set one of them and restart the daemon.';

/**
 * The Azure DevOps credential a delivery uses (presence only): (crew#2105) the Azure DevOps connection for the origin's
 * organization when it holds one (`connection`, core/ado-connection.ts), else the daemon environment's.
 */
export function adoCredentials(env: NodeJS.ProcessEnv = process.env, connection: AdoConnection | null = null): DeliverCredentials {
  if (connection !== null) {
    return { provider: 'azure_devops', status: 'configured', source: 'pat', missing: [], message: `Azure DevOps credentials: the Azure DevOps connection ${connection.name} (its personal access token, read when the deliver phase runs).` };
  }
  if (ADO_SP_ENV.every((n) => present(env, n))) {
    return { provider: 'azure_devops', status: 'configured', source: 'service_principal', missing: [], message: 'Azure DevOps credentials: the service principal (CREW_ADO_TENANT_ID / CREW_ADO_CLIENT_ID / CREW_ADO_CLIENT_SECRET).' };
  }
  if (present(env, ADO_PAT_ENV)) {
    return { provider: 'azure_devops', status: 'configured', source: 'pat', missing: [], message: `Azure DevOps credentials: a personal access token (${ADO_PAT_ENV}).` };
  }
  const spMissing = ADO_SP_ENV.filter((n) => !present(env, n));
  return {
    provider: 'azure_devops',
    status: 'missing',
    source: null,
    missing: [...spMissing, ADO_PAT_ENV],
    message: `${ADO_CREDENTIALS_MISSING_WHY} The deliver phase refuses before anything is staged and the run waits at the deliver gate with its work kept.`,
  };
}

/**
 * The GitHub credential: an exported `GH_TOKEN`, else a gh login for github.com. `logins` is
 * `gh auth status`'s answer — `[]` = gh answered with no login, `'absent'` = gh is not installed,
 * `null` = the probe could not answer (unknown, never missing). (crew#940) With a push identity
 * configured (`account`), only THAT account's own gh login counts: the phase reads its token by
 * name, so another account signed in to gh is no credential for this delivery.
 */
export function githubCredentials(env: NodeJS.ProcessEnv, logins: readonly string[] | 'absent' | null, account: string | null = null): DeliverCredentials {
  if (present(env, 'GH_TOKEN')) {
    return { provider: 'github', status: 'configured', source: 'gh_token', missing: [], message: 'GitHub credentials: GH_TOKEN in the daemon environment.' };
  }
  if (logins === null) {
    return { provider: 'github', status: 'unknown', source: null, missing: [], message: 'GitHub credentials: gh did not answer in time; the deliver phase checks again before it stages anything.' };
  }
  const who = (account ?? '').trim();
  if (who !== '') {
    if (logins !== 'absent' && logins.includes(who)) {
      return { provider: 'github', status: 'configured', source: 'gh_login', missing: [], message: `GitHub credentials: ${who}'s own gh token (signed in to gh on this machine).` };
    }
    return {
      provider: 'github',
      status: 'missing',
      source: null,
      missing: [`gh auth login (as ${who})`, 'GH_TOKEN'],
      message:
        `GitHub credentials not configured: ${logins === 'absent' ? 'gh is not installed' : `gh holds no token for ${who} on this machine`} and no GH_TOKEN is exported. ` +
        `Run \`gh auth login\` as ${who} on this machine or export GH_TOKEN in the daemon's environment. The deliver phase refuses before anything is staged and the run waits at the deliver gate with its work kept.`,
    };
  }
  if (logins !== 'absent' && logins.length > 0) {
    return { provider: 'github', status: 'configured', source: 'gh_login', missing: [], message: `GitHub credentials: gh is signed in to github.com (${logins.join(', ')}).` };
  }
  return {
    provider: 'github',
    status: 'missing',
    source: null,
    missing: ['gh auth login', 'GH_TOKEN'],
    message:
      `GitHub credentials not configured: ${logins === 'absent' ? 'gh is not installed and ' : 'gh is not signed in to github.com and '}no GH_TOKEN is exported. ` +
      "Run `gh auth login` on this machine or export GH_TOKEN in the daemon's environment. The deliver phase refuses before anything is staged and the run waits at the deliver gate with its work kept.",
  };
}

/** The Azure DevOps repository a remote URL names. */
export interface AdoRepo {
  org: string;
  project: string;
  repo: string;
  /** The canonical https git URL every authenticated fetch/push goes to. */
  gitUrl: string;
  /** `…/_apis/git/repositories/<repo>` — the REST base for pull requests. */
  apiBase: string;
  /** The repository's web URL; a PR is `<webUrl>/pullrequest/<id>`. */
  webUrl: string;
  /** The Entra token authority (service-principal mint). */
  loginBase: string;
}

const ADO_PART = /^[A-Za-z0-9._~%() -]+$/;

/** Is `host` an Azure DevOps host (`dev.azure.com`, `ssh.dev.azure.com`, `*.visualstudio.com`)? */
export function isAdoHost(host: string | null): boolean {
  if (host === null) return false;
  const h = host.toLowerCase();
  return h === 'dev.azure.com' || h === 'ssh.dev.azure.com' || h === 'visualstudio.com' || h.endsWith('.visualstudio.com');
}

/**
 * The Azure DevOps repository of a remote URL, or `null`. Accepts the four spellings Azure DevOps
 * hands out — `https://[user@]dev.azure.com/<org>/<project>/_git/<repo>`,
 * `https://<org>.visualstudio.com/[DefaultCollection/]<project>/_git/<repo>`,
 * `git@ssh.dev.azure.com:v3/<org>/<project>/<repo>` and
 * `<org>@vs-ssh.visualstudio.com:v3/<org>/<project>/<repo>` — and nothing looser. Userinfo is
 * never kept. Every part is percent-decoded once and re-encoded, so the canonical URL is stable.
 */
export function adoRepoOf(url: string | null | undefined): AdoRepo | null {
  const raw = (url ?? '').trim();
  if (raw === '' || !isAdoHost(originRemoteHost(raw))) return null;
  let org: string;
  let project: string;
  let repo: string;
  const dec = (s: string): string | null => {
    try {
      return decodeURIComponent(s);
    } catch {
      return null;
    }
  };
  const ssh = /^(?:ssh:\/\/)?[^@/\s]+@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)[:/](?:v3\/)([^/]+)\/([^/]+)\/([^/]+?)\/?$/i.exec(raw);
  if (ssh !== null) {
    [org, project, repo] = [ssh[1]!, ssh[2]!, ssh[3]!];
  } else {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    const segs = u.pathname.split('/').filter((x) => x !== '');
    const gitAt = segs.indexOf('_git');
    if (gitAt < 0 || gitAt !== segs.length - 2) return null;
    if (host === 'dev.azure.com') {
      if (gitAt !== 2) return null;
      [org, project, repo] = [segs[0]!, segs[1]!, segs[3]!];
    } else if (host.endsWith('.visualstudio.com')) {
      org = host.slice(0, -'.visualstudio.com'.length);
      const rest = segs.slice(0, gitAt).filter((s, i) => !(i === 0 && s.toLowerCase() === 'defaultcollection'));
      if (rest.length !== 1) return null;
      [project, repo] = [rest[0]!, segs[gitAt + 1]!];
    } else {
      return null;
    }
  }
  const parts = [org, project, repo.replace(/\.git$/i, '')].map(dec);
  if (parts.some((p) => p === null || p === '' || !ADO_PART.test(p))) return null;
  const [o, p, r] = parts as [string, string, string];
  const e = encodeURIComponent;
  const webUrl = `https://dev.azure.com/${e(o)}/${e(p)}/_git/${e(r)}`;
  return {
    org: o,
    project: p,
    repo: r,
    gitUrl: webUrl,
    apiBase: `https://dev.azure.com/${e(o)}/${e(p)}/_apis/git/repositories/${e(r)}`,
    webUrl,
    loginBase: 'https://login.microsoftonline.com',
  };
}

/** The provider a delivery to `originUrl` uses, or `null` (push-only / local / unknown). (crew#2011) Resolved through
 *  the code half of the origin (providers.ts): the built-in host table, then the operator's `forgeHosts`. */
export function deliverProviderOf(originUrl: string | null | undefined, forgeHosts: readonly ForgeHost[] = []): DeliverProvider | null {
  return deliverAdapterFor(originUrl, forgeHosts)?.adapter.provider ?? null;
}

/** The credential preflight a deliver card shows for an origin; `null` when no provider applies. `ghLogins` is gh's
 *  answer for the origin's own host (github.com, or the declared GitHub Enterprise host). */
export function deliverCredentialsFor(
  originUrl: string | null | undefined,
  env: NodeJS.ProcessEnv,
  ghLogins: readonly string[] | 'absent' | null,
  account: string | null = null,
  forgeHosts: readonly ForgeHost[] = [],
): DeliverCredentials | null {
  const found = deliverAdapterFor(originUrl, forgeHosts);
  if (found === null) return null;
  if (found.adapter.provider === 'azure_devops') return adoCredentials(env);
  // (crew#2011 C2) glab is not asked here (no probe answer to pass): the reading is unknown, never configured.
  if (found.adapter.provider === 'gitlab') return gitlabCredentials(null, found.half.host);
  if (found.half.declared) return githubEnterpriseCredentials(env, ghLogins, found.half.host);
  return githubCredentials(env, ghLogins, account);
}

/** (crew#2011) `deliver: CREDENTIALS-MISSING github <host>` (a declared GitHub host's refusal) or (C2)
 *  `CREDENTIALS-MISSING gitlab <host>` → the canonical `missing` reading for THAT host; any other refusal line →
 *  {@link missingCredentials} for its provider; none → `null`. The LAST such line decides, as in
 *  {@link credentialsMissingIn}. */
export function missingCredentialsIn(text: string): DeliverCredentials | null {
  const provider = credentialsMissingIn(text);
  if (provider === null) return null;
  // The host comes from the same line that names the provider (the last such line), never from an earlier one.
  let host: string | null = null;
  for (const line of text.split('\n')) {
    const m = /^deliver: CREDENTIALS-MISSING (github|azure_devops|gitlab)\b(?: ([a-z0-9.-]+)(?=;|\s|$))?/.exec(line.trim());
    if (m !== null) host = m[1] === 'azure_devops' ? null : (m[2] ?? null);
  }
  if (provider === 'gitlab') return gitlabCredentials(/glab is not installed/.test(text) ? 'absent' : false, host ?? 'gitlab.com');
  return host !== null ? githubEnterpriseCredentials({}, [], host) : missingCredentials(provider);
}

/** `deliver: CREDENTIALS-MISSING <provider>` in a deliver transcript → that provider, else `null`.
 *  The LAST such line decides; the script prints it before anything reaches the remote. */
export function credentialsMissingIn(text: string): DeliverProvider | null {
  let found: DeliverProvider | null = null;
  for (const line of text.split('\n')) {
    const m = /^deliver: CREDENTIALS-MISSING (github|azure_devops|gitlab)\b/.exec(line.trim());
    if (m !== null) found = m[1] as DeliverProvider;
  }
  return found;
}

/**
 * {@link deliverCredentialsFor} with the gh probe run only when it can matter: a github.com origin
 * with no exported GH_TOKEN (a bounded `gh auth status`, crew#737's probe). gh not installed reads
 * `'absent'`; a probe that timed out reads unknown. Never throws.
 */
export async function deliverCredentialsProbe(
  originUrl: string | null | undefined,
  env: NodeJS.ProcessEnv,
  /** gh's sign-ins for a host (github.com, or a declared GitHub Enterprise host). */
  probe: (host?: string) => Promise<readonly string[] | 'absent' | null> = ghLoginsOrAbsent,
  /** (crew#940) The configured push identity (setting / repo pin / `GH_ACCOUNT`), `null` = none. */
  account: string | null = null,
  /** (crew#2011) The operator-declared forge hosts (`forgeHosts` setting). (crew#2032) `null` = unknown: a host that is
   *  not built in then has no adapter to ask, and the card and the script say why the delivery refuses. */
  forgeHosts: readonly ForgeHost[] | null = [],
  /** (crew#2011 C2) glab's sign-in for a GitLab host. */
  glabProbe: GlabSignInProbe = glabSignedIn,
  /** (crew#2105) The Azure DevOps connection for the origin's organization (core/ado-connection.ts), `null` = none. */
  adoConnection: AdoConnection | null = null,
): Promise<DeliverCredentials | null> {
  const found = deliverAdapterFor(originUrl, forgeHosts ?? []);
  if (found === null) return null;
  if (found.adapter.provider === 'azure_devops') return adoCredentials(env, adoConnection);
  return found.adapter.credentials(found.half, env, (host) => probe(host), account, glabProbe);
}

const glabMemo = new Map<string, { at: number; value: Promise<boolean | 'absent' | null> }>();

/** `glab auth status --hostname <host>` → signed in (`true`), not (`false`), `'absent'` when glab is not installed,
 *  `null` when it could not answer. Exit status only: nothing glab prints is read. Bounded to 4 s; one answer serves 30
 *  s, per host. */
export function glabSignedIn(host: string): Promise<boolean | 'absent' | null> {
  const now = Date.now();
  const hit = glabMemo.get(host);
  if (hit !== undefined && now - hit.at < GH_MEMO_MS) return hit.value;
  const value = new Promise<boolean | 'absent' | null>((resolve) => {
    execFile('glab', ['auth', 'status', '--hostname', host], { timeout: 4_000, encoding: 'utf8', env: glabChildEnv(childEnvWithBootEstateDb(process.env)) }, (err) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'ENOENT') return resolve('absent');
      if (err === null) return resolve(true);
      resolve(typeof code === 'number' ? false : null);
    });
  });
  glabMemo.set(host, { at: now, value });
  return value;
}

/** `gh auth status --hostname <host>` → the logins, `'absent'` when gh is not installed (spawn
 *  ENOENT), `null` when it could not answer. Bounded to 4 s; one answer serves 30 s, per host. */
type GhStatus = { logins: string[]; active: string | null } | 'absent' | null;
const ghMemo = new Map<string, { at: number; value: Promise<GhStatus> }>();
/** How long one gh answer serves the launch composer and the gate card (a sign-in is rare). */
const GH_MEMO_MS = 30_000;

/** The environment every gh child of crew's credential reads runs in: an exported GH_TOKEN / GITHUB_TOKEN is dropped, so
 *  the listing and the resolver see the same signed-in identities (an env-token account is never offered then refused).
 *  (crew#2011) So are GH_ENTERPRISE_TOKEN / GITHUB_ENTERPRISE_TOKEN: a declared GitHub Enterprise host is answered from
 *  gh's own sign-in alone, as the deliver script reads it (it unsets both before anything runs).
 *  `base` is the crew child env the CALL SITE builds with `childEnvWithBootEstateDb(process.env)`, named there so the
 *  static spawn-site guard (tests/governance-child-env.test.ts, crew#495) sees it at every gh call. Returns a copy. */
export function ghChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  delete env['GH_TOKEN'];
  delete env['GITHUB_TOKEN'];
  delete env['GH_ENTERPRISE_TOKEN'];
  delete env['GITHUB_ENTERPRISE_TOKEN'];
  return env;
}

function ghStatusMemo(host = 'github.com'): Promise<GhStatus> {
  const now = Date.now();
  const hit = ghMemo.get(host);
  if (hit !== undefined && now - hit.at < GH_MEMO_MS) return hit.value;
  const value = ghStatusUncached(host);
  ghMemo.set(host, { at: now, value });
  return value;
}

export async function ghLoginsOrAbsent(host = 'github.com'): Promise<string[] | 'absent' | null> {
  const st = await ghStatusMemo(host);
  return st === null || st === 'absent' ? st : st.logins;
}

function ghStatusUncached(host: string): Promise<GhStatus> {
  return new Promise((resolve) => {
    execFile('gh', ['auth', 'status', '--hostname', host], { timeout: 4_000, encoding: 'utf8', env: ghChildEnv(childEnvWithBootEstateDb(process.env)) }, (err, stdout, stderr) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'ENOENT') return resolve('absent');
      // A non-numeric code (a timeout kill, another spawn failure) is no answer at all.
      if (err !== null && typeof code !== 'number') return resolve(null);
      const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`;
      resolve({ logins: parseGhAuthStatusLogins(text), active: parseGhActiveLogin(text) });
    });
  });
}

/** gh's availability and accounts from the memoised, bounded status probe; a probe that could not answer reports gh
 *  unavailable, never a signed-in account. Never reads a token. */
export async function ghAccountState(): Promise<McpGhCliState> {
  const st = await ghStatusMemo().catch(() => null);
  if (st === null || st === 'absent') return { available: false, accounts: [], active: null };
  return { available: true, accounts: st.logins, active: st.active };
}

/** The canonical `missing` reading for a provider — what the run record says after the deliver
 *  phase refused for want of the credential (the phase read the environment it ran in). */
export function missingCredentials(provider: DeliverProvider): DeliverCredentials {
  if (provider === 'gitlab') return gitlabCredentials(false, 'gitlab.com');
  return provider === 'azure_devops' ? adoCredentials({}) : githubCredentials({}, []);
}
