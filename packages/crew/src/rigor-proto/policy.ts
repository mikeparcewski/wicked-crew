/**
 * PROTOTYPE (branch proto/rigor-onecli, never merged; behind WICKED_PROTO_RIGOR=1): the pure half of the rigor layer.
 *
 * Three things, all pure functions so the floor rule and the independence rule are testable without a daemon:
 *   1. the assurance CLASSES a role can be required to meet, and the MINIMUM (floor) a workflow/org policy sets;
 *   2. `planReadiness`: ONE resolver over the as-launched roster that says, per planned role, whether it can be filled
 *      to the class the effective requirement demands, and if not an ACTIONABLE STOP naming exactly what is missing;
 *   3. the Auto engine: starts at the lowest level the floor allows and escalates only on listed deterministic
 *      triggers; it never goes below the floor, and a missing seat is never a trigger (it narrows choices).
 *
 * Evidence classes (design c-des-rigor 2.1): E0 machine, E1 self, E2 labelled stand-in, E3 independent, E4 operator.
 * Rules this file enforces:
 *   - FLOOR: effective requirement = the stricter of (workflow, org policy, profile). A profile, Auto or consent can
 *     never make it lower than the workflow/org minimum.
 *   - INDEPENDENCE: only a usable seat that is NOT a party (did not author the work) fills a role as E3. A stand-in
 *     (a labelled fresh session of a party seat) is E2 and satisfies only `labelled_ok` or below; self is E1.
 *     Consent relaxes `labelled_ok` roles; it never satisfies `independent`.
 */

export const CLASSES = ['checks_only', 'self_ok', 'labelled_ok', 'independent'] as const;
export type AssuranceClass = (typeof CLASSES)[number];
export type EvidenceClass = 'E0' | 'E1' | 'E2' | 'E3' | 'E4';
export const LEVELS = ['light', 'standard', 'high', 'highest'] as const;
export type Level = (typeof LEVELS)[number];
export type Profile = 'auto' | 'low' | 'medium' | 'high';
export type RoleId = 'builder' | 'reviewer' | 'judge' | 'qe';
export type FloorSource = 'workflow' | 'org' | 'engine' | 'profile' | 'none';

export const classRank = (c: AssuranceClass): number => CLASSES.indexOf(c);
export const stricter = (a: AssuranceClass, b: AssuranceClass): AssuranceClass => (classRank(a) >= classRank(b) ? a : b);
export const levelRank = (l: Level): number => LEVELS.indexOf(l);
export const maxLevel = (a: Level, b: Level): Level => (levelRank(a) >= levelRank(b) ? a : b);

/** The class an evidence class can satisfy: E3 satisfies everything, E2 up to labelled_ok, E1 up to self_ok, E0 checks_only. */
export function satisfies(e: EvidenceClass, needs: AssuranceClass): boolean {
  if (e === 'E3') return true;
  if (e === 'E2') return classRank(needs) <= classRank('labelled_ok');
  if (e === 'E1') return classRank(needs) <= classRank('self_ok');
  if (e === 'E0') return needs === 'checks_only';
  return false; // E4 (operator judgment) is never a policy-satisfying class here: it is a labelled override, not a fill
}

export type Requirements = Partial<Record<RoleId, AssuranceClass>>;
export interface RigorPolicy {
  /** What the workflow itself declares (the engine's own rules): never lowered. */
  workflow: Record<string, Requirements>;
  /** Organisation policy (the new declaration "independent review required"): never lowered by profile, Auto or consent. */
  org: Record<string, Requirements>;
}

/** Built-in workflow minimums, from what the engine already refuses today (apps/turns.ts landing check; QE is never a stand-in). */
export const BUILTIN_WORKFLOW_MINIMUM: Record<string, Requirements> = {
  'apps-turn': { builder: 'self_ok', reviewer: 'independent', judge: 'labelled_ok' },
  // the engine's publish rule as of main with crew#2271: the forced QE runs on a seat that built none of the turns; the QE's judge may be a LABELLED stand-in
  // under the person's consent (0.28.2 refused with "1 such seat" instead). An org/workflow policy can still require the judge independent.
  'apps-publish': { builder: 'self_ok', qe: 'independent', judge: 'labelled_ok' },
  chat: { builder: 'self_ok' },
};

