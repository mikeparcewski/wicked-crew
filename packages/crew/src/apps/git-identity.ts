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
 * The app repo's `.git` is writable by agent seats (git.ts module doc), so the write goes through crew's hardened git
 * (`runGit`: no global or system config, no hooks) to an explicit file, and only after `.git` is checked to be a plain
 * directory with no `commondir` and `.git/config` a regular file: a symlinked config must never make crew write the
 * file it points at. No seat runs between the check and the write: a turn starts only when none is in flight.
 */

import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

import { execCapped } from '../core/exec.js';
import { gitCommitIdents, usableGitIdent } from '../setup/known.js';
import { runGit } from './git.js';

/** The identity crew sets in an app repo where none resolves (a documented default; `.invalid` never routes mail). */
export const APPS_GIT_IDENTITY = { name: 'wicked apps', email: 'apps@wicked.invalid' } as const;

/** The fix line a refused turn carries. */
export const GIT_IDENTITY_FIX =
  'git config --global user.name "Your Name" && git config --global user.email you@example.com (or set WICKED_CREW_APPS_GIT_NAME and WICKED_CREW_APPS_GIT_EMAIL for the daemon)';

export class AppGitIdentityError extends Error {}

const CTL = /[\u0000-\u001f\u007f-\u009f]/u;

function chosen(env: NodeJS.ProcessEnv, key: 'WICKED_CREW_APPS_GIT_NAME' | 'WICKED_CREW_APPS_GIT_EMAIL', fallback: string): string {
  const v = (env[key] ?? '').trim();
  return v === '' || CTL.test(v) ? fallback : v;
}

/** Whether git resolves `key` from `root` with `env` (every config file it reads there). A failure to ask is "no". */
async function resolves(root: string, key: 'user.name' | 'user.email', env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const { stdout } = await execCapped('git', ['config', '--get', key], { cwd: root, env: { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }, timeout: 10_000, windowsHide: true });
    return stdout.trim() !== '';
  } catch {
    return false;
  }
}

async function assertOwnConfigFile(root: string): Promise<string> {
  const gitDir = join(root, '.git');
  const dir = await lstat(gitDir);
  if (dir.isSymbolicLink() || !dir.isDirectory()) throw new AppGitIdentityError(`${gitDir} is not a plain directory`);
  try {
    await lstat(join(gitDir, 'commondir'));
    throw new AppGitIdentityError(`${gitDir} names another repository (commondir)`);
  } catch (err) {
    if (err instanceof AppGitIdentityError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const file = join(gitDir, 'config');
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) throw new AppGitIdentityError(`${file} is not a regular file`);
  } catch (err) {
    if (err instanceof AppGitIdentityError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return file;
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
  const set: Array<'user.name' | 'user.email'> = [];
  for (const key of ['user.name', 'user.email'] as const) {
    if (await resolves(root, key, env)) continue;
    const file = await assertOwnConfigFile(root);
    await runGit(join(root, '.git'), ['config', '--file', file, key, key === 'user.name' ? identity.name : identity.email]);
    set.push(key);
  }
  const after = await gitCommitIdents({ cwd: root, env });
  if (after !== null && !(usableGitIdent(after.author) && usableGitIdent(after.committer))) {
    const roles = [usableGitIdent(after.author) ? null : 'author', usableGitIdent(after.committer) ? null : 'committer'].filter((r) => r !== null);
    throw new AppGitIdentityError(`no usable git ${roles.join(' or ')} identity resolves for this app's repository, so the turn's commits would be refused; fix: ${GIT_IDENTITY_FIX}`);
  }
  return { set, identity };
}
