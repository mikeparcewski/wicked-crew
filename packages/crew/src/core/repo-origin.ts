/**
 * A checkout's `origin` address, read through `git remote get-url origin` (5 s). Shared by the repo list's shown
 * `git_url` (`api/repo-origins.ts`) and registration, which hands the engine the remote it names a team graph from
 * (core#2173). Kept in `core/` so the adapter reads it without importing an API module.
 */

import { realpath } from 'node:fs/promises';
import { execCapped } from './exec.js';

/** The checkout's `origin` address as git prints it, or null (no checkout, no origin, git failed). */
export async function originOf(rootPath: string): Promise<string | null> {
  try {
    const out = await execCapped('git', ['-C', rootPath, 'remote', 'get-url', 'origin'], { timeout: 5_000 });
    return out.stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * (core#2173) The remote a registration hands the engine for the checkout at `root` (already a real path): its
 * `origin`, but only when `root` IS the top of its work tree. git walks up from a subfolder to the enclosing
 * repository, so a folder inside another checkout (one package of a monorepo) would otherwise take that repository's
 * remote and share its team graph (review r1). null when it is not the top, or there is no origin.
 */
export async function checkoutRemote(root: string): Promise<string | null> {
  try {
    const top = (await execCapped('git', ['-C', root, 'rev-parse', '--show-toplevel'], { timeout: 5_000 })).stdout.trim();
    if (top === '' || (await realpath(top)) !== root) return null;
  } catch {
    return null;
  }
  return originOf(root);
}
