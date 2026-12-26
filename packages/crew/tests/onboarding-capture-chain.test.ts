// crew#552: a completed onboarding run chains capture-learnings for its repo — filed in the
// onboarding run's project, roster with standing, `chainedFrom` on the launch entry (DTO
// `chained_from`, a `runChained` frame) — once per completion (a resume's re-terminal and a restart
// launch nothing more), never after a failed onboarding, never when switched off, one at a time.

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/api/audit.js';
import { CAPTURE_LEARNINGS_WORKFLOW, OnboardingCaptureChain } from '../src/api/onboarding-capture.js';
import { RunTimingIndex, recordRunLaunched } from '../src/api/run-timing-index.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { CoreEvent } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeScratch(d);
});

const settle = () => new Promise((r) => setTimeout(r, 10));
const frame = (type: string, session: string) => ({ type, session }) as unknown as CoreEvent;

/** The engine's own preflights (`tests/fixtures/stand-in-preflight-*.json`, written by core's independence tests). */
const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

function harness(opts: { autoCapture?: boolean; audit?: AuditLog; index?: RunTimingIndex; projectAutoCapture?: boolean;
  roster?: unknown[]; preflight?: string | ((input: Record<string, unknown>) => string); standInReview?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'onboard-chain-'));
  dirs.push(dir);
  const audit = opts.audit ?? new AuditLog(join(dir, 'audit.log'), () => undefined);
  const runTimingIndex = opts.index ?? new RunTimingIndex();
  const launches: Array<Record<string, unknown>> = [];
  const preflights: Array<Record<string, unknown>> = [];
  const filed: Array<[string, string]> = [];
  const frames: Array<Record<string, unknown>> = [];
  const cancels: string[] = [];
  const logs: string[] = [];
  const onboarded = new Map([['onb-1', 'repo-a'], ['onb-2', 'repo-b'], ['onb-3', 'repo-a']]);
  const adapter = {
    onboardedRepoOf: (runId: string) => onboarded.get(runId),
    seatsForWorkflow: async (id: string) => opts.roster ?? [{ key: 'claude', for: id }],
    ...(opts.preflight !== undefined ? {
      supportsStandIns: () => true,
      independencePreflight: async (input: Record<string, unknown>) => { preflights.push(input); const p = opts.preflight!; return typeof p === 'function' ? p(input) : p; },
    } : {}),
    launchRun: async (input: Record<string, unknown>) => {
      launches.push(input);
      return `cap-${launches.length}`;
    },
    getSettings: async () => ({ ...(opts.autoCapture !== undefined ? { onboardingAutoCapture: opts.autoCapture } : {}), ...(opts.standInReview !== undefined ? { standInReview: opts.standInReview } : {}) }),
    listRepos: async () => [{ id: 'repo-a', name: 'alpha' }, { id: 'repo-b', name: 'beta' }],
    cancelRun: async (runId: string) => {
      cancels.push(runId);
      if (runId === 'cap-refused') throw new Error('the engine refused the stop');
      return 'cancelled';
    },
  } as unknown as CoreAdapter;
  const chain = new OnboardingCaptureChain({
    adapter,
    runTimingIndex,
    audit,
    projectOf: (runId) => (runId === 'onb-1' ? 'proj-1' : undefined),
    projectAutoCapture: (projectId) => (projectId === 'proj-1' ? opts.projectAutoCapture : undefined),
    fileRun: (runId, projectId) => filed.push([runId, projectId]),
    broadcast: (f) => frames.push(f as unknown as Record<string, unknown>),
    log: (m) => logs.push(m),
  });
  return { chain, audit, runTimingIndex, preflights, launches, filed, frames, cancels, logs };
}

