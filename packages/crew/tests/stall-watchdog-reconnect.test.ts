// crew#2007 — a seat's reconnect line is not output (J8 clause 2).
//
// Release's J8 run 88b9df77: the model gateway went away mid-turn and codex printed
// "Reconnecting... waiting for network (Connection failed: error sending request)" about once a minute, cut
// across `unitOutputDelta` frames. Each frame stamped the watchdog clock, so the run read "Working" for the
// whole outage and `workerStalled` never fired. The frames below are the recorded ones (fixture `_source`):
// codex is the only CLI that loops on text; claude stays silent (heartbeats), opencode and pi exit.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  WorkerStallWatchdog,
  readReconnectNoise,
  type ExecutingRun,
  type WorkerStallEscalatedFrame,
  type WorkerStalledFrame,
} from '../src/api/stall-watchdog.js';
import { runLiveness } from '../src/api/system-snapshot.js';
import type { CoreEvent, SessionView } from '../src/core/types.js';

interface Delta { attempt: number; ord: number; seq: number; session: string; text: string; ts: number; type: 'unitOutputDelta' }
const FX = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'reconnect-frames-2026-11-28.json'), 'utf8'),
) as Record<'codexJ8' | 'codexChat' | 'claude' | 'opencode' | 'pi', Delta[]>;
const bySeq = (list: Delta[], seq: number): Delta => {
  const d = list.find((f) => f.seq === seq);
  if (d === undefined) throw new Error(`fixture has no seq ${seq}`);
  return d;
};
const J8 = FX.codexJ8;
const RUN = J8[0]!.session;
const LINE = 'Reconnecting... waiting for network (Connection failed: error sending request)';
const NOISE_SEQS = [4977, 4981, 4986, 4992, 4997, 5002, 5007, 5012];
const MIN = 60_000;
const ev = (frame: Record<string, unknown>): CoreEvent => frame as unknown as CoreEvent;

/** Read a run of deltas the way the watchdog does: each against the open text the previous one left. */
function readAll(texts: string[]): Array<ReturnType<typeof readReconnectNoise>> {
  let open: string | undefined;
  return texts.map((t) => {
    const r = readReconnectNoise(t, open);
    open = r?.open;
    return r;
  });
}

