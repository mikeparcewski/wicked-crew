// Seat standing (F-2R2-009 / F-2R2-007): the ONE predicate the roster and the chat admission share.
// Pure functions over the probe's answer and the health record — no IO, no engine.

import { describe, expect, it } from 'vitest';

import { authUsable, chatSeatAdmission, FREE_TIER_SEATS, seatAuth, seatStanding } from '../src/api/seat-standing.js';

describe('seatAuth — what signed_in MEANS for the seat', () => {
  it('true is signed_in for every seat; null is unknown (keychain-backed, unknown key) for every seat', () => {
    for (const key of ['claude', 'codex', 'pi', 'copilot', 'opencode', 'agy', 'mystery']) {
      expect(seatAuth({ key }, true)).toEqual({ auth: 'signed_in' });
      expect(seatAuth({ key }, null)).toEqual({ auth: 'unknown' });
    }
  });

  it('false is signed_out for a seat that needs a credential, and not_required — SOURCED to crew\'s table — for a free-tier seat (opencode)', () => {
    for (const key of ['codex', 'pi', 'copilot', 'claude']) expect(seatAuth({ key }, false)).toEqual({ auth: 'signed_out' });
    // The fresh rig's opencode answered a scoped chat with `signed_in: false` (OpenCode Zen, no account).
    expect(seatAuth({ key: 'opencode' }, false)).toEqual({
      auth: 'not_required',
      free_tier: FREE_TIER_SEATS['opencode'],
      free_tier_source: 'crew-heuristic',
    });
    expect(Object.keys(FREE_TIER_SEATS)).toEqual(['opencode']);
  });

  it('a registry record that declares the credential requirement WINS over the table (the wicked-core follow-up shape)', () => {
    // A record declaring `credential: "optional"` is read as the source of truth — for any seat.
    expect(seatAuth({ key: 'codex', credential: 'optional', free_tier: 'Codex free preview' }, false)).toEqual({
      auth: 'not_required',
      free_tier: 'Codex free preview',
      free_tier_source: 'registry',
    });
    expect(seatAuth({ key: 'codex', credential: 'optional' }, false).free_tier).toMatch(/declared by the CLI registry/);
    // A record declaring `required` silences the table even for opencode.
    expect(seatAuth({ key: 'opencode', credential: 'required' }, false)).toEqual({ auth: 'signed_out' });
  });

  it('only signed_out is unusable — unknown and not_required take a turn', () => {
    expect(authUsable('signed_in')).toBe(true);
    expect(authUsable('unknown')).toBe(true);
    expect(authUsable('not_required')).toBe(true);
    expect(authUsable('signed_out')).toBe(false);
  });
});

describe('seatStanding — what a council would do with the seat, as far as the daemon can tell', () => {
  it('a signed-in, active, council-enabled seat is eligible with no reason', () => {
    expect(seatStanding({ key: 'claude', enabled_for_council: true }, true)).toEqual({
      auth: 'signed_in',
      council_eligible: true,
      work_eligible: true,
      // crew#645: nothing asked the seat, and the standing says so.
      login_check: 'unverified', login_note: expect.stringMatching(/^login unverified/),
    });
  });

  it('a signed-out seat is NOT eligible — the reason says a council benches it and where to sign in', () => {
    const s = seatStanding({ key: 'codex', enabled_for_council: true }, false);
    expect(s.auth).toBe('signed_out');
    expect(s.council_eligible).toBe(false);
    expect(s.council_ineligible_reason).toMatch(/signed out/);
    expect(s.council_ineligible_reason).toMatch(/bench/);
    expect(s.council_ineligible_reason).toMatch(/Helpers page/);
  });

  it('a free-tier seat with no credential IS eligible, and names its tier and its source', () => {
    expect(seatStanding({ key: 'opencode', enabled_for_council: true }, false)).toEqual({
      auth: 'not_required',
      free_tier: FREE_TIER_SEATS['opencode'],
      free_tier_source: 'crew-heuristic',
      council_eligible: true,
      work_eligible: true,
      login_check: 'unverified', login_note: expect.stringMatching(/^login unverified/),
    });
  });

  it('crew keeps NO council bench of its own (R5b): standing is auth + enablement only — the engine benches per run', () => {
    // Before: a 30-min daemon-wide ballot count made this seat ineligible for every run. Now the
    // run's own `benched_seats` / `degradedReason` say what the engine did with it.
    const s = seatStanding({ key: 'opencode', enabled_for_council: true }, false);
    expect(s.council_eligible).toBe(true);
    expect('council_bench' in s).toBe(false);
  });

  it('unknown auth is eligible: refusing a seat the daemon cannot read would bench working keychain seats', () => {
    expect(seatStanding({ key: 'agy' }, null)).toEqual({ auth: 'unknown', council_eligible: true, work_eligible: true, login_check: 'unverified', login_note: expect.stringMatching(/^login unverified/) });
  });

  it('the seat’s runtime health is not an INPUT any more — an observed error never makes a seat ineligible (R5); a disabled seat is not eligible', () => {
    // `seatStanding` no longer takes the health reading at all: `inactive` is never produced and the
    // one bench is the engine's per-run ballot ledger, so there is nothing left for health to decide.
    expect(seatStanding({ key: 'claude', enabled_for_council: true }, true).council_eligible).toBe(true);
    // crew#916: `enabled_for_council: false` takes the ballot away and nothing more.
    const disabled = seatStanding({ key: 'claude', enabled_for_council: false }, true);
    expect(disabled).toEqual({
      auth: 'signed_in',
      council_eligible: false,
      council_ineligible_reason: 'not enabled for council',
      work_eligible: true,
      login_check: 'unverified', login_note: expect.stringMatching(/^login unverified/),
    });
  });
});

