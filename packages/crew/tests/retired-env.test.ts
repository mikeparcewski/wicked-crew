// crew#2013 (operator's choice, DES-2013 §7): variables that were a second path for one concern are
// no longer read. Each case sets the retired variable and shows it changes nothing; where a
// replacement exists, the replacement is what is read.
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultInsightsPath, INSIGHTS_FILENAME } from '../src/insights/store.js';
import { defaultInteractiveRoot, partitionedInteractiveRoot, resolveInteractiveRoot, resolveProjectInteractiveRoot } from '../src/interactive/bridge-root.js';
import { defaultSchedulesPath as defaultLearnSchedulesPath } from '../src/learn/schedule-store.js';
import { estateExe } from '../src/projects/graph.js';
import { crewStateHome } from '../src/projects/state-home.js';
import { defaultSchedulesPath, SCHEDULES_FILENAME } from '../src/schedules/store.js';
import { defaultSkillUsagePath, SKILL_USAGE_FILENAME } from '../src/skills/usage.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('retired environment variables (crew#2013)', () => {
  it('the wicked-estate binary is WICKED_ESTATE_BIN, the name the engine reads; WICKED_ESTATE_EXE is ignored', () => {
    expect(estateExe({ WICKED_ESTATE_BIN: '/opt/estate/wicked-estate' })).toBe('/opt/estate/wicked-estate');
    expect(estateExe({ WICKED_ESTATE_EXE: '/opt/old/wicked-estate' })).toBe('wicked-estate');
    // Blank is unset, as the engine's indexer_bin reads it (round 1).
    expect(estateExe({ WICKED_ESTATE_BIN: '' })).toBe('wicked-estate');
    expect(estateExe({ WICKED_ESTATE_BIN: '  ' })).toBe('wicked-estate');
  });

  it('WICKED_INTERACTIVE_ROOT no longer moves any docs root; a project binding still does', () => {
    vi.stubEnv('WICKED_INTERACTIVE_ROOT', '/srv/shared-docs');
    expect(resolveInteractiveRoot(null)).toBe(defaultInteractiveRoot());
    expect(resolveProjectInteractiveRoot('default', null)).toBe(defaultInteractiveRoot());
    // An unbound project keeps its own partition; it no longer collapses onto the variable's root.
    expect(resolveProjectInteractiveRoot('p-1', null)).toBe(partitionedInteractiveRoot('p-1'));
    expect(resolveInteractiveRoot({ interactiveRoot: '/srv/decks' })).toBe('/srv/decks');
  });

  it('four store-path overrides with no user are gone: each store lives under the state home', () => {
    vi.stubEnv('WICKED_CREW_INSIGHTS', '/elsewhere/insights.json');
    vi.stubEnv('WICKED_CREW_SCHEDULES', '/elsewhere/schedules.json');
    vi.stubEnv('WICKED_CREW_LEARN_SCHEDULES', '/elsewhere/learn.json');
    vi.stubEnv('WICKED_CREW_SKILL_USAGE', '/elsewhere/usage.json');
    expect(defaultInsightsPath()).toBe(join(crewStateHome(), INSIGHTS_FILENAME));
    expect(defaultSchedulesPath()).toBe(join(crewStateHome(), SCHEDULES_FILENAME));
    expect(defaultLearnSchedulesPath()).toBe(join(crewStateHome(), 'learn-schedules.json'));
    expect(defaultSkillUsagePath()).toBe(join(crewStateHome(), SKILL_USAGE_FILENAME));
  });
});