describe('readReconnectNoise: the recorded frames (crew#2007)', () => {
  it('codex J8: the line cut across 8 frames is noise from the first frame to the last', () => {
    const reads = readAll(NOISE_SEQS.map((s) => bySeq(J8, s).text));
    expect(reads.every((r) => r !== null)).toBe(true);
    expect(reads[0]).toEqual({ open: 'Reconnecting... waiting for network (Connection failed: ', line: 'Reconnecting... waiting for network (Connection failed: ' });
    // From the second frame on, the tail closes the previous line: the complete line is what the reason quotes.
    expect(reads[1]).toEqual({ open: 'Reconnecting... waiting for network (Connection failed: ', line: LINE });
    expect(reads[7]?.line).toBe(LINE);
  });

  it('codex chat: the cut also falls inside the opener ("…Reconnecting... " | "waiting for network (…")', () => {
    const chat = FX.codexChat;
    const reads = readAll([11388, 11392, 11402].map((s) => bySeq(chat, s).text));
    expect(reads.every((r) => r !== null)).toBe(true);
    expect(reads[2]).toEqual({ open: 'Reconnecting... ', line: LINE });
    // 11403 continues the opener, then the answer "3": a mixed frame is output.
    expect(readReconnectNoise(bySeq(chat, 11403).text, reads[2]?.open)).toBeNull();
    // The same continuation without the answer would be noise (the opener completes across the cut).
    expect(readReconnectNoise('waiting for network (Connection failed: error sending request)', 'Reconnecting... ')).toEqual({ open: undefined, line: LINE });
  });

  it('real output is never noise: the J8 answers, the mixed restore frame, and the other CLIs’ last words', () => {
    let open: string | undefined;
    for (const s of NOISE_SEQS) open = readReconnectNoise(bySeq(J8, s).text, open)?.open;
    expect(readReconnectNoise(bySeq(J8, 5026).text, open)).toBeNull(); // copies of the line, then "Role: neutral triage…"
    expect(readReconnectNoise(bySeq(J8, 5028).text, undefined)).toBeNull();
    expect(readReconnectNoise(bySeq(J8, 4938).text, undefined)).toBeNull();
    for (const d of [...FX.claude, ...FX.opencode, ...FX.pi]) expect(readReconnectNoise(d.text, undefined)).toBeNull();
  });

  it('resynchronises with no open text (a restart mid-reconnect): a tail followed by the opener is noise', () => {
    const OPENER = 'Reconnecting... waiting for network (Connection failed: ';
    expect(readReconnectNoise(bySeq(J8, 4981).text, undefined)).toEqual({ open: OPENER, line: OPENER });
    expect(readReconnectNoise(bySeq(FX.codexChat, 11402).text, undefined)).toEqual({ open: 'Reconnecting... ', line: 'Reconnecting... ' });
    // The restore frame is still output: a tail, copies of the line, then the answer.
    expect(readReconnectNoise(bySeq(J8, 5026).text, undefined)).toBeNull();
    expect(readReconnectNoise('done) and Reconnecting... waiting for network (Connection failed: ', undefined)).toBeNull();
  });

  it('a close bracket alone, or text that only looks like a reconnect line, is output', () => {
    expect(readReconnectNoise('done)', undefined)).toBeNull();
    expect(readReconnectNoise('error sending request)', undefined)).toBeNull();
    expect(readReconnectNoise('', undefined)).toBeNull();
    expect(readReconnectNoise('  \n', undefined)).toBeNull();
    expect(readReconnectNoise('Reconnecting', undefined)).toBeNull(); // short of "Reconnecting..."
    expect(readReconnectNoise('Reconnecting... waiting for network (Connection failed: x)\nfixed it', undefined)).toBeNull();
  });
});

type AnyFrame = WorkerStalledFrame | WorkerStallEscalatedFrame;

/** A watchdog on the J8 run's clock (unit 2 on codex, as on 88b9df77), escalation armed as the daemon arms it. */
function build(opts: { busy?: boolean } = {}) {
  let now = bySeq(J8, 4977).ts - 75_000; // the dispatch of unit 2, 75 s before the first reconnect frame
  const frames: AnyFrame[] = [];
  const reassigns: Array<{ runId: string; ord: number; cli?: string }> = [];
  let executing: ExecutingRun[] = [{ id: RUN, ord: 2, cli: 'codex', seats: ['claude', 'codex', 'pi'] }];
  const wd = new WorkerStallWatchdog({
    listExecuting: async () => executing,
    broadcast: (f) => frames.push(f),
    stallMinutes: () => 15,
    escalation: {
      config: () => ({ minutes: 30, silentTurnMinutes: 8 }),
      reassign: async (runId, ord, cli) => void reassigns.push({ runId, ord, ...(cli !== undefined ? { cli } : {}) }),
    },
    // The busy probe: a run whose processes burned CPU since the last sweep, or none.
    busy: async (ids) => new Map(opts.busy === true ? ids.map((id) => [id, 'container wicked-seat-codex (12.0% CPU)']) : []),
    now: () => now,
  });
  const at = (ts: number): void => {
    now = ts;
  };
  /** Feed one recorded delta at its recorded time, with the 15 s heartbeats a quiet seat sends before it. */
  const feed = (d: Delta): void => {
    while (now + 15_000 < d.ts) {
      now += 15_000;
      wd.ingest(ev({ type: 'toolActivity', session: RUN, ord: 2, kind: 'working', state: 'working', tool: 'codex' }));
    }
    at(d.ts);
    wd.ingest(ev(d as unknown as Record<string, unknown>));
  };
  const dispatch = (): void => {
    wd.ingest(ev({ type: 'unitDispatched', session: RUN, ord: 2, attempt: 0 }));
    wd.ingest(ev({ type: 'skillsSnapshotHanded', session: RUN, ord: 2, attempt: 0, cli: 'codex' }));
  };
  const leave = (): void => {
    executing = [];
  };
  return { wd, frames, reassigns, feed, dispatch, leave, at, now: () => now };
}

