// Two seats of one CLI are one helper for every check: the rule itself (`core/seat-login.ts`), and each place that
// decides who may check whose work. The engine tells an evaluator from a builder by seat key, so without this a Studio
// profile beside its CLI was taken as an independent reviewer.
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreAdapter } from '../src/core/adapter.js';
import { rosterWithout } from '../src/interactive/review-events.js';
import { oneSeatPerLogin, oneSeatPerLoginJson, programOf, shareLogin } from '../src/core/seat-login.js';
import { readPreflight } from '../src/core/stand-in.js';
import type { CampaignDef } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';

const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'seat-login-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) removeScratch(d); });

const profile = `claude#studio_${'a'.repeat(32)}`;
const profile2 = `claude#studio_${'b'.repeat(32)}`;
const seat = (key: string, display_name = key, extra: Record<string, unknown> = {}) =>
  ({ key, display_name, headless_invocation: `${key.split('#')[0]} -p "{PROMPT}"`, council_eligible: true, work_eligible: true, ...extra });
const claude = seat('claude', 'Claude');
const review = seat(profile, 'Claude review');
const codex = seat('codex', 'Codex');
const keys = (seats: readonly unknown[]): unknown[] => seats.map((s) => (s as { key: unknown }).key);

describe('one seat per CLI', () => {
  it('a Studio profile beside its CLI: the CLI stays, and the sentence says who shares what', () => {
    const r = oneSeatPerLogin([claude, review, codex]);
    expect(keys(r.seats)).toEqual(['claude', 'codex']);
    expect(r.leftOut).toEqual([{ seat: profile, sharesWith: 'claude', why: "Claude review runs the same CLI as Claude, so Crew does not count it as an independent reviewer and it is not on this job." }]);
  });

  it('the named lead stays, whichever of the two it is', () => {
    expect(keys(oneSeatPerLogin([claude, review, codex], [profile]).seats)).toEqual([profile, 'codex']);
    // A chosen reviewer wins over a seat nobody named; two named ones are reduced too, the lead first.
    expect(keys(oneSeatPerLogin([claude, review, codex], ['codex', profile]).seats)).toEqual([profile, 'codex']);
    expect(keys(oneSeatPerLogin([claude, review], ['claude', profile]).seats)).toEqual(['claude']);
  });

  it('two profiles of one CLI are one helper', () => {
    expect(keys(oneSeatPerLogin([review, seat(profile2)]).seats)).toEqual([profile]);
  });

  it('another record that runs the same program is the same CLI; one behind a shell or an interpreter is not guessed', () => {
    const alias = seat('my-reviewer', 'My reviewer', { headless_invocation: '"/opt/tools/Claude.exe" -p "{PROMPT}"' });
    expect(keys(oneSeatPerLogin([claude, alias]).seats)).toEqual(['claude']);
    expect(shareLogin(review, alias)).toBe(true);
    const a = seat('a', 'A', { headless_invocation: 'bash /x/a.sh' });
    const b = seat('b', 'B', { headless_invocation: 'bash /x/b.sh' });
    expect(keys(oneSeatPerLogin([a, b]).seats)).toEqual(['a', 'b']);
    expect(programOf({ headless_invocation: 'KEY=1 claude -p' })).toBeUndefined();
  });

  it('a configured second instance runs the same CLI, so it is the same helper (the engine refuses its review of `claude`), and so is a stand-in', () => {
    const r = oneSeatPerLogin([claude, seat('claude#2', 'Claude 2'), codex]);
    expect(keys(r.seats)).toEqual(['claude', 'codex']);
    expect(r.leftOut).toMatchObject([{ seat: 'claude#2', sharesWith: 'claude' }]);
    expect(shareLogin('claude', 'claude#2')).toBe(true);
    expect(shareLogin('claude#2', 'claude')).toBe(true);
    expect(shareLogin('claude#2~1', 'claude#3')).toBe(true);
    expect(shareLogin('claude~1', profile)).toBe(true);
    expect(shareLogin('claude', 'codex')).toBe(false);
  });

  it('says only what Crew knows: two seats of one CLI may use different accounts, so the sentence never claims a shared sign-in', () => {
    const r = oneSeatPerLogin([seat('pi-openai', 'Pi OpenAI', { headless_invocation: 'pi --provider openai -p' }), seat('pi-gemini', 'Pi Gemini', { headless_invocation: 'pi --provider google -p' })]);
    expect(r.leftOut.map((s) => s.why)).toEqual(['Pi Gemini runs the same CLI as Pi OpenAI, so Crew does not count it as an independent reviewer and it is not on this job.']);
  });

  it('with no lead named, a seat that can work now stays over one that only votes, is unverified or is signed out', () => {
    const only = (s: Record<string, unknown>) => keys(oneSeatPerLogin([{ ...claude, ...s }, review]).seats);
    expect(only({ seat_eligible_for_work: false })).toEqual([profile]);
    expect(only({ auth: 'unknown' })).toEqual([profile]);
    const signedOut = oneSeatPerLogin([{ ...claude, council_eligible: false, work_eligible: false }, review]);
    expect(keys(signedOut.seats)).toEqual([profile]);
    expect(signedOut.leftOut).toEqual([]);
    // None usable: the engine names each and its cause.
    const none = [claude, review].map((s) => ({ ...s, council_eligible: false, work_eligible: false }));
    expect(oneSeatPerLogin(none).seats).toEqual(none);
  });

  it('is stable, and leaves what it cannot read, and a duplicate key, to the engine', () => {
    const once = oneSeatPerLoginJson(JSON.stringify([claude, review]));
    expect(oneSeatPerLoginJson(once.clisJson)).toEqual({ clisJson: once.clisJson, leftOut: [] });
    for (const raw of ['{', '{"a":1}', '[]', '["odd",null]', JSON.stringify([claude, claude])]) expect(oneSeatPerLoginJson(raw).clisJson).toBe(raw);
  });
});