export function requirementsFor(policy: RigorPolicy, workflow: string, role: RoleId): { cls: AssuranceClass; source: FloorSource } | null {
  // The STRICTEST of the built-in minimum, a configured workflow requirement and org policy, per role: a configured override can only add, never replace the built-in floor.
  const builtin = BUILTIN_WORKFLOW_MINIMUM[workflow]?.[role];
  const w0 = policy.workflow[workflow]?.[role];
  const w = builtin !== undefined && w0 !== undefined ? stricter(builtin, w0) : (w0 ?? builtin);
  const o = policy.org[workflow]?.[role];
  if (w === undefined && o === undefined) return null;
  if (w !== undefined && o !== undefined) return classRank(o) > classRank(w) ? { cls: o, source: 'org' } : { cls: w, source: 'workflow' };
  return o !== undefined ? { cls: o, source: 'org' } : { cls: w!, source: 'workflow' };
}

/** Roles a policy declares for a workflow that this prototype does not plan, so cannot enforce: reported, never silently dropped. */
export function unenforcedRoles(policy: RigorPolicy, workflow: string): RoleId[] {
  const planned = new Set(PLANNED_ROLES[workflow] ?? []);
  const declared = new Set([...Object.keys(policy.workflow[workflow] ?? {}), ...Object.keys(policy.org[workflow] ?? {})] as RoleId[]);
  return [...declared].filter((r) => !planned.has(r) && r !== 'builder');
}

/** The roles in each workflow's own words. */
const ROLE_LABEL: Record<string, Record<string, string>> = {
  'apps-turn': { reviewer: 'the turn reviewer', judge: 'the judge' },
  'apps-publish': { qe: 'the forced QE check', judge: "the QE's judge", reviewer: "the QE's reviewer" },
};
export const PLANNED_ROLES: Record<string, RoleId[]> = {
  'apps-turn': ['builder', 'reviewer', 'judge'],
  'apps-publish': ['qe', 'judge'],
  chat: ['builder'],
};

/** The class a profile level asks for on OPTIONAL review (before the floor is applied). */
export const LEVEL_CLASS: Record<Level, AssuranceClass> = { light: 'self_ok', standard: 'labelled_ok', high: 'independent', highest: 'independent' };
/** The lowest level whose requested class is at least `c`: the floor expressed as a level. */
export function levelFor(c: AssuranceClass): Level {
  return c === 'independent' ? 'high' : c === 'labelled_ok' ? 'standard' : 'light';
}

export interface ProfileSpec { id: Profile; start: Level; ceiling: Level }
/** Auto starts lean and may rise to `high`; `highest` is reached only through policy (never selectable). */
export const PROFILES: Record<Profile, ProfileSpec> = {
  auto: { id: 'auto', start: 'light', ceiling: 'high' },
  low: { id: 'low', start: 'light', ceiling: 'standard' },
  medium: { id: 'medium', start: 'standard', ceiling: 'high' },
  high: { id: 'high', start: 'high', ceiling: 'highest' },
};

/** `signIn`: where the Studio session CAN sign this seat in (the roster's own `sign_in_on`); null = it cannot (a terminal login). */
export interface RosterSeat { key: string; usable: boolean; verified: boolean; signable: boolean; signIn?: 'host' | 'container' | null }
/** Read the daemon's own roster rows (GET /roster: key, auth, work_eligible) into the resolver's seats. */
export function seatsFromRoster(rows: unknown): RosterSeat[] {
  if (!Array.isArray(rows)) return [];
  const out: RosterSeat[] = [];
  for (const r of rows) {
    if (typeof r !== 'object' || r === null) continue;
    const o = r as Record<string, unknown>;
    if (typeof o['key'] !== 'string') continue;
    const auth = o['auth'];
    out.push({ key: o['key'], usable: seatUsable(o), verified: auth === 'signed_in', signable: auth === 'signed_out' || auth === 'unknown', signIn: o['sign_in_on'] === 'host' || o['sign_in_on'] === 'container' ? (o['sign_in_on'] as 'host' | 'container') : null });
  }
  return out;
}