describe('seatStanding — the two roles are independent (crew#916, wicked-core#572)', () => {
  it('a work-only seat (enabled_for_council=false, seat_eligible_for_work=true) is not council-eligible but IS work-eligible', () => {
    const s = seatStanding({ key: 'worker', enabled_for_council: false, seat_eligible_for_work: true }, true);
    expect(s).toMatchObject({ council_eligible: false, council_ineligible_reason: 'not enabled for council', work_eligible: true });
    expect('work_ineligible_reason' in s).toBe(false);
  });

  it('a reviewer-only seat (enabled_for_council=true, seat_eligible_for_work=false) stays council-eligible and is not work-eligible', () => {
    const s = seatStanding({ key: 'judge', enabled_for_council: true, seat_eligible_for_work: false }, true);
    expect(s).toMatchObject({ council_eligible: true, work_eligible: false, work_ineligible_reason: expect.stringMatching(/reviewer-only/) });
    expect('council_ineligible_reason' in s).toBe(false);
  });

  it('a seat with neither role (the built-in agy) is eligible for neither, and is not called reviewer-only', () => {
    const s = seatStanding({ key: 'agy', enabled_for_council: false, seat_eligible_for_work: false }, true);
    expect(s).toMatchObject({ council_eligible: false, work_eligible: false, work_ineligible_reason: 'not enabled for council or work' });
  });

  it('the shared gates hold BOTH roles and lead both reasons, whatever the role flags', () => {
    const s = seatStanding({ key: 'codex', enabled_for_council: false, seat_eligible_for_work: true }, false);
    expect(s.council_ineligible_reason).toMatch(/^signed out/);
    expect(s.work_eligible).toBe(false);
    // A no-role seat that is signed out says signed out, not its role flags.
    const agy = seatStanding({ key: 'agy', enabled_for_council: false, seat_eligible_for_work: false }, false);
    expect(agy.council_ineligible_reason).toMatch(/^signed out/);
    expect(agy.work_ineligible_reason).toMatch(/^signed out/);
    expect(s.work_ineligible_reason).toMatch(/signed out/);
    const bench = { kind: 'quota_exhausted', reason: 'quota_exhausted (out of credits)', source: 'worker', at: '2026-10-18T10:00:00Z', until: '2026-10-18T10:30:00Z' } as never;
    const benched = seatStanding({ key: 'codex', enabled_for_council: true }, true, null, undefined, bench);
    expect(benched).toMatchObject({ council_eligible: false, work_eligible: false, work_ineligible_reason: expect.stringMatching(/^recent quota_exhausted/) });
  });
});

