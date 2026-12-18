// The repositories a scratch recording works on (DESIGN-WRITEPATH.md D2): COPIES crew makes inside the scratch directory, never
// the person's own working repository (a run there would branch, commit and notes into it, and delivery would push from it).

import { spawn } from 'node:child_process';
import { gitChildEnv } from '../core/exec.js';
import { lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

/** What a person may name as a repository to copy: an absolute path of a git working tree, deeper than a home or system directory. */
export function repoSourceProblem(path: string, home: string = homedir()): string | null {
  if (!path.startsWith('/')) return 'a repository to copy is an absolute path';
  let real: string;
  try { real = realpathSync(path); } catch { return `${basename(path)} does not exist`; }
  if (!statSync(real).isDirectory()) return `${basename(path)} is not a directory`;
  const homeReal = (() => { try { return realpathSync(home); } catch { return home; } })();
  if (real === '/' || real === homeReal || dirname(real) === homeReal || real.split(sep).filter(Boolean).length < 3) return `${basename(path)} is too broad to copy (name the repository itself)`;
  if (['/etc', '/usr', '/bin', '/sbin', '/System', '/Library', '/private/etc', '/var/root'].some((r) => real === r || real.startsWith(r + sep))) return `${basename(path)} is a system directory`;
  try { statSync(join(real, '.git')); } catch { return `${basename(path)} is not a git repository`; }
  return null;
}

/** Every symlink under `dir` (not following them) that resolves outside `dir`, as paths relative to it. */
export function escapingLinks(dir: string): string[] {
  const root = realpathSync(dir);
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      if (name === '.git') continue;
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        let target: string;
        try { target = realpathSync(p); } catch { target = resolve(d, readlinkSync(p)); }
        if (target !== root && !target.startsWith(root + sep)) out.push(p.slice(root.length + 1));
      } else if (st.isDirectory()) walk(p);
    }
  };
  walk(root);
  return out;
}

/** Each git step is stopped after this long, and a copy may hold at most this much: the real daemon's launch handler waits on it. */
export const COPY_STEP_MS = 60_000;
export const COPY_MAX_BYTES = 512 * 1024 * 1024;

function dirBytes(dir: string, budget: number): number {
  let total = 0;
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      if (total > budget) return;
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p); else total += st.size;
    }
  };
  walk(dir);
  return total;
}

/**
 * Copy each named repository into `<scratchDir>/repos/<n>` (`git clone --no-hardlinks --no-local`: a copy that shares no object
 * with the original), remove every remote, and refuse a copy holding a symlink that leaves it or larger than COPY_MAX_BYTES. git runs
 * ASYNCHRONOUSLY (the daemon keeps serving while it clones), under a time limit per step, with no system or user configuration and
 * no credential helper. Returns the copies' paths; rejects with the reason (the copies made so far are removed).
 */
export async function prepareScratchRepos(scratchDir: string, sources: readonly string[], home: string = homedir()): Promise<string[]> {
  const made: string[] = [];
  const env = gitChildEnv({ PATH: process.env['PATH'] ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' });
  const git = (args: string[], cwd?: string): Promise<string> => new Promise((res, rej) => {
    const child = spawn('git', args, { env: gitChildEnv(env), cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString().slice(0, 400); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); rej(new Error(`git ${args[0]} took longer than ${COPY_STEP_MS / 1000} s: the repository is too large to copy`)); }, COPY_STEP_MS);
    child.once('error', (e) => { clearTimeout(timer); rej(e); });
    child.once('close', (code) => { clearTimeout(timer); if (code === 0) res(out); else rej(new Error(`git ${args[0]} failed: ${err.split('\n')[0]?.slice(0, 160)}`)); });
  });
  try {
    for (const [i, src] of sources.entries()) {
      const problem = repoSourceProblem(src, home);
      if (problem !== null) throw new Error(problem);
      const dest = join(scratchDir, 'repos', String(i + 1));
      mkdirSync(dirname(dest), { recursive: true });
      await git(['clone', '--quiet', '--no-hardlinks', '--no-local', '--recurse-submodules=no', realpathSync(src), dest]);
      // The copy has no way back to the original or to anywhere else: no remote (a fresh clone's config carries nothing else of the source).
      for (const r of (await git(['remote'], dest)).split('\n').filter(Boolean)) await git(['remote', 'remove', r], dest);
      const links = escapingLinks(dest);
      if (links.length > 0) throw new Error(`${basename(src)} holds a link that leaves the repository (${links[0]}): not copied`);
      if (dirBytes(dest, COPY_MAX_BYTES) > COPY_MAX_BYTES) throw new Error(`${basename(src)} is larger than ${COPY_MAX_BYTES / 1024 / 1024} MB: not copied`);
      made.push(dest);
    }
  } catch (e) {
    rmSync(join(scratchDir, 'repos'), { recursive: true, force: true });
    throw e;
  }
  return made;
}

/**
 * Whether a `POST /repos` body registers only a copy crew made: `rootPath` resolves (symlinks followed) to a directory inside
 * the daemon's own repository directory, nothing else (no git URL: the daemon downloads nothing); `create` makes an empty repository
 * in the daemon's own apps root and takes neither.
 */
export function repoAllowed(body: unknown, repoDir: string): boolean {
  if (body === null || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  if (b['create'] === true) return b['gitUrl'] === undefined && b['rootPath'] === undefined;
  if (b['gitUrl'] !== undefined || typeof b['rootPath'] !== 'string' || !b['rootPath'].startsWith('/') || repoDir === '') return false;
  try {
    const real = realpathSync(b['rootPath']);
    const base = realpathSync(repoDir);
    return statSync(real).isDirectory() && real.startsWith(base + sep);
  } catch {
    return false;
  }
}
