// (crew#1918) A retired generation that cannot be removed does not undo or fail the publish that retired it: the callers
// export the new generation only when the publish answers, and a republish of the same tree is `unchanged`.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import * as tree from '../src/skills/tree.js';
import { removeScratch } from './setup/scratch.js';
import { bump, scaffold, type Scaffold } from './support/skills-fixture.js';

const refuse = vi.hoisted(() => ({ path: null as string | null }));
vi.mock('../src/skills/tree.js', async (original) => {
  const real = await original<typeof tree>();
  return {
    ...real,
    removeTreeForcePaced: async (root: string, pacer: Parameters<typeof real.removeTreeForcePaced>[1]) => {
      if (root === refuse.path) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return real.removeTreeForcePaced(root, pacer);
    },
  };
});

let s: Scaffold;
beforeEach(() => { s = scaffold(); });
afterEach(() => { refuse.path = null; removeScratch(s.base); });

it('the publish answers its new generation and says what it left; the next publish removes it', async () => {
  s.store.seed();
  await s.store.publish(1);
  for (let i = 0; i < 2; i += 1) await s.store.publish(bump(s));
  expect(s.store.generationsOnDisk()).toEqual([1, 2, 3]);
  refuse.path = s.store.snapshotDir(1);
  const r = await s.store.publish(bump(s)); // gen 4 retires gen 1
  expect(r.verdict).toBe('clear');
  expect(r.snapshot?.gen).toBe(4);
  expect(s.store.currentSnapshot()?.gen).toBe(4);
  expect(s.store.generationsOnDisk()).toEqual([1, 2, 3, 4]);
  expect(s.warnings.filter((w) => w.includes('could not be removed') && w.includes('EBUSY'))).toHaveLength(1);
  refuse.path = null;
  await s.store.publish(bump(s));
  expect(s.store.generationsOnDisk()).toEqual([3, 4, 5]);
});