describe('crew#552 — onboarding → capture-learnings', () => {
  it('a completed onboarding launches ONE capture for its repo, filed in its project, with the roster for the workflow; the chain is recorded and announced', async () => {
    const h = harness();
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toHaveLength(1);
    expect(h.launches[0]).toMatchObject({ workflow: CAPTURE_LEARNINGS_WORKFLOW, repoRef: 'repo-a', projectId: 'proj-1', problem: 'Capture learnings from alpha' });
    expect(JSON.parse(String(h.launches[0]!['clisJson']))).toEqual([{ key: 'claude', for: 'capture-learnings' }]);
    expect(h.filed).toEqual([['cap-1', 'proj-1']]);
    expect(h.frames).toEqual([{ type: 'runChained', session: 'cap-1', from: 'onb-1', workflow: 'capture-learnings', project_id: 'proj-1' }]);
    expect(h.runTimingIndex.chainedFromOf('cap-1')).toBe('onb-1');
    expect(h.runTimingIndex.chainedRunOf('onb-1')).toBe('cap-1');
    // A resume's second terminal frame for the same onboarding launches nothing.
    h.chain.onEvent(frame('sessionCompleted', 'cap-1'));
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toHaveLength(1);
  });

  it('after a restart the launch entry is read back: the same onboarding chains nothing, the DTO still names its source', async () => {
    const first = harness();
    first.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    await first.audit.flush();
    const index = new RunTimingIndex();
    index.hydrateFromLaunchEntries(await first.audit.readAll({ action: 'run.launched' }));
    expect(index.chainedFromOf('cap-1')).toBe('onb-1');
    const restarted = harness({ audit: first.audit, index });
    restarted.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(restarted.launches).toEqual([]);
  });

  it('a failed or cancelled onboarding, a run that is not an onboarding, the setting off, or autoCapture:false at launch: nothing', async () => {
    const h = harness();
    h.chain.onEvent(frame('sessionFailed', 'onb-1'));
    h.chain.onEvent(frame('runCancelled', 'onb-2'));
    h.chain.onEvent(frame('sessionCompleted', 'other-run'));
    await settle();
    expect(h.launches).toEqual([]);

    const off = harness({ autoCapture: false });
    off.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(off.launches).toEqual([]);

    const oneOff = harness();
    recordRunLaunched(oneOff.audit, oneOff.runTimingIndex, { id: 'op', kind: 'human', trust: 'operator' } as never, 'onb-2', { workflow: 'onboarding', repoRef: 'repo-b', autoCapture: false });
    oneOff.chain.onEvent(frame('sessionCompleted', 'onb-2'));
    await settle();
    expect(oneOff.launches).toEqual([]);
  });

  it('a project\'s own override wins over the daemon setting, both ways', async () => {
    const projOff = harness({ projectAutoCapture: false });
    projOff.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    projOff.chain.onEvent(frame('sessionCompleted', 'onb-2')); // not in a project: the setting (on)
    await settle();
    expect(projOff.launches.map((l) => l['repoRef'])).toEqual(['repo-b']);
    const projOn = harness({ autoCapture: false, projectAutoCapture: true });
    projOn.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(projOn.launches.map((l) => l['repoRef'])).toEqual(['repo-a']);
  });

  it('one chained capture at a time: the next launches when the running one ends; a re-index is a new onboarding and gets its own capture', async () => {
    const h = harness();
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    h.chain.onEvent(frame('sessionCompleted', 'onb-2'));
    await settle();
    expect(h.launches.map((l) => l['repoRef'])).toEqual(['repo-a']);
    h.chain.onEvent(frame('sessionFailed', 'cap-1'));
    await settle();
    expect(h.launches.map((l) => l['repoRef'])).toEqual(['repo-a', 'repo-b']);
    h.chain.onEvent(frame('sessionCompleted', 'cap-2'));
    h.chain.onEvent(frame('sessionCompleted', 'onb-3')); // re-index of repo-a
    await settle();
    expect(h.launches.map((l) => l['repoRef'])).toEqual(['repo-a', 'repo-b', 'repo-a']);
    expect(h.runTimingIndex.chainedRunOf('onb-3')).toBe('cap-3');
  });

  it('codex on #552: a capture that ends before launchRun answers frees the slot; a duplicate completion during the launch is not queued again', async () => {
    const h = harness();
    let release: (id: string) => void = () => undefined;
    const adapter = (h.chain as unknown as { deps: { adapter: { launchRun: unknown } } }).deps.adapter;
    adapter.launchRun = (input: Record<string, unknown>) => {
      h.launches.push(input);
      return new Promise<string>((r) => { release = r; });
    };
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    h.chain.onEvent(frame('sessionCompleted', 'onb-1')); // duplicate while launching
    h.chain.onEvent(frame('sessionCompleted', 'onb-2'));
    h.chain.onEvent(frame('sessionCompleted', 'cap-fast')); // the capture already ended
    release('cap-fast');
    await settle();
    adapter.launchRun = async (input: Record<string, unknown>) => {
      h.launches.push(input);
      return `cap-${h.launches.length}`;
    };
    await settle();
    // onb-1 launched once; the slot was free at once, so onb-2 launched next.
    expect(h.launches.map((l) => l['repoRef'])).toEqual(['repo-a', 'repo-b']);
  });

  it('crew#1365: a capture onboarding started that stops at a gate is ended by crew, saying why in one line; it never waits on the person', async () => {
    const h = harness();
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toHaveLength(1);
    // A run nobody chained, parked at a gate: the person's, as before.
    h.chain.onEvent({ type: 'awaitingHuman', session: 'someone-elses', gateKind: 'escalation' } as unknown as CoreEvent);
    // The small repository's first step had nothing to review; its floor escalated.
    const parked = { type: 'awaitingHuman', session: 'cap-1', ord: 1, gateKind: 'escalation', prompt: 'phase produced no reviewable\nsubstance' } as unknown as CoreEvent;
    h.chain.onEvent(parked);
    h.chain.onEvent(parked); // the same frame again (a replay): one stop
    await settle();
    expect(h.cancels).toEqual(['cap-1']);
    // A replay after the stop took, before its end frame: still one (review r1).
    h.chain.onEvent(parked);
    await settle();
    expect(h.cancels).toEqual(['cap-1']);
    await h.audit.flush();
    const lines = await h.audit.readAll({ action: 'run.cancelled' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      runId: 'cap-1',
      actor: { id: 'onboarding', kind: 'system' },
      detail: { status: 'cancelled', reason: 'Capture learnings from alpha stopped at escalation (phase produced no reviewable substance): onboarding started it, so crew ends it rather than ask you. Run Capture learnings yourself to try again.' },
    });
    // Its end frees the slot, and a later frame for it stops nothing more.
    h.chain.onEvent(frame('runCancelled', 'cap-1'));
    h.chain.onEvent(parked);
    await settle();
    expect(h.cancels).toEqual(['cap-1']);
  });

  it('core#1799 (train-12 cert): a capture whose review failed is ended with what the review said, never the answers nobody gives', async () => {
    const h = harness();
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    // The engine's own frames, in their order (cert run 3b395499: gateEscalated, then awaitingHuman, same ord).
    h.chain.onEvent({
      type: 'gateEscalated', session: 'cap-1', ord: 5, condition: 'verdict_not_pass', denialSource: 'evaluator_verdict',
      verdictSummary: "the evaluator's verdict is FAIL\nEvaluator review; no repository files changed.\n\nThe capture report counts 4 proposals but two cite no source.",
    } as unknown as CoreEvent);
    h.chain.onEvent({
      type: 'awaitingHuman', session: 'cap-1', ord: 5, gateKind: 'escalation',
      prompt: "Unit 5 verdict is NOT PASS (the evaluator's verdict is FAIL) — confirm to retry the phase, request changes to send the review back to the creator phase, or reject to cancel the run [engine gate: a denied unit pauses for a decision instead of failing the run (core#464)]",
    } as unknown as CoreEvent);
    await settle();
    expect(h.cancels).toEqual(['cap-1']);
    await h.audit.flush();
    const lines = await h.audit.readAll({ action: 'run.cancelled' });
    expect(lines).toHaveLength(1);
    const reason = String((lines[0]!.detail as Record<string, unknown>)['reason']);
    expect(reason).toBe(
      "Capture learnings from alpha stopped at escalation (Unit 5 verdict is NOT PASS (the evaluator's verdict is FAIL)): onboarding started it, so crew ends it rather than ask you. Its review said: “Evaluator review; no repository files changed. The capture report counts 4 proposals but two cite no source.” Run Capture learnings yourself to try again.",
    );
    expect(reason).not.toMatch(/confirm to retry|request changes|reject to cancel/u);
  });

  it('xreview r1+r2 on #1831: the review words are scrubbed (field spellings, URL userinfo, home paths); a rerun step forgets them', async () => {
    const h = harness();
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    h.chain.onEvent(frame('sessionCompleted', 'onb-2'));
    h.chain.onEvent(frame('sessionCompleted', 'onb-3'));
    await settle();
    // cap-1: a review that quotes credentials and, in a clause of its own, a home path.
    h.chain.onEvent({
      type: 'gateEscalated', session: 'cap-1', ord: 5, condition: 'verdict_not_pass',
      verdictSummary: "the evaluator's verdict is FAIL\nThe proposal copies {'password': 'hunter2'} and postgres://alice:s3cretpw@db:5432/app. It cites /home/alice/notes.md as its source.",
    } as unknown as CoreEvent);
    h.chain.onEvent({ type: 'awaitingHuman', session: 'cap-1', ord: 5, gateKind: 'escalation', prompt: "Unit 5 verdict is NOT PASS (the evaluator's verdict is FAIL) — confirm to retry" } as unknown as CoreEvent);
    await settle();
    h.chain.onEvent(frame('runCancelled', 'cap-1'));
    await settle();
    // cap-2: a review escalated, the step ran again (`unitDispatched`), and the SAME ord escalated with no summary.
    h.chain.onEvent({ type: 'gateEscalated', session: 'cap-2', ord: 2, condition: 'verdict_not_pass', verdictSummary: 'FAIL\nstale words from the first attempt' } as unknown as CoreEvent);
    h.chain.onEvent({ type: 'unitDispatched', session: 'cap-2', ord: 2 } as unknown as CoreEvent);
    h.chain.onEvent({ type: 'awaitingHuman', session: 'cap-2', ord: 2, gateKind: 'escalation', prompt: 'Unit 2 stopped — the seat gave no answer' } as unknown as CoreEvent);
    await settle();
    h.chain.onEvent(frame('runCancelled', 'cap-2'));
    await settle();
    // cap-3: the same, the run resumed (`resumed`) instead.
    h.chain.onEvent({ type: 'gateEscalated', session: 'cap-3', ord: 2, condition: 'verdict_not_pass', verdictSummary: 'FAIL\nstale words before the resume' } as unknown as CoreEvent);
    h.chain.onEvent({ type: 'resumed', session: 'cap-3' } as unknown as CoreEvent);
    h.chain.onEvent({ type: 'awaitingHuman', session: 'cap-3', ord: 2, gateKind: 'escalation', prompt: 'Unit 2 stopped — the seat gave no answer' } as unknown as CoreEvent);
    await settle();
    expect(h.cancels).toEqual(['cap-1', 'cap-2', 'cap-3']);
    await h.audit.flush();
    const reasons = (await h.audit.readAll({ action: 'run.cancelled' })).map((l) => String((l.detail as Record<string, unknown>)['reason']));
    expect(reasons).toHaveLength(3);
    const one = reasons.find((r) => r.includes('Unit 5'))!;
    expect(one).toContain('Its review said: “The proposal copies');
    expect(one).toContain('It cites ~/notes.md as its source.');
    expect(one).not.toMatch(/hunter2|s3cretpw|alice/u);
    for (const r of reasons.filter((x) => x !== one)) {
      expect(r).toBe('Capture learnings from alpha stopped at escalation (Unit 2 stopped — the seat gave no answer): onboarding started it, so crew ends it rather than ask you. Run Capture learnings yourself to try again.'.replace('alpha', r.includes('beta') ? 'beta' : 'alpha'));
      expect(r).not.toContain('stale words');
    }
  });

  it('xreview r2 on #1831: an escalation that is not a failed review keeps its whole prompt; a refused stop keeps the review for the next try', async () => {
    const h = harness();
    const adapter = (h.chain as unknown as { deps: { adapter: { cancelRun: unknown } } }).deps.adapter;
    let refuse = 1;
    adapter.cancelRun = async (runId: string) => {
      h.cancels.push(runId);
      if (runId === 'cap-2' && refuse-- > 0) throw new Error('the engine refused the stop');
      return 'cancelled';
    };
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    h.chain.onEvent(frame('sessionCompleted', 'onb-2'));
    await settle();
    // cap-1: a dead seat escalates with a summary of its own (core `dead_seat`): no review ran.
    h.chain.onEvent({ type: 'gateEscalated', session: 'cap-1', ord: 3, condition: 'dead_seat', denialSource: 'dead_seat', verdictSummary: 'the claude seat did not answer its probe' } as unknown as CoreEvent);
    h.chain.onEvent({ type: 'awaitingHuman', session: 'cap-1', ord: 3, gateKind: 'escalation', prompt: 'Unit 3 seat is not answering — confirm to retry on another seat' } as unknown as CoreEvent);
    await settle();
    h.chain.onEvent(frame('runCancelled', 'cap-1'));
    await settle();
    // cap-2: a failed review; the first stop is refused, the replayed gate frame stops it with the review's words.
    h.chain.onEvent({ type: 'gateEscalated', session: 'cap-2', ord: 5, condition: 'verdict_not_pass', verdictSummary: "the evaluator's verdict is FAIL\nTwo proposals cite no source." } as unknown as CoreEvent);
    const parked = { type: 'awaitingHuman', session: 'cap-2', ord: 5, gateKind: 'escalation', prompt: "Unit 5 verdict is NOT PASS (the evaluator's verdict is FAIL) — confirm to retry" } as unknown as CoreEvent;
    h.chain.onEvent(parked);
    await settle();
    h.chain.onEvent(parked);
    await settle();
    expect(h.cancels).toEqual(['cap-1', 'cap-2', 'cap-2']);
    await h.audit.flush();
    const reasons = (await h.audit.readAll({ action: 'run.cancelled' })).map((l) => String((l.detail as Record<string, unknown>)['reason']));
    expect([...reasons].sort()).toEqual([
      'Capture learnings from alpha stopped at escalation (Unit 3 seat is not answering — confirm to retry on another seat): onboarding started it, so crew ends it rather than ask you. Run Capture learnings yourself to try again.',
      "Capture learnings from beta stopped at escalation (Unit 5 verdict is NOT PASS (the evaluator's verdict is FAIL)): onboarding started it, so crew ends it rather than ask you. Its review said: “Two proposals cite no source.” Run Capture learnings yourself to try again.",
    ]);
  });

  it('crew#1365: a stop the engine refuses is logged and leaves no audit line', async () => {
    const h = harness();
    const adapter = (h.chain as unknown as { deps: { adapter: { launchRun: unknown } } }).deps.adapter;
    adapter.launchRun = async (input: Record<string, unknown>) => { h.launches.push(input); return 'cap-refused'; };
    h.chain.onEvent(frame('sessionCompleted', 'onb-2'));
    await settle();
    h.chain.onEvent({ type: 'awaitingHuman', session: 'cap-refused', gateKind: 'escalation' } as unknown as CoreEvent);
    await settle();
    expect(h.cancels).toEqual(['cap-refused']);
    await h.audit.flush();
    expect(await h.audit.readAll({ action: 'run.cancelled' })).toEqual([]);
    expect(h.logs.some((l) => l.includes('cap-refused') && l.includes('the engine refused the stop'))).toBe(true);
    // The next gate frame tries again.
    h.chain.onEvent({ type: 'awaitingHuman', session: 'cap-refused', gateKind: 'escalation' } as unknown as CoreEvent);
    await settle();
    expect(h.cancels).toEqual(['cap-refused', 'cap-refused']);
  });

  it('crew#1365 review r1: after a restart the launch entry says the capture is the chain’s; a run a person launched never is', async () => {
    const first = harness();
    first.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    recordRunLaunched(first.audit, first.runTimingIndex, { id: 'local', kind: 'human', trust: 'admin' } as never, 'by-hand', { workflow: CAPTURE_LEARNINGS_WORKFLOW, repoRef: 'repo-a', chainedFrom: 'onb-1' });
    await first.audit.flush();
    const index = new RunTimingIndex();
    index.hydrateFromLaunchEntries(await first.audit.readAll({ action: 'run.launched' }));
    const restarted = harness({ audit: first.audit, index });
    restarted.chain.onEvent({ type: 'awaitingHuman', session: 'by-hand', gateKind: 'escalation' } as unknown as CoreEvent);
    restarted.chain.onEvent({ type: 'awaitingHuman', session: 'cap-1', gateKind: 'escalation' } as unknown as CoreEvent);
    await settle();
    expect(restarted.cancels).toEqual(['cap-1']);
  });

  it('crew#1365 review r1: a gate the capture reaches before its launch answers is still the chain’s', async () => {
    const h = harness();
    const adapter = (h.chain as unknown as { deps: { adapter: { launchRun: unknown } } }).deps.adapter;
    adapter.launchRun = async (input: Record<string, unknown>) => {
      h.launches.push(input);
      h.chain.onEvent({ type: 'awaitingHuman', session: input['sessionId'], gateKind: 'escalation' } as unknown as CoreEvent);
      return String(input['sessionId']);
    };
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.cancels).toEqual([String(h.launches[0]!['sessionId'])]);
  });
});

