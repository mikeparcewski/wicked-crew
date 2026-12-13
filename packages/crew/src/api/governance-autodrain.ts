/**
 * The team profile's write buffer, drained automatically (crew#2155).
 *
 * With the governance store on the team's Postgres database, the dead-letter outbox
 * (`<core db>.governance/emit-outbox.ndjson`) and the engine's queue (`emit-queue.ndjson` beside it) hold an
 * event while the team store is out of reach: the emit seam buffers there and keeps going. A buffer nobody empties is a fact that lives
 * on one machine, so the daemon drains it itself: a tick every minute, doubling after a failed drain up to
 * fifteen minutes, back to a minute on a drain that lands. The drain IS the existing replay
 * (`replayOutboxInto`: archive first by an atomic rename, replay by deterministic ids, whatever did not
 * land goes back onto the live outbox), so it is idempotent and a crash at any point loses nothing.
 *
 * No lock and no lease: one tick at a time per daemon (`busy`, shared with the replay route), and two
 * daemons draining their OWN outboxes into one store write distinct, content-addressed ids.
 */

import { existsSync, statSync } from 'node:fs';

/** Text safe to log: any `scheme://...@` (a URL with userinfo) loses everything up to the last `@` of the run of non-space text. */
export function redactText(text: string): string {
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)\S*@/g, '$1***@');
}

export interface AutoDrainDeps {
  /** The files the engine buffers governance events in while the team store is out of reach: the
   *  dead-letter outbox and the emit queue (`emit-queue.ndjson`). Each is drained by the same replay. */
  files: string[] | (() => string[]);
  /** Whether a drain can run at all (the engine carries `replayEmitOutbox`). */
  supported: () => boolean;
  /** One drain of one file: resolves the counts it landed, rejects when the store could not be reached. */
  drain: (file: string) => Promise<{ read: number; replayed: number; failed: number }>;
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

  const withEntries = (): string[] =>
    (typeof deps.files === 'function' ? deps.files() : deps.files).filter((f) => {
      try {
        return existsSync(f) && statSync(f).size > 0;
      } catch {
        return false;
      }
    });

  const tick: AutoDrain['tick'] = async () => {
    const pending = withEntries();
    if (pending.length === 0) {
      delay = base;
      return 'idle';
    }
    if (!deps.supported()) return 'unsupported';
    if (deps.busy()) return 'busy';
    deps.setBusy(true);
    try {
      const total = { read: 0, replayed: 0, failed: 0 };
      for (const file of pending) {
        const counts = await deps.drain(file);
        total.read += counts.read;
        total.replayed += counts.replayed;
        total.failed += counts.failed;
      }
      // Entries that failed to land went back onto their file: that is a failed drain, not a landed one.
      if (total.failed > 0 && total.replayed === 0) {
        delay = Math.min(delay * 2, max);
        deps.onFailure?.(`${total.failed} governance record(s) did not land on the team store; retrying`);
        return 'failed';
      }
      delay = base;
      if (total.read > 0) deps.onDrained?.(total);
      return 'drained';
    } catch (err) {
      delay = Math.min(delay * 2, max);
      deps.onFailure?.(`the governance buffer could not be drained to the team store: ${redactText(err instanceof Error ? err.message : String(err))}`);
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
