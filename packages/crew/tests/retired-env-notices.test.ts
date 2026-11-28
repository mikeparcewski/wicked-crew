// crew#2013: a host that still sets a retired variable is told once at boot, by name, with what
// replaced it. The variable is not read (no fallback); the notice is how the operator finds out.
import { describe, expect, it } from 'vitest';
import { retiredEnvNotices } from '../src/core/retired-env.js';

describe('retiredEnvNotices (crew#2013)', () => {
  it('names every retired variable that is set, with its replacement, and nothing else', () => {
    const notes = retiredEnvNotices({
      WICKED_CODEX_WORKTREE_OK: '1',
      WICKED_ESTATE_EXE: '/opt/estate/wicked-estate',
      WICKED_INTERACTIVE_ROOT: '/srv/docs',
      WICKED_CREW_INSIGHTS: '/x',
      WICKED_ESTATE_BIN: '/opt/estate/wicked-estate',
    });
    expect(notes).toHaveLength(4);
    expect(notes.find((n) => n.includes('WICKED_CODEX_WORKTREE_OK'))).toMatch(/WICKED_SEAT_FLOOR=container/);
    expect(notes.find((n) => n.includes('WICKED_ESTATE_EXE'))).toMatch(/WICKED_ESTATE_BIN/);
    expect(notes.find((n) => n.includes('WICKED_INTERACTIVE_ROOT'))).toMatch(/interactiveRoot/);
    expect(notes.find((n) => n.includes('/srv/docs'))).toBeDefined();
    expect(notes.find((n) => n.includes('WICKED_CREW_INSIGHTS'))).toMatch(/state home/);
  });

  it('says nothing when none is set, or one is set but empty', () => {
    expect(retiredEnvNotices({})).toEqual([]);
    expect(retiredEnvNotices({ WICKED_INTERACTIVE_ROOT: '' })).toEqual([]);
  });
});
