/**
 * The seat pool for BACKGROUND work the daemon starts on its own (the distil of a finished run, the scheduled Learn
 * refresh): the same rules new work follows, in one place, so a seat the person turned off is never put to work they
 * did not ask for.
 *
 * Rule order (each narrows the pool; none ever widens it):
 *   1. `newWorkSeats` (Agents > "Use <seat> for new work"): read strictly. UNREADABLE or invalid = FAIL CLOSED: no seat.
 *   2. The base pool: with no pick, the DEFAULT launch rule (`defaultLaunchRoster`: no opt-in seat such as OpenCode unless it
 *      is the only seat that can work); with a pick, exactly the picked seats (naming an opt-in seat is the opt-in).
 *   3. Exclusions and standing, per seat: a seat the person excluded or that cannot work now is dropped
 *      (`work_eligible: false`, a health status other than `active`, an unnamed or non-string key). The right to vote
 *      (`council_eligible`) decides only for a seat whose reading does not say if it may work (crew#2369).
 *   The distil adds a governance rule on top (the distil seat must not be a builder of the run it reads); that rule belongs
 *   to the caller, which knows the run.
 * An empty pool is a REASON, not a fallback: callers park or refuse the work with it; an excluded seat is never launched.
 */
import { defaultLaunchRoster } from './opt-in-seats.js';

export type NewWorkSeatsReader = () => Promise<readonly string[] | null>;

export interface BackgroundSeatPool {
  /** The seats background work may use, in roster order. */
  seats: Array<Record<string, unknown>>;
  /** Why the pool is empty (`null` when it is not). */
  why: string | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Why one seat cannot take background work, or `null` when it can. */
export function seatExclusion(seat: Record<string, unknown>): string | null {
  if (typeof seat['key'] !== 'string' || seat['key'] === '') return 'no seat key';
  const told = (reason: unknown, fallback: string): string => (typeof reason === 'string' && reason !== '' ? reason : fallback);
  if (seat['work_eligible'] === false) return told(seat['work_ineligible_reason'], 'not eligible for work');
  if (seat['work_eligible'] === undefined && seat['council_eligible'] === false) {
    return told(seat['council_ineligible_reason'], 'not eligible (signed out, turned off or benched)');
  }
  const health = seat['health'];
  if (isRecord(health) && typeof health['status'] === 'string' && health['status'] !== 'active') return `health ${health['status']}`;
  return null;
}

export async function backgroundSeatPool(roster: readonly unknown[], readPicked?: NewWorkSeatsReader): Promise<BackgroundSeatPool> {
  let picked: readonly string[] | null = null;
  if (readPicked !== undefined) {
    try {
      picked = await readPicked();
    } catch (err) {
      // Fail closed: a setting that cannot be read cannot be honoured, so no seat is used.
      return { seats: [], why: `crew cannot read which seats new work may use (${err instanceof Error ? err.message : String(err)}), so it uses none` };
    }
  }
  const seats = roster.filter(isRecord);
  const base = picked === null ? defaultLaunchRoster(seats) : seats.filter((s) => typeof s['key'] === 'string' && picked.includes(s['key']));
  const usable = base.filter((s) => seatExclusion(s) === null);
  if (usable.length > 0) return { seats: usable, why: null };
  const why =
    picked !== null && picked.length === 0 ? 'new work is turned off for every seat (newWorkSeats is an empty list)'
    : base.length === 0 ? (picked === null ? 'no seat is available for background work' : `none of the seats chosen for new work (${picked.join(', ')}) is on this daemon`)
    : `every seat allowed for background work is unavailable (${base.map((s) => `${String(s['key'])}: ${seatExclusion(s) ?? 'ok'}`).join('; ')})`;
  return { seats: [], why };
}
