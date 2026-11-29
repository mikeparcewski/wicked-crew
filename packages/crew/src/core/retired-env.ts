// Retired environment variables (crew#2013, DES-2013 §7): each was a second path for one concern,
// or a hatch that contradicted a guard, and none is read any more. A host that still sets one is
// told at boot, by name, with what replaced it. This is a notice, not a fallback: no store, root or
// binary is resolved from the value. The one use is the boot copy below, which carries a store file or the
// project graphs the value named into the state home once. The engine runs in this process, so its retired names are here too.

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { defaultInteractiveRoot } from '../interactive/bridge-root.js';
import { crewStateHome } from '../projects/state-home.js';

interface Retired {
  name: string;
  /** What to do instead, in the operator's words; `home` is this daemon's state home. */
  instead: (value: string, home: string) => string;
}

/**
 * A store file that followed a variable and now lives only under the state home. At boot, before any
 * store loads, the file the variable named is COPIED to the state home, once (R-B: asking a person to
 * move it while the daemon runs could lose it to the next store write). Until now the variable's file
 * was the one the daemon read and wrote, so it wins: a different file already under the state home is
 * set aside (`.replaced-<time>`), never overwritten in place (R-B round 2). A marker
 * (`.copied-from`) records the copy, so a later boot with the variable still set never copies the
 * old file over newer state. The old file is left as it was and is never read again.
 *
 * Both sidecars are top-level FILES named `daemon-retired-env.<file>.*` (R-B deltas): the state-home
 * preflight refuses every launch over an unregistered top-level entry, and `learn-schedules.json` is
 * registered by exact name, so a sidecar beside it would block launches. The `daemon-` prefix is
 * registered with kind `file` (tests/fixtures/state-home-subtrees.json, the engine's registry), and the
 * engine's worker fence checks the kind, so these must be files, never a directory.
 */
export const RETIRED_ENV_PREFIX = 'daemon-retired-env.';

const moved = (name: string, what: string, file: string): Retired => ({
  name,
  instead: (v, home) => {
    const dest = join(home, file);
    const marker = join(home, `${RETIRED_ENV_PREFIX}${file}.copied-from`);
    if (existsSync(marker)) return `${v} was copied to ${dest} at an earlier boot, and ${dest} is the ${what} file; ${v} is not read`;
    if (!existsSync(v)) return `the ${what} file is ${dest}; ${v} does not exist, so there was nothing to copy`;
    mkdirSync(home, { recursive: true });
    let kept = '';
    if (existsSync(dest) && !readFileSync(dest).equals(readFileSync(v))) {
      const aside = join(home, `${RETIRED_ENV_PREFIX}${file}.replaced-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      renameSync(dest, aside);
      kept = `; the ${what} file that was already there is kept as ${aside}`;
    }
    copyFileSync(v, dest);
    writeFileSync(marker, `${v}\n`);
    return `copied ${v} to ${dest}, the ${what} file from now on${kept}; ${v} is left as it was and is no longer read`;
  },
});

/**
 * The project graphs' root (crew#2017): the graphs live under `<state home>/project-graphs` and follow `--db`. At
 * boot, before the reader sweep or any refresh, the directory the variable named is COPIED there once, when nothing
 * is there yet, so project chats stay grounded without a rebuild. A directory already there is kept: the graphs are
 * a rebuildable index (Build on a project's code graph page), never state a person wrote, so nothing is set aside.
 */
const graphRoot: Retired = {
  name: 'WICKED_CREW_PROJECT_GRAPH_ROOT',
  instead: (v, home) => {
    const dest = join(home, 'project-graphs');
    if (existsSync(dest)) {
      return `the project graphs live in ${dest}, which already exists and is used; ${v} is not read (a project whose graph is missing there rebuilds it with Build on its code graph page)`;
    }
    if (!existsSync(v)) return `the project graphs live in ${dest}; ${v} does not exist, so there was nothing to copy`;
    const from = resolve(v);
    if (resolve(dest).startsWith(from + sep)) {
      return `the project graphs live in ${dest}, inside ${v}, so nothing was copied; Build on each project's code graph page rebuilds them`;
    }
    mkdirSync(home, { recursive: true });
    cpSync(from, dest, { recursive: true, errorOnExist: true, force: false });
    return `copied the project graphs in ${v} to ${dest}, where they live from now on; ${v} is left as it was and is no longer read`;
  },
};

const RETIRED: Retired[] = [
  {
    name: 'WICKED_CODEX_WORKTREE_OK',
    instead: () =>
      'codex seats follow the worktree bench on every host-floor run bound to a repository; run seats on the ' +
      'container floor (WICKED_SEAT_FLOOR=container, the default) to keep codex there',
  },
  {
    name: 'WICKED_ESTATE_EXE',
    instead: (v) => `set WICKED_ESTATE_BIN instead (the one name crew and the engine both read), e.g. WICKED_ESTATE_BIN=${v}`,
  },
  {
    name: 'WICKED_INTERACTIVE_ROOT',
    instead: (v, home) =>
      `Unfiled documents are read from ${defaultInteractiveRoot(home)} now, so stop the daemon and move the documents in ${v} there; ` +
      `a project keeps a root of its own by binding its interactiveRoot (project settings)`,
  },
  moved('WICKED_CREW_INSIGHTS', 'insights', 'daemon-insights.json'),
  moved('WICKED_CREW_SCHEDULES', 'schedules', 'daemon-schedules.json'),
  moved('WICKED_CREW_LEARN_SCHEDULES', 'learn schedules', 'learn-schedules.json'),
  moved('WICKED_CREW_SKILL_USAGE', 'skill usage', 'daemon-skill-usage.json'),
  graphRoot,
];

/** The retired names, for tests and the boot scrub. */
export const RETIRED_ENV: readonly string[] = RETIRED.map((r) => r.name);

/**
 * One line per retired variable that `env` sets (non-blank), naming it and its replacement. Run once at
 * boot, before the stores load: a moved store file is copied to the state home here (see `moved`).
 */
export function retireEnv(env: Record<string, string | undefined> = process.env, home?: string): string[] {
  const out: string[] = [];
  for (const r of RETIRED) {
    const v = env[r.name];
    if (v === undefined || v.trim() === '') continue;
    out.push(`${r.name} is set but no longer read (crew#2013): ${r.instead(v.trim(), home ?? crewStateHome())}.`);
  }
  return out;
}

/**
 * Removes the engine's retired hatch from this process before the engine is built (round 1): an
 * engine release older than wicked-core#2050 still reads `WICKED_CODEX_WORKTREE_OK`, and the notice
 * says it is not read, so crew makes that true for whichever engine is installed.
 */
export function scrubRetiredEngineEnv(env: NodeJS.ProcessEnv = process.env): void {
  delete env['WICKED_CODEX_WORKTREE_OK'];
}
