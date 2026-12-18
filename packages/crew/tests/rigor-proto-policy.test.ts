import { describe, expect, it } from 'vitest';
import {
  autoEscalate, changeProfile, levelAtUnit, planReadiness, seatsFromRoster, startRigor,
  type RigorPolicy, type RosterSeat,
} from '../src/rigor-proto/policy.js';

const policy: RigorPolicy = { workflow: {}, org: {} };
const seat = (key: string, usable = true, signable = !usable): RosterSeat => ({ key, usable, verified: usable, signable });
const one = [seat('claude'), seat('codex', false), seat('agy', false)];
const two = [seat('claude'), seat('codex')];

describe('independence rule (prototype)', () => {
  it('one seat: an Apps turn needs an independent reviewer, so it STOPS with an actionable stop naming the missing seat', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: one, lead: 'claude', parties: [], profile: 'auto', consent: null, policy });
    expect(r.state).toBe('blocked');
    expect(r.stop?.code).toBe('independent_review_missing');
    expect(r.stop?.role).toBe('reviewer');
    expect(r.stop?.floor_source).toBe('workflow');
    const signIn = r.stop?.actions.filter((a) => a.id === 'sign_in').map((a) => (a as { seat: string }).seat);
    expect(signIn).toEqual(['codex', 'agy']);
    const standIn = r.stop?.actions.find((a) => a.id === 'accept_stand_in') as { allowed: boolean; why_not?: string };
    expect(standIn.allowed).toBe(false);
    expect(standIn.why_not).toMatch(/independent reviewer/);
  });

  it('consent NEVER satisfies a declared independent requirement: same stop with consent saved', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: one, lead: 'claude', parties: [], profile: 'auto', consent: { scope: 'always', by: 'person' }, policy });
    expect(r.state).toBe('blocked');
    expect(r.roles.find((x) => x.role === 'reviewer')?.fill).toBeNull();
  });

  it('two seats: the other seat fills the reviewer as independent and is counted', () => {
    const r = planReadiness({ workflow: 'apps-turn', roster: two, lead: 'claude', parties: [], profile: 'auto', consent: null, policy });
    expect(r.state).toBe('ready');
    const rev = r.roles.find((x) => x.role === 'reviewer')!;
    expect(rev.fill).toEqual({ seat: 'codex', evidence: 'E3', counted_as_independent: true });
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
    const org: RigorPolicy = { workflow: { 'apps-publish': { qe: 'labelled_ok' } }, org: {} };
    const sub = planReadiness({ workflow: 'apps-publish', roster: solo, lead: 'claude', parties: [], profile: 'low', consent: null, policy: org });
    expect(sub.roles.find((x) => x.role === 'judge')?.state).toBe('substitute');
    const ok = planReadiness({ workflow: 'apps-publish', roster: solo, lead: 'claude', parties: [], profile: 'low', consent: { scope: 'job', by: 'p' }, policy: org });
    const judge = ok.roles.find((x) => x.role === 'judge')!;
    expect(judge.fill?.evidence).toBe('E2');
    expect(judge.fill?.counted_as_independent).toBe(false);
  });

  it('seatsFromRoster reads the daemon roster rows; an unverified seat is not usable', () => {
    const seats = seatsFromRoster([{ key: 'claude', auth: 'signed_in', work_eligible: true }, { key: 'agy', auth: 'unknown', work_eligible: false }, { key: 'pi', auth: 'signed_out', work_eligible: false }]);
    expect(seats.map((s) => [s.key, s.usable])).toEqual([['claude', true], ['agy', false], ['pi', false]]);
  });
});

describe('floor rule (prototype)', () => {
  it('Auto and Low start lean but never below the workflow floor', () => {
    const s = startRigor(policy, 'apps-turn', 'auto');
    expect(s.start).toBe('high'); // the apps-turn reviewer floor is independent -> high
    const low = startRigor(policy, 'apps-turn', 'low');
    expect(low.start).toBe('high');
    expect(low.ceiling).toBe('high');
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

  it('a missing seat is never an escalation trigger', () => {
    const lean: RigorPolicy = { workflow: { chat: { builder: 'self_ok' } }, org: {} };
    const s = autoEscalate(startRigor(lean, 'chat', 'auto'), { missingSeats: ['codex', 'pi'] }, 2);
    expect(s.level).toBe('light');
    expect(s.escalations).toEqual([]);
  });

  it('org policy can only raise: an org "independent" requirement beats a low profile and consent', () => {
    const orgPolicy: RigorPolicy = { workflow: {}, org: { 'apps-publish': { judge: 'independent' } } };
    const r = planReadiness({ workflow: 'apps-publish', roster: [seat('claude')], lead: 'claude', parties: [], profile: 'low', consent: { scope: 'always', by: 'p' }, policy: orgPolicy });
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
