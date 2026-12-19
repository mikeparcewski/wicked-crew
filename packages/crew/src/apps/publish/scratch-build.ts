/**
 * (crew#2292 follow-up, flow d integration 7) What a throwaway recording daemon's Apps publish image build may use. A scratch
 * daemon's environment is scrubbed on purpose, so its `docker build` cannot reach the container engine (no `DOCKER_HOST`) nor
 * find the buildx plugin (its HOME is the throwaway home): "Publish - failed". The operator may opt in, on the daemon that
 * launches recordings, with `WICKED_SCRATCH_DOCKER_HOST` (a local unix socket) AND `WICKED_SCRATCH_DOCKER_CONFIG` (a docker
 * config directory holding only `cli-plugins`, no credentials). `registerScratchMode` reads both ONCE at boot, deletes them
 * from the process environment and holds them here; only the publish build reads them. An ordinary daemon holds nothing.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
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
 * A docker config directory that is safe to hand a recording's build: a real directory holding `cli-plugins` and at most a
 * `config.json` that names no `auths`, `credsStore`, `credHelpers`, `proxies` or `currentContext`; nothing else in it.
 */
export function validDockerConfigDir(dir: unknown): dir is string {
  if (typeof dir !== 'string' || dir.length > 512 || !isAbsolute(dir) || dir.split('/').includes('..')) return false;
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    for (const name of readdirSync(dir)) {
      if (name === 'cli-plugins') continue;
      if (name === 'config.json') {
        const cfg = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>;
        if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
        for (const k of ['auths', 'credsStore', 'credHelpers', 'proxies', 'currentContext', 'plugins', 'aliases']) if (k in cfg) return false;
        continue;
      }
      return false;
    }
    return existsSync(join(dir, 'cli-plugins'));
  } catch { return false; }
}
