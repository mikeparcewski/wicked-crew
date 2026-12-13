/**
 * The daemon's shutdown sequence with a DEADLINE (crew#471).
 *
 * `wicked-crew serve` answered SIGTERM by reaping its bridge children and closing the engine
 * subscription, then exiting. While the engine's actor was busy planning a large launch those
 * steps never finished, so the daemon ignored `pkill` and needed SIGKILL. The steps still run
 * first, best-effort; when they have not finished within the deadline the process exits anyway.
 */

/** The exit code of a requested restart: non-zero, because launchd (`SuccessfulExit=false`) and systemd (`Restart=on-failure`) restart only a failed exit. */
export const RESTART_EXIT_CODE = 75;

/** How long the graceful half of a shutdown may take before the process exits regardless. */
export const SHUTDOWN_DEADLINE_MS = 5_000;

/**
 * (wicked-core#2101) The same, when the engine really has a stop to wait for ({@link DaemonShutdownDeps.canStopEngine}).
 * The binding bounds its own wait at 4 s, but its answer comes back through the libuv pool, which a busy daemon can hold
 * past {@link SHUTDOWN_DEADLINE_MS}; exiting then cuts off a drain still finishing, unreported. 10 s leaves that answer
 * room and stays well inside launchd's 20 s exit timeout. It bounds the exit TIMER only: the synchronous conformance
 * stop runs before the timer is armed, and a JS thread busy when it fires delays the exit further.
 */
export const ENGINE_STOP_BOUND_MS = 10_000;

/**
 * Run `steps`, then `exit(0)`, and `exit(0)` at `deadlineMs` if the steps are still running.
 * A step that throws never blocks the exit. `exit` is called exactly once.
 */
export function shutdownWithDeadline(
  steps: () => Promise<void>,
  exit: (code: number) => void,
  deadlineMs: number = SHUTDOWN_DEADLINE_MS,
  warn: (message: string) => void = (m) => console.warn(m),
): void {
  let exited = false;
  const done = (): void => {
    if (exited) return;
    exited = true;
    exit(0);
  };
  const timer = setTimeout(() => {
    warn(`[daemon] shutdown steps still running after ${deadlineMs} ms — exiting anyway (crew#471)`);
    done();
  }, deadlineMs);
  timer.unref?.();
  void (async () => {
    try {
      await steps();
    } catch {
      /* best-effort: a failed step never blocks the exit */
    }
    clearTimeout(timer);
    done();
  })();
}

/** The engine's static stop for install-time editor conformance (wicked-core#1830, `Core.shutdownEditorConformance`):
 *  absent on an addon that predates it. */
export interface ConformanceStopper {
  shutdownEditorConformance?: () => string;
}

export interface DaemonShutdownDeps {
  /** Where the signal and exit handlers are registered (`process.on`). */
  on: (event: 'SIGTERM' | 'SIGINT' | 'exit', fn: () => void) => void;
  core: ConformanceStopper;
  /** Reap the bridge children (`bridgeReaper.shutdown`). */
  reap: () => Promise<void>;
  /**
   * (wicked-core#2101) Stop the engine and wait until the output it held is in its durable log (`Core.shutdown`, at most
   * 4 s, though a busy pool can delay its answer): `true` when it is, `false` when it may not be, `undefined` on an addon
   * without the call.
   */
  stopEngine?: () => Promise<boolean | undefined>;
  /**
   * Whether the engine really has that stop (`CoreAdapter.canStopEngine`). Only then does the exit timer wait up to
   * {@link ENGINE_STOP_BOUND_MS}; otherwise (no binding, no answer, or a check that throws) it keeps
   * {@link SHUTDOWN_DEADLINE_MS}. `serve` passes `stopEngine` on every addon, so its presence alone says nothing.
   */
  canStopEngine?: () => boolean;
  /** Where the shutdown's warnings go (`console.warn`). */
  warn?: (message: string) => void;
  /** The synchronous reap an `exit` handler can still do (`bridgeReaper.sweepSync`). */
  sweepSync: () => void;
  /** Close the engine subscription. */
  close: () => void;
  exit: (code: number) => void;
  /** Called on each signal before anything else (the signal log, the exit reason). */
  onSignal?: (signal: 'SIGTERM' | 'SIGINT') => void;
  deadlineMs?: number;
}

