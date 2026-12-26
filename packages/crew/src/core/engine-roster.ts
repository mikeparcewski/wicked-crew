/**
 * The roster crew hands the ENGINE (`LaunchOptions.clisJson`) vs the roster crew serves the STUDIO
 * (`GET /roster`) — one seat, two audiences, and the fields must not leak across (wave 6, the crew
 * half of F-7R2-006).
 *
 * `GET /roster` decorates every registry seat with crew's own readings: runtime `health`
 * (`{status: 'active', since, lastErrorAt?}` — seat-health.ts; `inactive` is no longer produced), `signed_in`, `auth`,
 * `free_tier(_source)`, `council_eligible` + `council_ineligible_reason` (seat-standing.ts;
 * `council_bench` is gone — R5b — though the stripper below still names it, so a seat from an older
 * daemon's roster cannot round-trip it into the engine). The studio's launch form round-trips those seats into `clisJson` verbatim,
 * which was fine while the engine ignored every unknown field — but the wave-6 engine grew its own
 * `AgenticCli.health: Option<SeatHealth {usable: bool, reason?}>` (the launcher's usability verdict
 * that benches a seat for the run). Same key, different shape: a round-tripped crew `health`
 * (`{status: …}`) would fail the engine's deserializer with "missing field `usable`" and refuse the
 * launch. So the boundary translates:
 *
 *  - crew's standing fields are STRIPPED (they are the studio's, not the engine's);
 *  - `council_eligible` + `work_eligible` become the engine's `health` (crew#916, wicked-core#572:
 *    the seat's two roles are independent, so neither alone benches it): either `true` ⇒
 *    `{usable: true}` (the engine reads the record's own `enabled_for_council` /
 *    `seat_eligible_for_work` for which role); neither `true` and one `false` (the daemon serves both,
 *    so: both `false`) ⇒ `{usable: false, reason}` — the seat
 *    is BENCHED for the run (never convened, never a failover or judge target, named in
 *    `unitDistributed.degradedReason`); otherwise no `health` (unknown — the engine treats the seat
 *    as eligible until it fails authentication in the run);
 *  - a seat that already carries an ENGINE-shaped `health` (`usable` is a boolean) is kept as sent.
 *
 * An engine predating the field ignores `health` (the `AgenticCli` deserializer has no
 * `deny_unknown_fields`), so the stamp is additive there and effective on the wave-6 engine.
 */

import type { CampaignDef } from './types.js';
import { managedSeatProvider } from './managed-seat-key.js';

/** The crew-only readings `GET /roster` adds to a registry seat — never handed to the engine. */
export const CREW_ONLY_SEAT_FIELDS: ReadonlySet<string> = new Set([
  'seat_defaults',
  // F-W1-005: the daemon's chat admission verdict — the studio picker's source of truth, not an
  // engine field.
  'chat_admission',
  // wicked-core#976: the engine's own host-floor bench, read back for the studio — the engine
  // recomputes it at launch.
  'host_floor_bench',
  'host_floor_unknown',
  // IG1-crew-1: the governance mode crew reads per seat (seat-governance.ts) — a crew reading,
  // never stamped into the engine's roster.
  'governance_mode',
  'health',
  'signed_in',
  'sign_in',
  'sign_in_on',
  'auth',
  'free_tier',
  'free_tier_source',
  'council_eligible',
  'council_ineligible_reason',
  'council_bench',
  // crew#916 (api-types 0.129.0): the work role's reading, beside the council's.
  'work_eligible',
  'work_ineligible_reason',
  // DES-seats-page A1–A6 (api-types 0.115.0): the Agents page's readings — crew's, never the
  // engine's (`version` and `account` would otherwise look like record fields a future engine owns).
  'version',
  'compatibility',
  'account',
  'recent_bench',
  'work_admission',
  'qe_reviewer',
  'issues',
]);

