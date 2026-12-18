import { describe, expect, it } from 'vitest';
import { benchUnverifiedForApps } from '../src/core/engine-roster.js';
import {
  eligibleRosterJson, autoEscalate, changeProfile, levelAtUnit, planReadiness, seatsFromRoster, startRigor,
  type RigorPolicy, type RosterSeat,
} from '../src/rigor-proto/policy.js';

const policy: RigorPolicy = { workflow: {}, org: {} };
const seat = (key: string, usable = true, signable = !usable, signIn: 'host' | 'container' | null = usable ? null : key === 'agy' ? null : 'host'): RosterSeat => ({ key, usable, verified: usable, signable, signIn });
const one = [seat('claude'), seat('codex', false), seat('agy', false)];
const two = [seat('claude'), seat('codex')];

describe('independence rule (prototype)', () => {
  it('one seat: an Apps turn needs an independent reviewer, so it STOPS with an actionable stop naming the missing seat', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: one, lead: 'claude', parties: [], profile: 'auto', consent: null, policy });
    expect(r.state).toBe('blocked');
    expect(r.stop?.code).toBe('independent_review_missing');
    expect(r.stop?.role).toBe('reviewer');
    expect(r.stop?.floor_source).toBe('workflow');
    // ONE working sign-in first; agy (no Studio sign-in) is never an action
    const signIn = r.stop?.actions.filter((a) => a.id === 'sign_in').map((a) => (a as { seat: string }).seat);
    expect(signIn).toEqual(['codex']);
    expect(r.stop?.manual_setup.map((m) => m.seat)).toEqual(['agy']);
    expect(r.stop?.manual_setup[0]?.instruction).toMatch(/terminal/);
    const standIn = r.stop?.actions.find((a) => a.id === 'accept_stand_in') as { allowed: boolean; why_not?: string };
    expect(standIn.allowed).toBe(false);
    expect(standIn.why_not).toMatch(/independent reviewer/);
  });

  it('sign-in actions come only from seats the Studio session can sign in (roster sign_in_on), codex first, the rest behind details', () => {
    const roster = [seat('claude'), seat('agy', false, true, null), seat('pi', false, true, 'host'), seat('copilot', false, true, 'container'), seat('codex', false, true, 'host'), seat('opencode', false, true, 'host')];
    const r = planReadiness({ workflow: 'apps-turn', roster, lead: 'claude', parties: [], profile: 'auto', consent: null, policy });
    const actions = r.stop!.actions.filter((a) => a.id === 'sign_in') as Array<{ seat: string; via: string; primary: boolean }>;
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ seat: 'codex', via: 'host', primary: true });
    expect(r.stop!.other_sign_in.map((x) => x.seat)).toEqual(['pi', 'opencode', 'copilot']);
    expect(r.stop!.manual_setup.map((x) => x.seat)).toEqual(['agy']);
    // every listed sign_in seat is one the session can perform; agy appears in no action
    for (const a of [...actions, ...r.stop!.other_sign_in]) expect(a.seat).not.toBe('agy');
    // a roster where NO seat can be signed in from Studio offers no sign_in action at all
    const none = planReadiness({ workflow: 'apps-turn', roster: [seat('claude'), seat('agy', false, true, null)], lead: 'claude', parties: [], profile: 'auto', consent: null, policy });
    expect(none.stop!.actions.some((a) => a.id === 'sign_in')).toBe(false);
    expect(none.line).toMatch(/no other seat can be signed in from Studio/);
  });

  it('consent NEVER satisfies a declared independent requirement: same stop with consent saved', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: one, lead: 'claude', parties: [], profile: 'auto', consent: { scope: 'always', by: 'person' }, policy });
    expect(r.state).toBe('blocked');
    expect(r.roles.find((x) => x.role === 'reviewer')?.fill).toBeNull();
  });

  it('two seats: the other seat fills the reviewer as independent and is counted', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: two, lead: 'claude', parties: [], profile: 'auto', consent: null, policy });
    const rev = r.roles.find((x) => x.role === 'reviewer')!;
    expect(rev.fill).toEqual({ seat: 'codex', evidence: 'E3', counted_as_independent: true });
    // the judge has no third seat: a labelled stand-in, which needs the person's consent (the two-seat judge, crew#2260)
    expect(r.state).toBe('substitute');
    expect(r.roles.find((x) => x.role === 'judge')?.fill?.counted_as_independent).toBe(false);
    const withConsent = planReadiness({ workflow: 'apps-turn', roster: two, lead: 'claude', parties: [], profile: 'auto', consent: { scope: 'always', by: 'p' }, policy });
    expect(withConsent.state).toBe('ready');
  });

  it('negative arm: both seats authored (switch after authoring) -> nobody is independent, strict review stops, self is never counted', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: two, lead: 'codex', parties: ['claude', 'codex'], profile: 'high', consent: { scope: 'job', by: 'person' }, policy });
    expect(r.state).toBe('blocked');
    expect(r.stop?.code).toBe('independent_review_missing');
    for (const role of r.roles) expect(role.fill?.counted_as_independent ?? false).toBe(false);
  });

  it('positive arm: a switch BEFORE authoring leaves the old lead independent of the new lead', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: two, lead: 'codex', parties: [], profile: 'auto', consent: null, policy });
    expect(r.roles.find((x) => x.role === 'reviewer')?.fill).toEqual({ seat: 'claude', evidence: 'E3', counted_as_independent: true });
  });

  it('a labelled-ok role takes a stand-in only with consent, and it is never counted as independent', () => {
    const solo = [seat('claude')];
    const ask = planReadiness({ workflow: 'apps-publish', roster: solo, lead: 'claude', parties: [], profile: 'low', consent: null, policy });
    // QE is independent-only: stand-in never replaces it
    expect(ask.stop?.role).toBe('qe');
    const org: RigorPolicy = { workflow: { 'apps-publish': { qe: 'labelled_ok', judge: 'labelled_ok' } }, org: {} };
    const sub = planReadiness({ workflow: 'apps-publish', roster: solo, lead: 'claude', parties: [], profile: 'low', consent: null, policy: org });
    expect(sub.roles.find((x) => x.role === 'judge')?.state).toBe('substitute');
    const ok = planReadiness({ workflow: 'apps-publish', roster: solo, lead: 'claude', parties: [], profile: 'low', consent: { scope: 'job', by: 'p' }, policy: org });
    const judge = ok.roles.find((x) => x.role === 'judge')!;
    expect(judge.fill?.evidence).toBe('E2');
    expect(judge.fill?.counted_as_independent).toBe(false);
  });

  it('publish on two seats after a seat-built turn (main with crew#2271): the QE takes the other seat, the QE judge is a labelled stand-in under consent; without consent it is a substitute, never independent', () => {
    const base = { workflow: 'apps-publish', roster: two, lead: 'claude', parties: ['claude'], profile: 'auto' as const, policy };
    const withConsent = planReadiness({ ...base, consent: { scope: 'always', by: 'p' } });
    expect(withConsent.state).toBe('ready');
    expect(withConsent.roles.find((x) => x.role === 'qe')?.fill).toEqual({ seat: 'codex', evidence: 'E3', counted_as_independent: true });
    expect(withConsent.roles.find((x) => x.role === 'judge')?.fill).toMatchObject({ evidence: 'E2', counted_as_independent: false });
    expect(planReadiness({ ...base, consent: null }).state).toBe('substitute');
  });

  it('an explicit org policy that requires an independent QE judge blocks on two seats and says which publishing role and why (strict independence kept)', () => {
    const orgPol: RigorPolicy = { workflow: {}, org: { 'apps-publish': { judge: 'independent' } } };
    const r = planReadiness({ workflow: 'apps-publish', roster: [...two, seat('pi', false, true, 'host')], lead: 'claude', parties: ['claude'], profile: 'auto', consent: { scope: 'always', by: 'p' }, policy: orgPol });
    expect(r.state).toBe('blocked');
    expect(r.stop?.role).toBe('judge');
    expect(r.stop?.role_label).toBe("the QE's judge");
    expect(r.stop?.floor_source).toBe('org');
    expect(r.stop?.why).toMatch(/the forced QE check and the QE's judge on two different seats that built none of the turns/);
    expect(r.stop?.detail).toEqual({ writers: ['claude'], usable_not_writing: ['codex'], seats_needed_not_writing: 2 });
    expect(r.stop?.actions.find((a) => a.id === 'sign_in')).toMatchObject({ seat: 'pi' });
  });

  it('seatsFromRoster reads the daemon roster rows; an unverified seat is not usable', () => {
    const seats = seatsFromRoster([{ key: 'claude', auth: 'signed_in', work_eligible: true }, { key: 'agy', auth: 'unknown', work_eligible: false }, { key: 'pi', auth: 'signed_out', work_eligible: false }]);
    expect(seats.map((s) => [s.key, s.usable])).toEqual([['claude', true], ['agy', false], ['pi', false]]);
  });
});

