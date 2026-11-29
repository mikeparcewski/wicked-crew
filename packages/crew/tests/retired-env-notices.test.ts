// crew#2013: a host that still sets a retired variable is told once at boot, by name, with what
// replaced it. The variable is not read (no fallback); the notice is how the operator finds out. A store
// file a variable named is copied to the state home once, before any store loads (R-B on crew#2015); it
// wins over a different state-home file, which is kept beside it (R-B round 2).
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultInteractiveRoot } from '../src/interactive/bridge-root.js';
import { RETIRED_ENV, RETIRED_ENV_PREFIX, retireEnv, scrubRetiredEngineEnv } from '../src/core/retired-env.js';
import { surveyStateHome } from '../src/projects/state-home-preflight.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { type Manifest, readManifest, writeManifest } from '../src/projects/graph.js';
import { projectGraphDb, projectGraphRoot } from '../src/projects/graph-paths.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { removeScratch } from './setup/scratch.js';

let scratch: string;
let HOME: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'retired-env-'));
  HOME = join(scratch, 'state');
});
const armedStateHome = crewStateHome();
afterEach(() => {
  setCrewStateHome(armedStateHome);
  removeScratch(scratch);
});

/** Each retired variable, a value (relative to scratch for the stores), and what its notice must say. */
const CASES: Array<[string, string, RegExp[]]> = [
  ['WICKED_CODEX_WORKTREE_OK', '1', [/WICKED_SEAT_FLOOR=container/]],
  ['WICKED_ESTATE_EXE', '/opt/estate/wicked-estate', [/WICKED_ESTATE_BIN=\/opt\/estate\/wicked-estate/]],
  ['WICKED_INTERACTIVE_ROOT', '/srv/docs', [/stop the daemon and move the documents in \/srv\/docs there/, /interactiveRoot/]],
  ['WICKED_CREW_INSIGHTS', 'missing.json', [/daemon-insights\.json/, /does not exist, so there was nothing to copy/]],
  ['WICKED_CREW_SCHEDULES', 'missing.json', [/daemon-schedules\.json/, /does not exist/]],
  ['WICKED_CREW_LEARN_SCHEDULES', 'missing.json', [/learn-schedules\.json/, /does not exist/]],
  ['WICKED_CREW_SKILL_USAGE', 'missing.json', [/daemon-skill-usage\.json/, /does not exist/]],
  ['WICKED_CREW_PROJECT_GRAPH_ROOT', 'missing-graphs', [/project-graphs/, /does not exist, so there was nothing to copy/]],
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

  // R-B round 2: on main the variable's file was the one the daemon read and wrote, even when a file
  // already sat under the state home. A stale state-home file must not win over it.
  const disabledSchedules = (path: string): string => {
    const s = new ScheduleStore(path);
    s.seedDefault(new Date('2026-11-01T00:00:00Z'));
    s.update(s.list()[0]!.id, { enabled: false }, new Date('2026-11-01T00:00:00Z'));
    return readFileSync(path, 'utf8');
  };
  const asides = (): string[] =>
    readdirSync(HOME).filter((f) => f.startsWith(`${RETIRED_ENV_PREFIX}daemon-schedules.json.replaced-`));

  it('the file the variable named wins over a different one already under the state home, which is kept beside it', () => {
    const old = join(scratch, 'old', 'schedules.json');
    const live = disabledSchedules(old);
    const dest = join(HOME, 'daemon-schedules.json');
    const stale = new ScheduleStore(dest);
    stale.seedDefault(new Date('2026-10-01T00:00:00Z')); // every default enabled
    const staleText = readFileSync(dest, 'utf8');

    const [note] = retireEnv({ WICKED_CREW_SCHEDULES: old }, HOME);
    expect(readFileSync(dest, 'utf8')).toBe(live);
    expect(asides()).toHaveLength(1);
    const aside = join(HOME, asides()[0]!);
    expect(readFileSync(aside, 'utf8')).toBe(staleText); // nothing lost
    expect(note).toContain(`copied ${old} to ${dest}`);
    expect(note).toContain(`kept as ${aside}`);
    const store = new ScheduleStore(dest);
    store.seedDefault(new Date('2026-11-02T00:00:00Z'));
    expect(store.list().filter((s) => !s.enabled)).toHaveLength(1);
  });

  it('copies once: a later boot with the variable still set never copies the old file over newer state', () => {
    const old = join(scratch, 'old', 'schedules.json');
    disabledSchedules(old);
    retireEnv({ WICKED_CREW_SCHEDULES: old }, HOME);
    const dest = join(HOME, 'daemon-schedules.json');
    const store = new ScheduleStore(dest);
    for (const s of store.list()) store.update(s.id, { enabled: true }, new Date('2026-11-03T00:00:00Z'));
    const newer = readFileSync(dest, 'utf8');

    const [note] = retireEnv({ WICKED_CREW_SCHEDULES: old }, HOME);
    expect(readFileSync(dest, 'utf8')).toBe(newer);
    expect(note).toContain(`${old} was copied to ${dest} at an earlier boot`);
    expect(asides()).toHaveLength(0);
  });

  it('a state-home file that already matches is left in place, with nothing set aside', () => {
    const old = join(scratch, 'old', 'schedules.json');
    const live = disabledSchedules(old);
    mkdirSync(HOME, { recursive: true });
    writeFileSync(join(HOME, 'daemon-schedules.json'), live);
    retireEnv({ WICKED_CREW_SCHEDULES: old }, HOME);
    expect(readFileSync(join(HOME, 'daemon-schedules.json'), 'utf8')).toBe(live);
    expect(asides()).toHaveLength(0);
  });

  // R-B delta: the state-home preflight refuses every launch over an unregistered top-level entry, and
  // learn-schedules.json is registered by exact name, so its sidecars must not sit beside it.
  it('leaves only registered entries in the state home, so the launch preflight still passes', () => {
    mkdirSync(HOME, { recursive: true });
    const env: Record<string, string> = {};
    for (const [name, file] of [
      ['WICKED_CREW_INSIGHTS', 'daemon-insights.json'],
      ['WICKED_CREW_SCHEDULES', 'daemon-schedules.json'],
      ['WICKED_CREW_LEARN_SCHEDULES', 'learn-schedules.json'],
      ['WICKED_CREW_SKILL_USAGE', 'daemon-skill-usage.json'],
    ] as const) {
      const old = join(scratch, 'old', file);
      mkdirSync(join(scratch, 'old'), { recursive: true });
      writeFileSync(old, '{"live":true}');
      writeFileSync(join(HOME, file), '{"stale":true}'); // a different file, so one is set aside too
      env[name] = old;
    }
    expect(retireEnv(env, HOME)).toHaveLength(4);
    expect(surveyStateHome(HOME)).toEqual([]); // crew's own preflight survey: nothing it would refuse over
    // The survey checks names only; the engine's worker fence also checks each entry's registered kind,
    // and the daemon- prefix is kind "file" (state-home-subtrees.json), so every sidecar must be a file.
    const sidecars = readdirSync(HOME).filter((f) => f.startsWith(RETIRED_ENV_PREFIX));
    expect(sidecars).toHaveLength(8); // a marker and a set-aside file for each store
    for (const f of readdirSync(HOME)) expect(lstatSync(join(HOME, f)).isFile(), f).toBe(true);
    const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/state-home-subtrees.json', import.meta.url)), 'utf8')) as {
      entries: Array<{ prefix?: string; kind?: string }>;
    };
    expect(fixture.entries.find((e) => e.prefix === 'daemon-')?.kind).toBe('file');
  });

  // crew#2017: the project graphs follow the state home. The graphs the variable held are copied there once, so
  // project chats stay grounded without a rebuild; the fixture is written by the product's own writeManifest.
  it('copies the project graphs the variable held into the state home, readable by the graph code there', async () => {
    const oldHome = join(scratch, 'old-home');
    setCrewStateHome(oldHome);
    const manifest: Manifest = {
      version: 1,
      projectId: 'proj_1',
      repos: [{ repoId: 'repo_a', label: 'a', rootPath: join(scratch, 'a'), head: 'abc123', indexedAt: 1 }],
    };
    await writeManifest('proj_1', manifest);
    writeFileSync(projectGraphDb('proj_1'), 'graph-bytes');
    const oldRoot = projectGraphRoot();

    setCrewStateHome(HOME);
    const [note] = retireEnv({ WICKED_CREW_PROJECT_GRAPH_ROOT: oldRoot }, HOME);
    expect(note).toContain(`copied the project graphs in ${oldRoot} to ${join(HOME, 'project-graphs')}`);
    expect(await readManifest('proj_1')).toEqual(manifest);
    expect(readFileSync(projectGraphDb('proj_1'), 'utf8')).toBe('graph-bytes');
    expect(existsSync(join(oldRoot, 'proj_1', 'code-graph.db'))).toBe(true); // left as it was
    expect(surveyStateHome(HOME)).toEqual([]);
  });

  it('keeps project graphs already under the state home, and names Build for one that is missing', () => {
    const oldRoot = join(scratch, 'old-graphs');
    mkdirSync(join(oldRoot, 'proj_1'), { recursive: true });
    writeFileSync(join(oldRoot, 'proj_1', 'code-graph.db'), 'old');
    mkdirSync(join(HOME, 'project-graphs', 'proj_2'), { recursive: true });
    const [note] = retireEnv({ WICKED_CREW_PROJECT_GRAPH_ROOT: oldRoot }, HOME);
    expect(note).toContain('which already exists and is used');
    expect(note).toContain('Build');
    expect(existsSync(join(HOME, 'project-graphs', 'proj_1'))).toBe(false);
  });

  it('copies nothing when the state home sits inside the directory the variable named', () => {
    const outer = join(scratch, 'outer');
    mkdirSync(outer, { recursive: true });
    const home = join(outer, 'state');
    const [note] = retireEnv({ WICKED_CREW_PROJECT_GRAPH_ROOT: outer }, home);
    expect(note).toContain('so nothing was copied');
    expect(existsSync(join(home, 'project-graphs'))).toBe(false);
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