const VIEW = {
  session: { id: RUN, status: 'executing', problem: 'mean([]) throws', title: 'mean([]) throws', created_at: 0 },
  units: [{ id: `${RUN}:triage`, ord: 2, status: 'distributed', assigned_cli: 'codex' }],
} as unknown as SessionView;

describe('the stall watchdog keeps reconnect lines off its clock (crew#2007)', () => {
  it('after real output, 16 min of reconnect frames read stalled at 15 min with the line named (the ladder)', async () => {
    const { wd, frames, reassigns, feed, dispatch, at, now } = build();
    at(bySeq(J8, 4977).ts - 75_000);
    dispatch();
    const real = { ...bySeq(J8, 4938), ord: 2, ts: now() + 5_000 };
    feed(real);
    // The J8 frames at their real ~63 s gaps, then the steady-state frame repeated at the same cadence to 16 min.
    const first = bySeq(J8, 4977);
    const shift = real.ts + 60_000 - first.ts;
    for (const s of NOISE_SEQS) feed({ ...bySeq(J8, s), ts: bySeq(J8, s).ts + shift });
    const steady = bySeq(J8, 5012);
    for (let ts = steady.ts + shift + 63_000; ts <= real.ts + 16 * MIN; ts += 63_000) feed({ ...steady, ts });
    at(real.ts + 16 * MIN);
    await wd.sweep();
    expect(wd.evidence(RUN)?.at).toBe(real.ts);
    expect(frames.filter((f) => f.type === 'workerStalled')).toHaveLength(1);
    expect(reassigns).toEqual([]); // the ladder acts at 30, not before
    expect(wd.reconnecting(RUN)).toEqual({ since: real.ts + 60_000, line: LINE });
    const row = runLiveness({ view: VIEW, now: now(), evidence: wd.evidence(RUN) ?? null, gate: null, quietAfterMs: 5 * MIN, stallAfterMs: 15 * MIN, reconnecting: wd.reconnecting(RUN) ?? null });
    expect(row).toMatchObject({ liveness: 'stalled', reconnecting: true, quietForMs: 16 * MIN });
    expect(row.reason).toBe(`no event for 16 min (stalled after 15 min): the seat is reconnecting to its model ("${LINE}")`);
  });

  it('the busy question, pinned: a seat reconnecting from its first frame, its processes NOT busy, meets the 8 min silent-turn rung', async () => {
    // 88b9df77 itself: unit 2 dispatched at 14:10:20Z, its first delta (14:11:35Z) was already the reconnect line.
    const { wd, frames, reassigns, feed, dispatch } = build({ busy: false });
    dispatch();
    for (const s of NOISE_SEQS) {
      feed(bySeq(J8, s));
      await wd.sweep();
    }
    // 14:18:37Z is 8 min 17 s after the dispatch: the rung has acted on a seat that printed only reconnect lines.
    expect(frames.map((f) => f.type)).toEqual(['workerStalled', 'workerStallEscalated']);
    expect(frames[1]).toMatchObject({ action: 'reassign', silentTurn: true, previousCli: 'codex' });
    expect(reassigns).toHaveLength(1);
  });

  it('the busy question, pinned: the same seat whose processes ARE busy re-arms the clock as today (crew#629)', async () => {
    const { wd, frames, reassigns, feed, dispatch } = build({ busy: true });
    dispatch();
    for (const s of NOISE_SEQS) {
      feed(bySeq(J8, s));
      await wd.sweep();
    }
    expect(frames).toEqual([]);
    expect(reassigns).toEqual([]);
    expect(wd.evidence(RUN)?.source).toBe('process');
  });

  it('a heartbeat between reconnect frames keeps the cut line whole; the first real frame re-arms and clears it', async () => {
    const { wd, feed, dispatch } = build();
    dispatch();
    const dispatchedAt = wd.evidence(RUN)?.at;
    feed(bySeq(J8, 4977));
    feed(bySeq(J8, 4981)); // 43 s later, two heartbeats in between
    expect(wd.evidence(RUN)?.at).toBe(dispatchedAt);
    expect(wd.reconnecting(RUN)?.line).toBe(LINE);
    const back = bySeq(J8, 5028);
    feed(back);
    expect(wd.evidence(RUN)).toEqual({ at: back.ts, source: 'relay' });
    expect(wd.reconnecting(RUN)).toBeUndefined();
  });

  it('a daemon restarted mid-reconnect never saw the opener, and still reads stalled at 15 min', async () => {
    const { wd, frames, feed, at } = build();
    const first = bySeq(J8, 4981);
    at(first.ts - 30_000);
    await wd.sweep(); // the first observation starts the clock
    const clock = wd.clockStart(RUN);
    for (let ts = first.ts; ts <= first.ts + 16 * MIN; ts += 63_000) feed({ ...first, ts });
    at(first.ts + 16 * MIN);
    await wd.sweep();
    expect(wd.clockStart(RUN)).toBe(clock);
    expect(wd.evidence(RUN)).toBeUndefined();
    expect(wd.reconnecting(RUN)?.line).toBe(LINE);
    expect(frames.filter((f) => f.type === 'workerStalled')).toHaveLength(1);
  });

  it('a run that leaves executing drops its reconnect state', async () => {
    const { wd, feed, dispatch, leave } = build();
    dispatch();
    feed(bySeq(J8, 4977));
    expect(wd.reconnecting(RUN)).toBeDefined();
    leave();
    await wd.sweep();
    expect(wd.reconnecting(RUN)).toBeUndefined();
  });
});

