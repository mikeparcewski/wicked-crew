// crew#2013: a host that still sets a retired variable is told once at boot, by name, with what
// replaced it. The variable is not read (no fallback); the notice is how the operator finds out.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultInteractiveRoot } from '../src/interactive/bridge-root.js';
import { RETIRED_ENV, retiredEnvNotices, scrubRetiredEngineEnv } from '../src/core/retired-env.js';

const HOME = join('/', 'srv', 'crew-state');

/** Each retired variable, a value, and what its notice must say (round 1: every entry, by name). */
const CASES: Array<[string, string, RegExp[]]> = [
  ['WICKED_CODEX_WORKTREE_OK', '1', [/WICKED_SEAT_FLOOR=container/]],
  ['WICKED_ESTATE_EXE', '/opt/estate/wicked-estate', [/WICKED_ESTATE_BIN=\/opt\/estate\/wicked-estate/]],
  ['WICKED_INTERACTIVE_ROOT', '/srv/docs', [/move the documents in \/srv\/docs there/, /interactiveRoot/]],
  ['WICKED_CREW_INSIGHTS', '/x/insights.json', [/move \/x\/insights\.json there/, /daemon-insights\.json/]],
  ['WICKED_CREW_SCHEDULES', '/x/schedules.json', [/daemon-schedules\.json/, /default schedules are created again, enabled/]],
  ['WICKED_CREW_LEARN_SCHEDULES', '/x/learn.json', [/learn-schedules\.json/, /move \/x\/learn\.json there/]],
  ['WICKED_CREW_SKILL_USAGE', '/x/usage.json', [/daemon-skill-usage\.json/, /move \/x\/usage\.json there/]],
];

describe('retiredEnvNotices (crew#2013)', () => {
  it('covers every retired variable', () => {
    expect([...RETIRED_ENV].sort()).toEqual(CASES.map(([n]) => n).sort());
  });

  it.each(CASES)('%s: one notice, naming it and what replaced it', (name, value, says) => {
    const notes = retiredEnvNotices({ [name]: value, WICKED_ESTATE_BIN: '/opt/estate/wicked-estate' }, HOME);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(name);
    for (const re of says) expect(notes[0]).toMatch(re);
  });

  it('a moved store file names its new place under the state home', () => {
    const [note] = retiredEnvNotices({ WICKED_CREW_SCHEDULES: '/x/s.json' }, HOME);
    expect(note).toContain(join(HOME, 'daemon-schedules.json'));
    const [docs] = retiredEnvNotices({ WICKED_INTERACTIVE_ROOT: '/srv/docs' }, HOME);
    expect(docs).toContain(defaultInteractiveRoot(HOME));
  });

  it('says nothing when none is set, or one is set but blank', () => {
    expect(retiredEnvNotices({}, HOME)).toEqual([]);
    for (const name of RETIRED_ENV) {
      expect(retiredEnvNotices({ [name]: '' }, HOME)).toEqual([]);
      expect(retiredEnvNotices({ [name]: '   ' }, HOME)).toEqual([]);
    }
  });

  it('the engine hatch is removed before the engine is built, so an older engine cannot read it either', () => {
    const env: NodeJS.ProcessEnv = { WICKED_CODEX_WORKTREE_OK: '1', WICKED_SEAT_FLOOR: 'host' };
    scrubRetiredEngineEnv(env);
    expect(env).toEqual({ WICKED_SEAT_FLOOR: 'host' });
  });
});
