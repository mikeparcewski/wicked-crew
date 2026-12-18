import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildReport, foldUnits, type EvEvent, type JobRecord } from '../src/rigor-proto/evidence.js';

// REAL SHAPE: events captured from a published 0.28.2 daemon's apps-turn run (GET /runs/:id/events), builder claude, review codex.
const real = JSON.parse(readFileSync(new URL('./fixtures/rigor-proto-apps-turn-events.json', import.meta.url), 'utf8')) as EvEvent[];
const job = (authored: string[]): JobRecord => ({ workflow: 'apps-turn', profile: 'auto', lead: authored[0] ?? 'claude', authored, consent: null, segments: [], escalations: [], level: 'high', start: 'high', ceiling: 'high', floorLevel: 'high', runs: [], handoffs: [], advisory: [], createdAt: 0, setBy: 'test' });
const fold = (ev: EvEvent[], authored: string[]) => foldUnits('r1', ev, job(authored), () => 'high', 0);
const review = (u: ReturnType<typeof fold>) => u.find((x) => x.role === 'review')!;
const judgeRows = (u: ReturnType<typeof fold>) => u.filter((x) => x.role === 'judge');

describe('independence needs PROOF (priority 1)', () => {
  it('real events: codex answered as a real evaluator and did not author: counted independent, with the proof line', () => {
    const r = review(fold(real, ['claude']));
    expect(r.evidence).toBe('E3');
    expect(r.counted_as_independent).toBe(true);
    expect(r.proof).toMatch(/answered real evaluator record by codex/);
  });

  it('distributed but no verdict (running or cancelled before the gate): unverified, NOT counted', () => {
    const noGate = real.filter((e) => !(e.type === 'gateEvaluated' && e.ord === 3));
    const r = review(fold(noGate, ['claude']));
    expect(r.evidence).toBe('unverified');
    expect(r.counted_as_independent).toBe(false);
  });

  it('denied unit: unverified, NOT counted', () => {
    const denied = real.filter((e) => !(e.type === 'gateEvaluated' && e.ord === 3)).map((e) => (e.type === 'unitDone' && e.ord === 3 ? { ...e, type: 'unitDenied' } : e));
    const r = review(fold(denied, ['claude']));
    expect(r.counted_as_independent).toBe(false);
  });

  it('a gate whose assurance holds no answered record for the seat: unverified', () => {
    const emptied = real.map((e) => (e.type === 'gateEvaluated' && e.ord === 3 ? { ...e, assurance: { ...(e['assurance'] as object), roles: [] } } : e));
    const r = review(fold(emptied, ['claude']));
    expect(r.evidence).toBe('unverified');
    expect(r.counted_as_independent).toBe(false);
  });

  it('a record that is not state=answered does not count', () => {
    const open = real.map((e) => (e.type === 'gateEvaluated' && e.ord === 3 ? { ...e, assurance: { ...(e['assurance'] as object), roles: [{ role: 'evaluator', seat: 'codex', filled: 'real', state: 'pending', ord: 3 }] } } : e));
    expect(review(fold(open, ['claude'])).counted_as_independent).toBe(false);
  });

  it('a stand-in answered: E2, labelled, never counted as independent', () => {
    const standIn = real.map((e) => (e.type === 'gateEvaluated' && e.ord === 3 ? { ...e, assurance: { ...(e['assurance'] as object), roles: [{ role: 'evaluator', seat: 'codex', filled: 'stand_in', state: 'answered', ord: 3 }] } } : e));
    const r = review(fold(standIn, ['claude']));
    expect(r.evidence).toBe('E2');
    expect(r.counted_as_independent).toBe(false);
  });

  it('the reviewer also authored work in this job (switch after authoring): self, never counted', () => {
    const r = review(fold(real, ['claude', 'codex']));
    expect(r.evidence).toBe('E1');
    expect(r.counted_as_independent).toBe(false);
  });

  it('a differently rostered author (reviewer is a third seat): counted only with its own answered record', () => {
    const third = real.map((e) => (e.type === 'unitDistributed' && e.ord === 3 ? { ...e, cli: 'pi' } : e.type === 'gateEvaluated' && e.ord === 3 ? { ...e, assurance: { ...(e['assurance'] as object), roles: [{ role: 'evaluator', seat: 'codex', filled: 'real', state: 'answered', ord: 3 }] } } : e));
    // distributed (planned) to pi but the ANSWERED record names codex: the actual seat is codex, shown as a substitution
    const r = review(fold(third, ['claude']));
    expect(r.planned_seat).toBe('pi');
    expect(r.seat).toBe('codex');
    expect(r.substituted).toBe(true);
    expect(r.counted_as_independent).toBe(true);
    // and a planned seat that never answered gets no credit when NO record exists
    const none = third.map((e) => (e.type === 'gateEvaluated' && e.ord === 3 ? { ...e, assurance: { ...(e['assurance'] as object), roles: [] } } : e));
    expect(review(fold(none, ['claude'])).counted_as_independent).toBe(false);
  });
});

