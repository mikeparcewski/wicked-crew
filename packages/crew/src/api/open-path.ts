// POST /open (crew#273): open a file/folder with the OS default application, daemon-side.
//
// The studio is a browser SPA and cannot spawn a process, so the open MUST happen here — which is
// exactly why the path is validated against known roots first (the run's workdir / extra write
// roots, registered repo roots) and the opener is spawned with the path as a single argv element,
// never through a shell string. There is no injection surface: `open`/`xdg-open`/`cmd /c start`
// receive the path verbatim as one argument.

import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { childEnvWithBootEstateDb } from '../core/governance-store.js';

/** `p`'s real path; a missing leaf resolves through its deepest EXISTING ancestor; any other error is `null`. */
function realThroughMissing(p: string): string | null {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    const parent = dirname(abs);
    if (parent === abs) return abs;
    const rp = realThroughMissing(parent);
    return rp === null ? null : join(rp, basename(abs));
  }
}

/**
 * Is `target` inside `root` (or `root` itself), after normalization? Traversal-safe: the check is
 * on the RESOLVED relative path's first segment, so `/root/../evil` never passes, and a sibling
 * whose name merely starts with dots (`/a/..hidden`) is not wrongly excluded.
 */
export function isInsideRoot(root: string, target: string): boolean {
  // Symlink-safe (Copilot, PR#279): containment is judged on REAL paths, or a
  // `<root>/symlink-to-outside` opens a file the validation never looked at. A missing
  // leaf resolves through its deepest EXISTING ancestor (never a bare lexical fallback:
  // on macOS the tmpdir itself sits under the /var → /private/var symlink, and a lexical
  // fallback on one side of the comparison would break containment for real children).
  // Only ENOENT falls to the ancestor walk; any OTHER filesystem error (EACCES, ELOOP, …)
  // fails CLOSED — an unresolvable-but-existing path must not be judged lexically (Copilot).
  const real = realThroughMissing;
  const realRoot = real(root);
  const realTarget = real(target);
  if (realRoot === null || realTarget === null) return false;
  const rel = relative(realRoot, realTarget);
  if (rel === '') return true; // the root itself
  if (isAbsolute(rel)) return false; // different drive/tree entirely (win32)
  return rel.split(sep)[0] !== '..';
}

/**
 * `target`'s path below `root` AS SPELLED (`''` for the root itself; `null` when no ancestor of `target` is `root`),
 * for naming a file in a git tree (crew#2006). Only the ancestors are resolved: the shallowest ancestor of `target`
 * whose real path is `root`'s real path is the root, so an alias spelling of the root (macOS `/var` → `/private/var`)
 * maps to the same relative path. Nothing below the root is resolved: a symlink in the checkout names itself, never
 * its target. Containment is still {@link isInsideRoot}'s job; this only names the path.
 */
export function relativeUnder(root: string, target: string): string | null {
  const realOf = realThroughMissing;
  const realRoot = realOf(root);
  if (realRoot === null) return null;
  const abs = resolve(target);
  const chain: string[] = [];
  for (let p = abs; ; p = dirname(p)) {
    chain.unshift(p);
    if (dirname(p) === p) break;
  }
  for (const ancestor of chain) {
    if (realOf(ancestor) === realRoot) return relative(ancestor, abs);
  }
  return null;
}

/** `target` under `root` by the path text alone (both resolved, nothing read from disk). */
function lexicallyInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

/**
 * {@link isInsideRoot} for a DENY check (crew#1324): may `target` be inside `root`? Judged by directory IDENTITY
 * (device and inode), not by spelling: `target`'s deepest existing ancestor, links resolved, is walked up to the
 * filesystem root, and any directory on the way that IS `root` answers `true`. So another spelling of a name on a
 * case-insensitive or casefolded filesystem (macOS, Windows, ext4 `+F`), a link, or a bind mount cannot read as
 * outside, and two distinct directories whose names differ only in case are never confused. When `root` does not
 * exist nothing on disk is inside it, and when it cannot be read its membership is judged by the path text; a
 * `target` that cannot be read fails closed (`true`).
 */
export function mayBeInsideRoot(root: string, target: string): boolean {
  const idOf = (p: string): string => {
    const s = statSync(p, { bigint: true });
    return `${s.dev}:${s.ino}`;
  };
  let rootId: string;
  try {
    rootId = idOf(root);
  } catch {
    return lexicallyInside(root, target);
  }
  /** The deepest existing ancestor of `p` (or `p`), links resolved; `null` when it cannot be read. */
  const existing = (p: string): string | null => {
    const abs = resolve(p);
    try {
      return realpathSync(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = dirname(abs);
      return parent === abs ? null : existing(parent);
    }
  };
  let cur = existing(target);
  if (cur === null) return true;
  for (;;) {
    try {
      if (idOf(cur) === rootId) return true;
    } catch {
      return true;
    }
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/** The session fields the root set is derived from — structural on purpose, so this stays a leaf
 *  module (routes.ts hands it the wire-shape `SessionView.session`; tests hand it a literal). */
export interface RootSourceSession {
  workdir?: string | null;
  extra_write_roots?: string[] | null;
}

/**
 * The ONE root set a caller-supplied path is contained against (DES-FEEDBACK-002 CREW-1):
 * the run's workdir + its `extra_write_roots` (when a run is in play) + every registered repo
 * root. Extracted from the `POST /open` handler so `/open`, `GET /runs/:id/files`, and
 * `GET /runs/:id/diff` cannot drift — three copies of a containment root set is how one of
 * them quietly widens.
 */
export function allowedRootsFor(
  session: RootSourceSession | undefined,
  repos: ReadonlyArray<{ root_path: string }>,
): string[] {
  const roots: string[] = [];
  if (session !== undefined) {
    const workdir = session.workdir;
    if (typeof workdir === 'string' && workdir.length > 0) roots.push(workdir);
    for (const r of session.extra_write_roots ?? []) {
      if (typeof r === 'string' && r.length > 0) roots.push(r);
    }
  }
  for (const repo of repos) roots.push(repo.root_path);
  return roots;
}

/** The platform's opener invocation. Exported for tests; args are always a real argv array. */
export function platformOpenCommand(target: string): { cmd: string; args: string[] } {
  switch (process.platform) {
    case 'darwin':
      return { cmd: 'open', args: [target] };
    case 'win32':
      // `start` is a cmd builtin; the empty string is start's window-title slot so the path is
      // never mistaken for a title. Still an argv array — no shell string is ever composed.
      return { cmd: 'cmd', args: ['/c', 'start', '', target] };
    default:
      return { cmd: 'xdg-open', args: [target] };
  }
}

/**
 * Spawn the platform opener, detached, and resolve on SPAWN success (the OS accepted the process —
 * what the opener then does with the path is the desktop environment's business). Rejects when the
 * opener binary itself cannot be spawned, which the route reports as 502.
 */
export function openWithSystemDefault(target: string): Promise<void> {
  const { cmd, args } = platformOpenCommand(target);
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', env: childEnvWithBootEstateDb() });
    child.once('error', rejectPromise);
    child.once('spawn', () => {
      child.unref();
      resolvePromise();
    });
  });
}
