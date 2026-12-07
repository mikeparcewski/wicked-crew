// crew#1835 — a daemon that stops mid-install stops the engine's install-time editor conformance harness too.
//
// The harness (Core.runEditorConformance) runs in its own process group, so neither the bridge reap nor the exit reached
// it: the jailed browser ran on until its deadline (up to 900 s). The engine's static Core.shutdownEditorConformance
// (wicked-core#1830) stops every call in flight; the daemon's SIGTERM/SIGINT path calls it before it exits, and the
// plain exit path calls it too.

import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Core } from 'wicked-core-ts';

import { CoreAdapter } from '../src/core/adapter.js';
import { ENGINE_STOP_BOUND_MS, installDaemonShutdown, SHUTDOWN_DEADLINE_MS } from '../src/core/shutdown.js';
import { removeScratch } from './setup/scratch.js';

function rig(core: { shutdownEditorConformance?: () => string }) {
  const proc = new EventEmitter();
  const order: string[] = [];
  let exited: () => void = () => undefined;
  const done = new Promise<void>((r) => { exited = r; });
  installDaemonShutdown({
    on: (event, fn) => { proc.on(event, fn); },
    core,
    reap: async () => { order.push('reap'); },
    sweepSync: () => { order.push('sweep'); },
    close: () => { order.push('close'); },
    // As process.exit does: the 'exit' event fires synchronously inside it.
    exit: (code) => { order.push(`exit ${code}`); proc.emit('exit'); exited(); },
    onSignal: (signal) => { order.push(signal); },
  });
  return { proc, order, done };
}

describe('crew#1835 daemon shutdown stops the install-time conformance harness', () => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    it(`on ${signal}, the engine's conformance shutdown runs before the exit, once`, async () => {
      // The stop records what had already happened when it ran: only the signal, so it ran before the reap and the exit.
      const seenAtStop: string[][] = [];
      const r = rig({ shutdownEditorConformance: () => { seenAtStop.push([...r.order]); return JSON.stringify({ stopped: 1, settled: true }); } });
      r.proc.emit(signal);
      r.proc.emit(signal); // a second signal while shutting down starts nothing new
      await r.done;
      // Once: process.exit's 'exit' event does not wait on the engine again (review r1).
      expect(seenAtStop).toEqual([[signal]]);
      expect(r.order).toEqual([signal, 'reap', signal, 'close', 'exit 0', 'sweep']);
    });
  }

  it('the plain exit path stops it too, beside the synchronous bridge sweep', () => {
    let stops = 0;
    const { proc, order } = rig({ shutdownEditorConformance: () => { stops += 1; return '{"stopped":0,"settled":true}'; } });
    proc.emit('exit');
    expect(stops).toBe(1);
    expect(order).toEqual(['sweep']);
  });

  it('an engine without the binding, or one that throws, never blocks the exit', async () => {
    const old = rig({});
    old.proc.emit('SIGTERM');
    await old.done;
    expect(old.order).toEqual(['SIGTERM', 'reap', 'close', 'exit 0', 'sweep']);
    const throwing = rig({ shutdownEditorConformance: () => { throw new Error('boom'); } });
    throwing.proc.emit('SIGTERM');
    await throwing.done;
    expect(throwing.order).toEqual(['SIGTERM', 'reap', 'close', 'exit 0', 'sweep']);
    expect(() => throwing.proc.emit('exit')).not.toThrow();
  });

  it('a stop that takes its whole wait does not eat the reap and close budget (review r1)', async () => {
    // The stop blocks (as the native call can, up to 5 s); the deadline is armed only after it returns.
    const proc = new EventEmitter();
    const order: string[] = [];
    let exited: () => void = () => undefined;
    const done = new Promise<void>((r) => { exited = r; });
    installDaemonShutdown({
      on: (event, fn) => { proc.on(event, fn); },
      core: { shutdownEditorConformance: () => { const until = Date.now() + 300; while (Date.now() < until) { /* busy */ } return '{"stopped":1,"settled":false}'; } },
      reap: async () => { await new Promise((r) => setTimeout(r, 100)); order.push('reap'); },
      sweepSync: () => { order.push('sweep'); },
      close: () => { order.push('close'); },
      exit: (code) => { order.push(`exit ${code}`); exited(); },
      deadlineMs: 250,
    });
    proc.emit('SIGTERM');
    await done;
    expect(order).toEqual(['reap', 'close', 'exit 0']);
  });

  it('a signal log that throws never skips the shutdown (review r1)', async () => {
    const proc = new EventEmitter();
    let stops = 0;
    let exited: () => void = () => undefined;
    const done = new Promise<void>((r) => { exited = r; });
    installDaemonShutdown({
      on: (event, fn) => { proc.on(event, fn); },
      core: { shutdownEditorConformance: () => { stops += 1; return '{}'; } },
      reap: async () => undefined, sweepSync: () => undefined, close: () => undefined,
      exit: () => { exited(); },
      onSignal: () => { throw new Error('EPIPE'); },
    });
    expect(() => proc.emit('SIGINT')).not.toThrow();
    await done;
    expect(stops).toBe(1);
  });

});

