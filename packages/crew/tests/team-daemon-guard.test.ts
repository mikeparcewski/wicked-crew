import { describe, expect, it } from 'vitest';
import { bootTeamGuard } from '../src/core/team-daemon-guard.js';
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

  const harness = (answers: Array<string | null>, live: string[] = []) => {
    const log: string[] = [];
    const calls: string[] = [];
    let exitCode: number | null = null;
    let tick: () => void = () => undefined;
    const claim = async () => { calls.push('claim'); return answers.shift() ?? null; };
    const deps = {
      claim,
      live: async () => { calls.push('live'); return live.shift() ?? 'true'; },
      env: {} as NodeJS.ProcessEnv,
      log: (l: string) => { log.push(l); },
      exit: (c: number) => { exitCode = c; },
      every: (fn: () => void) => { tick = fn; return { unref: () => undefined }; },
    };
    return { deps, log, calls, exit: () => exitCode, tick: async () => { tick(); await new Promise((r) => setTimeout(r, 5)); } };
  };

  it('boot wiring: a refused claim exits 1 and the daemon does not go on; no timer is started', async () => {
    const h = harness(['held-elsewhere']);
    expect(await bootTeamGuard(h.deps)).toBe(false);
    expect(h.exit()).toBe(1);
    expect(h.log.join('\n')).toMatch(/ONE daemon per team store/);
    expect(h.log.join('\n')).toMatch(/terminate that one backend pid/);
    await h.tick();
    expect(h.calls).toEqual(['claim']);
  });
  it('boot wiring: an engine without the call goes on, silently, with no timer work', async () => {
    const h = harness([null]);
    expect(await bootTeamGuard(h.deps)).toBe(true);
    await h.tick();
    expect(h.calls).toEqual(['claim']);
    expect(h.log).toEqual([]);
  });
  it('an unreachable store at boot starts unguarded, then the timer RETRIES the claim and says so once when it lands', async () => {
    const h = harness(['unknown: connection refused', 'unknown: connection refused', 'claimed']);
    expect(await bootTeamGuard(h.deps)).toBe(true);
    expect(h.exit()).toBeNull();
    expect(h.log).toHaveLength(1);
    await h.tick();
    expect(h.log).toHaveLength(1); // still down: no repeated noise
    await h.tick();
    expect(h.log[1]).toMatch(/holds the one-daemon claim/);
    await h.tick();
    expect(h.calls.slice(-1)).toEqual(['live']); // from now on it watches the claim
  });
  it('a retry that finds another daemon says it loudly (the daemon is already up, so it warns, it does not exit)', async () => {
    const h = harness(['unknown: down', 'held-elsewhere']);
    await bootTeamGuard(h.deps);
    await h.tick();
    expect(h.exit()).toBeNull();
    expect(h.log.at(-1)).toMatch(/another daemon runs on this team store/);
  });
  it('a claimed daemon reports a lost claim on each check', async () => {
    const h = harness(['claimed'], ['false', 'false']);
    await bootTeamGuard(h.deps);
    await h.tick();
    await h.tick();
    expect(h.log.filter((l) => /lost its claim/.test(l))).toHaveLength(2);
  });
});