/**
 * (crew#1835) Stop the engine's install-time conformance runs. The harness runs in its own process group, so nothing else
 * the daemon does on its way out reaches it: without this its jailed browser runs on to its deadline (up to 900 s). The
 * call is synchronous and waits at most 5 s; a later install call is refused. Best-effort: it never blocks the exit.
 */
function stopConformance(core: ConformanceStopper): void {
  try {
    core.shutdownEditorConformance?.();
  } catch {
    /* best-effort: a failed stop never blocks the exit */
  }
}

/**
 * The daemon's SIGTERM / SIGINT / exit handlers (`serve`). A signal stops the conformance harness first (the
 * longest-lived child; quick when nothing is in flight), then runs the graceful steps once under
 * {@link shutdownWithDeadline}: the bridge children are reaped and the engine subscription closed. A plain exit stops the
 * harness too, beside the synchronous bridge sweep; the stop runs at most once per process.
 */
export function installDaemonShutdown(deps: DaemonShutdownDeps): { restart: () => void } {
  let shuttingDown = false;
  let restarting = false;
  // Once per process (review r1): the graceful path's stop is followed by `process.exit`, whose 'exit' handler must not
  // wait on the engine a second time.
  let conformanceStopped = false;
  const stopOnce = (): void => {
    if (conformanceStopped) return;
    conformanceStopped = true;
    stopConformance(deps.core);
  };
  // A warning never blocks the exit: stderr may be gone (EPIPE) by the time a signal arrives.
  const warn = (message: string): void => {
    try {
      (deps.warn ?? ((m: string) => console.warn(m)))(message);
    } catch {
      /* best-effort */
    }
  };
  // (wicked-core#2101 R-B round 2) The longer bound only for an engine that has the stop to wait for; a check that throws
  // reads as no.
  const engineCanStop = (): boolean => {
    try {
      return deps.stopEngine !== undefined && deps.canStopEngine?.() === true;
    } catch {
      return false;
    }
  };
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Before the deadline is armed (review r1): the stop is synchronous native work no JS timer can bound, so it must not
    // eat the reap's budget (its ~2 s grace before SIGKILL) or the subscription close.
    stopOnce();
    shutdownWithDeadline(async () => {
      await Promise.all([
        // (wicked-core#2101) First, and beside the reap, so both fit the deadline: `process.exit` drops no engine handle,
        // so without this the engine never drains the output it held into the durable log. The binding sends the stop on
        // this thread at once and waits off it, so the reap's synchronous process discovery does not delay the drain.
        // Each outcome is warned as soon as it is known, before a reap that runs past the deadline. Best-effort.
        (async () => {
          try {
            if ((await deps.stopEngine?.()) === false) {
              warn('[daemon] the engine did not confirm its last output was written: it may not be on disk (wicked-core#2101)');
            }
          } catch (err) {
            warn(
              `[daemon] the engine's stop failed: ${err instanceof Error ? err.message : String(err)}: its last output ` +
                'may not be on disk (wicked-core#2101)',
            );
          }
        })(),
        // Reap bridge children BEFORE this process goes away — the last actor that can still find them. Best-effort.
        (async () => {
          try {
            await deps.reap();
          } catch {
            /* reaping is best-effort */
          }
        })(),
      ]);
      // Close the single subscription so the pump thread + tsfn release and the process can exit on its own.
      try {
        deps.close();
      } catch {
        /* already closed */
      }
    }, (code) => deps.exit(restarting && code === 0 ? RESTART_EXIT_CODE : code), deps.deadlineMs ?? (engineCanStop() ? ENGINE_STOP_BOUND_MS : SHUTDOWN_DEADLINE_MS), warn);
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    deps.on(signal, () => {
      try {
        deps.onSignal?.(signal);
      } catch {
        /* the signal log is best-effort: a failed write (stderr gone) never skips the shutdown */
      }
      shutdown();
    });
  }
  // Normal exit (`process.exit` anywhere, main() falling off): an 'exit' handler cannot await, so this is the synchronous
  // sweep. After the graceful path above it is a no-op re-scan; on a plain exit it is the only reaping that happens.
  deps.on('exit', () => {
    stopOnce();
    deps.sweepSync();
  });
  // Settings' Restart: the same graceful path as a signal, leaving with a non-zero code so a supervisor starts it again.
  return {
    restart: () => {
      restarting = true;
      shutdown();
    },
  };
}