describe('runLiveness says reconnecting only on a live verdict (crew#2007)', () => {
  const base = { view: VIEW, gate: null, quietAfterMs: 5 * MIN, stallAfterMs: 15 * MIN } as const;
  it('a quiet run names the line; a run with no reading carries no field', () => {
    const now = 10 * MIN;
    const quiet = runLiveness({ ...base, now, evidence: { at: 4 * MIN, source: 'relay' }, reconnecting: { since: 5 * MIN, line: LINE } });
    expect(quiet).toMatchObject({ liveness: 'quiet', reconnecting: true });
    expect(quiet.reason).toBe(`quiet for 6 min: the seat is reconnecting to its model ("${LINE}")`);
    const plain = runLiveness({ ...base, now, evidence: { at: 4 * MIN, source: 'relay' } });
    expect(plain.reconnecting).toBeUndefined();
    expect(plain.reason).toBe('quiet for 6 min');
  });

  it('a run waiting on a person is not called reconnecting', () => {
    const view = { ...VIEW, session: { ...(VIEW.session as object), status: 'awaiting_human' } } as unknown as SessionView;
    const row = runLiveness({ ...base, view, now: 10 * MIN, evidence: null, gate: { interactionId: 'i', ord: 2, kind: 'plan_approval', prompt: 'p', receivedAt: null }, reconnecting: { since: 0, line: LINE } });
    expect(row.liveness).toBe('waiting_on_you');
    expect(row.reconnecting).toBeUndefined();
  });

  it('the quoted line is cut to 120 characters', () => {
    const long = `Reconnecting... waiting for network (Connection failed: ${'x'.repeat(200)})`;
    const row = runLiveness({ ...base, now: 10 * MIN, evidence: { at: 4 * MIN, source: 'relay' }, reconnecting: { since: 5 * MIN, line: long } });
    const quoted = /\("(.*)"\)$/.exec(row.reason)?.[1] ?? '';
    expect(quoted).toHaveLength(120);
    expect(quoted.endsWith('…')).toBe(true);
  });
});

