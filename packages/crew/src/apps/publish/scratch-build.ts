/**
 * (crew#2292 follow-up, flow d integration 7) What a throwaway recording daemon's Apps publish image build may use. A scratch
 * daemon's environment is scrubbed on purpose, so its `docker build` cannot reach the container engine (no `DOCKER_HOST`) nor
 * find the buildx plugin (its HOME is the throwaway home): "Publish - failed". The operator may opt in, on the daemon that
 * launches recordings, with `WICKED_SCRATCH_DOCKER_HOST` (a local unix socket) AND `WICKED_SCRATCH_DOCKER_CONFIG` (a docker
 * config directory holding only `cli-plugins`, no credentials). `registerScratchMode` reads both ONCE at boot, deletes them
 * from the process environment and holds them here; only the publish build reads them. An ordinary daemon holds nothing.
 */
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export interface ScratchBuildEnv { DOCKER_HOST: string; DOCKER_CONFIG: string; scratchId: string; owner: string }
let held: ScratchBuildEnv | null = null;
export function holdScratchBuildEnv(v: ScratchBuildEnv | null): void { held = v; }
export function scratchBuildEnv(): ScratchBuildEnv | null { return held === null ? null : { ...held }; }

/** The build's own limits in a recording: no network (the product Dockerfile has no network step), five minutes. */
export const SCRATCH_BUILD_DEADLINE_MS = 5 * 60 * 1000;
/** The label every image a recording builds carries, so the launching daemon can remove them afterwards. */
export const SCRATCH_IMAGE_LABEL = 'org.wicked.scratch';
/** The label naming the launching daemon (a hash of its demo directory), so a sweep never removes another daemon's images on a shared engine. */
export const SCRATCH_OWNER_LABEL = 'org.wicked.scratch.owner';

/**
 * A docker config directory that is safe to hand a recording's build, as an ALLOW-list: a real, non-link directory holding
 * exactly one entry, `cli-plugins`, itself a real directory whose entries are plain files named `docker-<name>` (the plugin
 * binaries, copied, not linked). Nothing else: no `config.json` (so no registry credential, helper, proxy or context can be
 * named), no link, no other file or directory.
 */
export function validDockerConfigDir(dir: unknown): dir is string {
  if (typeof dir !== 'string' || dir.length > 512 || !isAbsolute(dir) || dir.split('/').includes('..')) return false;
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (readdirSync(dir).join('|') !== 'cli-plugins') return false;
    const plugins = join(dir, 'cli-plugins');
    const ps = lstatSync(plugins);
    if (!ps.isDirectory() || ps.isSymbolicLink()) return false;
    const names = readdirSync(plugins);
    if (names.length === 0) return false;
    for (const n of names) {
      if (!/^docker-[A-Za-z0-9_-]{1,40}$/.test(n)) return false;
      const f = lstatSync(join(plugins, n));
      if (!f.isFile() || f.isSymbolicLink() || f.nlink > 1) return false;
    }
    return true;
  } catch { return false; }
}

/** Why the opt-in (`WICKED_SCRATCH_DOCKER_HOST` + `WICKED_SCRATCH_DOCKER_CONFIG`) is not usable, or null when it is not asked for or is fine. */
export function dockerOptInProblem(host: unknown, config: unknown, socketOk: (v: unknown) => boolean): string | null {
  if (host === undefined && config === undefined) return null;
  if (!socketOk(host)) return 'WICKED_SCRATCH_DOCKER_HOST is not a clean local unix socket (unix:///absolute/path)';
  if (config === undefined) return 'WICKED_SCRATCH_DOCKER_CONFIG is not set (a docker config directory holding only cli-plugins)';
  if (!validDockerConfigDir(config)) return 'WICKED_SCRATCH_DOCKER_CONFIG must be a real directory holding exactly cli-plugins/docker-<name> plain files (no config.json, no link, nothing else)';
  return null;
}

/**
 * A fresh PRIVATE copy of a validated docker config directory: only its `cli-plugins` files. buildx writes its own state into
 * the config directory it is given, so each launch (and each cleanup) works in its own copy and the operator's directory stays
 * exactly `cli-plugins` (a source that gained a `buildx/` entry would otherwise fail the allow-list and silently disable builds).
 */
export function copyDockerConfig(source: string, into: string): string {
  if (!validDockerConfigDir(source)) throw new Error('the docker config directory is not a clean cli-plugins-only directory');
  mkdirSync(join(into, 'cli-plugins'), { recursive: true, mode: 0o700 });
  for (const n of readdirSync(join(source, 'cli-plugins'))) {
    const to = join(into, 'cli-plugins', n);
    copyFileSync(join(source, 'cli-plugins', n), to);
    chmodSync(to, 0o755);
  }
  return into;
}