describe('one eligible roster for the dispatcher and the preflight (crew#2237 class)', () => {
  // REAL SHAPE: the rows are GET /roster rows of the :9430 daemon with claude+codex signed in (keys trimmed to what is read)
  const rows = [
    { key: 'claude', auth: 'signed_in', work_eligible: true }, { key: 'agy', auth: 'unknown', work_eligible: false },
    { key: 'codex', auth: 'signed_in', work_eligible: true }, { key: 'pi', auth: 'signed_out', work_eligible: false },
    { key: 'copilot', auth: 'signed_out', work_eligible: false }, { key: 'opencode', auth: 'signed_out', work_eligible: false },
  ];
  it('the engine pool is exactly the resolver\'s usable seats: agy (unverified) and the signed-out seats are never handed to the engine', () => {
    const pool = (JSON.parse(eligibleRosterJson(JSON.stringify(rows))) as Array<{ key: string }>).map((r) => r.key);
    expect(pool).toEqual(['claude', 'codex']);
    expect(seatsFromRoster(rows).filter((s) => s.usable).map((s) => s.key)).toEqual(pool);
  });
  it('holds on a two-seat roster (the 0.28.2 three-seat threshold would have kept agy in the pool)', () => {
    expect(JSON.parse(eligibleRosterJson(JSON.stringify(rows.slice(0, 3)))).map((r: { key: string }) => r.key)).toEqual(['claude', 'codex']);
  });
  it('FAILS-WITHOUT-THE-FIX shape: the 0.28.2 bench rule keeps the unverified agy in a two-seat pool, which is how a signed-out seat was handed the review', () => {
    const json = JSON.stringify(rows.slice(0, 3).map((r) => ({ ...r, council_eligible: r.work_eligible, health: { status: 'ok' } })));
    const old = (JSON.parse(benchUnverifiedForApps(json)) as Array<{ key: string }>).map((r) => r.key);
    expect(old).toContain('agy'); // fewer than three other seats: the roster is kept whole
    expect(JSON.parse(eligibleRosterJson(json)).map((r: { key: string }) => r.key)).not.toContain('agy');
  });
  it('malformed input passes through untouched (the engine reports its own parse error)', () => {
    expect(eligibleRosterJson('not json')).toBe('not json');
  });
});