/** Every reading rosterWithStanding adds over a registry record; a reshape takes these from the current roster. */
export const SEAT_STANDING_FIELDS: ReadonlySet<string> = new Set([
  ...CREW_ONLY_SEAT_FIELDS,
  'auth_source',
  'auth_evidence',
  'probed_at',
  'login_check',
  'login_note',
  'seat_image_unavailable',
  'version_pin',
  'benchedUntil',
  'benchReason',
]);

/** The engine's `AgenticCli.health` (wicked-core `SeatHealth`, wave 6). */
export interface EngineSeatHealth {
  usable: boolean;
  reason?: string;
}

function isEngineHealth(v: unknown): v is EngineSeatHealth {
  return typeof v === 'object' && v !== null && typeof (v as { usable?: unknown }).usable === 'boolean';
}

/** `seatStanding`'s council reason when only the role flag holds (no gate). */
const COUNCIL_ROLE_ONLY_REASON = 'not enabled for council';

/** wicked-core#572: a seat whose record takes NEITHER role — no ballot, no work. */
function hasNoRole(seat: Record<string, unknown>): boolean {
  return seat['enabled_for_council'] === false && seat['seat_eligible_for_work'] === false;
}

/**
 * The SHORT bench reason the engine renders inline — `"codex (signed out — launcher)"` in
 * `unitDistributed.degradedReason` — derived from the standing readings themselves (seat-standing.ts
 * `seatStanding` decides `council_eligible` / `work_eligible`; this names the one cause in two or
 * three words), falling back to the first clause of the standing's own reason for a cause this table
 * does not know (a shared gate — signed out, benched — leads both reasons, so the council's is the
 * gate's whenever one holds).
 */
export function shortBenchReason(seat: Record<string, unknown>): string | undefined {
  if (seat['auth'] === 'signed_out') return 'signed out';
  // (R5 / R5b, DES-L3 PR-3D) The `inactive` health flip and the crew council-count bench are
  // gone — the engine's per-run ballot ledger is the one bench; a stale client's `council_bench`
  // is still stripped by CREW_ONLY_SEAT_FIELDS, never read.
  // crew#1087: an active gate leads the role words, as in `seatStanding`; the standing's own
  // role-only council sentence is not a gate, so a no-role seat with no gate gets the combined one.
  const verbose = seat['council_ineligible_reason'];
  if (typeof verbose === 'string' && verbose.trim() !== '' && verbose !== COUNCIL_ROLE_ONLY_REASON) {
    return verbose.split(/\s+—\s+|;\s+/, 1)[0]!.trim().slice(0, 80);
  }
  if (hasNoRole(seat)) return 'not enabled for council or work';
  if (typeof verbose === 'string' && verbose.trim() !== '') {
    return verbose.split(/\s+—\s+|;\s+/, 1)[0]!.trim().slice(0, 80);
  }
  return undefined;
}

/** One seat translated for the engine (see the module doc). Non-object entries pass through so the
 *  engine reports its own parse error rather than crew inventing one. */
export function toEngineSeat(seat: unknown): unknown {
  if (typeof seat !== 'object' || seat === null || Array.isArray(seat)) return seat;
  const s = seat as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (!CREW_ONLY_SEAT_FIELDS.has(k)) out[k] = v;
  }
  if (isEngineHealth(s['health'])) out['health'] = s['health'];
  // crew#916: one role the standing confirms is enough to keep the seat; it is benched when no role
  // is confirmed and the standing refused one (a reading that names one role only — a client
  // predating `work_eligible` — fails closed, as it did before the split).
  if (s['council_eligible'] === true || s['work_eligible'] === true) {
    out['health'] = { usable: true } satisfies EngineSeatHealth;
  } else if (s['council_eligible'] === false || s['work_eligible'] === false) {
    const reason = shortBenchReason(s);
    out['health'] = {
      usable: false,
      ...(reason !== undefined ? { reason } : {}),
    } satisfies EngineSeatHealth;
  }
  return out;
}

/** Translate a whole roster. */
export function toEngineRoster(seats: readonly unknown[]): unknown[] {
  return seats.map(toEngineSeat);
}