describe('crew#2245 — the chained capture on a one-seat install', () => {
  // The roster a one-seat local install reads: claude signed in, agy never signed in (`auth: unknown`, benched only
  // after its first refused turn), the rest signed out.
  const oneSeat = [
    { key: 'claude', auth: 'signed_in', council_eligible: true, work_eligible: true },
    { key: 'agy', auth: 'unknown', council_eligible: true, work_eligible: true },
    { key: 'codex', auth: 'signed_out', council_eligible: false, work_eligible: false },
  ];
  const benched = (json: unknown) => (JSON.parse(String(json)) as Array<Record<string, unknown>>).find((s) => s['key'] === 'agy')!;

  it('short of a reviewer with no consent: not started, a recorded reason, not a run that fails (no unit is planned on agy)', async () => {
    const h = harness({ roster: oneSeat, preflight: fixture('stand-in-preflight-one-helper.json') });
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toEqual([]);
    expect(benched(h.preflights[0]!['clisJson'])).toMatchObject({ work_eligible: false, work_ineligible_reason: 'login unverified' });
    await h.audit.flush();
    const [entry] = await h.audit.readAll({ action: 'onboarding.capture_skipped' });
    expect(entry?.detail).toMatchObject({ repo: 'alpha', reason: expect.stringContaining('cannot review it independently') });
    expect(h.logs.join('\n')).toContain('Capture learnings was not started');
    // Nothing is chained, so the next completion for the same run may try again.
    expect(h.runTimingIndex.chainedRunOf('onb-1')).toBeUndefined();
  });

  it('two names for one CLI are one helper: the question is asked of one, and the run launched on it', async () => {
    const signedIn = { auth: 'signed_in', council_eligible: true, work_eligible: true };
    const roster = [{ key: 'claude', ...signedIn }, { key: `claude#studio_${'a'.repeat(32)}`, ...signedIn }];
    const h = harness({ roster, preflight: fixture('stand-in-preflight-one-helper.json'), standInReview: 'always' });
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    for (const at of [h.preflights[0]!, h.launches[0]!]) expect((JSON.parse(String(at['clisJson'])) as Array<{ key: string }>).map((s) => s.key)).toEqual(['claude']);
    expect(h.launches[0]).toMatchObject({ standInAware: true, standIn: { scope: 'always' } });
  });

  it('short, under the `always` stand-in setting: launched stand-in-aware with that consent, agy benched', async () => {
    const h = harness({ roster: oneSeat, preflight: fixture('stand-in-preflight-one-helper.json'), standInReview: 'always' });
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toHaveLength(1);
    expect(h.launches[0]).toMatchObject({ standInAware: true, standIn: { scope: 'always', via: 'setting' } });
    expect(benched(h.launches[0]!['clisJson'])).toMatchObject({ work_eligible: false });
  });

  it('not short (three helpers): launched with the unverified seat benched, aware, no consent', async () => {
    const h = harness({ roster: oneSeat, preflight: fixture('stand-in-preflight-three-helpers-capture.json') });
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toHaveLength(1);
    expect(h.launches[0]).toMatchObject({ standInAware: true });
    expect(h.launches[0]!['standIn']).toBeUndefined();
    // The question is asked without the unverified seat and the roster is launched as asked: no unit may be planned on
    // agy while verified seats can take every role (a verified-seat install with an unverified agy failed the run).
    expect(benched(h.preflights[0]!['clisJson'])).toMatchObject({ work_eligible: false });
    expect(benched(h.launches[0]!['clisJson'])).toMatchObject({ work_eligible: false, work_ineligible_reason: 'login unverified' });
  });

  it('claude and codex signed in plus an unverified agy (crew#2245 rc.2 finding): launched with agy benched, claude and codex untouched', async () => {
    const roster = [
      { key: 'claude', auth: 'signed_in', council_eligible: true, work_eligible: true },
      { key: 'codex', auth: 'signed_in', council_eligible: true, work_eligible: true },
      { key: 'agy', auth: 'unknown', council_eligible: true, work_eligible: true },
    ];
    const h = harness({ roster, preflight: fixture('stand-in-preflight-three-helpers-capture.json') });
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toHaveLength(1);
    const launched = JSON.parse(String(h.launches[0]!['clisJson'])) as Array<Record<string, unknown>>;
    expect(launched.find((x) => x['key'] === 'agy')).toMatchObject({ work_eligible: false, council_eligible: false, work_ineligible_reason: 'login unverified' });
    expect(launched.filter((x) => x['key'] !== 'agy')).toEqual(roster.filter((x) => x['key'] !== 'agy'));
  });

  // The preflight answers by the roster it is asked (usable seats left after the unverified one is left out), so the
  // short / not-short boundary is the roster's, not a fixed fixture's.
  const byRoster = (input: Record<string, unknown>): string => {
    const usable = (JSON.parse(String(input['clisJson'])) as Array<Record<string, unknown>>).filter((x) => x['work_eligible'] === true).length;
    return usable >= 2 ? fixture('stand-in-preflight-three-helpers-capture.json') : fixture('stand-in-preflight-one-helper.json');
  };
  it('boundary: claude + codex + unverified agy launches with agy benched; claude + unverified agy is a recorded skip', async () => {
    const mk = (n: number) => [
      { key: 'claude', auth: 'signed_in', council_eligible: true, work_eligible: true },
      ...(n === 2 ? [{ key: 'codex', auth: 'signed_in', council_eligible: true, work_eligible: true }] : []),
      { key: 'agy', auth: 'unknown', council_eligible: true, work_eligible: true },
    ];
    const two = harness({ roster: mk(2), preflight: byRoster });
    two.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(two.launches).toHaveLength(1);
    expect(benched(two.launches[0]!['clisJson'])).toMatchObject({ work_eligible: false });
    const one = harness({ roster: mk(1), preflight: byRoster });
    one.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(one.launches).toEqual([]);
  });

  it('two verified seats and no unverified one: launched aware, the roster unchanged', async () => {
    const two = [{ key: 'claude', auth: 'signed_in', work_eligible: true }, { key: 'codex', auth: 'signed_in', work_eligible: true }];
    const h = harness({ roster: two, preflight: fixture('stand-in-preflight-three-helpers-capture.json') });
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toHaveLength(1);
    expect(h.launches[0]).toMatchObject({ standInAware: true });
    expect(JSON.parse(String(h.launches[0]!['clisJson']))).toEqual(two);
  });

  // A claude signed in through the keychain reads `unknown` (crew#2244). With one other verified seat the question,
  // asked without it, is short: as on a launch the person is asked, here nobody is, so it is a recorded skip, not a
  // silent one and not a failed run; the saved consent lets it run.
  const keychain = [
    { key: 'claude', auth: 'unknown', work_eligible: true },
    { key: 'codex', auth: 'signed_in', work_eligible: true },
  ];
  it('an unverified built-in plus one verified seat: asked without it, a recorded skip; under consent it runs', async () => {
    const short = (input: Record<string, unknown>) => (JSON.parse(String(input['clisJson'])) as Array<Record<string, unknown>>)
      .filter((s) => s['work_eligible'] !== false).length < 2 ? fixture('stand-in-preflight-one-helper.json') : fixture('stand-in-preflight-three-helpers-capture.json');
    const h = harness({ roster: keychain, preflight: short });
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toEqual([]);
    await h.audit.flush();
    expect(await h.audit.readAll({ action: 'onboarding.capture_skipped' })).toHaveLength(1);
    const yes = harness({ roster: keychain, preflight: short, standInReview: 'always' });
    yes.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(yes.launches).toHaveLength(1);
    expect(yes.launches[0]).toMatchObject({ standInAware: true, standIn: { via: 'setting' } });
  });

  it('a preflight the engine refuses is a recorded skip with its message, not an unrecorded throw', async () => {
    const h = harness({ roster: oneSeat, preflight: () => { throw new Error('the launch shape was refused'); } });
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toEqual([]);
    await h.audit.flush();
    const [entry] = await h.audit.readAll({ action: 'onboarding.capture_skipped' });
    expect(entry?.detail).toMatchObject({ reason: expect.stringContaining('the launch shape was refused') });
  });

  it('a role no signed-in helper can fill says so, whatever the setting', async () => {
    const noHelper = JSON.stringify({ short: true, signedIn: ['claude'], roles: [{ role: 'evaluator', canStandIn: false, shortBy: 1, conditional: false }] });
    const h = harness({ roster: oneSeat, preflight: noHelper, standInReview: 'always' });
    h.chain.onEvent(frame('sessionCompleted', 'onb-1'));
    await settle();
    expect(h.launches).toEqual([]);
    expect(h.logs.join('\n')).toContain('even as a stand-in');
  });
});
