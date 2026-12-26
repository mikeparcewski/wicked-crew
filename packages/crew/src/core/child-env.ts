/**
 * (crew#2160, core#2204) The keys of the local model backends reach no child process.
 *
 * Crew resolves a keyed backend's key from the OS keychain into this process's environment as
 * `WICKED_LOCAL_KEY_<NAME>_<digest>`, where the in-process engine reads it. Every child this daemon starts would
 * inherit it: a spawn with no `env` option inherits the whole environment, and about twenty sites copy
 * `{ ...process.env }`. One choke point closes them all, instead of an edit at each site that the next new spawn
 * forgets: {@link installChildEnvScrub} wraps `node:child_process` so that whatever environment a child is started with
 * (the default one, `process.env` itself, or a copy of it) loses every `WICKED_LOCAL_KEY_` variable.
 *
 * It is installed when a key first enters the environment (`LocalModelsStore`), never at import, so a daemon with no
 * keyed local backend is unchanged. `childEnvWithBootEstateDb` strips too (a second line at the sites that already
 * built a child environment by hand).
 */

import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

export const LOCAL_KEY_ENV_PREFIX = 'WICKED_LOCAL_KEY_';

/** `env` without any local-backend key variable. A new object; the input is never changed. */
export function withoutLocalKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!k.startsWith(LOCAL_KEY_ENV_PREFIX)) out[k] = v;
  return out;
}

const hasKey = (env: NodeJS.ProcessEnv): boolean => Object.keys(env).some((k) => k.startsWith(LOCAL_KEY_ENV_PREFIX));

/** The options a child is started with, its environment scrubbed (the default environment is this process's). */
function scrubbed(opts: unknown): Record<string, unknown> {
  const o = (typeof opts === 'object' && opts !== null ? { ...(opts as Record<string, unknown>) } : {}) as Record<string, unknown>;
  const env = (o['env'] as NodeJS.ProcessEnv | undefined) ?? process.env;
  if (hasKey(env)) o['env'] = withoutLocalKeys(env);
  else if (o['env'] === undefined && hasKey(process.env)) o['env'] = withoutLocalKeys(process.env);
  return o;
}

/** Where the options argument sits for each function: `(file, args?, options?, cb?)`, `(command, options?, cb?)`. */
function wrap(name: string, withArgs: boolean): void {
  const original = (childProcess as unknown as Record<string, unknown>)[name] as ((...a: unknown[]) => unknown) & { [k: symbol]: unknown };
  if (typeof original !== 'function') return;
  const patched = function (this: unknown, ...args: unknown[]): unknown {
    // Locate the options object: the first plain object after the file (and args array).
    let at = 1;
    if (withArgs && Array.isArray(args[1])) at = 2;
    if (typeof args[at] === 'function' || args[at] === undefined) {
      // No options given: insert scrubbed defaults before the callback (or at the end).
      const next = scrubbed(undefined);
      if (next['env'] !== undefined) args.splice(at, 0, next);
    } else args[at] = scrubbed(args[at]);
    return original.apply(this, args);
  };
  const descriptors = Object.getOwnPropertyDescriptors(original) as Record<string | symbol, PropertyDescriptor>;
  delete descriptors[promisify.custom as unknown as symbol]; // redefined below, wrapped
  Object.defineProperties(patched, descriptors);
  const custom = original[promisify.custom as unknown as symbol] as ((...a: unknown[]) => unknown) | undefined;
  if (typeof custom === 'function') {
    Object.defineProperty(patched, promisify.custom, {
      configurable: true,
      value: function (this: unknown, ...args: unknown[]): unknown {
        let at = 1;
        if (withArgs && Array.isArray(args[1])) at = 2;
        if (args[at] === undefined) {
          const next = scrubbed(undefined);
          if (next['env'] !== undefined) args.splice(at, 0, next);
        } else args[at] = scrubbed(args[at]);
        return custom.apply(this, args);
      },
    });
  }
  (childProcess as unknown as Record<string, unknown>)[name] = patched;
}

let installed = false;

/** Idempotent. After it, no child started through `node:child_process` inherits a `WICKED_LOCAL_KEY_` variable. */
export function installChildEnvScrub(): void {
  if (installed) return;
  installed = true;
  wrap('spawn', true);
  wrap('spawnSync', true);
  wrap('execFile', true);
  wrap('execFileSync', true);
  wrap('fork', true);
  wrap('exec', false);
  wrap('execSync', false);
  syncBuiltinESMExports();
}