/** ONE usability predicate: the resolver's `usable` and the dispatcher's pool are both this. A seat is usable only when its login is read as signed in AND the engine did not rule it out of work. */
export function seatUsable(row: Record<string, unknown>): boolean {
  return row['auth'] === 'signed_in' && row['work_eligible'] !== false;
}

/** The roster handed to the ENGINE for a prototype Apps launch: exactly the seats `planReadiness` counts. No thresholds (the 0.28.2 three-seat bench rule and the publish minOthers rule are replaced by this one predicate). */
export function eligibleRosterJson(clisJson: string): string {
  try {
    const rows: unknown = JSON.parse(clisJson);
    if (!Array.isArray(rows)) return clisJson;
    return JSON.stringify(rows.filter((r) => typeof r === 'object' && r !== null && seatUsable(r as Record<string, unknown>)));
  } catch { return clisJson; }
}

export interface Consent { scope: 'job' | 'always'; by: string }

export interface RoleReadiness {
  role: RoleId;
  required: AssuranceClass;
  floor: AssuranceClass | null;
  floorSource: FloorSource;
  requestedByProfile: AssuranceClass;
  /** The best evidence class the roster can supply for this role. */
  best: EvidenceClass;
  fill: { seat: string | null; evidence: EvidenceClass; counted_as_independent: boolean } | null;
  state: 'ready' | 'substitute' | 'blocked';
}

export interface ActionableStop {
  code: 'independent_review_missing' | 'no_usable_seat' | 'review_class_unmet';
  role: RoleId;
  needs: string;
  floor_source: FloorSource;
  required_class: AssuranceClass;
  /** the workflow/org MINIMUM for this role (null = none); `profile_added` = the requirement is above it because of the chosen profile level */
  minimum_class: AssuranceClass | null;
  profile_added: boolean;
  /** the role in this workflow's own words (a publish's forced QE and the QE's reviewer are not 'the reviewer' of a turn) */
  role_label: string;
  /** who is left: the seats that wrote the work and the usable seats that did not */
  detail: { writers: string[]; usable_not_writing: string[]; seats_needed_not_writing: number };
  /** why it is needed, and how to change it: plain words, never a placeholder */
  why: string;
  how: string;
  /** ONE working sign-in first (a seat Studio can sign in), then the other actions. */
  actions: Array<{ id: 'sign_in'; seat: string; via: 'host' | 'container'; primary: true } | { id: 'accept_stand_in'; allowed: boolean; why_not?: string } | { id: 'edit_directly'; allowed: boolean }>;
  /** other seats Studio can also sign in, behind details */
  other_sign_in: Array<{ seat: string; via: 'host' | 'container' }>;
  /** seats the Studio session cannot sign in (e.g. agy: a terminal login on the host): never an action, shown separately with the instruction */
  manual_setup: Array<{ seat: string; instruction: string }>;
}
/** The order a missing second seat is offered in: a different provider than the usual claude lead first. */
export const SIGN_IN_PREFERENCE = ['codex', 'claude', 'pi', 'opencode', 'copilot'];

export interface Readiness {
  state: 'ready' | 'substitute' | 'blocked';
  workflow: string;
  level: Level;
  roles: RoleReadiness[];
  stop: ActionableStop | null;
  /** Optional rigor Auto wanted but could not seat (no distinct seat left): the true minimum was kept and the omission is recorded, never a stop. */
  omitted: Array<{ role: RoleId; wanted: AssuranceClass; kept: AssuranceClass; why: string }>;
  /** declared requirements this prototype cannot enforce (an unplanned role): never silently dropped */
  unenforced: RoleId[];
  /** One quiet line, null when nothing needs saying. */
  line: string | null;
}

export interface ReadinessInput {
  workflow: string;
  roster: RosterSeat[];
  lead: string;
  /** Seats that authored (or co-authored) the work: barred from filling E3 on it. Always includes the lead. */
  parties: string[];
  profile: Profile;
  /** The level the profile is at NOW (Auto may have escalated above its start). */
  level?: Level;
  consent: Consent | null;
  policy: RigorPolicy;
}