/**
 * Translate a `clisJson` string for the engine. A string that does not parse to a JSON array is
 * returned UNCHANGED — the engine's own "invalid clisJson" refusal is the honest answer, not a
 * crew-side rewrite of something crew could not read.
 */
export function engineRosterJson(clisJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(clisJson);
  } catch {
    return clisJson;
  }
  if (!Array.isArray(parsed)) return clisJson;
  return JSON.stringify(toEngineRoster(parsed));
}

/** The reason an unverified login gives for being left out of the independence check (crew#2230). */
export const UNVERIFIED_LOGIN_BENCH = 'login unverified';

/**
 * (crew#2230) Leave every built-in seat whose login is `unknown` (never signed in: its credential file is not there; it is
 * benched only after its first refused turn) out of the roster's independent checkers: both its role flags read
 * ineligible with the reason {@link UNVERIFIED_LOGIN_BENCH}, so {@link toEngineSeat} sends the engine
 * `health.usable: false`. A seat nobody has verified is not an independent check; the stand-in question is asked about
 * what is left, as it is for a signed-out seat. Roster JSON that is not an array passes through unchanged.
 */
export function benchUnverifiedSeats(clisJson: string, keep?: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(clisJson);
  } catch {
    return clisJson;
  }
  if (!Array.isArray(parsed)) return clisJson;
  return JSON.stringify(
    parsed.map((seat: unknown) => {
      if (typeof seat !== 'object' || seat === null || Array.isArray(seat)) return seat;
      const s = seat as Record<string, unknown>;
      if (!isUnverifiedBuiltin(s) || s['key'] === keep) return seat;
      return { ...s, council_eligible: false, work_eligible: false, council_ineligible_reason: UNVERIFIED_LOGIN_BENCH, work_ineligible_reason: UNVERIFIED_LOGIN_BENCH };
    }),
  );
}

/**
 * The built-in seats whose sign-in crew reads from a credential file (`seat-signin.ts` `signedInHeuristic`): there
 * `unknown` means the login was looked for and not found. A custom seat or a named instance has no such rule, so its
 * `unknown` is "nothing can tell" and says nothing against it: it keeps counting as it did.
 */
export const BUILTIN_SIGNIN_SEATS: ReadonlySet<string> = new Set(['claude', 'codex', 'copilot', 'opencode', 'pi', 'agy']);

function isUnverifiedBuiltin(s: Record<string, unknown>): boolean {
  return s['auth'] === 'unknown' && typeof s['key'] === 'string'
    && BUILTIN_SIGNIN_SEATS.has(managedSeatProvider(s['key']) ?? s['key']);
}

/** (crew#2237, crew#2283) How the engine words its own up-front launch refusal ("the `apps-turn` launch is refused: ..."); the
 *  Apps store answers it as a 409 and the turn launcher names the seats left out. A contract test reads it out of the engine. */
export const ENGINE_LAUNCH_REFUSED: RegExp = /\blaunch is refused\b/;

/** (crew#2283) The roster an Apps TURN launches with: one named place for the turn's thresholds. */
export function benchForAppsTurn(clisJson: string): string {
  return benchUnverifiedForApps(clisJson, APPS_TURN_MIN_OTHERS, APPS_TURN_STRICT_BENCH);
}

/** (crew#2283) The built-in seats an Apps TURN benches as soon as one other seat can take work: a seat that cannot be a checker on its own word. */
export const APPS_TURN_STRICT_BENCH: readonly string[] = ['agy'];
/** (crew#2237) A publish's forced QE step needs ONE signed-in seat that built none of the turns. */
export const APPS_PUBLISH_MIN_OTHERS = 1;
/** (crew#2236, crew#2283) A turn needs a builder, a distinct reviewer AND a judge; see {@link benchUnverifiedForApps}. */
export const APPS_TURN_MIN_OTHERS = 3;

