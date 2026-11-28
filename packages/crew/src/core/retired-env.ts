// Retired environment variables (crew#2013, DES-2013 §7): each was a second path for one concern,
// or a hatch that contradicted a guard, and none is read any more. A host that still sets one is
// told once at boot, by name, with what replaced it. This is a notice, not a fallback: the value is
// never used. The engine runs in this process, so its retired names are listed here too.

import { join } from 'node:path';
import { defaultInteractiveRoot } from '../interactive/bridge-root.js';
import { crewStateHome } from '../projects/state-home.js';

interface Retired {
  name: string;
  /** What to do instead, in the operator's words; `home` is this daemon's state home. */
  instead: (value: string, home: string) => string;
}

/** A store file that followed a variable and now lives only under the state home (round 1: say what
 *  starts empty until the file is moved, and where to move it). */
const moved = (name: string, what: string, file: string, empty: string): Retired => ({
  name,
  instead: (v, home) => `the ${what} file is ${join(home, file)} now; move ${v} there before the next start (until then ${empty})`,
});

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
      `Unfiled documents are read from ${defaultInteractiveRoot(home)} now, so move the documents in ${v} there; ` +
      `a project keeps a root of its own by binding its interactiveRoot (project settings)`,
  },
  moved('WICKED_CREW_INSIGHTS', 'insights', 'daemon-insights.json', 'the insights start empty'),
  moved('WICKED_CREW_SCHEDULES', 'schedules', 'daemon-schedules.json',
    'your schedules are not loaded, and the two default schedules are created again, enabled'),
  moved('WICKED_CREW_LEARN_SCHEDULES', 'learn schedules', 'learn-schedules.json', 'no learn schedule is loaded'),
  moved('WICKED_CREW_SKILL_USAGE', 'skill usage', 'daemon-skill-usage.json', 'skill usage counts start from zero'),
];

/** The retired names, for tests and the boot scrub. */
export const RETIRED_ENV: readonly string[] = RETIRED.map((r) => r.name);

/** One line per retired variable that `env` sets (non-blank), naming it and its replacement. */
export function retiredEnvNotices(env: Record<string, string | undefined> = process.env, home?: string): string[] {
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
