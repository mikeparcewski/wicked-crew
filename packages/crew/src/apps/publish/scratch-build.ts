/**
 * (crew#2292 follow-up, flow d integration 7) What a throwaway recording daemon's Apps publish image build may use. A scratch
 * daemon's environment is scrubbed on purpose, so its `docker build` cannot reach the container engine (no `DOCKER_HOST`) nor
 * find the buildx plugin (its HOME is the throwaway home): "Publish - failed". The operator may opt in, on the daemon that
 * launches recordings, with `WICKED_SCRATCH_DOCKER_HOST` (a local unix socket) AND `WICKED_SCRATCH_DOCKER_CONFIG` (a docker
 * config directory holding only `cli-plugins`, no credentials). `registerScratchMode` reads both ONCE at boot, deletes them
 * from the process environment and holds them here; only the publish build reads them. An ordinary daemon holds nothing.
 */
import { lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export interface ScratchBuildEnv { DOCKER_HOST: string; DOCKER_CONFIG: string; scratchId: string }
let held: ScratchBuildEnv | null = null;
export function holdScratchBuildEnv(v: ScratchBuildEnv | null): void { held = v; }
export function scratchBuildEnv(): ScratchBuildEnv | null { return held === null ? null : { ...held }; }

/** The build's own limits in a recording: no network (the product Dockerfile has no network step), five minutes. */
export const SCRATCH_BUILD_DEADLINE_MS = 5 * 60 * 1000;
/** The label every image a recording builds carries, so the launching daemon can remove them afterwards. */
export const SCRATCH_IMAGE_LABEL = 'org.wicked.scratch';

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
