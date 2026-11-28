// crew#2013: a host that still sets a retired variable is told once at boot, by name, with what
// replaced it. The variable is not read (no fallback); the notice is how the operator finds out. A store
// file a variable named is copied to the state home once, before any store loads (R-B on crew#2015).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultInteractiveRoot } from '../src/interactive/bridge-root.js';
import { RETIRED_ENV, retireEnv, scrubRetiredEngineEnv } from '../src/core/retired-env.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeScratch } from './setup/scratch.js';

let scratch: string;
let HOME: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'retired-env-'));
  HOME = join(scratch, 'state');
});
afterEach(() => removeScratch(scratch));

/** Each retired variable, a value (relative to scratch for the stores), and what its notice must say. */
const CASES: Array<[string, string, RegExp[]]> = [
  ['WICKED_CODEX_WORKTREE_OK', '1', [/WICKED_SEAT_FLOOR=container/]],
  ['WICKED_ESTATE_EXE', '/opt/estate/wicked-estate', [/WICKED_ESTATE_BIN=\/opt\/estate\/wicked-estate/]],
  ['WICKED_INTERACTIVE_ROOT', '/srv/docs', [/stop the daemon and move the documents in \/srv\/docs there/, /interactiveRoot/]],
  ['WICKED_CREW_INSIGHTS', 'missing.json', [/daemon-insights\.json/, /does not exist, so there was nothing to copy/]],
  ['WICKED_CREW_SCHEDULES', 'missing.json', [/daemon-schedules\.json/, /does not exist/]],
  ['WICKED_CREW_LEARN_SCHEDULES', 'missing.json', [/learn-schedules\.json/, /does not exist/]],
  ['WICKED_CREW_SKILL_USAGE', 'missing.json', [/daemon-skill-usage\.json/, /does not exist/]],
];
const valueOf = (name: string, v: string): string => (name.startsWith('WICKED_CREW_') ? join(scratch, v) : v);

describe('retireEnv (crew#2013)', () => {
  it('covers every retired variable', () => {
    expect([...RETIRED_ENV].sort()).toEqual(CASES.map(([n]) => n).sort());
  });

  it.each(CASES)('%s: one notice, naming it and what replaced it', (name, value, says) => {
    const notes = retireEnv({ [name]: valueOf(name, value), WICKED_ESTATE_BIN: '/opt/estate/wicked-estate' }, HOME);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(name);
    for (const re of says) expect(notes[0]).toMatch(re);
  });

  it('a store file the variable named is copied to the state home before the store loads, and nothing is lost', () => {
    // The operator's schedules, one of them disabled: what a reset to the defaults would lose.
    const old = join(scratch, 'old', 'schedules.json');
    const first = new ScheduleStore(old);
    first.seedDefault(new Date('2026-11-01T00:00:00Z'));
    first.update(first.list()[0]!.id, { enabled: false }, new Date('2026-11-01T00:00:00Z'));
    const before = readFileSync(old, 'utf8');

    const [note] = retireEnv({ WICKED_CREW_SCHEDULES: old }, HOME);
    const dest = join(HOME, 'daemon-schedules.json');
    expect(note).toContain(`copied ${old} to ${dest}`);
    expect(readFileSync(dest, 'utf8')).toBe(before);
    expect(readFileSync(old, 'utf8')).toBe(before); // left as it was

    // The daemon's store now loads the copy: the disabled schedule stays disabled, no defaults re-seeded.
    const store = new ScheduleStore(dest);
    store.seedDefault(new Date('2026-11-02T00:00:00Z'));
    expect(store.list().filter((s) => !s.enabled)).toHaveLength(1);
    expect(store.list()).toHaveLength(first.list().length);
  });

  it('a store file already under the state home is kept: nothing is copied over it', () => {
    const old = join(scratch, 'old.json');
    writeFileSync(old, '{"old":true}');
    mkdirSync(HOME, { recursive: true });
    const dest = join(HOME, 'daemon-insights.json');
    writeFileSync(dest, '{"current":true}');
    const [note] = retireEnv({ WICKED_CREW_INSIGHTS: old }, HOME);
    expect(note).toContain(`${dest}, which already exists and is used; ${old} is not read`);
    expect(readFileSync(dest, 'utf8')).toBe('{"current":true}');
  });

  it('the interactive notice names the default docs root', () => {
    const [docs] = retireEnv({ WICKED_INTERACTIVE_ROOT: '/srv/docs' }, HOME);
    expect(docs).toContain(defaultInteractiveRoot(HOME));
  });

  it('says nothing, and copies nothing, when none is set, or one is set but blank', () => {
    expect(retireEnv({}, HOME)).toEqual([]);
    for (const name of RETIRED_ENV) {
      expect(retireEnv({ [name]: '' }, HOME)).toEqual([]);
      expect(retireEnv({ [name]: '   ' }, HOME)).toEqual([]);
    }
    expect(existsSync(HOME)).toBe(false);
  });

  it('the engine hatch is removed before the engine is built, so an older engine cannot read it either', () => {
    const env: NodeJS.ProcessEnv = { WICKED_CODEX_WORKTREE_OK: '1', WICKED_SEAT_FLOOR: 'host' };
    scrubRetiredEngineEnv(env);
    expect(env).toEqual({ WICKED_SEAT_FLOOR: 'host' });
  });
});
