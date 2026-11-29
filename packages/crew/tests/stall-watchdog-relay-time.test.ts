// studio#1522 (DES-2007b half 1): one relay time per live frame. The daemon stamps each frame it relays with `relayAt` and
// hands the watchdog THE SAME time, so `/system`'s `lastEventAt` and the frame a browser receives carry one server
// instant. Studio then compares server times only: a frame crew counted is never "newer than crew's evidence".
//
// The frames are the recorded ones (`fixtures/reconnect-frames-2026-11-28.json`, run 88b9df77): a real delta, then
// the codex reconnect line and a quiet seat's heartbeat, neither of which is evidence.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WorkerStallWatchdog } from '../src/api/stall-watchdog.js';
import type { CoreEvent } from '../src/core/types.js';

interface Delta { attempt: number; ord: number; seq: number; session: string; text: string; ts: number; type: 'unitOutputDelta' }
const FX = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'reconnect-frames-2026-11-28.json'), 'utf8'),
) as Record<'codexJ8', Delta[]>;
const bySeq = (seq: number): Delta => {
  const d = FX.codexJ8.find((f) => f.seq === seq);
  if (d === undefined) throw new Error(`fixture has no seq ${seq}`);
  return d;
};
const RUN = FX.codexJ8[0]!.session;
const ev = (frame: object): CoreEvent => frame as unknown as CoreEvent;

function watchdog(clock: { now: number }): WorkerStallWatchdog {
  return new WorkerStallWatchdog({
    listExecuting: async () => [],
    broadcast: () => undefined,
    stallMinutes: () => 15,
    now: () => clock.now,
  });
}

describe('the watchdog takes the relay time it is handed (studio#1522)', () => {
  it('a real frame is evidence at the relay time the daemon stamped on it, not at the watchdog’s own read of the clock', () => {
    const clock = { now: 1_000 };
    const wd = watchdog(clock);
    const real = bySeq(4938);
    const relayAt = real.ts;
    clock.now = relayAt + 7; // the watchdog's own clock reads a few ms later than the stamp
    wd.ingest(ev({ ...real, relayAt }), relayAt);
    expect(wd.evidence(RUN)).toEqual({ at: relayAt, source: 'relay' });
  });

  it('a reconnect line or a heartbeat is stamped too, but leaves the evidence where the last real frame put it', () => {
    const clock = { now: 1_000 };
    const wd = watchdog(clock);
    const real = bySeq(4938);
    wd.ingest(ev(real), real.ts);
    const line = bySeq(4977);
    clock.now = line.ts;
    wd.ingest(ev(line), line.ts);
    wd.ingest(ev({ type: 'toolActivity', session: RUN, ord: 2, kind: 'working', state: 'working', tool: 'codex', ts: line.ts + 15_000 }), line.ts + 15_000);
    expect(wd.evidence(RUN)).toEqual({ at: real.ts, source: 'relay' });
  });

  it('with no relay time handed in (a caller that stamps nothing), the watchdog reads its own clock, as before', () => {
    const clock = { now: 42_000 };
    const wd = watchdog(clock);
    wd.ingest(ev(bySeq(4938)));
    expect(wd.evidence(RUN)).toEqual({ at: 42_000, source: 'relay' });
  });
});