describe('every launcher hands the engine one seat per CLI', () => {
  const launch = async (extra: Record<string, unknown>): Promise<unknown[]> => {
    const a = new CoreAdapter({ dbPath: join(scratch(), 'core.db'), stub: true });
    const got: string[] = [];
    const core = (a as unknown as { core: Record<string, unknown> }).core;
    core['launchRun'] = async (o: { clisJson: string; sessionId: string }) => { got.push(o.clisJson); return o.sessionId; };
    try {
      await a.launchRun({ problem: 'x', sessionId: 'login-1', clisJson: JSON.stringify([claude, review, codex]), ...extra });
    } finally {
      await a.close();
    }
    return keys(JSON.parse(got[0]!) as unknown[]);
  };

  it('launchRun', async () => {
    expect(await launch({})).toEqual(['claude', 'codex']);
    expect(await launch({ primary: profile })).toEqual([profile, 'codex']);
  });

  it('launchRun: an excluded author whose record is dropped as a second name still excludes the seat that stays', async () => {
    const alias = seat('my-claude', 'My Claude', { headless_invocation: 'claude --model opus -p' });
    const a = new CoreAdapter({ dbPath: join(scratch(), 'core.db'), stub: true });
    const got: Array<{ clisJson: string; excludeSeats?: string[] }> = [];
    (a as unknown as { core: Record<string, unknown> }).core['launchRun'] = async (o: { clisJson: string; sessionId: string }) => { got.push(o); return o.sessionId; };
    try {
      await a.launchRun({ problem: 'x', sessionId: 'login-2', clisJson: JSON.stringify([claude, alias, codex]), excludeSeats: ['my-claude'] });
    } finally {
      await a.close();
    }
    expect(got[0]!.excludeSeats).toEqual(['my-claude', 'claude']);
  });

  it('a reduced launch waived the check: its roster is as sent', async () => {
    expect(await launch({ reducedAssurance: true })).toEqual(['claude', profile, 'codex']);
  });

  it('launchCampaign, on every node, without changing the caller\'s def', async () => {
    const a = new CoreAdapter({ dbPath: join(scratch(), 'core.db'), stub: true });
    const got: string[] = [];
    const core = (a as unknown as { core: Record<string, unknown> }).core;
    for (const m of ['resumeCampaign', 'cancelCampaign', 'campaignDetail', 'campaignList']) core[m] = async () => 'null';
    core['launchCampaign'] = async (json: string) => { got.push(json); return 'c1'; };
    const def = { id: 'c1', name: 'c', policy: 'fail_fast', max_concurrency: 1, edges: [], nodes: ['a', 'b'].map((node_id) => ({ node_id, run_spec: { problem: 'x', clis: [claude, review, codex], entity_mode: 'shared' } })) } as unknown as CampaignDef;
    try {
      await a.launchCampaign(def);
    } finally {
      await a.close();
    }
    for (const node of (JSON.parse(got[0]!) as CampaignDef).nodes) expect(keys(node.run_spec.clis)).toEqual(['claude', 'codex']);
    expect(def.nodes[0]!.run_spec.clis).toHaveLength(3);
  });
});

