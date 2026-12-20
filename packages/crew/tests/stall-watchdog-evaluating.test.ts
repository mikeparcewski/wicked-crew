// wicked-crew#2293 (R-B fold): `GET /system` must not call a run "held by the gateway" while its worker has returned and the
// engine's own check (the checks floor, the validator, the judge) is what runs. The routes read the watchdog's `evaluating`
// mark; it is set by the same frames the escalation ladder already trusts (crew#581) and cleared by the next dispatch.

import { describe, expect, it } from 'vitest';
import { WorkerStallWatchdog } from '../src/api/stall-watchdog.js';
import type { CoreEvent } from '../src/core/types.js';

const ev = (frame: Record<string, unknown>): CoreEvent => frame as unknown as CoreEvent;
const RUN = 'run-eval';
const mk = () => new WorkerStallWatchdog({ listExecuting: async () => [], broadcast: () => undefined, stallMinutes: () => 15, now: () => 1_000_000 });

describe('WorkerStallWatchdog.isEvaluating (wicked-crew#2293)', () => {
  it('false while a seat turn runs, true once its output is captured, false again at the next dispatch', () => {
    const wd = mk();
    wd.ingest(ev({ type: 'unitDispatched', session: RUN, ord: 1, attempt: 0 }));
    wd.ingest(ev({ type: 'unitOutputDelta', session: RUN, ord: 1, attempt: 0, text: 'working' }));
    expect(wd.isEvaluating(RUN)).toBe(false);
    wd.ingest(ev({ type: 'unitOutputCaptured', session: RUN, ord: 1 }));
    expect(wd.isEvaluating(RUN)).toBe(true);
    wd.ingest(ev({ type: 'unitDispatched', session: RUN, ord: 2, attempt: 0 }));
    expect(wd.isEvaluating(RUN)).toBe(false);
  });

  it('a settled turn (acpTurnSettled) is the same: the worker returned', () => {
    const wd = mk();
    wd.ingest(ev({ type: 'acpTurnSettled', session: RUN, ord: 3 }));
    expect(wd.isEvaluating(RUN)).toBe(true);
  });

  it('a run it never saw is not evaluating', () => {
    expect(mk().isEvaluating('someone-else')).toBe(false);
  });
});
