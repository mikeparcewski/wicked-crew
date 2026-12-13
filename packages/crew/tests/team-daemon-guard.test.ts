import { describe, expect, it } from 'vitest';
import { ALLOW_SECOND_DAEMON_ENV, guardDecision, liveMessage } from '../src/core/team-daemon-guard.js';

describe('one daemon per team store (crew#2155, O1)', () => {
  it('starts when there is no team store or the claim is held by this daemon, silently', () => {
    for (const a of ['not-team', 'claimed'] as const) expect(guardDecision(a, {})).toEqual({ refuse: false, message: null });
  });
  it('REFUSES to start when another daemon holds the team store, naming the way out; the override runs it with a loud warning', () => {
    const refused = guardDecision('held-elsewhere', {});
    expect(refused.refuse).toBe(true);
    expect(refused.message).toMatch(/ONE daemon per team store/);
    expect(refused.message).toContain(ALLOW_SECOND_DAEMON_ENV);
    const allowed = guardDecision('held-elsewhere', { [ALLOW_SECOND_DAEMON_ENV]: '1' });
    expect(allowed.refuse).toBe(false);
    expect(allowed.message).toMatch(/WARNING.*splits them/);
  });
  it('fails open, loudly, when the store cannot be asked, and says why without anything else', () => {
    const d = guardDecision('unknown: store down', {});
    expect(d.refuse).toBe(false);
    expect(d.message).toContain('store down');
  });
  it('reports a lost claim on every check and nothing while it holds', () => {
    expect(liveMessage('false')).toMatch(/lost its claim/);
    expect(liveMessage('true')).toBeNull();
    expect(liveMessage('null')).toBeNull();
  });
});
