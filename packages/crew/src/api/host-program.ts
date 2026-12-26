/**
 * Naming or starting a program on the daemon host is a human operator's act (crew#1323).
 *
 * A non-human bearer (`agent`, `system`, `plugin`) may launch GOVERNED work: crew's own seats and the workflows a
 * person saved. It may not name the command that runs. Whole routes that start a host program are refused in
 * `auth.ts` (`HUMAN_ONLY_RULES`); this file holds the rule for routes where only a FIELD names one:
 *  - a plan or preset step's `executor` (the engine runs a Tool step's `cmd` as the daemon's user, outside any jail),
 *  - a campaign scenario's `tool`,
 *  - an approve of a CONSENT gate, which runs a program on this host (an install) and marks the step as a person's
 *    decision (`install-consent.ts` then gives it a person's rights),
 *  - a `clisJson` seat record, whose `headless_invocation` / `binary` / `acp` the engine launches as sent.
 * With auth off every caller is the local person, so nothing here changes local mode.
 */

import type { Actor } from '../core/types.js';
import { isHumanOperator } from './watch-routes.js';

export const HOST_PROGRAM_HUMAN_ONLY = 'host_program_human_only';

/** The 403 body for `what` (a verb phrase), or `null` when `actor` may do it. */
export function hostProgramRefusal(actor: Actor, what: string): { error: string; code: string } | null {
  if (isHumanOperator(actor)) return null;
  return { error: `only a human operator can ${what}; you are ${actor.kind}/${actor.trust}`, code: HOST_PROGRAM_HUMAN_ONLY };
}

/** The refusal when a non-human's plan or preset has a step that carries an `executor` (the step's own command). */
export function planProgramRefusal(actor: Actor, steps: ReadonlyArray<Record<string, unknown>>): { error: string; code: string } | null {
  if (!steps.some((s) => s['executor'] !== undefined && s['executor'] !== null)) return null;
  return hostProgramRefusal(actor, "name a program for a step to run on the daemon host (a step's executor)");
}

/** The gate kind and the unit gate of a step that runs only after a person says yes (wicked-core `ConsentBefore`). */
const CONSENT_GATE_KIND = 'consent';
const CONSENT_UNIT_GATE = 'consent_before';

/**
 * The refusal when a non-human's answer would APPROVE an open consent gate, whatever words it uses: a plain approve
 * takes the plan's default choice. Judged by the gate, never by a `consent:<id>` action, because a loop's `repeat`
 * gate takes the same words and starts nothing new. A retry gate on the consented unit re-runs it, so it counts too.
 * A gate whose kind neither the record nor the unit tells is refused.
 */
export function consentRefusal(actor: Actor, gateKind: string | undefined, unitGate: unknown): { error: string; code: string } | null {
  if (gateKind === CONSENT_GATE_KIND || unitGate === CONSENT_UNIT_GATE) {
    return hostProgramRefusal(actor, 'approve a step that installs or runs a program on the daemon host (a consent gate)');
  }
  if (gateKind === undefined && unitGate === undefined) {
    return hostProgramRefusal(actor, 'approve this gate, because its kind could not be read and it may install a program on the daemon host');
  }
  return null;
}

/** Of the open gate rows of one unit, the kind an answer is judged by: consent when any row says so, as the engine does. */
export function openGateKind(kinds: readonly unknown[], newest: unknown): string | undefined {
  if (kinds.includes(CONSENT_GATE_KIND)) return CONSENT_GATE_KIND;
  return typeof newest === 'string' && newest !== '' ? newest : undefined;
}

/** The role flags a caller may turn OFF on a seat it names; every other field is the daemon's own. */
const ROLE_FLAGS = ['enabled_for_council', 'seat_eligible_for_work', 'council_eligible', 'work_eligible'] as const;

/**
 * The seats a caller's `clisJson` launches. A person's passes unchanged. For anyone else each seat is looked up by
 * `key` in the daemon's `roster` and the daemon's record is used, so a changed command never reaches the engine. A
 * seat the daemon does not have, or a `clisJson` that is not a list of keyed seats, is a 400.
 */
export function rosterForActor(
  actor: Actor,
  clisJson: string,
  roster: () => readonly unknown[],
): { clisJson: string } | { refusal: { error: string } } {
  if (isHumanOperator(actor)) return { clisJson };
  let sent: unknown;
  try {
    sent = JSON.parse(clisJson);
  } catch {
    sent = null;
  }
  if (!Array.isArray(sent)) return { refusal: { error: 'clisJson must be a JSON array of roster seats' } };
  const own = new Map((roster() as Array<Record<string, unknown>>).map((s) => [s['key'], s]));
  const seats: Array<Record<string, unknown>> = [];
  for (const seat of sent as Array<Record<string, unknown> | null>) {
    const key = seat?.['key'];
    const record = typeof key === 'string' ? own.get(key) : undefined;
    if (record === undefined) {
      return { refusal: { error: 'clisJson names a council seat that is not available in the current roster — check GET /roster for available seats and omit clisJson to use the default' } };
    }
    const off = ROLE_FLAGS.filter((f) => seat![f] === false).map((f) => [f, false] as const);
    seats.push({ ...record, ...Object.fromEntries(off) });
  }
  return { clisJson: JSON.stringify(seats) };
}