describe('chatSeatAdmission — the default seats of a chat, and WHY a seat is not one', () => {
  const governed = { key: 'claude', acp: { acp_input_governance: true, os_sandbox: false } };
  const ungoverned = { key: 'pi', acp: { acp_input_governance: false, os_sandbox: false } };
  const sandboxed = { key: 'codex', acp: { acp_input_governance: false, os_sandbox: true } };
  const noAcp = { key: 'copilot' };
  it('admits a managed Google profile only to a signed-in text chat without workspace access', () => {
    const seat = { key: 'agy', managed_google_text_only: true as const };
    expect(chatSeatAdmission(seat, 'signed_in', false, 'path')).toEqual({ ok: true });
    expect(chatSeatAdmission(seat, 'signed_out', false, 'path')).toMatchObject({ ok: false, source: 'auth' });
    expect(chatSeatAdmission(seat, 'signed_in', true, 'path')).toMatchObject({ ok: false, source: 'scope' });
    expect(chatSeatAdmission(seat, 'signed_in', true, 'path-bound')).toMatchObject({ ok: false, source: 'scope' });
  });
  it('an UNSCOPED chat admits every ACP seat that can take a turn — governed or not (chat is not a council; #533 review, F-4)', () => {
    for (const seat of [governed, ungoverned, sandboxed]) {
      expect(chatSeatAdmission(seat, 'signed_in', false)).toEqual({ ok: true });
      expect(chatSeatAdmission(seat, 'unknown', false)).toEqual({ ok: true });
      expect(chatSeatAdmission(seat, 'not_required', false)).toEqual({ ok: true });
    }
  });

  it('wicked-core#976: a seat the engine benches on the host floor is refused in every kind and scope, source engine, in plain words', () => {
    const benched = {
      ...ungoverned,
      host_floor_bench:
        'runs only on the container floor: on the host floor only claude and a bounded codex keep a per-call check, so a governed unit on this seat is refused (needs_container_floor) — set WICKED_SEAT_FLOOR=container or remove the seat',
    };
    for (const kind of ['pool', 'path', 'path-bound'] as const) {
      for (const scoped of [false, true]) {
        const v = chatSeatAdmission(benched, 'signed_in', scoped, kind);
        expect(v.ok).toBe(false);
        if (v.ok) return;
        expect(v.source).toBe('engine');
        expect(v.reason).toMatch(/only claude and codex can have each action checked/);
        expect(v.reason).toMatch(/WICKED_SEAT_FLOOR=container/);
        // Decided before the scope rules: no engine jargon, no scope remedy that cannot lift it.
        expect(v.reason).not.toMatch(/needs_container_floor|governance mode|scope the ask|open the chat unscoped|ACP/);
      }
    }
    // Unread on the host floor: refused with the unavailable sentence, before the scope rules.
    const unknown = { ...noAcp, host_floor_unknown: 'crew could not read which agents …' };
    const u = chatSeatAdmission(unknown, 'signed_in', true, 'path');
    expect(u).toEqual({ ok: false, source: 'engine', reason: 'crew could not read which agents …' });
    // An empty or absent reading is no bench.
    expect(chatSeatAdmission({ ...ungoverned, host_floor_bench: null }, 'signed_in', false, 'path')).toEqual({ ok: true });
    expect(chatSeatAdmission({ ...ungoverned, host_floor_bench: '' }, 'signed_in', false, 'path')).toEqual({ ok: true });
  });

  it('F-W1-003 = A (2026-09-15): a NON-ACP (wrapped) seat is not a chat seat — refused in BOTH modes, source scope, with an actionable reason', () => {
    for (const scoped of [false, true]) {
      const v = chatSeatAdmission(noAcp, 'signed_in', scoped);
      expect(v.ok).toBe(false);
      if (v.ok) return;
      expect(v.source).toBe('scope');
      expect(v.reason).toMatch(/no ACP adapter/);
      expect(v.reason).toMatch(/governed work in runs/);
      expect(v.reason).not.toMatch(/open the chat unscoped/);
    }
  });

  it('a signed-out seat is refused up front — the same auth predicate the roster reports', () => {
    const refused = chatSeatAdmission(governed, 'signed_out', false);
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.reason).toMatch(/signed out/);
    expect(refused.reason).toMatch(/Helpers page/);
  });

  it('a SCOPED chat restates the engine rule: governed or sandboxed seats pass; an ungoverned adapter or no adapter is refused by name (F-2R2-007)', () => {
    expect(chatSeatAdmission(governed, 'signed_in', true)).toEqual({ ok: true });
    expect(chatSeatAdmission(sandboxed, 'signed_in', true)).toEqual({ ok: true });
    const pi = chatSeatAdmission(ungoverned, 'signed_in', true);
    expect(pi.ok).toBe(false);
    if (!pi.ok) {
      expect(pi.reason).toMatch(/asks no permissions/);
      expect(pi.reason).toMatch(/open the chat unscoped/);
    }
    const copilot = chatSeatAdmission(noAcp, 'signed_in', true);
    expect(copilot.ok).toBe(false);
    if (!copilot.ok) expect(copilot.reason).toMatch(/no ACP adapter/);
  });

  it('every applicable reason is carried — a signed-out, ungoverned seat in a scoped chat says both', () => {
    const both = chatSeatAdmission(ungoverned, 'signed_out', true);
    expect(both.ok).toBe(false);
    if (both.ok) return;
    expect(both.reason).toMatch(/signed out/);
    expect(both.reason).toMatch(/asks no permissions/);
    expect(both.reason.split('; ')).toHaveLength(2);
  });
});