describe('stop wording: profile-added rigor is separate from the workflow minimum (Low/Auto/High on two seats)', () => {
  const twoSeats = [seat('claude'), seat('codex'), seat('pi', false, true, 'host')];
  const run = (profile: 'auto' | 'low' | 'high', level?: 'light' | 'high') => planReadiness({ workflow: 'apps-turn', roster: [seat('claude'), seat('codex')].concat(profile === 'high' ? [] : []), lead: 'claude', parties: [], profile, ...(level !== undefined ? { level } : {}), consent: { scope: 'always', by: 'p' }, policy });
  it('Low and Auto on two seats are ready: the judge minimum is labelled_ok (a labelled stand-in under consent), nothing is blocked', () => {
    for (const p of ['low', 'auto'] as const) { const r = run(p); expect(r.state).toBe('ready'); expect(r.stop).toBeNull(); expect(r.roles.find((x) => x.role === 'judge')?.fill?.evidence).toBe('E2'); }
  });
  it('High on two seats blocks on the judge, says the PROFILE added it (minimum labelled_ok), how to change it, and never prints (none)', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: twoSeats.slice(0, 2), lead: 'claude', parties: [], profile: 'high', level: 'high', consent: { scope: 'always', by: 'p' }, policy });
    expect(r.state).toBe('blocked');
    const st = r.stop!;
    expect(st.role).toBe('judge');
    expect(st.profile_added).toBe(true);
    expect(st.minimum_class).toBe('labelled_ok');
    expect(st.floor_source).toBe('profile');
    expect(st.why).toMatch(/high profile adds an independent judge on top of the workflow minimum \(labelled_ok/);
    expect(st.how).toMatch(/lower the profile to Medium or Low/);
    expect(`${st.why} ${st.how} ${r.line}`).not.toMatch(/\(none\)|none\)/);
    const accept = st.actions.find((a) => a.id === 'accept_stand_in') as { allowed: boolean; why_not?: string };
    expect(accept.allowed).toBe(false);
    expect(accept.why_not).toMatch(/lower the high profile|lower the profile/);
    expect(r.line).toMatch(/added by the profile, not the minimum/);
  });
  it('a workflow-minimum stop is NOT labelled profile-added (one seat, reviewer)', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: [seat('claude'), seat('codex', false)], lead: 'claude', parties: [], profile: 'low', consent: null, policy });
    expect(r.stop?.profile_added).toBe(false);
    expect(r.stop?.floor_source).toBe('workflow');
    expect(r.stop?.why).toMatch(/workflow minimum requires an independent reviewer/);
  });
});

