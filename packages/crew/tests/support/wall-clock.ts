import { expect } from 'vitest';

/**
 * Whether a test may assert a wall-clock speed here. Not in CI on macOS: GitHub's macOS runners are shared VMs whose
 * timing swings several-fold, and crew main went red there on speed bounds alone (watch-registry's offer() p99,
 * 106.5 µs against 50; chat-history-attachments' inflate budget, 1122 ms against 1000). Linux CI and local runs keep
 * the bound; everywhere, the behaviour the test checks still runs.
 */
export const WALL_CLOCK_ASSERTS = !(process.env['CI'] !== undefined && process.platform === 'darwin');

/** `actual` is under `limit` (a wall-clock speed bound), where {@link WALL_CLOCK_ASSERTS} allows one. */
export function expectFasterThan(actual: number, limit: number, what: string): void {
  if (WALL_CLOCK_ASSERTS) expect(actual, what).toBeLessThan(limit);
}
