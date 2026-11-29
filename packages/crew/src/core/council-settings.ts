// Council settings (operator ruling 2026-10-11, wicked-core#888): how many seats a council
// convenes (`councilSize`, default 3, drawn at random from the run's eligible seats) and how far
// apart its seat spawns are (`councilSpawnStaggerMs`, default 3000).
//
// The daemon exports both as env through the Advanced settings table (core/env-settings.ts,
// crew#2013) at boot and on every settings change, and the engine reads the env per council
// (`wicked_council::pick::{council_size, spawn_stagger}`), so a change is live on the next council
// with no restart. An absent setting deletes the variable the daemon wrote and the engine's default
// holds; a value the host environment set is left alone (it used to be deleted at boot).

export const COUNCIL_SIZE_ENV = 'WICKED_COUNCIL_SIZE';
export const COUNCIL_STAGGER_ENV = 'WICKED_COUNCIL_SPAWN_STAGGER_MS';

export const COUNCIL_SIZE_MIN = 1;
export const COUNCIL_SIZE_MAX = 9;
export const COUNCIL_STAGGER_MAX_MS = 30_000;

/** A valid `councilSize`: an integer 1..9. */
export function isCouncilSize(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= COUNCIL_SIZE_MIN && v <= COUNCIL_SIZE_MAX;
}

/** A valid `councilSpawnStaggerMs`: an integer 0..30000. */
export function isCouncilStaggerMs(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= COUNCIL_STAGGER_MAX_MS;
}