describe('Auto chooses among the seats that exist (the minimum is kept, the optional independent judge is omitted and recorded)', () => {
  const pub = (profile: 'auto' | 'high', level: 'light' | 'standard' | 'high') => planReadiness({ workflow: 'apps-publish', roster: [seat('claude'), seat('codex')], lead: 'claude', parties: ['claude'], profile, level, consent: { scope: 'always', by: 'p' }, policy });
  it('Auto raised to high by a publish/failing-check trigger still uses the consented labelled stand-in for the judge on two seats and records the omission', () => {
    const r = pub('auto', 'high');
    expect(r.state).toBe('ready');
    expect(r.stop).toBeNull();
    expect(r.roles.find((x) => x.role === 'qe')?.fill).toMatchObject({ seat: 'codex', evidence: 'E3', counted_as_independent: true });
    expect(r.roles.find((x) => x.role === 'judge')?.fill).toMatchObject({ evidence: 'E2', counted_as_independent: false });
    expect(r.omitted).toHaveLength(1);
    expect(r.omitted[0]).toMatchObject({ role: 'judge', wanted: 'independent', kept: 'labelled_ok' });
  });
  it('an explicit High profile keeps its strict behaviour: it blocks with the profile-added stop', () => {
    const r = pub('high', 'high');
    expect(r.state).toBe('blocked');
    expect(r.stop?.profile_added).toBe(true);
    expect(r.omitted).toEqual([]);
  });
  it('Auto never relaxes a TRUE minimum: an org-required independent judge still stops', () => {
    const orgPol: RigorPolicy = { workflow: {}, org: { 'apps-publish': { judge: 'independent' } } };
    const r = planReadiness({ workflow: 'apps-publish', roster: [seat('claude'), seat('codex')], lead: 'claude', parties: ['claude'], profile: 'auto', level: 'high', consent: { scope: 'always', by: 'p' }, policy: orgPol });
    expect(r.state).toBe('blocked');
    expect(r.omitted).toEqual([]);
  });
});

describe('hardening (xreview): the minimum is the strictest of every source, and nothing declared is silently dropped', () => {
  it('a configured workflow override adds to the built-in floor, it never replaces it', () => {
    const over: RigorPolicy = { workflow: { 'apps-turn': { judge: 'independent' } }, org: {} };
    const r = planReadiness({ workflow: 'apps-turn', roster: [seat('claude'), seat('codex')], lead: 'claude', parties: [], profile: 'low', level: 'light', consent: { scope: 'always', by: 'p' }, policy: over });
    expect(r.roles.find((x) => x.role === 'reviewer')?.required).toBe('independent'); // built-in floor kept
    expect(r.roles.find((x) => x.role === 'judge')?.required).toBe('independent'); // the override added
  });
  it('a declared requirement for a role the prototype does not plan is reported as unenforced, not dropped', () => {
    const odd: RigorPolicy = { workflow: {}, org: { chat: { reviewer: 'independent' } } };
    const r = planReadiness({ workflow: 'chat', roster: [seat('claude'), seat('codex')], lead: 'claude', parties: [], profile: 'auto', consent: null, policy: odd });
    expect(r.unenforced).toEqual(['reviewer']);
  });
  it('an independent requirement on the builder cannot be met (a builder is never independent of itself): blocked, not ready', () => {
    const odd: RigorPolicy = { workflow: {}, org: { chat: { builder: 'independent' } } };
    const r = planReadiness({ workflow: 'chat', roster: [seat('claude'), seat('codex')], lead: 'claude', parties: [], profile: 'auto', consent: null, policy: odd });
    expect(r.state).toBe('blocked');
  });
});

