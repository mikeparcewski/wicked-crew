// CoreAdapter.launchRun hands the engine a named commit as the run's base only when the linked addon says it can start
// there (`Core.supportsCommitBase`, wicked-core#2292); any other addon reads it as a branch name and refuses the run.
// Same fake-engine technique as domain-scope-launch-adapter.test.ts: an own property shadows the napi method.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LaunchOptions } from 'wicked-core-ts';
import { addonSupportsCommitBase, CoreAdapter } from '../src/core/adapter.js';
import { removeScratch } from './setup/scratch.js';

const COMMIT = `commit:${'a'.repeat(40)}`;
// The linked addon answers for itself: one with the probe takes the forwarding branch, any other the refusal.
const supported = addonSupportsCommitBase();

let dir: string;
let adapter: CoreAdapter;
let launched: Array<LaunchOptions & { baseRef?: string }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'commit-base-launch-'));
  adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
  launched = [];
  (adapter as unknown as { core: Record<string, unknown> }).core['launchRun'] = (opts: LaunchOptions) => {
    launched.push(opts);
    return Promise.resolve(opts.sessionId);
  };
});

afterEach(() => {
  adapter.close();
  removeScratch(dir);
});

describe('launchRun and a run based on a named commit', () => {
  it.runIf(supported)('hands the engine the commit exactly as given', async () => {
    await adapter.launchRun({ problem: 'p', sessionId: 'run-commit', clisJson: '[]', baseRef: COMMIT });
    expect(launched.at(-1)!.baseRef).toBe(COMMIT);
  });

  it.skipIf(supported)('refuses, launching nothing, on an addon that would read it as a branch name', async () => {
    await expect(adapter.launchRun({ problem: 'p', sessionId: 'run-old', clisJson: '[]', baseRef: COMMIT })).rejects.toThrow(/supportsCommitBase/u);
    expect(launched).toHaveLength(0);
  });

  it('hands a branch base over as before', async () => {
    await adapter.launchRun({ problem: 'p', sessionId: 'run-branch', clisJson: '[]', baseRef: 'wicked/A' });
    expect(launched.at(-1)!.baseRef).toBe('wicked/A');
  });
});