/** ONE resolver over the roster as launched. Pure. */
export function planReadiness(i: ReadinessInput): Readiness {
  const parties = new Set([i.lead, ...i.parties]);
  const usable = i.roster.filter((s) => s.usable);
  const spec = PROFILES[i.profile];
  const level = maxLevel(i.level ?? spec.start, spec.start);
  const roles: RoleReadiness[] = [];
  const omitted: Readiness['omitted'] = [];
  const taken = new Set<string>(); // an independent seat fills ONE role: roles that must be independent of each other need distinct seats
  let stop: ActionableStop | null = null;
  for (const role of PLANNED_ROLES[i.workflow] ?? []) {
    const floor = requirementsFor(i.policy, i.workflow, role);
    const requested = LEVEL_CLASS[level];
    // FLOOR RULE: the effective requirement is never below the floor, whatever the profile or Auto asked for.
    // the builder's own work is not a review: the profile level asks nothing of it beyond the declared minimum
    let required = role === 'builder' ? (floor?.cls ?? 'self_ok') : floor === null ? requested : stricter(floor.cls, requested);
    const independentSeat = usable.find((s) => !parties.has(s.key) && !taken.has(s.key));
    // AUTO chooses among the seats that exist: rigor ABOVE the minimum that no distinct seat can fill is omitted (and recorded), the minimum is kept.
    // Explicit Low/Medium/High keep their strict behaviour; a minimum (workflow/org) is never relaxed.
    if (i.profile === 'auto' && independentSeat === undefined && floor !== null && classRank(required) > classRank(floor.cls) && role !== 'builder') {
      omitted.push({ role, wanted: required, kept: floor.cls, why: `Auto asked for an independent ${role} above the ${floor.source} minimum (${floor.cls}); no usable seat is left that did not write this work or fill another independent check, so the minimum is kept` });
      required = floor.cls;
    }
    let best: EvidenceClass = 'E0';
    if (independentSeat !== undefined) best = 'E3';
    else if (usable.length > 0 && role !== 'builder') best = 'E2';
    else if (usable.length > 0) best = 'E1';
    // `builder` is the lead itself: its work is the authored work, not a review. It needs a usable seat only.
    let fill: RoleReadiness['fill'] = null;
    let state: RoleReadiness['state'] = 'blocked';
    if (role === 'builder') {
      const lead = usable.find((s) => s.key === i.lead);
      // a builder's own work is never independent of itself: a requirement above self_ok on the builder cannot be met by this prototype
      fill = lead !== undefined && classRank(required) <= classRank('self_ok') ? { seat: lead.key, evidence: 'E1', counted_as_independent: false } : null;
      state = fill !== null ? 'ready' : 'blocked';
    } else if (independentSeat !== undefined) {
      fill = { seat: independentSeat.key, evidence: 'E3', counted_as_independent: true };
      taken.add(independentSeat.key);
      state = 'ready';
    } else if (satisfies('E2', required) && usable.length > 0 && role !== 'qe') {
      // a labelled stand-in: allowed only by a person's consent; never independent
      fill = { seat: usable[0]!.key, evidence: 'E2', counted_as_independent: false };
      state = i.consent !== null ? 'ready' : 'substitute';
    } else if (satisfies('E1', required) && usable.length > 0) {
      fill = { seat: i.lead, evidence: 'E1', counted_as_independent: false };
      state = 'ready';
    } else if (required === 'checks_only') {
      fill = { seat: null, evidence: 'E0', counted_as_independent: false };
      state = 'ready';
    }
    roles.push({ role, required, floor: floor?.cls ?? null, floorSource: floor?.source ?? 'none', requestedByProfile: requested, best, fill, state });
    if (state === 'blocked' && stop === null) {
      const candidates = i.roster.filter((s) => !s.usable && s.signable && !parties.has(s.key));
      const rank = (k: string): number => { const n = SIGN_IN_PREFERENCE.indexOf(k); return n < 0 ? 99 : n; };
      const working = candidates.filter((s) => s.signIn !== null && s.signIn !== undefined).sort((a, b) => rank(a.key) - rank(b.key));
      const manual = candidates.filter((s) => s.signIn === null || s.signIn === undefined);
      const profileAdded = floor === null || classRank(required) > classRank(floor.cls);
      const standInAllowed = classRank(required) <= classRank('labelled_ok') && role !== 'qe';
      stop = {
        code: usable.length === 0 ? 'no_usable_seat' : required === 'independent' ? 'independent_review_missing' : 'review_class_unmet',
        role,
        needs: required === 'independent' ? 'a signed-in agent that did not write this work' : 'a signed-in agent',
        floor_source: profileAdded ? 'profile' : (floor?.source ?? 'none'),
        required_class: required,
        minimum_class: floor?.cls ?? null,
        profile_added: profileAdded,
        role_label: ROLE_LABEL[i.workflow]?.[role] ?? role,
        detail: { writers: [...parties], usable_not_writing: usable.filter((s) => !parties.has(s.key)).map((s) => s.key), seats_needed_not_writing: i.workflow === 'apps-publish' ? 2 : 1 },
        why: i.workflow === 'apps-publish' && !profileAdded
          ? `this publish is required to have ${ROLE_LABEL['apps-publish']!['qe']} and ${ROLE_LABEL['apps-publish']![role] ?? role} on two different seats that built none of the turns. ${[...parties].join(', ') || 'a seat'} built the app, ${usable.filter((s) => !parties.has(s.key)).length} usable seat(s) did not (${usable.filter((s) => !parties.has(s.key)).map((s) => s.key).join(', ') || 'none'}), so ${ROLE_LABEL['apps-publish']![role] ?? role} has no distinct seat left`
          : profileAdded
          ? `the ${i.profile} profile adds an independent ${role} on top of the workflow minimum (${floor?.cls ?? 'nothing'} for the ${role}); no usable seat is left that did not write this work or already fill another independent check`
          : `the ${floor?.source ?? 'workflow'} minimum requires ${required === 'independent' ? 'an independent' : 'a'} ${role}, and no usable seat is left that did not write this work or already fill another independent check`,
        how: profileAdded
          ? `lower the profile to Medium or Low (the minimum does not need it), or sign in another agent${working[0] !== undefined ? ` (${working[0].key})` : ''}`
          : `sign in another agent${working[0] !== undefined ? ` (${working[0].key})` : ''}; the minimum cannot be lowered`,
        actions: [
          ...(working[0] !== undefined ? [{ id: 'sign_in' as const, seat: working[0].key, via: working[0].signIn as 'host' | 'container', primary: true as const }] : []),
          standInAllowed
            ? { id: 'accept_stand_in' as const, allowed: true }
            : { id: 'accept_stand_in' as const, allowed: false, why_not: role === 'qe' ? 'a stand-in never replaces the QE verdict' : profileAdded ? `the ${i.profile} profile asks for an independent ${role}; lower the profile to allow a labelled stand-in` : `${floor?.source ?? 'policy'} requires an independent ${role}` },
          { id: 'edit_directly' as const, allowed: i.workflow === 'apps-turn' },
        ],
        other_sign_in: working.slice(1).map((w) => ({ seat: w.key, via: w.signIn as 'host' | 'container' })),
        manual_setup: manual.map((m) => ({ seat: m.key, instruction: `${m.key} has no Studio sign-in: run its login in a terminal on the host, then re-check` })),
      };
    }
  }
  const worst: Readiness['state'] = roles.some((r) => r.state === 'blocked') ? 'blocked' : roles.some((r) => r.state === 'substitute') ? 'substitute' : 'ready';
  let line: string | null = null;
  if (stop !== null) line = `${i.workflow}: ${stop.role_label} needs ${stop.needs} (${stop.profile_added ? 'added by the profile, not the minimum' : `required by ${stop.floor_source}`}); ${stop.actions.filter((a) => a.id === 'sign_in').map((a) => `sign in ${(a as { seat: string }).seat}`).join(' or ') || 'no other seat can be signed in from Studio'}`;
  else if (worst === 'substitute') line = `${i.workflow}: a labelled stand-in will fill a role (consent needed); it never counts as independent`;
  return { state: worst, workflow: i.workflow, level, roles, stop, omitted, unenforced: unenforcedRoles(i.policy, i.workflow), line };
}

