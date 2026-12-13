// The team profile's outbox drain (crew#2155): the write buffer is emptied by the daemon, backs off while
// the team store is out of reach, never overlaps another drain, and stays quiet when there is nothing to do.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createGovernanceAutoDrain, redactText } from '../src/api/governance-autodrain.js';

let dir: string;
let outbox: string;
let queue: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crew-autodrain-'));
  outbox = join(dir, 'emit-outbox.ndjson');
  queue = join(dir, 'emit-queue.ndjson');
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function make(over: Partial<Parameters<typeof createGovernanceAutoDrain>[0]> = {}) {
  let busy = false;
  const drain = vi.fn<(file: string) => Promise<{ read: number; replayed: number; failed: number }>>(async () => ({ read: 2, replayed: 2, failed: 0 }));
  const onDrained = vi.fn();
  const onFailure = vi.fn();
  const d = createGovernanceAutoDrain({
    files: [outbox, queue],
    supported: () => true,
    drain,
    busy: () => busy,
    setBusy: (v) => {
      busy = v;
    },
    onDrained,
    onFailure,
    ...over,
  });
  return { d, drain, onDrained, onFailure, isBusy: () => busy, setBusyFlag: (v: boolean) => (busy = v) };
}

describe('governance auto-drain', () => {
  it('does nothing for a missing or empty outbox (no drain, no audit)', async () => {
    const t = make();
    expect(await t.d.tick()).toBe('idle');
    writeFileSync(outbox, '');
    expect(await t.d.tick()).toBe('idle');
    expect(t.drain).not.toHaveBeenCalled();
  });

  it('drains a non-empty outbox and queue (each file once), reports summed counts only, and clears the busy flag', async () => {
    writeFileSync(outbox, '{"type":"x"}\n');
    writeFileSync(queue, '{"type":"y"}\n');
    const t = make();
    expect(await t.d.tick()).toBe('drained');
    expect(t.drain.mock.calls.map((c) => c[0])).toEqual([outbox, queue]);
    expect(t.onDrained).toHaveBeenCalledWith({ read: 4, replayed: 4, failed: 0 });
    expect(t.isBusy()).toBe(false);
    expect(t.d.nextDelayMs()).toBe(60_000);
  });

  it('waits while the replay route (or a previous drain) is running, and on an engine that cannot replay', async () => {
    writeFileSync(outbox, '{"type":"x"}\n');
    const t = make();
    t.setBusyFlag(true);
    expect(await t.d.tick()).toBe('busy');
    expect(t.drain).not.toHaveBeenCalled();
    const old = make({ supported: () => false });
    expect(await old.d.tick()).toBe('unsupported');
    expect(old.drain).not.toHaveBeenCalled();
  });

  it('backs off (x2, capped) while the store is unreachable, says why without hiding it, and recovers to the base delay', async () => {
    writeFileSync(outbox, '{"type":"x"}\n');
    let fail = true;
    const t = make({
      drain: vi.fn<(file: string) => Promise<{ read: number; replayed: number; failed: number }>>(async () => {
        if (fail) throw new Error('replay failed and the outbox was restored (nothing is lost)');
        return { read: 1, replayed: 1, failed: 0 };
      }),
      maxMs: 4 * 60_000,
    });
    expect(await t.d.tick()).toBe('failed');
    expect(t.d.nextDelayMs()).toBe(120_000);
    expect(await t.d.tick()).toBe('failed');
    expect(await t.d.tick()).toBe('failed');
    expect(t.d.nextDelayMs()).toBe(240_000); // capped
    expect(t.onFailure).toHaveBeenCalledTimes(3);
    expect(t.isBusy()).toBe(false); // a failed drain never leaves the route blocked
    fail = false;
    expect(await t.d.tick()).toBe('drained');
    expect(t.d.nextDelayMs()).toBe(60_000);
  });

  it('counts entries that went back onto the outbox as a failed drain, not a landed one', async () => {
    writeFileSync(outbox, '{"type":"x"}\n');
    const t = make({ drain: vi.fn<(file: string) => Promise<{ read: number; replayed: number; failed: number }>>(async () => ({ read: 3, replayed: 0, failed: 3 })) });
    expect(await t.d.tick()).toBe('failed');
    expect(t.onDrained).not.toHaveBeenCalled();
  });

  it('start() drains once at boot, then on the timer; stop() ends it', async () => {
    vi.useFakeTimers();
    writeFileSync(outbox, '{"type":"x"}\n');
    const t = make({ baseMs: 1_000 });
    t.d.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.drain).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.drain).toHaveBeenCalledTimes(2);
    t.d.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.drain).toHaveBeenCalledTimes(2);
  });
});

describe('governance auto-drain: logging and file list', () => {
  it('redactText removes URL userinfo (even with a ? or @ in the password) from anything it logs', () => {
    expect(redactText('open failed: postgres://u:pa?ss@h:5432/d?schema=a refused')).not.toMatch(/pa\?ss/);
    expect(redactText('x postgres://u:p@ss@h/d y')).toBe('x postgres://***@h/d y');
    expect(redactText('nothing to hide')).toBe('nothing to hide');
  });
  it('takes the file list from a function at each tick (archives appear later)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-autodrain-fn-'));
    try {
      const a = join(dir, 'emit-outbox.ndjson');
      const archive = join(dir, 'emit-outbox.ndjson.replayed-x');
      writeFileSync(archive, '{"type":"x"}\n');
      const seen: string[] = [];
      let busy = false;
      const d = createGovernanceAutoDrain({
        files: () => [a, archive],
        supported: () => true,
        drain: async (f) => {
          seen.push(f);
          return { read: 1, replayed: 1, failed: 0 };
        },
        busy: () => busy,
        setBusy: (v) => {
          busy = v;
        },
      });
      expect(await d.tick()).toBe('drained');
      expect(seen).toEqual([archive]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