/** A promise and its resolver, so a test decides when a step ends (no wall-clock races). */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

/** The daemon's handlers over a fake process, with the engine stop and the reap as given. */
function engineRig(opts: {
  stopEngine?: (() => Promise<boolean | undefined>) | undefined;
  canStopEngine?: () => boolean;
  reap?: () => Promise<void>;
  warn?: (m: string) => void;
  deadlineMs?: number;
}) {
  const proc = new EventEmitter();
  const order: string[] = [];
  const warned: string[] = [];
  let exited: () => void = () => undefined;
  const done = new Promise<void>((r) => { exited = r; });
  const deps = {
    on: (event: 'SIGTERM' | 'SIGINT' | 'exit', fn: () => void) => { proc.on(event, fn); },
    core: {},
    reap: opts.reap ?? (async () => { order.push('reap'); }),
    ...(opts.stopEngine ? { stopEngine: opts.stopEngine } : {}),
    ...(opts.canStopEngine ? { canStopEngine: opts.canStopEngine } : {}),
    warn: opts.warn ?? ((m: string) => { warned.push(m); }),
    sweepSync: () => undefined,
    close: () => { order.push('close'); },
    exit: (code: number) => { order.push(`exit ${code}`); exited(); },
    ...(opts.deadlineMs !== undefined ? { deadlineMs: opts.deadlineMs } : {}),
  };
  installDaemonShutdown(deps);
  return { proc, order, warned, done };
}

