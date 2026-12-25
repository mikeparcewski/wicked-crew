/**
 * (crew#2138) A git identity for the seats' commits in an app repo crew owns.
 *
 * wicked-core refuses a seat's commit when no git author or committer resolves in the run's worktree (it asks git as
 * {@link gitCommitIdents} does). On a fresh install that is common, and an app turn then runs to a review that cannot
 * pass. So before a turn starts, crew asks git in the app repo with the daemon's own environment (the global config
 * and the repo's own count). When both roles resolve, nothing is written: a person's identity is used as it is. When
 * one does not, crew sets each of `user.name` / `user.email` that git does not resolve, REPO-LOCAL only, in the app
 * repo's own `.git/config`; it never writes the global config. The value is `WICKED_CREW_APPS_GIT_NAME` /
 * `WICKED_CREW_APPS_GIT_EMAIL`, else {@link APPS_GIT_IDENTITY}. A key that resolves (even repo-locally) is never
 * overwritten. If the identity still does not resolve (a blank or control-character name set elsewhere), the turn is
 * refused before it runs, with the exact fix line.
 *
 * The app repo's `.git` is writable by agent seats (git.ts module doc), and another run on the repo may be live, so
 * the write is {@link AppGit.setMissingConfig}: under git's own `config.lock`, the current file read without following a
 * link, edited in a private copy, and placed by a rename that replaces the entry (never written through a link).
 *
 * Known limit: git resolves the identity here in the app repo's checkout, and the engine in the run's worktree. They
 * share the repo config; only a conditional include that depends on the branch or the git directory
 * (`includeIf "onbranch:…"`, `"gitdir:…"`, `"gitdir/i:…"`) or a worktree-only config can make them differ.
 */

import { execCapped } from '../core/exec.js';
import { gitCommitIdents, usableGitIdent } from '../setup/known.js';
import { AppGit } from './git.js';

/** The identity crew sets in an app repo where none resolves (a documented default; `.invalid` never routes mail). */
export const APPS_GIT_IDENTITY = { name: 'wicked apps', email: 'apps@wicked.invalid' } as const;

/** The fix line a refused turn carries. */
export const GIT_IDENTITY_FIX =
  'git config --global user.name "Your Name" && git config --global user.email you@example.com (or set WICKED_CREW_APPS_GIT_NAME and WICKED_CREW_APPS_GIT_EMAIL for the daemon)';

export class AppGitIdentityError extends Error {}

/** What git uses over `user.*` for a commit's author or committer. */
const ROLE_VARIABLES = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;
const ROLE_KEYS = ['author.name', 'author.email', 'committer.name', 'committer.email'] as const;

const CTL = /[\u0000-\u001f\u007f-\u009f]/u;

function chosen(env: NodeJS.ProcessEnv, key: 'WICKED_CREW_APPS_GIT_NAME' | 'WICKED_CREW_APPS_GIT_EMAIL', fallback: string): string {
  const v = (env[key] ?? '').trim();
  return v === '' || CTL.test(v) ? fallback : v;
}

/**
 * What git has for `key` from `root` with `env` (every config file `git var` reads there): `null` when it is not set
 * (or git could not be asked). `GIT_CONFIG` is dropped: it redirects `git config` only, never `git var` (review r2).
 */
async function configValue(root: string, key: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const probeEnv: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  delete probeEnv['GIT_CONFIG'];
  try {
    return (await execCapped('git', ['config', '--get', key], { cwd: root, env: probeEnv, timeout: 10_000, windowsHide: true })).stdout.replace(/\r?\n$/u, '');
  } catch {
    return null;
  }
}

async function resolves(root: string, key: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return ((await configValue(root, key, env)) ?? '').trim() !== '';
}

/**
 * Make sure a seat's commit in the app repo at `root` has an identity (module doc). Answers the keys it set
 * repo-locally (empty when git already resolved both roles, or could not be asked at all: core then says why).
 * Throws {@link AppGitIdentityError} when no identity can be made to resolve.
 */
export async function ensureAppGitIdentity(root: string, env: NodeJS.ProcessEnv = process.env): Promise<{ set: Array<'user.name' | 'user.email'>; identity: { name: string; email: string } }> {
  const identity = { name: chosen(env, 'WICKED_CREW_APPS_GIT_NAME', APPS_GIT_IDENTITY.name), email: chosen(env, 'WICKED_CREW_APPS_GIT_EMAIL', APPS_GIT_IDENTITY.email) };
  const before = await gitCommitIdents({ cwd: root, env });
  if (before === null || (usableGitIdent(before.author) && usableGitIdent(before.committer))) return { set: [], identity };
  const missing: Array<'user.name' | 'user.email'> = [];
  for (const key of ['user.name', 'user.email'] as const) if (!(await resolves(root, key, env))) missing.push(key);
  let set = missing;
  if (missing.length > 0) {
    try {
      const written = await new AppGit(root).setMissingConfig(missing.map((key) => [key, key === 'user.name' ? identity.name : identity.email] as const));
      set = missing.filter((key) => written.includes(key));
    } catch (err) {
      throw new AppGitIdentityError(`crew could not set a git identity in this app's repository (${err instanceof Error ? err.message : String(err)}), so the turn's commits would be refused; fix: ${GIT_IDENTITY_FIX}`);
    }
  }
  const after = await gitCommitIdents({ cwd: root, env });
  if (after !== null && !(usableGitIdent(after.author) && usableGitIdent(after.committer))) {
    const roles = [usableGitIdent(after.author) ? null : 'author', usableGitIdent(after.committer) ? null : 'committer'].filter((r) => r !== null);
    // (review r1, r2) What git takes OVER `user.*` (role variables and role config, set even if blank) cannot be fixed
    // by setting `user.*`: name it. Otherwise the value git uses is an unusable `user.*` (crew never overwrites a set
    // key): the repo's own setting wins over every other file, so that is the fix that works.
    const overriding = [
      ...ROLE_VARIABLES.filter((k) => env[k] !== undefined),
      ...(await Promise.all(ROLE_KEYS.map(async (k) => ((await configValue(root, k, env)) !== null ? k : null)))).filter((k) => k !== null),
    ];
    const fix = overriding.length > 0
      ? `correct or remove ${overriding.join(', ')}, which git uses over user.name and user.email (restart the daemon after changing its environment)`
      : `set a usable name and email in this app's repository, which git uses over every other setting: git -C ${JSON.stringify(root)} config user.name "Your Name" && git -C ${JSON.stringify(root)} config user.email you@example.com`;
    throw new AppGitIdentityError(`no usable git ${roles.join(' or ')} identity resolves for this app's repository, so the turn's commits would be refused; fix: ${fix}`);
  }
  return { set, identity };
}