// crew#2057 — the raw copy of a reconnect line is not evidence (t20 J8 clause 2); the copy of real output is.
//
// wicked-core emits each chunk of a seat's output twice: `cliOutputDelta { session, ord, chunk }` as it comes in
// (core src/event.rs:329, emitted at src/actor.rs:3212), and `unitOutputDelta { session, ord, attempt, text }`
// after the per-unit throttle (src/event.rs:343, src/actor.rs:3222; src/output_throttle.rs: a unit's first chunk at
// once; a held chunk goes with a later one that comes 500 ms or more after the last release or tips it past 2 KiB, or
// when the result folds, src/actor.rs:2775; there is no timer, src/output_throttle.rs:90-99). The
// relay sends both on /ws, the copy first. Release's /ws tap of the t20 J8 run (crew#2057, 16:30:11):
//   cliOutputDelta  {"chunk":"error sending request)Reconnecting... waiting for network (Connection failed: ","ord":3,…}
//   unitOutputDelta {"attempt":0,"ord":3,…,"text":"error sending request)Reconnecting... waiting for network (Connection failed: ",…}
// The watchdog reads the copy with the same classifier on its own open text: a reconnect line does nothing, real
// output stamps the clock and ends the reading. Only the delta sets the reading and counts output.

/** The raw copy core's writer sends just before a delta whose text it released at once (same session, ord, text). */
const twin = (d: Delta): Record<string, unknown> => ({ type: 'cliOutputDelta', session: d.session, ord: d.ord, chunk: d.text });