// wicked-core#2101: the daemon ends with process.exit, where no engine handle is dropped, so the engine's actor never
// drained the output it held (a line inside the throttle's window, a redaction carry) into the durable log. The graceful
// path now asks the engine to stop and waits for its answer (bounded at 4 s by the binding) before the exit.
describe('wicked-core#2101 the daemon stops the engine before the exit', () => {
  it('a signal starts the engine stop before the reap and waits for both before the close and the exit', async () => {
    const stop = deferred<boolean>();
    const reap = deferred<void>();
    const order: string[] = [];
    const r = engineRig({
      stopEngine: async () => { order.push('stop engine'); const kept = await stop.promise; order.push('engine stopped'); return kept; },
      // The reaper's process discovery is synchronous (spawnSync) before its first await: the stop must already be sent.
      reap: async () => { order.push('reap start'); await reap.promise; order.push('reap done'); },
    });
    r.proc.emit('SIGTERM');
    expect(order).toEqual(['stop engine', 'reap start']);
    reap.resolve();
    await new Promise((res) => setImmediate(res));
    expect(r.order).toEqual([]);
    stop.resolve(false);
    await r.done;
    expect(order).toEqual(['stop engine', 'reap start', 'reap done', 'engine stopped']);
    expect(r.order).toEqual(['close', 'exit 0']);
    expect(r.warned).toEqual([expect.stringContaining('may not be on disk (wicked-core#2101)')]);
  });

  it('an engine that confirms its output is written gives no warning', async () => {
    const r = engineRig({ stopEngine: async () => true });
    r.proc.emit('SIGINT');
    await r.done;
    expect(r.order).toEqual(['reap', 'close', 'exit 0']);
    expect(r.warned).toEqual([]);
  });

  it('a stop that throws is warned and never blocks the exit', async () => {
    const r = engineRig({ stopEngine: async () => { throw new Error('boom'); } });
    r.proc.emit('SIGTERM');
    await r.done;
    expect(r.order).toEqual(['reap', 'close', 'exit 0']);
    expect(r.warned).toEqual([expect.stringMatching(/stop failed: boom.*may not be on disk \(wicked-core#2101\)/)]);
  });

  it('an addon without the stop (no call, or an undefined answer) exits as before, with no warning', async () => {
    for (const stopEngine of [undefined, async () => undefined]) {
      const r = engineRig({ stopEngine });
      r.proc.emit('SIGTERM');
      await r.done;
      expect(r.order).toEqual(['reap', 'close', 'exit 0']);
      expect(r.warned).toEqual([]);
    }
  });

  it('a stop that never answers is cut off by the deadline, and the deadline warning reaches the same sink', async () => {
    const r = engineRig({ stopEngine: () => new Promise<boolean>(() => undefined), deadlineMs: 50 });
    r.proc.emit('SIGTERM');
    await r.done;
    expect(r.order).toEqual(['reap', 'exit 0']);
    expect(r.warned).toEqual([expect.stringContaining('exiting anyway')]);
  });

  it('a warning that throws (stderr gone) never skips the close or the exit', async () => {
    const r = engineRig({ stopEngine: async () => false, warn: () => { throw new Error('EPIPE'); } });
    r.proc.emit('SIGTERM');
    await r.done;
    expect(r.order).toEqual(['reap', 'close', 'exit 0']);
  });

  // R-B (coord): the binding bounds its own wait at 4 s, but its answer comes back through the libuv pool, which a busy
  // daemon can hold past crew's 5 s. The exit used to cut the answer off there, so a drain still finishing was lost and
  // no one was told. The exit now waits for the stop to settle within a longer bound of its own.
  it('the exit waits for an engine stop that settles after the 5 s deadline, and warns its false answer', async () => {
    vi.useFakeTimers();
    try {
      const r = engineRig({
        stopEngine: () => new Promise<boolean>((res) => { setTimeout(() => res(false), SHUTDOWN_DEADLINE_MS + 1_000); }),
        canStopEngine: () => true,
      });
      r.proc.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS + 1_000);
      await r.done;
      expect(r.order).toEqual(['reap', 'close', 'exit 0']);
      expect(r.warned).toEqual([expect.stringContaining('may not be on disk (wicked-core#2101)')]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an engine stop that never settles still ends in an exit, after the 5 s deadline', async () => {
    vi.useFakeTimers();
    try {
      const r = engineRig({ stopEngine: () => new Promise<boolean>(() => undefined), canStopEngine: () => true });
      r.proc.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS + 1);
      expect(r.order).toEqual(['reap']);
      await vi.advanceTimersByTimeAsync(ENGINE_STOP_BOUND_MS - SHUTDOWN_DEADLINE_MS);
      await r.done;
      expect(r.order).toEqual(['reap', 'exit 0']);
      expect(r.warned).toEqual([expect.stringContaining('exiting anyway')]);
    } finally {
      vi.useRealTimers();
    }
  });

  // R-B round 2 (coord, W12): `serve` passes the stop on every addon, so its presence alone picked the 10 s bound, and an
  // addon without Core.shutdown (core-ts 0.18.7) waited 10 s on a stalled reap where main exits at 5 s. Only an engine that
  // has the binding gets the longer bound; any other exits at main's 5 s exactly.
  for (const [name, canStopEngine] of [
    ['reports no binding (the older-addon replay: serve still passes the stop)', () => false],
    ['cannot be asked whether it has one (the check throws)', () => { throw new Error('gone'); }],
  ] as const) {
    it(`an engine that ${name} keeps the 5 s deadline on a stalled reap`, async () => {
      vi.useFakeTimers();
      try {
        const r = engineRig({ stopEngine: async () => undefined, canStopEngine, reap: () => new Promise<void>(() => undefined) });
        r.proc.emit('SIGTERM');
        await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS - 1);
        expect(r.order).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(r.order).toEqual(['exit 0']);
        expect(r.warned).toEqual([expect.stringContaining('exiting anyway')]);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  // Standing R-A rule (d), retry after success: a signal after the shutdown has already stopped the engine and exited (a
  // second SIGTERM from launchd, then the 'exit' event) starts nothing new: one stop, one close, one exit, no warning.
  it('a signal after a finished shutdown stops the engine once and exits once', async () => {
    let stops = 0;
    const r = engineRig({ stopEngine: async () => { stops += 1; return true; }, canStopEngine: () => true });
    r.proc.emit('SIGTERM');
    await r.done;
    expect(r.order).toEqual(['reap', 'close', 'exit 0']);
    r.proc.emit('SIGTERM');
    r.proc.emit('SIGINT');
    r.proc.emit('exit');
    await new Promise((res) => setImmediate(res));
    expect(stops).toBe(1);
    expect(r.order).toEqual(['reap', 'close', 'exit 0']);
    expect(r.warned).toEqual([]);
  });

  it('CoreAdapter.stopEngine reaches the engine binding through the adapter\'s handle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-stop-engine-'));
    const adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
    try {
      // `true` once the engine has the call (core-ts with Core.shutdown); `undefined` on an addon without it.
      expect(await adapter.stopEngine()).toBe('shutdown' in Core.prototype ? true : undefined);
      // Only an engine with the call gets the longer exit bound.
      expect(adapter.canStopEngine()).toBe('shutdown' in Core.prototype);
    } finally {
      adapter.close();
      removeScratch(dir);
    }
  });
});