describe('floor rule (prototype)', () => {
  it('Auto and Low start lean but never below the workflow floor', () => {
    const s = startRigor(policy, 'apps-turn', 'auto');
    expect(s.start).toBe('light'); // lean discretionary level ...
    expect(s.floorLevel).toBe('high'); // ... with the floor reported beside it
    const lowR = planReadiness({ workflow: 'apps-turn', roster: [seat('claude'), seat('codex')], lead: 'claude', parties: [], profile: 'low', level: 'light', consent: null, policy });
    // ... and the REQUIRED class never drops below the workflow floor, whatever level Auto/Low sits at
    expect(lowR.roles.find((x) => x.role === 'reviewer')?.required).toBe('independent');
    const autoR = planReadiness({ workflow: 'apps-turn', roster: [seat('claude'), seat('codex')], lead: 'claude', parties: [], profile: 'auto', level: 'light', consent: null, policy });
    expect(autoR.roles.find((x) => x.role === 'reviewer')?.required).toBe('independent');
  });

  it('Auto starts lean where the floor allows and escalates one band per listed trigger, to the ceiling', () => {
    const lean: RigorPolicy = { workflow: { chat: { builder: 'self_ok' } }, org: {} };
    let s = startRigor(lean, 'chat', 'auto');
    expect(s.level).toBe('light');
    s = autoEscalate(s, { failingCheck: 'KPI differs from the CSV oracle' }, 3);
    expect(s.level).toBe('standard');
    s = autoEscalate(s, { policyHit: 'rule R1 broken' }, 4);
    s = autoEscalate(s, { publishGate: true }, 5);
    expect(s.level).toBe('high'); // ceiling
    expect(s.escalations.map((e) => e.trigger)).toEqual(['failing_check', 'policy_hit']);
  });

  it('the publish gate raises Auto once per job: a repeated publish attempt does not ratchet the level', () => {
    const lean: RigorPolicy = { workflow: { chat: { builder: 'self_ok' } }, org: {} };
    let s = startRigor(lean, 'chat', 'auto');
    s = autoEscalate(s, { publishGate: true }, 2);
    s = autoEscalate(s, { publishGate: true }, 3);
    s = autoEscalate(s, { publishGate: true }, 4);
    expect(s.level).toBe('standard');
    expect(s.escalations.filter((e) => e.trigger === 'publish_gate')).toHaveLength(1);
  });

  it('a missing seat is never an escalation trigger', () => {
    const lean: RigorPolicy = { workflow: { chat: { builder: 'self_ok' } }, org: {} };
    const s = autoEscalate(startRigor(lean, 'chat', 'auto'), { missingSeats: ['codex', 'pi'] }, 2);
    expect(s.level).toBe('light');
    expect(s.escalations).toEqual([]);
  });

  it('org policy can only raise: an org "independent" requirement beats a low profile and consent', () => {
    const orgPolicy: RigorPolicy = { workflow: {}, org: { 'apps-turn': { judge: 'independent' } } };
    const r = planReadiness({ workflow: 'apps-turn', roster: [seat('claude'), seat('codex')], lead: 'claude', parties: [], profile: 'low', consent: { scope: 'always', by: 'p' }, policy: orgPolicy });
    const judge = r.roles.find((x) => x.role === 'judge')!;
    expect(judge.required).toBe('independent');
    expect(judge.floorSource).toBe('org');
    expect(judge.state).toBe('blocked');
  });

  it('a fixed profile is never escalated by Auto triggers', () => {
    const s = autoEscalate(startRigor(policy, 'chat', 'medium'), { failingCheck: 'x' }, 2);
    expect(s.escalations).toEqual([]);
  });

  it('a mid-run profile change applies to later units only; earlier segments are untouched', () => {
    const lean: RigorPolicy = { workflow: { chat: { builder: 'self_ok' } }, org: {} };
    const s0 = startRigor(lean, 'chat', 'low');
    const { state, effective_from_unit } = changeProfile(s0, lean, 'chat', 'high', 2);
    expect(effective_from_unit).toBe(3);
    expect(levelAtUnit(state, 1)).toBe('light');
    expect(levelAtUnit(state, 2)).toBe('light');
    expect(levelAtUnit(state, 3)).toBe('high');
  });
});
