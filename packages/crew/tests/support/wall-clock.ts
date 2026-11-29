import { expect } from 'vitest';

/**
 * Whether a test may assert a tight wall-clock speed here. Not on GitHub Actions' macOS runners: they are shared VMs whose
 * timing swings several-fold, and crew main went red there on speed bounds alone (watch-registry's offer() p99,
 * 106.5 µs against 50; chat-history-attachments' inflate budget, 1122 ms against 1000). Linux CI and local runs keep
 * the bound; everywhere, the behaviour the test checks still runs.
 */
export const WALL_CLOCK_ASSERTS = !(process.env['GITHUB_ACTIONS'] === 'true' && process.platform === 'darwin');

/**
 * `actual` is under `limit` (a wall-clock speed bound). Where {@link WALL_CLOCK_ASSERTS} is off, the bound is ten times
 * looser rather than gone, so a change that makes the work grow without bound (quadratic, or a budget that no longer
 * stops) still fails there.
 */
export function expectFasterThan(actual: number, limit: number, what: string): void {
  expect(actual, what).toBeLessThan(WALL_CLOCK_ASSERTS ? limit : limit * 10);
}
