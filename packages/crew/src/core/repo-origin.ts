/**
 * A checkout's `origin` address, read through `git remote get-url origin` (5 s). Shared by the repo list's shown
 * `git_url` (`api/repo-origins.ts`) and registration, which hands the engine the remote it names a team graph from
 * (core#2173). Kept in `core/` so the adapter reads it without importing an API module.
 */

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