// ---------- Auto engine ----------

export type Trigger = 'policy_hit' | 'failing_check' | 'publish_gate';
export interface Escalation { at_unit: number; trigger: Trigger; from: Level; to: Level; why: string }
export interface Segment { from_unit: number; level: Level; by: 'start' | 'operator' | Trigger; profile: Profile; reason: string }
export interface RigorState {
  profile: Profile;
  /** `start` already clamped up to the floor. */
  start: Level;
  ceiling: Level;
  floorLevel: Level;
  level: Level;
  segments: Segment[];
  escalations: Escalation[];
}

export function floorLevelOf(policy: RigorPolicy, workflow: string): Level {
  let l: Level = 'light';
  for (const role of PLANNED_ROLES[workflow] ?? []) {
    const f = requirementsFor(policy, workflow, role);
    if (f !== null) l = maxLevel(l, levelFor(f.cls));
  }
  return l;
}

/**
 * `level` is the DISCRETIONARY rigor (what Auto adds beyond the floor); it starts at the profile's start and is NOT clamped up
 * to the floor. The FLOOR is applied where requirements are resolved (`planReadiness`: required = stricter(floor, level class)),
 * so a lean level never lowers a required class, and `floorLevel` is reported beside it.
 */
export function startRigor(policy: RigorPolicy, workflow: string, profile: Profile, atUnit = 1): RigorState {
  const spec = PROFILES[profile];
  const floorLevel = floorLevelOf(policy, workflow);
  return { profile, start: spec.start, ceiling: spec.ceiling, floorLevel, level: spec.start, segments: [{ from_unit: atUnit, level: spec.start, by: 'start', profile, reason: `${profile} start (floor ${floorLevel} holds for required classes)` }], escalations: [] };
}