/**
 * (crew#2237, crew#2283) The launch roster of an Apps run (a build turn or a publish). A seat whose login nobody verified
 * (`auth: 'unknown'`) is benched only after its first refused turn, so a reviewer/judge or a publish's forced QE step could
 * be handed it first and lose the pass. It is left out here only while at least `minOthers` other seats can take work.
 *
 * A PUBLISH passes {@link APPS_PUBLISH_MIN_OTHERS} (one): its forced QE step needs one signed-in seat that built none of the
 * turns, and a short roster is covered by the person's stand-in consent (core#1974) or refused up front.
 *
 * A TURN passes {@link APPS_TURN_MIN_OTHERS} (three: builder, reviewer and judge), because `unknown` is also what a seat
 * reads when its launch-time probe was inconclusive (a slow `claude auth status`), or its login lives in a keychain crew
 * cannot read: benching such a seat next to one verified seat would refuse a launch that works (crew#2236 review). That
 * trade is kept. The seats in `strictKeys` ({@link APPS_TURN_STRICT_BENCH}: agy, which reads `unknown` until a credential
 * file exists) are benched as soon as ONE other seat can take work, so claude plus a never-signed-in agy is refused up front by
 * the engine (crew#2283), not after a build. Accepted trade: an agy whose login lives only in a keyring reads `unknown` too, and
 * is benched next to one verified seat (the refusal says its login is not verified, not that it never signed in).
 */
export function benchUnverifiedForApps(clisJson: string, minOthers: number, strictKeys: readonly string[] = []): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(clisJson);
  } catch {
    return clisJson;
  }
  if (!Array.isArray(parsed)) return clisJson;
  const usable = (s: unknown): boolean => {
    if (typeof s !== 'object' || s === null || Array.isArray(s)) return false;
    const r = s as Record<string, unknown>;
    if (isUnverifiedBuiltin(r)) return false;
    return r['council_eligible'] !== false || r['work_eligible'] !== false;
  };
  const others = parsed.filter(usable).length;
  if (others >= minOthers) return benchUnverifiedSeats(clisJson);
  if (others < 1 || strictKeys.length === 0) return clisJson;
  return JSON.stringify(
    parsed.map((seat: unknown) => {
      if (typeof seat !== 'object' || seat === null || Array.isArray(seat)) return seat;
      const r = seat as Record<string, unknown>;
      if (!isUnverifiedBuiltin(r) || !strictKeys.includes(String(r['key']))) return seat;
      return { ...r, council_eligible: false, work_eligible: false, council_ineligible_reason: UNVERIFIED_LOGIN_BENCH, work_ineligible_reason: UNVERIFIED_LOGIN_BENCH };
    }),
  );
}

/**
 * (crew#2283) The seats {@link benchUnverifiedSeats} left out of a roster, each with the reason, for a stop that names the
 * real cause ("agy: login unverified"), not only one seat's sign-in.
 */
