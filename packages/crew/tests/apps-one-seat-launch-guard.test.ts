// c-weekly-review W-PR6b (security review of core#2279 / crew#2312): the one-seat Apps preset drops the review step, so no
// crew launcher but the Apps turn launcher may start it. Every launcher (a run, a schedule, a chat job, a proposal) reaches
// CoreAdapter.launchRun; this pins that choke point, and that a request body cannot carry the marker.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaunchOptions } from 'wicked-core-ts';
import { CoreAdapter, ONE_SEAT_PRESET } from '../src/core/adapter.js';
import { removeScratch } from './setup/scratch.js';

let dir: string;
let adapter: CoreAdapter;
let launched: LaunchOptions[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'one-seat-guard-'));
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

describe('the one-seat Apps preset has one launcher', () => {
  it('is refused from any launch that does not carry the Apps turn marker, with or without the reduced-assurance word, and the engine is never called', async () => {
    for (const extra of [{}, { reducedAssurance: true }, { reducedAssurance: true, humanConfirm: 'none' as const }]) {
      await expect(adapter.launchRun({ problem: 'p', sessionId: 'r-generic', clisJson: '[]', workflow: ONE_SEAT_PRESET, ...extra })).rejects.toThrow(/started only by an app's one-seat turn/);
    }
    expect(launched).toHaveLength(0);
  });

  it('is handed to the engine only with the marker the Apps turn launcher sets; other presets are unaffected', async () => {
    await adapter.launchRun({ problem: 'p', sessionId: 'r-apps', clisJson: '[]', workflow: ONE_SEAT_PRESET, reducedAssurance: true, appsOneSeat: true });
    expect(launched.map((l) => l.sessionId)).toEqual(['r-apps']);
    await adapter.launchRun({ problem: 'p', sessionId: 'r-other', clisJson: '[]', workflow: 'apps-turn' });
    expect(launched.map((l) => l.sessionId)).toEqual(['r-apps', 'r-other']);
  });
});
