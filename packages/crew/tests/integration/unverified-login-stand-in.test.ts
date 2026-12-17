// crew#2230 at crew's real entry point: `POST /runs` on the real engine (`stub: false`), a build → review workflow.
//
// A one-seat local install: `claude` is signed in; `agy` (the `ghost`) reads login `unknown` (never signed in, nothing to read; it is
// benched only after its first refused turn). Such a seat is not an independent checker, so:
//   (1) with no consent the launch is refused `409 stand_in_choice` before a run exists (it used to be 201, then the
//       review failed on the ghost seat);
//   (2) with the person's consent the run launches with the ghost seat benched up front and the review planned on a
//       stand-in: no unit is planned on the ghost seat;
//   (3) the exclusion is narrow (a custom seat with no sign-in rule keeps counting; a named lead is never benched for it);
//   (4) a roster whose only seat reads `unknown` is read as it always was (nothing verified is left to leave out).
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreAdapter } from '../../src/core/adapter.js';
import { registerDef } from '../support/register-def.js';
import { createServer } from '../../src/api/server.js';
import { removeScratch } from '../setup/scratch.js';
import { baseSkillOff } from '../setup/base-skill-off.js';

const WORKFLOW = 'unverified-login-wf';
const OK_CLI = `process.stdout.write('did the work\\nVERDICT: PASS\\n');\nprocess.exit(0);\n`;
const SIGNED_OUT_CLI = `process.stderr.write('Not logged in. Please run /login\\n');\nprocess.exit(1);\n`;

type Ev = Record<string, unknown>;
let dir: string;
let priorHome: string | undefined;
let priorUserProfile: string | undefined;
let adapter: CoreAdapter;
let app: Awaited<ReturnType<typeof createServer>>;
let baseUrl: string;
let okPath: string;
let badPath: string;

async function getJson(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function postJson(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function phase(id: string, kind: 'build' | 'review', role: 'neutral' | 'evaluator', dependsOn: string[]): Record<string, unknown> {
  return { id, kind, gate_type: null, gate: 'auto', executes_code: false, verified_evidence: false, required_deliverables: [], depends_on: dependsOn, role, skill_ref: null, allowed_skills: [], validator_pin: null };
}

/** A roster seat as the daemon's own roster writes it (`seatStanding`: `auth`, `login_check`, the two eligibility flags). */
function seat(key: string, script: string, auth: 'signed_in' | 'unknown'): Record<string, unknown> {
  return {
    key, display_name: key, binary: process.execPath, headless_invocation: `${process.execPath} ${script} {PROMPT}`,
    auth, login_check: 'unverified', council_eligible: true, work_eligible: true,
  };
}
const solo = (): Record<string, unknown> => seat('claude', okPath, 'signed_in');
const ghost = (): Record<string, unknown> => seat('agy', badPath, 'unknown');

const launch = (id: string, seats: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
  postJson('/api/v1/runs', { problem: 'Build the thing, then review it.', sessionId: id, workflow: WORKFLOW, entityMode: 'shared', humanConfirm: 'none', clisJson: JSON.stringify(seats), ...extra });

async function settle(id: string): Promise<{ status: string; events: Ev[] }> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const { body } = await getJson(`/api/v1/runs/${id}`);
    const run = body['run'] as { session: Record<string, unknown> } | undefined;
    const status = String(run?.session['status']);
    if (['completed', 'failed', 'cancelled', 'awaiting_human'].includes(status)) {
      const { body: evBody } = await getJson(`/api/v1/runs/${id}/events`);
      return { status, events: evBody['events'] as Ev[] };
    }
    if (Date.now() > deadline) throw new Error(`${id} never settled`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'crew-unverified-login-'));
  const home = join(dir, 'home');
  mkdirSync(join(home, '.config', 'wicked-council'), { recursive: true });
  priorHome = process.env['HOME'];
  priorUserProfile = process.env['USERPROFILE'];
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  okPath = join(dir, 'ok-seat.mjs');
  badPath = join(dir, 'ghost-seat.mjs');
  writeFileSync(okPath, OK_CLI);
  writeFileSync(badPath, SIGNED_OUT_CLI);
  adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: false });
  baseSkillOff();
  app = await createServer(adapter);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const wf = await registerDef(adapter, { id: WORKFLOW, phases: [phase('build', 'build', 'neutral', []), phase('review', 'review', 'evaluator', ['build'])] });
  expect(wf.status, JSON.stringify(wf.body)).toBeLessThan(300);
}, 150_000);

afterAll(async () => {
  await app.close();
  adapter.close();
  if (priorHome === undefined) delete process.env['HOME']; else process.env['HOME'] = priorHome;
  if (priorUserProfile === undefined) delete process.env['USERPROFILE']; else process.env['USERPROFILE'] = priorUserProfile;
  removeScratch(dir);
});