export function benchedSeatReasons(clisJson: string): Array<{ key: string; reason: string }> {
  try {
    const parsed: unknown = JSON.parse(clisJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((s: unknown) => {
      if (typeof s !== 'object' || s === null || Array.isArray(s)) return [];
      const r = s as Record<string, unknown>;
      return r['work_ineligible_reason'] === UNVERIFIED_LOGIN_BENCH && typeof r['key'] === 'string' ? [{ key: r['key'], reason: UNVERIFIED_LOGIN_BENCH }] : [];
    });
  } catch {
    return [];
  }
}

/** Whether the roster carries a seat {@link benchUnverifiedSeats} leaves out. */
export function hasUnverifiedSeat(clisJson: string, keep?: string): boolean {
  try {
    const parsed: unknown = JSON.parse(clisJson);
    return Array.isArray(parsed) && parsed.some((s) => typeof s === 'object' && s !== null && isUnverifiedBuiltin(s as Record<string, unknown>) && (s as Record<string, unknown>)['key'] !== keep);
  } catch {
    return false;
  }
}

/**
 * Translate a `CampaignDef` for the engine (F-086). Every node's `run_spec.clis` goes through
 * {@link toEngineRoster} — the ONLY seat list the def carries (`CampaignDef` has no def-level
 * roster; `campaigns/plan.ts` stamps the roster per node). `CoreAdapter.launchCampaign` used to
 * `JSON.stringify(def)` verbatim, so a def built from `rosterWithStanding()` (`POST /testing/recon`)
 * reached core-ts ≥ 0.7.22 (wicked-core#449) with crew's `health {status}` intact and the engine
 * refused it ("defJson is not a valid CampaignDef: missing field `usable`") — the campaign seam now
 * translates exactly as `launchRun` does through {@link engineRosterJson}.
 *
 * Non-mutating: the caller's def, nodes and run_specs are left as built (the route's audit record
 * and the recon response read them after the launch). A node whose `clis` is not an array passes
 * through unchanged so the engine reports its own parse error, the {@link engineRosterJson} rule.
 */
export function engineCampaignDef(def: CampaignDef): CampaignDef {
  return {
    ...def,
    nodes: def.nodes.map((node) => ({
      ...node,
      run_spec: {
        ...node.run_spec,
        clis: Array.isArray(node.run_spec.clis) ? toEngineRoster(node.run_spec.clis) : node.run_spec.clis,
      },
    })),
  };
}

/** `POST /runs` 409 `code` when the engine refuses a launch for want of an eligible seat (crew#556). */
export const NO_ELIGIBLE_SEAT_CODE = 'no_eligible_seat' as const;

/** The remedy in operator terms — the engine's own closing clause, plus where the standing shows. */
export const NO_ELIGIBLE_SEAT_REMEDY =
  'Sign a seat in (or add one to the roster) and launch again — GET /api/v1/roster shows each ' +
  "seat's standing and why it is not council-eligible.";

/**
 * wicked-core#461's typed `NoEligibleSeat` intake refusal, as its Display reaches crew through the
 * napi rejection: `no eligible seat for <run>: <benched> — sign a seat in, or add one, before
 * launching`. The engine raises it synchronously at `launch_run` when the plan needs a seat and every
 * seat of a non-empty roster was benched by the launcher (`health.usable: false` — crew's
 * `council_eligible: false`, stamped by {@link toEngineRoster}); nothing is persisted, nothing
 * reaches the wire. The napi seam carries only the message, so the recogniser is the message's
 * shape (the `isEngineStateHomeRefusal` rule); a message of any other shape is not this refusal.
 */
export function parseNoEligibleSeat(message: string): { runId: string; benched: string } | null {
  const m = /^no eligible seat for (\S+): (.+?) — sign a seat in, or add one, before launching$/s.exec(
    message.trim(),
  );
  return m === null ? null : { runId: m[1]!, benched: m[2]! };
}

/** The typed 409 body (`NoEligibleSeatBody` in wicked-crew-api-types) for a recognised refusal. */
export function noEligibleSeatBody(
  message: string,
  refused: { runId: string; benched: string },
): {
  error: string;
  code: typeof NO_ELIGIBLE_SEAT_CODE;
  runId: string;
  benched: string;
  remedy: string;
} {
  return {
    error: message,
    code: NO_ELIGIBLE_SEAT_CODE,
    runId: refused.runId,
    benched: refused.benched,
    remedy: NO_ELIGIBLE_SEAT_REMEDY,
  };
}

/** The seat keys of a roster the ENGINE would convene — every seat with a role and not benched by its `health`. */
export function eligibleSeatKeys(seats: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const seat of toEngineRoster(seats)) {
    if (typeof seat !== 'object' || seat === null) continue;
    const s = seat as Record<string, unknown> & { key?: unknown; health?: unknown };
    if (typeof s.key !== 'string') continue;
    // crew#916: dropped only with NEITHER role — a work-only or ballot-only seat is convened.
    if (hasNoRole(s)) continue;
    if (isEngineHealth(s.health) && !s.health.usable) continue;
    out.push(s.key);
  }
  return out;
}