describe('ASK-C2 path admission (codex on #810 r9) + IG1-crew-2: standing is the gate where the run is bound; the governance MODE decides where it is not', () => {
  const wrapped = { key: 'codex', enabled_for_council: true } as never;
  // IG1-core-3 classes, as the engine's roster serialises them.
  const codexSelf = { key: 'codex', enabled_for_council: true, governance_class: 'os_sandbox', trust_flags: ['--sandbox', 'workspace-write'] } as never;
  const codexBypass = { key: 'codex', enabled_for_council: true, governance_class: 'none', trust_flags: ['--dangerously-bypass-approvals-and-sandbox'] } as never;
  const pi = { key: 'pi', enabled_for_council: true, governance_class: 'os_sandbox', acp: { acp_input_governance: false, os_sandbox: false } } as never;
  const piArmed = { key: 'pi', enabled_for_council: true, governance_class: 'os_sandbox', acp: { acp_input_governance: false, os_sandbox: true } } as never;
  const governed = { key: 'claude', enabled_for_council: true, governance_class: 'acp_input_governance', acp: { acp_input_governance: true, os_sandbox: false } } as never;
  it('path-bound (one repository): every seat in standing — every seat has at least the repository boundary there', () => {
    expect(chatSeatAdmission(wrapped, 'signed_in', true, 'path-bound')).toEqual({ ok: true });
    expect(chatSeatAdmission(pi, 'signed_in', true, 'path-bound')).toEqual({ ok: true });
    expect(chatSeatAdmission(codexBypass, 'signed_in', true, 'path-bound')).toEqual({ ok: true });
    expect(chatSeatAdmission(wrapped, 'signed_out', true, 'path-bound')).toMatchObject({ ok: false, source: 'auth' });
    expect(chatSeatAdmission({ key: 'agy', enabled_for_council: false, seat_eligible_for_work: false } as never, 'signed_in', true, 'path-bound')).toMatchObject({ ok: false, reason: expect.stringMatching(/disabled/) });
    // crew#916: an ask is work — a seat that only casts no ballot still takes a turn.
    expect(chatSeatAdmission({ key: 'worker', enabled_for_council: false } as never, 'signed_in', true, 'path-bound')).toEqual({ ok: true });
  });
  it('path, unscoped: standing only; path, scoped but unbound: admitted and os_sandbox{seat_record | self} take a turn, none is refused by name with the mode', () => {
    expect(chatSeatAdmission(wrapped, 'signed_in', false, 'path')).toEqual({ ok: true });
    expect(chatSeatAdmission(governed, 'signed_in', true, 'path')).toEqual({ ok: true });
    expect(chatSeatAdmission(codexSelf, 'signed_in', true, 'path')).toEqual({ ok: true });
    // C5: a record sandbox no longer holds a host-floor pi seat; the engine refuses its governed work.
    expect(chatSeatAdmission(piArmed, 'signed_in', true, 'path')).toMatchObject({ ok: false });
    // C5: pi keeps no per-call check on the interim host floor, bound or not.
    expect(chatSeatAdmission(pi, 'signed_in', true, 'path')).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/needs_container_floor/),
    });
    expect(chatSeatAdmission(codexBypass, 'signed_in', true, 'path')).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/governance mode for this scope is none — .*no per-call adapter to admit/),
    });
    // A seat the engine reported no class for is not claimed governed.
    expect(chatSeatAdmission(wrapped, 'signed_in', true, 'path')).toMatchObject({ ok: false, reason: expect.stringMatching(/no governance class/) });
  });
  it('pool (default): unchanged — a wrapped seat is never a pool seat', () => {
    expect(chatSeatAdmission(wrapped, 'signed_in', false)).toMatchObject({ ok: false, reason: expect.stringMatching(/no ACP adapter/) });
  });
});