/** What a level adds beyond the floor (the changed WORK an escalation buys). */
export const EXTRAS: Record<Level, string[]> = {
  light: [],
  standard: ['carry_forward_failed_findings'],
  high: ['carry_forward_failed_findings', 'advisory_second_opinion_before_publish'],
  highest: ['carry_forward_failed_findings', 'advisory_second_opinion_before_publish'],
};

export interface Signals { policyHit?: string | null; failingCheck?: string | null; publishGate?: boolean; missingSeats?: string[] }

/** Raise by one band per listed trigger, up to the ceiling. Only Auto escalates by itself; a fixed profile is only raised by a person. Missing seats are not a trigger. */
export function autoEscalate(s: RigorState, sig: Signals, atUnit: number): RigorState {
  if (s.profile !== 'auto') return s;
  let level = s.level;
  const escalations = [...s.escalations];
  const segments = [...s.segments];
  const bump = (trigger: Trigger, why: string): void => {
    const to = LEVELS[Math.min(levelRank(level) + 1, levelRank(s.ceiling))]!;
    if (to === level) return;
    escalations.push({ at_unit: atUnit, trigger, from: level, to, why });
    segments.push({ from_unit: atUnit, level: to, by: trigger, profile: s.profile, reason: why });
    level = to;
  };
  if (sig.policyHit) bump('policy_hit', sig.policyHit);
  if (sig.failingCheck) bump('failing_check', sig.failingCheck);
  // the publish gate is ONE trigger per job: a second publish attempt must not raise the level again
  if (sig.publishGate && !s.escalations.some((e) => e.trigger === 'publish_gate')) bump('publish_gate', 'publish is consequential: the QE and judge classes rise to the publish requirement');
  // sig.missingSeats is deliberately ignored: a missing seat narrows what Auto can choose, it is never a trigger.
  return { ...s, level, escalations, segments };
}

/** A person changes the profile mid-run: applies to units after `currentUnit` only; earlier segments are untouched. */
export function changeProfile(s: RigorState, policy: RigorPolicy, workflow: string, profile: Profile, currentUnit: number, by = 'operator'): { state: RigorState; effective_from_unit: number } {
  const next = startRigor(policy, workflow, profile, currentUnit + 1);
  const seg: Segment = { from_unit: currentUnit + 1, level: next.level, by: 'operator', profile, reason: `${by} changed the profile to ${profile}` };
  return { state: { ...next, segments: [...s.segments, seg], escalations: s.escalations }, effective_from_unit: currentUnit + 1 };
}

export const levelAtUnit = (s: RigorState, unit: number): Level => [...s.segments].reverse().find((g) => g.from_unit <= unit)?.level ?? s.start;