describe('a cliOutputDelta copy of a reconnect line is not evidence; of real output, it is (crew#2057)', () => {
  it('reconnect frames sent twice, as the relay sends them, read quiet at 7 min with the line named; real output clears it', async () => {
    const { wd, feed, dispatch, at, now } = build();
    at(bySeq(J8, 4977).ts - 75_000);
    dispatch();
    const real = { ...bySeq(J8, 4938), ord: 2, ts: now() + 5_000 };
    // The copy at the frame's time (after the heartbeats a quiet seat sends), then the delta.
    const both = (d: Delta): void => {
      feed({ ...twin(d), ts: d.ts } as unknown as Delta);
      wd.ingest(ev(d as unknown as Record<string, unknown>));
    };
    both(real);
    // The J8 frames at their real ~63 s gaps from 1 min after the real output, then the tap's steady-state frame once
    // a minute: each one twice, copy first.
    const first = bySeq(J8, 4977);
    const shift = real.ts + 60_000 - first.ts;
    for (const s of NOISE_SEQS.slice(0, 4)) both({ ...bySeq(J8, s), ts: bySeq(J8, s).ts + shift });
    const steady = bySeq(J8, 5012);
    for (let ts = bySeq(J8, 4992).ts + shift + 63_000; ts <= real.ts + 7 * MIN; ts += 63_000) both({ ...steady, ts });
    at(real.ts + 7 * MIN);
    await wd.sweep();
    expect(wd.evidence(RUN)?.at, 'a copy stamped the clock').toBe(real.ts);
    expect(wd.reconnecting(RUN)).toEqual({ since: real.ts + 60_000, line: LINE });
    const row = runLiveness({ view: VIEW, now: now(), evidence: wd.evidence(RUN) ?? null, gate: null, quietAfterMs: 5 * MIN, stallAfterMs: 15 * MIN, reconnecting: wd.reconnecting(RUN) ?? null });
    expect(row).toMatchObject({ liveness: 'quiet', reconnecting: true, quietForMs: 7 * MIN });
    expect(row.reason).toBe(`quiet for 7 min: the seat is reconnecting to its model ("${LINE}")`);
    // The seat is back: its real output, copy first, re-arms the clock and ends the reading.
    const back = { ...bySeq(J8, 5028), ts: now() + 2_000 };
    both(back);
    expect(wd.evidence(RUN)).toEqual({ at: back.ts, source: 'relay' });
    expect(wd.reconnecting(RUN)).toBeUndefined();
  });

  it('real output still counts through its unitOutputDelta, a final burst the throttle held included', async () => {
    const { wd, feed, dispatch, at, now } = build();
    dispatch();
    const out = { ...bySeq(J8, 5028), ts: now() + 10_000 };
    // The first chunk is released at once: copy, then delta.
    feed({ ...twin(out), ts: out.ts } as unknown as Delta);
    wd.ingest(ev(out as unknown as Record<string, unknown>));
    expect(wd.evidence(RUN)).toEqual({ at: out.ts, source: 'relay' });
    // Two more chunks inside the 500 ms window: the throttle holds them, so only their copies arrive, and stamp the clock.
    at(out.ts + 150);
    wd.ingest(ev({ type: 'cliOutputDelta', session: RUN, ord: 2, chunk: 'Fixed `mean([])`: it returns 0. ' }));
    at(out.ts + 300);
    wd.ingest(ev({ type: 'cliOutputDelta', session: RUN, ord: 2, chunk: 'Tests pass.' }));
    expect(wd.evidence(RUN)).toEqual({ at: out.ts + 300, source: 'relay' });
    // The worker returns: core flushes the held tail as a delta before the result folds (actor.rs:2775).
    const foldAt = out.ts + 400;
    at(foldAt);
    wd.ingest(ev({ type: 'unitOutputDelta', session: RUN, ord: 2, attempt: 0, text: 'Fixed `mean([])`: it returns 0. Tests pass.' }));
    expect(wd.evidence(RUN), 'the final burst read as quiet').toEqual({ at: foldAt, source: 'relay' });
    expect(wd.reconnecting(RUN)).toBeUndefined();
    at(foldAt + 4 * MIN);
    const row = runLiveness({ view: VIEW, now: now(), evidence: wd.evidence(RUN) ?? null, gate: null, quietAfterMs: 5 * MIN, stallAfterMs: 15 * MIN, reconnecting: null });
    expect(row.liveness).toBe('working');
  });

  it('the seat is back 100 ms after its last reconnect line, its output held by the throttle: the copy re-arms the clock (R-B repro)', async () => {
    // The independent check's repro on c91ba8f7: codex reconnects for 8 min from the dispatch, then prints real output
    // 100 ms after the last reconnect line was released. Core holds that chunk (under 500 ms since the release; no
    // timer, src/output_throttle.rs:90-99), so only its copy arrives, and the seat thinks on without printing. Its
    // processes read idle. Read from the delta alone, the clock still counts from the dispatch and the 8 min
    // silent-turn rung reassigns a seat that has just come back.
    const { wd, frames, reassigns, feed, at } = build({ busy: false });
    const last = bySeq(J8, 5012);
    const dispatchedAt = last.ts - 479_000; // the last reconnect line at 7 min 59 s
    at(dispatchedAt);
    wd.ingest(ev({ type: 'unitDispatched', session: RUN, ord: 2, attempt: 0 }));
    wd.ingest(ev({ type: 'skillsSnapshotHanded', session: RUN, ord: 2, attempt: 0, cli: 'codex' }));
    for (const s of NOISE_SEQS) {
      // Each released at once (63 s apart): copy, then delta.
      const d = bySeq(J8, s);
      feed({ ...twin(d), ts: d.ts } as unknown as Delta);
      wd.ingest(ev(d as unknown as Record<string, unknown>));
      await wd.sweep();
    }
    expect(wd.reconnecting(RUN)?.line).toBe(LINE);
    expect(wd.evidence(RUN)?.at, 'a reconnect copy stamped the clock').toBe(dispatchedAt);
    const backAt = last.ts + 100;
    at(backAt);
    wd.ingest(ev(twin({ ...bySeq(J8, 5028), ts: backAt })));
    expect(wd.evidence(RUN), 'held real output left the clock at the dispatch').toEqual({ at: backAt, source: 'relay' });
    expect(wd.reconnecting(RUN)).toBeUndefined();
    at(dispatchedAt + 8 * MIN + 1);
    await wd.sweep();
    expect(reassigns, 'a seat that is back was reassigned').toEqual([]);
    expect(frames).toEqual([]);
  });
});