describe('the real engine, asked as a launch asks it', () => {
  // The engine's own seat records, as `GET /roster` serves them; a Studio profile is its CLI's under another key.
  const record = (key: string, as = key, name = key) => ({ ...(CoreAdapter.roster() as Array<Record<string, unknown>>).find((s) => s['key'] === key)!, key: as, display_name: name, council_eligible: true, work_eligible: true });
  const ask = async (seats: unknown[], primary: string) => {
    const a = new CoreAdapter({ dbPath: join(scratch(), 'core.db'), stub: true });
    try {
      const { clisJson } = oneSeatPerLoginJson(JSON.stringify(seats), [primary]);
      const p = readPreflight(await a.independencePreflight({ problem: 'x', sessionId: 'p', clisJson, workflow: 'bug', primary }))!;
      const of = (role: string) => p.roles.find((r) => r.role === role)!;
      return { reviewer: of('evaluator'), judge: of('judge') };
    } finally {
      await a.close();
    }
  };

  it('a second instance fills no reviewer role either, so the launch asks before any work is paid for', async () => {
    const pair = await ask([record('claude'), record('claude', 'claude#2', 'Claude 2')], 'claude');
    expect(pair.reviewer).toMatchObject({ real: [], canStandIn: true });
    expect(pair.reviewer.shortBy).toBeGreaterThan(0);
  });

  it('a second name for one CLI fills no reviewer role, so the launch asks; another CLI does', async () => {
    const [claude, review, codex] = [record('claude'), record('claude', profile, 'Claude review'), record('codex')];
    const pair = await ask([claude, review], 'claude');
    expect(pair.reviewer).toMatchObject({ real: [], canStandIn: true });
    expect(pair.reviewer.shortBy).toBeGreaterThan(0);
    expect(pair.judge.shortBy).toBeGreaterThan(0);
    const three = await ask([claude, review, codex], 'claude');
    expect(three.reviewer).toMatchObject({ real: ['codex'], shortBy: 0 });
  });
});

describe('who may check whose work', () => {
  it('a record that runs an author\'s program is no outside reviewer', () => {
    const alias = seat('my-reviewer', 'My reviewer', { headless_invocation: 'claude -p "{PROMPT}"' });
    expect(keys(rosterWithout([claude, alias, codex], ['claude']))).toEqual(['codex']);
    expect(keys(rosterWithout([claude, alias, codex], ['my-reviewer']))).toEqual(['codex']);
    // The author's record is read from every seat Crew knows, not only the ones on this job.
    expect(keys(rosterWithout([claude, codex], ['my-reviewer'], [claude, alias, codex]))).toEqual(['codex']);
  });
});