describe('token and time accounting counts every attempt', () => {
  it('sums all cliUsage rows of a unit, not the last one', () => {
    const two = [...real, { ...(real.find((e) => e.type === 'cliUsage' && e.ord === 1) as EvEvent), attempt: 1 }];
    const one = fold(real, ['claude']).find((x) => x.role === 'build')!;
    const both = fold(two, ['claude']).find((x) => x.role === 'build')!;
    expect(both.tokens!.attempts).toBe(2);
    expect(both.tokens!.fresh).toBe(one.tokens!.fresh * 2);
    expect(both.tokens!.cache_read).toBe(one.tokens!.cache_read * 2);
  });

  it('a unit with only progress rows reports partial tokens instead of null', () => {
    const noUsage = real.filter((e) => !(e.type === 'cliUsage' && e.ord === 3));
    const r = review(fold(noUsage, ['claude']));
    expect(r.tokens?.partial).toBe(true);
  });

  it('the report counts unverified apart; the floor holds (nothing counted) and the independent requirement is reported UNMET', () => {
    const noGate = real.filter((e) => !(e.type === 'gateEvaluated' && e.ord === 3));
    const units = fold(noGate, ['claude']);
    const rep = buildReport('app:x', job(['claude']), units, [{ role: 'reviewer', class: 'independent', source: 'workflow' }], []);
    expect(rep.counts.unverified).toBe(1);
    expect(units.filter((x) => x.role === 'review')[0]!.counted_as_independent).toBe(false); // the build unit's real judge is separately, legitimately counted
    expect(rep.floor_held).toBe(true);
    expect(rep.required_met['reviewer']).toBe(false);
  });
});

describe('planned versus actual seat and stand-in judges (real receipt: planned agy, answered codex + a codex stand-in judge)', () => {
  const agyPlanned = real.map((e) => (e.type === 'unitDistributed' && e.ord === 3 ? { ...e, cli: 'agy' } : e.type === 'gateEvaluated' && e.ord === 3 ? { ...e, assurance: { ...(e['assurance'] as object), roles: [{ role: 'evaluator', seat: 'codex', filled: 'real', state: 'answered', ord: 3 }, { role: 'judge', seat: 'codex~1', filled: 'stand_in', state: 'answered', ord: 3 }] } } : e));
  it('the evaluator that answered is credited, the planned seat is kept, and the stand-in judge is E2 and not counted', () => {
    const u = fold(agyPlanned, ['claude']);
    expect(review(u).seat).toBe('codex');
    expect(review(u).planned_seat).toBe('agy');
    expect(review(u).counted_as_independent).toBe(true);
    const sj = judgeRows(u).find((x) => x.seat === 'codex~1')!;
    expect(sj.evidence).toBe('E2');
    expect(sj.counted_as_independent).toBe(false);
  });
  it('a stand-in of a party seat never counts, even labelled real elsewhere', () => {
    const u = fold(agyPlanned, ['claude', 'codex']);
    expect(review(u).counted_as_independent).toBe(false);
    expect(judgeRows(u).every((x) => !x.counted_as_independent)).toBe(true);
  });
});

describe('the report never implies a publish passed', () => {
  it('build_only with a refused publish attempt carries the structured refusal; build_and_publish only once a publish run exists', () => {
    const stop = { code: 'independent_review_missing', role: 'reviewer' } as never;
    const j = { ...job(['codex']), publishAttempts: [{ at: 1, outcome: 'refused' as const, code: 'independent_review_missing', stop }] };
    const rep = buildReport('app:x', j, [], [], [], stop);
    expect(rep.scope).toBe('build_only');
    expect(rep.publish.state).toBe('refused');
    expect(rep.publish.attempts).toHaveLength(1);
    expect(rep.missing).toHaveLength(1);
    const ran = buildReport('app:x', { ...j, runs: [{ runId: 'p1', workflow: 'apps-publish', at: 1 }] }, [], [], [], null);
    expect(ran.scope).toBe('build_and_publish');
    expect(ran.publish.state).toBe('launched');
  });
});

describe('review-driven hardening (xreview of the prototype)', () => {
  it('a judge-only answered record does NOT make the review row independent (role-matching proof)', () => {
    const judgeOnly = real.map((e) => (e.type === 'gateEvaluated' && e.ord === 3 ? { ...e, assurance: { ...(e['assurance'] as object), roles: [{ role: 'judge', seat: 'codex', filled: 'real', state: 'answered', ord: 3 }] } } : e));
    const r = review(fold(judgeOnly, ['claude']));
    expect(r.counted_as_independent).toBe(false);
    expect(r.evidence).toBe('unverified');
  });

  it('a retry: the LATEST gate evaluation speaks for the unit, never an earlier attempt\'s assessors or verdict', () => {
    const first = real.find((e) => e.type === 'gateEvaluated' && e.ord === 3) as EvEvent;
    const retry = { ...first, agentVerdict: 'reject', assurance: { ...(first['assurance'] as object), roles: [{ role: 'evaluator', seat: 'codex', filled: 'stand_in', state: 'answered', ord: 3 }] } };
    const r = review(fold([...real, retry], ['claude']));
    expect(r.verdict).toBe('reject');
    expect(r.evidence).toBe('E2');
    expect(r.counted_as_independent).toBe(false);
  });

  it('tokens account per attempt: a completed attempt 0 plus a cancelled attempt 1 (progress only) are both counted and flagged partial', () => {
    const base = real.filter((e) => !(e.ord === 3 && (e.type === 'cliUsage' || e.type === 'usageProgress')));
    const ev = [...base,
      { type: 'cliUsage', ord: 3, attempt: 0, inputTokens: 1000, cacheReadTokens: 400, outputTokens: 100, ts: 1 },
      { type: 'usageProgress', ord: 3, attempt: 1, inputTokens: 700, outputTokens: 50, ts: 2 }] as EvEvent[];
    const t = review(fold(ev, ['claude'])).tokens!;
    expect(t.attempts).toBe(2);
    expect(t.fresh).toBe((1000 - 400 + 100) + (700 + 50));
    expect(t.partial).toBe(true);
  });
});
