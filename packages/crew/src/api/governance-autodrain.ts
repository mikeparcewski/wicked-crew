/**
 * The team profile's write buffer, drained automatically (crew#2155).
 *
 * With the governance store on the team's Postgres database, the dead-letter outbox
 * (`<core db>.governance/emit-outbox.ndjson`) is what holds an event while the team store is out of
 * reach: the engine's emit seam spools there and keeps going. A buffer nobody empties is a fact that lives
 * on one machine, so the daemon drains it itself: a tick every minute, doubling after a failed drain up to
 * fifteen minutes, back to a minute on a drain that lands. The drain IS the existing replay
 * (`replayOutboxInto`: archive first by an atomic rename, replay by deterministic ids, whatever did not
 * land goes back onto the live outbox), so it is idempotent and a crash at any point loses nothing.
 *
 * No lock and no lease: one tick at a time per daemon (`busy`, shared with the replay route), and two
 * daemons draining their OWN outboxes into one store write distinct, content-addressed ids.
 */

import { existsSync, statSync } from 'node:fs';

export interface AutoDrainDeps {
  /** The outbox this daemon's engine spools to. */
  outbox: string;
  /** Whether a drain can run at all (the engine carries `replayEmitOutbox`). */
  supported: () => boolean;
  /** One drain: resolves the counts it landed, rejects when the store could not be reached. */
  drain: () => Promise<{ read: number; replayed: number; failed: number }>;
  /** True while the replay route (or a previous tick) is mid-drain: the tick waits. */
  busy: () => boolean;
  /** Set and cleared around a drain, so the route's own replay refuses while one runs. */
  setBusy: (value: boolean) => void;
  /** What a drain that moved something reports (an audit line); counts only. */
  onDrained?: (counts: { read: number; replayed: number; failed: number }) => void;
  /** One line when a drain fails (rate-limited by the caller's log level); never carries a credential. */
  onFailure?: (message: string) => void;
  baseMs?: number;
  maxMs?: number;
}

export interface AutoDrain {
  start(): void;
  stop(): void;
  /** One tick, awaited: for tests and for the daemon's boot drain. */
  tick(): Promise<'idle' | 'busy' | 'drained' | 'failed' | 'unsupported'>;
  /** The delay before the next tick, for tests. */
  nextDelayMs(): number;
}

export function createGovernanceAutoDrain(deps: AutoDrainDeps): AutoDrain {
  const base = deps.baseMs ?? 60_000;
  const max = deps.maxMs ?? 15 * 60_000;
  let delay = base;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = true;

  const hasEntries = (): boolean => {
    try {
      return existsSync(deps.outbox) && statSync(deps.outbox).size > 0;
    } catch {
      return false;
    }
  };

  const tick: AutoDrain['tick'] = async () => {
    if (!hasEntries()) {
      delay = base;
      return 'idle';
    }
    if (!deps.supported()) return 'unsupported';
    if (deps.busy()) return 'busy';
    deps.setBusy(true);
    try {
      const counts = await deps.drain();
      // Entries that failed to land went back onto the outbox: that is a failed drain, not a landed one.
      if (counts.failed > 0 && counts.replayed === 0) {
        delay = Math.min(delay * 2, max);
        deps.onFailure?.(`${counts.failed} governance record(s) did not land on the team store; retrying`);
        return 'failed';
      }
      delay = base;
      if (counts.read > 0) deps.onDrained?.(counts);
      return 'drained';
    } catch (err) {
      delay = Math.min(delay * 2, max);
      deps.onFailure?.(`the governance outbox could not be drained to the team store: ${err instanceof Error ? err.message : String(err)}`);
      return 'failed';
    } finally {
      deps.setBusy(false);
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      void tick().finally(schedule);
    }, delay);
    timer.unref();
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      // A boot drain: events spooled while the daemon was down are the team's too.
      void tick().finally(schedule);
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    tick,
    nextDelayMs: () => delay,
  };
}