describe('a seat whose login is unknown is not an independent checker (crew#2230)', () => {
  it('a one-seat install with an unverified second seat is asked the stand-in question before a run exists', async () => {
    const res = await launch('it-2230-ask', [solo(), ghost()]);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ code: 'stand_in_choice', retryWith: { standIns: true } });
    expect((await getJson('/api/v1/runs/it-2230-ask')).status).toBe(404);
  });

  it('with consent the review is planned on a stand-in and nothing is planned or dispatched on the unverified seat', async () => {
    const res = await launch('it-2230-consent', [solo(), ghost()], { standIns: true });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { status, events } = await settle('it-2230-consent');
    // (The host floor refuses to run a stand-in outside a seat container, so this rig stops there: the planning is the proof.)
    expect(status).not.toBe('cancelled');
    const distributed = events.filter((e) => e['type'] === 'unitDistributed').map((e) => String(e['cli']));
    expect(distributed.some((c) => c.startsWith('claude~')), JSON.stringify(distributed)).toBe(true);
    expect(distributed.includes('agy'), JSON.stringify(distributed)).toBe(false);
    expect(events.some((e) => e['type'] === 'stepFailed' && String(e['detail']).includes('agy'))).toBe(false);
  });

  // crew#2245 (rc.2 finding): two verified seats are enough, so nothing is asked, but the unverified seat used to stay in the
  // launched roster and was planned as the distinct evaluator (then failed, or was refused for a unit needing skills).
  it('two verified seats plus an unverified one: launched with no question and no unit planned on the unverified seat', async () => {
    const res = await launch('it-2245-two', [solo(), ghost(), seat('codex', okPath, 'signed_in')]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { events } = await settle('it-2245-two');
    const distributed = events.filter((e) => e['type'] === 'unitDistributed').map((e) => String(e['cli']));
    expect(distributed.length, JSON.stringify(distributed)).toBeGreaterThan(1);
    expect(distributed.includes('agy'), JSON.stringify(distributed)).toBe(false);
    expect(new Set(distributed).size, JSON.stringify(distributed)).toBe(2);
  });

  // (xreview r1) A planless launch asks nothing (`oneStep`), so a roster short of a judge is not refused: the unverified
  // seat (a keychain-signed-in claude reads unknown, crew#2244) may be the only independent judge there is, and stays.
  it('a planless launch short of a judge keeps the unverified seat in the roster it hands the engine', async () => {
    const spy = vi.spyOn(adapter, 'launchRun');
    try {
      const res = await postJson('/api/v1/runs', { problem: 'Just do the thing.', sessionId: 'it-2245-oneStep', entityMode: 'shared', humanConfirm: 'none', clisJson: JSON.stringify([seat('claude', okPath, 'unknown'), seat('codex', okPath, 'signed_in')]) });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const handed = JSON.parse(String((spy.mock.calls[0]![0] as { clisJson: string }).clisJson)) as Array<Record<string, unknown>>;
      expect(handed.find((x) => x['key'] === 'claude')).toMatchObject({ work_eligible: true });
    } finally {
      spy.mockRestore();
    }
  });

  it('a one-step launch (no plan, no workflow) on one verified seat plus an unverified one keeps the roster as read', async () => {
    const spy = vi.spyOn(adapter, 'launchRun');
    try {
      const res = await postJson('/api/v1/runs', { problem: 'Just do the thing.', sessionId: 'it-2245-oneStep-2', entityMode: 'shared', humanConfirm: 'none', clisJson: JSON.stringify([solo(), ghost()]) });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const handed = JSON.parse(String((spy.mock.calls[0]![0] as { clisJson: string }).clisJson)) as Array<Record<string, unknown>>;
      expect(handed.find((x) => x['key'] === 'agy')).toMatchObject({ work_eligible: true });
    } finally {
      spy.mockRestore();
    }
  });

  // An unverified seat that is the ONLY possible evaluator is not silently dropped: the question is asked (409).
  it('an unverified copilot as the only evaluator is asked about, not dropped', async () => {
    const res = await launch('it-2245-copilot', [solo(), seat('copilot', badPath, 'unknown')]);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ code: 'stand_in_choice' });
  });

  it('two verified seats plus an unverified one: the roster handed to the engine has the unverified seat benched', async () => {
    const spy = vi.spyOn(adapter, 'launchRun');
    try {
      const res = await launch('it-2245-handed', [solo(), ghost(), seat('codex', okPath, 'signed_in')]);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const handed = JSON.parse(String((spy.mock.calls[0]![0] as { clisJson: string }).clisJson)) as Array<Record<string, unknown>>;
      expect(handed.find((x) => x['key'] === 'agy')).toMatchObject({ work_eligible: false, work_ineligible_reason: 'login unverified' });
      expect(handed.find((x) => x['key'] === 'codex')).toMatchObject({ work_eligible: true });
    } finally {
      spy.mockRestore();
    }
  });

  it('a custom seat that reads unknown (no sign-in rule can tell) is never left out as unverified', async () => {
    const res = await launch('it-2230-custom', [solo(), seat('mylocal', okPath, 'unknown')]);
    // Whatever the roster's own shortage answers, the custom seat is never the one left out as unverified.
    expect(JSON.stringify(res.body)).not.toContain('login unverified');
  });

  it('a named lead is never benched for its unverified login: it is asked about the rest', async () => {
    const res = await launch('it-2230-primary', [solo(), ghost()], { primary: 'agy', standIns: true });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { events } = await settle('it-2230-primary');
    const distributed = events.filter((e) => e['type'] === 'unitDistributed').map((e) => String(e['cli']));
    expect(distributed, JSON.stringify(distributed)).toContain('agy');
  });

  it('a roster whose only seat reads unknown is read as before: asked, and launching on consent', async () => {
    const asked = await launch('it-2230-only', [seat('agy', okPath, 'unknown')]);
    expect(asked.status, JSON.stringify(asked.body)).toBe(409);
    expect(asked.body).toMatchObject({ code: 'stand_in_choice' });
    const res = await launch('it-2230-only-ok', [seat('agy', okPath, 'unknown')], { standIns: true });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });
});
