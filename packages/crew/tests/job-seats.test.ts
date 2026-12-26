/**
 * (F1/F2, program B7) Agents › "Use <seat> for new work" decides which seats a chat job is drawn from
 * (`newWorkSeats`, `core/job-seats.ts`). The matrix crosses rosters, picks, the chat's own seats and seat edits, and
 * states the expected seats, the blocking line and the card's words in the table, written independently of the code.
 *
 * PR 1 keeps today's seat count (`seatsNeeded`: the Plan it card needs 2, one builds and one checks); PR 2 replaces
 * it with the engine's coverage rule (core#1558).
 */
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { Actor, ArtifactProposal, ChatTranscriptRecord, ProposalRevisionEdits } from '../src/core/types.js';
import { CoreAdapter, readNewWorkSeats } from '../src/core/adapter.js';
import { CATALOG_SEEDS } from '../src/workflow-catalog/catalog-data.js';
import { buildWorkflowCatalogV2, servedState, type ServedState } from '../src/workflow-catalog/build-v2.js';
import { ChatProposals, LaunchOnceRegistry, foldProposals, type ChatProposalDeps, type ProposalChat, type ProposalDispatch, type ProposalDispatcher } from '../src/api/chat-proposals.js';
import { launchRosterNaming, proposalRoster } from '../src/api/routes.js';
import { jobLaunchRoster } from '../src/api/chat-jobs.js';
import { isSeatKeyList, jobSeatPool } from '../src/core/job-seats.js';
import { removeScratch } from './setup/scratch.js';

const ME: Actor = { id: 'maria', kind: 'human', trust: 'operator' };
const CHAT = 'c1';
const dir = mkdtempSync(join(tmpdir(), 'job-seats-'));
let served: ServedState & { rev: string };

beforeAll(async () => {
  const adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
  await adapter.loadBuiltinCatalog(() => undefined);
  const defs = adapter.listWorkflows();
  const presets = await adapter.listPresets();
  const entries = await adapter.catalog();
  served = { ...servedState({ defs, presets, entries }), rev: buildWorkflowCatalogV2({ defs, presets, entries, runs: [], actorId: '', projectId: null }).rev };
  adapter.close();
});
afterAll(() => removeScratch(dir));

class FakeLauncher implements ProposalDispatcher {
  launched: ProposalDispatch[] = [];
  async find(identity: { runId: string }): Promise<boolean> { return this.launched.some((d) => d.identity.runId === identity.runId); }
  async launch(d: ProposalDispatch): Promise<void> { this.launched.push(d); }
  async live(): Promise<boolean> { return false; }
}

// GET /roster standing rows, as `proposalRoster` reads them.
const seat = (key: string, name: string, auth = 'signed_in') => ({ key, display_name: name, enabled_for_council: true, seat_eligible_for_work: true, auth });
type Standing = ReturnType<typeof seat>;
const ROSTERS: Record<string, readonly Standing[]> = {
  'Claude+Codex+Pi': [seat('claude', 'Claude'), seat('codex', 'Codex'), seat('pi', 'Pi')],
  'Claude+Codex': [seat('claude', 'Claude'), seat('codex', 'Codex')],
  'Claude alone': [seat('claude', 'Claude')],
  'Claude+Pi': [seat('claude', 'Claude'), seat('pi', 'Pi')],
  'Claude+Codex, Codex signed out': [seat('claude', 'Claude'), seat('codex', 'Codex', 'signed_out')],
};

const PICKS: Record<string, readonly string[] | null> = {
  null: null,
  all: ['claude', 'codex', 'pi'],
  'Pi off': ['claude', 'codex'],
  'Codex and Pi off': ['claude'],
  'Claude off': ['codex', 'pi'],
  none: [],
};

/** `claude`: the person chatting with Claude alone. `admitted`: the chat holds every seat studio showed (its default). */
type ChatState = 'claude' | 'admitted';

function rig(roster: string, pick: string, chatState: ChatState = 'claude', create = false) {
  let standing: readonly Standing[] = ROSTERS[roster]!;
  const records: ChatTranscriptRecord[] = [];
  const launcher = new FakeLauncher();
  const registry = new LaunchOnceRegistry();
  registry.register('job', launcher);
  const chat: ProposalChat = {
    projectId: null, repos: [{ id: 'r-pay', name: 'payments-service' }], lead: 'claude', analysis: false,
    seats: chatState === 'claude' ? ['claude'] : ROSTERS[roster]!.map((s) => s.key),
  };
  const deps: ChatProposalDeps = {
    flags: () => ({ context: true, instructions: true, proposals: true, create, refine: false, theme: false, demo: false }),
    catalog: CATALOG_SEEDS,
    records: () => [...records],
    append: (_c, rec) => { records.push(rec); return true; },
    instanceOf: () => 'i1',
    projectOf: () => null,
    chat: () => chat,
    rosterEligible: () => proposalRoster(standing),
    newWorkSeats: async () => PICKS[pick]!,
    runs: async () => [],
    chatOfRun: () => undefined,
    isAskPath: () => false,
    docsRoot: async () => null,
    projectName: async () => null,
    attachments: () => [],
    workflowSteps: async () => 3,
    runCostUsd: async () => null,
    registry,
    jobs: () => true,
    served: async () => served,
    qeOff: async () => false,
    preflight: async () => null,
    powerRefusal: async () => null,
    reshapeReject: async () => null,
    turnLive: () => false,
    broadcast: () => undefined,
    audit: () => undefined,
    now: () => 1_000,
  };
  const svc = new ChatProposals(deps);
  const open = (): ArtifactProposal => [...foldProposals(records).values()].find((x) => x.state === 'open' || x.state === 'revising')!.proposal;
  let n = 0;
  return {
    svc, deps, launcher, open,
    /** The roster changes under the card (a seat signs in or out). */
    setStanding: (rows: readonly Standing[]) => { standing = rows; },
    setPick: (value: string) => { pick = value; },
    /** The keys of the roster a Go of `p` hands the engine (the production narrowing, `jobLaunchRoster`). */
    engineRoster: (p: Pick<ArtifactProposal, 'seats' | 'relaunch'>) => jobLaunchRoster(launchRosterNaming(standing, p.seats?.lead ?? undefined, p.seats?.keys ?? []), p).roster.map((x) => String(x.key)),
    /** The open proposal as it is SERVED (`GET /chats/:id/messages`): the live `newWorkSeats` state over the transcript. */
    served: async (): Promise<ArtifactProposal> => [...foldProposals(await svc.withSeatsSetting(records)).values()].find((x) => x.state === 'open' || x.state === 'revising')!.proposal,
    go: () => svc.decide(CHAT, open().pid, { decision: 'go' }, ME, 'i1'),
    pick: (card = 'plan-it') => svc.propose(CHAT, { card, source: 'pick', requestId: `req-${card}`, words: 'plan the move to node 22' } as never, ME, 'i1'),
    swap: (edits: ProposalRevisionEdits) => svc.propose(CHAT, { revises: open().pid, edits, source: 'swap', requestId: `swap-${++n}` } as never, ME, 'i1'),
  };
}

const NEEDS_TWO = 'Needs 2 seats that can work now, one to build it and one to check it, and only 1 can. Sign in another seat to start it.';
const NEEDS_TWO_FROM_NONE = 'Needs 2 seats that can work now, one to build it and one to check it, and none can. Sign in 2 more seats to start it.';
const STAYS = 'Not changed: Pi stays; this job needs 2 seats, so another seat checks the one that builds';
const OFF = (rest: string) => `Pi is off this job; ${rest} work on it`;
const NOT_ON = "Not changed: Pi isn't on this job";
const NOT_ON_PLAIN = "Not changed: pi isn't on this job";
const CANT = "Not changed: pi can't work now";

describe('held job seats rechecked on read (crew#1484)', () => {
  const proposals = (r: ReturnType<typeof rig>) => r.deps.records(CHAT).filter((rec) => rec.kind === 'proposal');

  it.each(['plan-it', 'bug'])('%s: signing in a seat redraws the same card once, without launching, then Start launches it', async (card) => {
    const r = rig('Claude alone', 'null');
    expect((await r.pick(card)).code).toBe(201);
    const p = r.open();
    expect(p.blocked).toBe(NEEDS_TWO);
    const before = proposals(r);
    r.setStanding(ROSTERS['Claude+Codex']!);

    expect(await r.svc.recheckHeldSeats(CHAT)).toBe(true);
    expect(r.open()).toMatchObject({ pid: p.pid, blocked: null, seats: { keys: ['claude', 'codex'], lead: 'claude' } });
    expect(r.open().seats?.label).toBe('Claude and Codex');
    expect(proposals(r)).toHaveLength(before.length + 1);
    expect(proposals(r).at(-1)?.turnId).toBe(before.at(-1)?.turnId);
    expect(r.launcher.launched).toEqual([]);
    expect(await r.svc.recheckHeldSeats(CHAT)).toBe(false);
    expect(proposals(r)).toHaveLength(before.length + 1);

    expect((await r.go()).code).toBe(200);
    expect(r.launcher.launched).toHaveLength(1);
    expect(r.launcher.launched[0]!.resolution.seats?.keys).toEqual(['claude', 'codex']);
  });

  it('a card with no work seats redraws from its stored count after the pool is repaired', async () => {
    const r = rig('Claude+Codex', 'none');
    await r.pick('bug');
    const p = r.open();
    expect(p.blocked).toBe(NEEDS_TWO_FROM_NONE);
    r.setPick('all');
    expect(await r.svc.recheckHeldSeats(CHAT)).toBe(true);
    expect(r.open()).toMatchObject({ pid: p.pid, blocked: null, seats: { keys: ['claude', 'codex'] } });
  });

  it('an ended chat\'s open card is redrawn from its own facts', async () => {
    const r = rig('Claude alone', 'null');
    expect((await r.pick('bug')).code).toBe(201);
    const p = r.open();
    expect(p.blocked).toBe(NEEDS_TWO);
    r.deps.chat = () => null;
    r.setStanding(ROSTERS['Claude+Codex']!);
    expect(await r.svc.recheckHeldSeats(CHAT)).toBe(true);
    expect(r.open()).toMatchObject({ pid: p.pid, blocked: null, repos: ['payments-service'], seats: { keys: ['claude', 'codex'], lead: 'claude' } });
    expect(r.launcher.launched).toEqual([]);
  });

  it('a drawn lead turned off for new work is replaced in pool order', async () => {
    const r = rig('Claude alone', 'null');
    await r.pick();
    r.setPick('Claude off');
    r.setStanding(ROSTERS['Claude+Codex+Pi']!);

    await r.svc.recheckHeldSeats(CHAT);
    expect(r.open()).toMatchObject({ blocked: null, seats: { keys: ['codex', 'pi'] } });
  });

  it('an unreadable newWorkSeats setting at recheck writes nothing', async () => {
    const r = rig('Claude alone', 'null');
    await r.pick();
    const before = r.deps.records(CHAT);
    r.setStanding(ROSTERS['Claude+Codex']!);
    r.deps.newWorkSeats = async () => { throw new Error('settings unreadable'); };

    expect.soft(await r.svc.recheckHeldSeats(CHAT)).toBe(false);
    expect.soft(r.deps.records(CHAT)).toEqual(before);
  });

  it('a roster still short writes nothing', async () => {
    const r = rig('Claude alone', 'null');
    await r.pick();
    const before = r.deps.records(CHAT);
    expect(await r.svc.recheckHeldSeats(CHAT)).toBe(false);
    expect(r.open().blocked).toBe(NEEDS_TWO);
    expect(r.deps.records(CHAT)).toEqual(before);
  });

  it('a missing-repo question stays untouched without reading the catalog', async () => {
    const r = rig('Claude+Codex', 'null');
    r.deps.chat = () => ({ projectId: null, repos: [], lead: 'claude', seats: ['claude'], analysis: false });
    await r.pick('bug');
    expect(r.open().blocked).toBe('Which repository? This chat has none in its scope: start a thread on one.');
    const before = r.deps.records(CHAT);
    let reads = 0;
    r.deps.served = async () => { reads += 1; return served; };
    expect(await r.svc.recheckHeldSeats(CHAT)).toBe(false);
    expect(reads).toBe(0);
    expect(r.deps.records(CHAT)).toEqual(before);
  });

  it('a decided card stays untouched without reading the catalog', async () => {
    const r = rig('Claude alone', 'null');
    await r.pick();
    expect((await r.svc.decide(CHAT, r.open().pid, { decision: 'not_now' }, ME, 'i1')).code).toBe(200);
    const before = r.deps.records(CHAT);
    r.setStanding(ROSTERS['Claude+Codex']!);
    let reads = 0;
    r.deps.served = async () => { reads += 1; return served; };
    expect(await r.svc.recheckHeldSeats(CHAT)).toBe(false);
    expect(reads).toBe(0);
    expect(r.deps.records(CHAT)).toEqual(before);
  });

  it.each(['revision', 'resolution'])('a changed catalog %s leaves the card for Start to refresh', async (change) => {
    const r = rig('Claude alone', 'null');
    await r.pick();
    const p = r.open();
    if (change === 'revision') r.deps.served = async () => ({ ...served, rev: 'changed' });
    else r.deps.append(CHAT, { at: 1_001, turnId: proposals(r).at(-1)!.turnId, kind: 'proposal', proposal: { ...p, resolution: 'changed' } });
    const before = r.deps.records(CHAT);
    r.setStanding(ROSTERS['Claude+Codex']!);
    expect(await r.svc.recheckHeldSeats(CHAT)).toBe(false);
    expect(r.deps.records(CHAT)).toEqual(before);
  });

  it('concurrent reads add exactly one redraw', async () => {
    const r = rig('Claude alone', 'null');
    await r.pick();
    const before = proposals(r).length;
    r.setStanding(ROSTERS['Claude+Codex']!);
    expect((await Promise.all([r.svc.recheckHeldSeats(CHAT), r.svc.recheckHeldSeats(CHAT)])).sort()).toEqual([false, true]);
    expect(proposals(r)).toHaveLength(before + 1);
  });
});

/** [roster, pick, seats with no edit, after removeSeats [pi] (seats, note), after addSeats [pi] (seats, note)]. */
type Row = [string, string, string[], [string[], string | null], [string[], string | null]];
const MATRIX: Row[] = [
  ['Claude+Codex+Pi', 'null', ['claude', 'codex', 'pi'], [['claude', 'codex'], OFF('Claude and Codex')], [['claude', 'codex', 'pi'], null]],
  ['Claude+Codex+Pi', 'all', ['claude', 'codex', 'pi'], [['claude', 'codex'], OFF('Claude and Codex')], [['claude', 'codex', 'pi'], null]],
  ['Claude+Codex+Pi', 'Pi off', ['claude', 'codex'], [['claude', 'codex'], NOT_ON], [['claude', 'codex', 'pi'], null]],
  ['Claude+Codex+Pi', 'Codex and Pi off', ['claude'], [['claude'], NOT_ON], [['claude', 'pi'], null]],
  ['Claude+Codex+Pi', 'Claude off', ['codex', 'pi'], [['codex', 'pi'], STAYS], [['codex', 'pi'], null]],
  ['Claude+Codex+Pi', 'none', [], [[], NOT_ON], [['pi'], null]],
  ['Claude+Codex', 'null', ['claude', 'codex'], [['claude', 'codex'], NOT_ON_PLAIN], [['claude', 'codex'], CANT]],
  ['Claude+Codex', 'all', ['claude', 'codex'], [['claude', 'codex'], NOT_ON_PLAIN], [['claude', 'codex'], CANT]],
  ['Claude+Codex', 'Pi off', ['claude', 'codex'], [['claude', 'codex'], NOT_ON_PLAIN], [['claude', 'codex'], CANT]],
  ['Claude+Codex', 'Codex and Pi off', ['claude'], [['claude'], NOT_ON_PLAIN], [['claude'], CANT]],
  ['Claude+Codex', 'Claude off', ['codex'], [['codex'], NOT_ON_PLAIN], [['codex'], CANT]],
  ['Claude+Codex', 'none', [], [[], NOT_ON_PLAIN], [[], CANT]],
  ['Claude alone', 'null', ['claude'], [['claude'], NOT_ON_PLAIN], [['claude'], CANT]],
  ['Claude alone', 'all', ['claude'], [['claude'], NOT_ON_PLAIN], [['claude'], CANT]],
  ['Claude alone', 'Pi off', ['claude'], [['claude'], NOT_ON_PLAIN], [['claude'], CANT]],
  ['Claude alone', 'Codex and Pi off', ['claude'], [['claude'], NOT_ON_PLAIN], [['claude'], CANT]],
  ['Claude alone', 'Claude off', [], [[], NOT_ON_PLAIN], [[], CANT]],
  ['Claude alone', 'none', [], [[], NOT_ON_PLAIN], [[], CANT]],
  ['Claude+Pi', 'null', ['claude', 'pi'], [['claude', 'pi'], STAYS], [['claude', 'pi'], null]],
  ['Claude+Pi', 'all', ['claude', 'pi'], [['claude', 'pi'], STAYS], [['claude', 'pi'], null]],
  ['Claude+Pi', 'Pi off', ['claude'], [['claude'], NOT_ON], [['claude', 'pi'], null]],
  ['Claude+Pi', 'Codex and Pi off', ['claude'], [['claude'], NOT_ON], [['claude', 'pi'], null]],
  ['Claude+Pi', 'Claude off', ['pi'], [['pi'], STAYS], [['pi'], null]],
  ['Claude+Pi', 'none', [], [[], NOT_ON], [['pi'], null]],
  ['Claude+Codex, Codex signed out', 'null', ['claude'], [['claude'], NOT_ON_PLAIN], [['claude'], CANT]],
  ['Claude+Codex, Codex signed out', 'all', ['claude'], [['claude'], NOT_ON_PLAIN], [['claude'], CANT]],
  ['Claude+Codex, Codex signed out', 'Pi off', ['claude'], [['claude'], NOT_ON_PLAIN], [['claude'], CANT]],
  ['Claude+Codex, Codex signed out', 'Codex and Pi off', ['claude'], [['claude'], NOT_ON_PLAIN], [['claude'], CANT]],
  ['Claude+Codex, Codex signed out', 'Claude off', [], [[], NOT_ON_PLAIN], [[], CANT]],
  ['Claude+Codex, Codex signed out', 'none', [], [[], NOT_ON_PLAIN], [[], CANT]],
];

const NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', pi: 'Pi' };
const expectWords = (p: ArtifactProposal, seats: string[]) => {
  if (seats.length === 0) expect(p.seats!.label).toBe('no seat that can work now');
  for (const k of seats) expect(p.seats!.label).toContain(NAMES[k]!);
  for (const k of Object.keys(NAMES).filter((x) => !seats.includes(x))) expect(p.seats!.label).not.toContain(NAMES[k]!);
};

describe('the seats new work uses: one pool for the card, its edits and its Start (F1/F2)', () => {
  it('the matrix covers every roster and pick', () => {
    expect(MATRIX).toHaveLength(Object.keys(ROSTERS).length * Object.keys(PICKS).length);
  });

  const BOTH = MATRIX.flatMap((row) => (['claude', 'admitted'] as const).map((c) => [...row, c] as const));
  it.each(BOTH)('%s, pick %s: the card, removeSeats [pi] and addSeats [pi] (chat: %s)', async (roster, pick, seats, [afterRemove, removeNote], [afterAdd, addNote], chatState) => {
    // No edit: the card is drawn from the pick, and is blocked exactly when it has fewer than 2 seats. The chat's own
    // seats (all admitted, or Claude alone) never bring back a seat turned off for new work.
    const r = rig(roster, pick, chatState);
    expect((await r.pick()).code).toBe(201);
    const p = r.open();
    expect(p.seats!.keys).toEqual(seats);
    expectWords(p, seats);
    expect(p.blocked).toBe(seats.length === 0 ? NEEDS_TWO_FROM_NONE : seats.length === 1 ? NEEDS_TWO : null);

    // removeSeats [pi]: applied when Pi is on the job and 2 seats stay; else the card says why not.
    const rm = rig(roster, pick, chatState);
    await rm.pick();
    expect((await rm.swap({ removeSeats: ['pi'] })).code).toBe(201);
    const pr = rm.open();
    expect(pr.seats!.keys).toEqual(afterRemove);
    expectWords(pr, afterRemove);
    expect(pr.sentence!.notes).toEqual(removeNote === null ? [] : [removeNote]);
    expect(pr.blocked).toBe(afterRemove.length === 0 ? NEEDS_TWO_FROM_NONE : afterRemove.length === 1 ? NEEDS_TWO : null);

    // addSeats [pi]: naming a seat is the opt-in, so an unpicked Pi joins; a Pi that can't work is refused in words.
    const add = rig(roster, pick, chatState);
    await add.pick();
    expect((await add.swap({ addSeats: ['pi'] })).code).toBe(201);
    const pa = add.open();
    expect(pa.seats!.keys).toEqual(afterAdd);
    expectWords(pa, afterAdd);
    expect(pa.sentence!.notes).toEqual(addNote === null ? [] : [addNote]);
    expect(pa.blocked).toBe(afterAdd.length === 0 ? NEEDS_TWO_FROM_NONE : afterAdd.length === 1 ? NEEDS_TWO : null);
  });

  // Every startable card (no edit, removeSeats [pi], addSeats [pi]): Start hands the engine exactly the card's seats.
  const STARTABLE = MATRIX.flatMap(([roster, pick, seats, [afterRemove], [afterAdd]]) => [
    ...(seats.length >= 2 ? [[roster, pick, 'no edit', seats] as const] : []),
    ...(afterRemove.length >= 2 ? [[roster, pick, 'removeSeats [pi]', afterRemove] as const] : []),
    ...(afterAdd.length >= 2 ? [[roster, pick, 'addSeats [pi]', afterAdd] as const] : []),
  ]);
  it.each(STARTABLE)('SAYS-VS-DOES, %s, pick %s, %s: Start launches exactly the seats the card names', async (roster, pick, edit, seats) => {
    const r = rig(roster, pick, 'admitted');
    await r.pick();
    if (edit === 'removeSeats [pi]') await r.swap({ removeSeats: ['pi'] });
    if (edit === 'addSeats [pi]') await r.swap({ addSeats: ['pi'] });
    const p = r.open();
    expect(p.seats!.keys).toEqual(seats);
    const go = await r.svc.decide(CHAT, p.pid, { decision: 'go' }, ME, 'i1');
    expect(go.code).toBe(200);
    expect(r.launcher.launched).toHaveLength(1);
    const launched = r.launcher.launched[0]!.resolution;
    expect(launched.seats!.keys).toEqual(seats);
    // The production narrowing of the daemon's launch roster to that proposal: the engine gets these seats, no more.
    expect([...r.engineRoster({ seats: launched.seats! })].sort()).toEqual([...seats].sort());
  });

  it('F2 regression: with Pi off, no card drawn by default carries Pi, whatever seats the chat holds', async () => {
    for (const roster of Object.keys(ROSTERS)) {
      for (const pick of ['Pi off', 'Codex and Pi off']) {
        for (const chatState of ['claude', 'admitted'] as const) {
          const r = rig(roster, pick, chatState);
          await r.pick();
          expect(r.open().seats!.keys, `${roster}, ${pick}, ${chatState}`).not.toContain('pi');
        }
      }
    }
  });

  it('F1 regression: "take Pi off" on Claude+Codex+Pi leaves Claude and Codex, says so, and never says Pi stays', async () => {
    const r = rig('Claude+Codex+Pi', 'null', 'admitted');
    await r.pick();
    await r.swap({ removeSeats: ['pi'] });
    const p = r.open();
    expect(p.seats!.keys).toEqual(['claude', 'codex']);
    expect(p.sentence!.notes).toEqual(['Pi is off this job; Claude and Codex work on it']);
    expectWords(p, ['claude', 'codex']);
  });

  it('a setting read that fails in an unexpected way never widens the pool: the job reads blocked and Start refuses, with the reason', async () => {
    const r = rig('Claude+Codex+Pi', 'Pi off');
    r.deps.newWorkSeats = async () => { throw new Error('settings unreadable'); };
    expect((await r.pick()).code).toBe(201);
    expect((await r.served()).blocked).toMatch(/newWorkSeats/);
    const go = await r.go();
    expect(go.code).toBe(409);
    expect(go.body).toMatchObject({ code: 'settings_unavailable' });
    expect(String((go.body as { error?: unknown }).error)).toMatch(/newWorkSeats/);
    expect(r.launcher.launched).toEqual([]);
  });

  it('a removal held behind a loss question says nothing was applied (the card published still has Pi)', async () => {
    const r = rig('Claude+Codex+Pi', 'null', 'admitted');
    expect((await r.pick('feature')).code).toBe(201);
    expect(r.open().seats!.keys).toEqual(['claude', 'codex', 'pi']);
    expect((await r.swap({ card: 'plan-it', removeSeats: ['pi'] })).code).toBe(201);
    const p = r.open();
    expect(p.question?.kind).toBe('lost_check');
    expect(p.seats!.keys).toContain('pi');
    expect(p.sentence!.notes.join(' ')).not.toMatch(/off this job/);
  });

  it('a seat that signed out since the card is not counted, nor said to work on it', async () => {
    const r = rig('Claude+Codex+Pi', 'null');
    await r.pick();
    expect(r.open().seats!.keys).toEqual(['claude', 'codex', 'pi']);
    r.setStanding([seat('claude', 'Claude'), seat('codex', 'Codex'), seat('pi', 'Pi', 'signed_out')]);
    await r.swap({ removeSeats: ['claude'] });
    const p = r.open();
    expect(p.sentence!.notes).toEqual(['Not changed: Claude stays; this job needs 2 seats, so another seat checks the one that builds']);
  });
});

describe('two-seat jobs disclose the validator author as judge (crew#1587/#1588)', () => {
  const disclosure = 'The helper that writes the checks would also judge them. That review is not independent. If you add a seat, Studio checks whether it can judge when you start.';

  it.each([false, true])('a Pi-off bug card starts exactly Claude and Codex, with Go seat edits=%s', async (withEdits) => {
    const r = rig('Claude+Codex+Pi', 'Pi off', 'admitted');
    expect((await r.pick('bug')).code).toBe(201);
    const p = r.open();
    expect(p.seats!.keys).toEqual(['claude', 'codex']);
    expect(p.blocked).toBeNull();
    expect(p.sentence!.notes).toEqual([disclosure]);
    // Plain language, and truthful about the state: the judge wrote the checks, so it is not independent (review identity wording).
    expect(p.sentence!.notes.join(' ')).not.toContain('author of the validator');
    expect(p.sentence!.notes.join(' ')).toContain('is not independent');
    const go = await r.svc.decide(CHAT, p.pid, {
      decision: 'go',
      ...(withEdits ? { edits: { seats: ['claude', 'codex'] } } : {}),
    }, ME, 'i1');
    expect(go.code).toBe(200);
    expect(r.launcher.launched).toHaveLength(1);
    const launched = r.launcher.launched[0]!.resolution;
    expect(launched.seats!.keys).toEqual(['claude', 'codex']);
    expect(r.engineRoster({ seats: launched.seats! })).toEqual(['claude', 'codex']);
  });

  it('does not promise a judge when a person adds another instance of the same CLI', async () => {
    const r = rig('Claude+Codex', 'Pi off', 'admitted');
    expect((await r.pick('bug')).code).toBe(201);
    const before = r.open().sentence!.notes.join(' ');
    expect(before).not.toContain('would add an independent judge');
    expect(before).toContain('when you start');

    r.setStanding([seat('claude', 'Claude'), seat('codex', 'Codex'), seat('codex#2', 'Codex review')]);
    expect((await r.swap({ addSeats: ['codex#2'] })).code).toBe(201);
    expect(r.open().seats!.keys).toEqual(['claude', 'codex']);
    expect(r.open().sentence!.notes.join(' ')).toContain('Codex review runs the same CLI as Codex');
    expect(r.open().sentence!.notes.join(' ')).not.toContain('an independent judge');
    expect(r.launcher.launched).toHaveLength(0);
  });

  it('a second name for a CLI adds no helper: the card keeps one, says why, and offers the other only as the lead', async () => {
    const profile = `claude#studio_${'a'.repeat(32)}`;
    const r = rig('Claude+Codex', 'Pi off', 'admitted');
    r.setStanding([seat('claude', 'Claude'), seat('codex', 'Codex'), seat(profile, 'Claude review')]);
    expect((await r.pick('bug')).code).toBe(201);
    const choices = r.open().sentence!.tokens.find((t) => t.id === 'seats')!.swap!.choices;
    expect(choices.map((c) => c.label)).toContain('Claude review leads');
    expect(choices.map((c) => c.label)).not.toContain('Add Claude review');
    expect((await r.swap({ addSeats: [profile] })).code).toBe(201);
    expect(r.open().seats!.keys).toEqual(['claude', 'codex']);
    expect(r.open().sentence!.notes.join(' ')).toContain("Claude review runs the same CLI as Claude, so Crew does not count it as an independent reviewer and it is not on this job.");
    expect((await r.swap({ lead: profile })).code).toBe(201);
    expect(r.open().seats!.keys).toEqual([profile, 'codex']);
    expect(r.engineRoster(r.open())).toEqual(['codex', profile]);
  });

  it('two names for one CLI do not make up the two seats a job needs', async () => {
    const r = rig('Claude alone', 'null', 'admitted');
    r.setStanding([seat('claude', 'Claude'), seat(`claude#studio_${'a'.repeat(32)}`, 'Claude review')]);
    expect((await r.pick('bug')).code).toBe(201);
    await r.swap({ addSeats: [`claude#studio_${'a'.repeat(32)}`] });
    expect(r.open().blocked).toBe(NEEDS_TWO);
  });

  it('removing Pi from a three-seat bug leaves two seats and discloses the judge', async () => {
    const r = rig('Claude+Codex+Pi', 'all', 'admitted');
    expect((await r.pick('bug')).code).toBe(201);
    expect((await r.swap({ removeSeats: ['pi'] })).code).toBe(201);
    const p = r.open();
    expect(p.seats!.keys).toEqual(['claude', 'codex']);
    expect(p.blocked).toBeNull();
    expect(p.sentence!.notes).toEqual([disclosure, OFF('Claude and Codex')]);
  });

  it('a three-seat bug card needs no judge disclosure', async () => {
    const r = rig('Claude+Codex+Pi', 'all', 'admitted');
    expect((await r.pick('bug')).code).toBe(201);
    const p = r.open();
    expect(p.seats!.keys).toEqual(['claude', 'codex', 'pi']);
    expect(p.blocked).toBeNull();
    expect(p.sentence!.notes).toEqual([]);
  });

  it('Claude alone is still blocked because a bug needs two seats', async () => {
    const r = rig('Claude alone', 'null');
    expect((await r.pick('bug')).code).toBe(201);
    const p = r.open();
    expect(p.seats!.keys).toEqual(['claude']);
    expect(p.blocked).toBe(NEEDS_TWO);
    expect(p.sentence!.notes).toEqual([]);
  });
});

describe('removal words after a kind change or a sign-out (codex r2)', () => {
  it('a job made a document with a seat removed: the seat is off its helpers, and the card says so (crew#1538)', async () => {
    const r = rig('Claude+Codex+Pi', 'null', 'admitted', true);
    await r.pick();
    expect((await r.swap({ card: 'document', option: 'presentation', removeSeats: ['claude'] } as ProposalRevisionEdits)).code).toBe(201);
    let p = r.open();
    const confirm = p.question?.choices?.[0]?.edit;
    if (confirm !== undefined) {
      expect((await r.swap(confirm as ProposalRevisionEdits)).code).toBe(201);
      p = r.open();
    }
    const workers = p.seats?.keys ?? p.helpers?.seats ?? [];
    const notes = p.sentence?.notes ?? [];
    expect(confirm, 'the kind change asks before it drops checks').toBeDefined();
    expect(p.seats).toBeUndefined();
    // A document's helpers are the seats the revision chose (crew#1538), never picked again behind the person's back.
    expect(workers).not.toContain('claude');
    expect(workers).toHaveLength(2);
    expect(notes.join(' ')).toMatch(/Claude is off this job/);
  });

  it('removing a seat that signed out never says it stays: the card drops it and says so', async () => {
    const r = rig('Claude+Pi', 'null');
    await r.pick();
    expect(r.open().seats!.keys).toEqual(['claude', 'pi']);
    r.setStanding([seat('claude', 'Claude'), seat('pi', 'Pi', 'signed_out')]);
    await r.swap({ removeSeats: ['pi'] });
    const p = r.open();
    expect(p.seats!.keys).toEqual(['claude']);
    expect(p.sentence!.notes.join(' ')).not.toMatch(/stays/);
    expect(p.sentence!.notes).toEqual(['pi is off this job; Claude works on it']);
  });
});

describe('jobSeatPool and the setting value', () => {
  const eligible = [{ key: 'claude', name: 'Claude' }, { key: 'codex', name: 'Codex' }, { key: 'pi', name: 'Pi' }];
  it('no pick: the pool is every eligible seat; a pick keeps roster order and ignores seats that cannot work', () => {
    expect(jobSeatPool(eligible, null).pool.map((s) => s.key)).toEqual(['claude', 'codex', 'pi']);
    expect(jobSeatPool(eligible, undefined).pool.map((s) => s.key)).toEqual(['claude', 'codex', 'pi']);
    expect(jobSeatPool(eligible, ['pi', 'claude', 'gone']).pool.map((s) => s.key)).toEqual(['claude', 'pi']);
    expect(jobSeatPool(eligible, []).pool).toEqual([]);
    expect(jobSeatPool(eligible, ['pi']).eligible).toBe(eligible);
  });
  it('isSeatKeyList admits a list of seat keys only', () => {
    expect(isSeatKeyList(['claude', 'codex'])).toBe(true);
    expect(isSeatKeyList([])).toBe(true);
    for (const bad of [null, 'claude', [''], ['  '], [1], ['x'.repeat(65)], Array.from({ length: 65 }, (_, i) => `s${i}`)]) {
      expect(isSeatKeyList(bad), JSON.stringify(bad).slice(0, 40)).toBe(false);
    }
  });
});

/**
 * (codex merge check on #1596) Fail closed, through the PRODUCTION reader (`readNewWorkSeats`, the dep routes.ts
 * wires): a pick that is set but can't be read, or is invalid, refuses new work with a reason that names the setting and
 * the fix; it never widens to every seat. Not set at all keeps today's default (every seat that can work).
 */
describe('newWorkSeats read strictly: unset is the default, unreadable or invalid refuses (fail closed)', () => {
  const armed = process.env['WICKED_CREW_SYSTEM_SETTINGS'];
  let home: string;
  let file: string;
  let adapter: CoreAdapter;
  beforeEach(() => {
    home = mkdtempSync(join(dir, 'nws-'));
    file = join(home, 'settings.json');
    process.env['WICKED_CREW_SYSTEM_SETTINGS'] = file;
    adapter = new CoreAdapter({ dbPath: join(home, 'core.db'), stub: true });
  });
  afterEach(() => {
    adapter.close();
    if (armed === undefined) delete process.env['WICKED_CREW_SYSTEM_SETTINGS'];
    else process.env['WICKED_CREW_SYSTEM_SETTINGS'] = armed;
  });
  const prod = (create = false) => {
    const r = rig('Claude+Codex+Pi', 'null', 'claude', create);
    r.deps.newWorkSeats = readNewWorkSeats;
    return r;
  };
  const errorOf = (res: { body: unknown }) => String((res.body as { error?: unknown }).error ?? '');

  it.each([
    ['no settings file', null],
    ['the key absent', '{"graphNodeLimit": 150}'],
    ['the key null', '{"newWorkSeats": null}'],
  ])('not set (%s): every seat that can work, as today', async (_label, body) => {
    if (body !== null) writeFileSync(file, body);
    const r = prod();
    expect((await r.pick()).code).toBe(201);
    expect(r.open().seats!.keys).toEqual(['claude', 'codex', 'pi']);
  });

  it('set to a list of seat keys: the pick is honored', async () => {
    writeFileSync(file, JSON.stringify({ newWorkSeats: ['claude', 'codex'] }));
    const r = prod();
    expect((await r.pick()).code).toBe(201);
    expect(r.open().seats!.keys).toEqual(['claude', 'codex']);
  });

  it.each([
    ['a string', '"claude"'],
    ['a number list', '[1, 2]'],
    ['a blank key', '[""]'],
    ['an object', '{"claude": true}'],
  ])('set but invalid (%s): the job reads blocked naming the setting and the fix, Start refuses setting_invalid; fixed, the same card starts', async (_label, value) => {
    writeFileSync(file, `{"newWorkSeats": ${value}}`);
    const r = prod();
    const made = await r.pick();
    expect(made.code).toBe(201);
    // The block is live, not stored: the transcript keeps the card as drawn, and it is served blocked, in the POST's
    // answer as on GET.
    expect(r.open().blocked).toBeNull();
    const shown = await r.served();
    expect((made.body as { view: { proposal: ArtifactProposal } }).view.proposal.blocked).toBe(shown.blocked);
    expect(shown.blocked).toMatch(/newWorkSeats/);
    expect(shown.blocked).toMatch(/PUT \/api\/v1\/settings/);
    const go = await r.go();
    expect(go.code).toBe(409);
    expect(go.body).toMatchObject({ code: 'setting_invalid' });
    expect(r.launcher.launched).toEqual([]);
    // Fixed: the same proposal reads unblocked and starts, with no new proposal.
    writeFileSync(file, '{"newWorkSeats": null}');
    expect((await r.served()).blocked).toBeNull();
    // A card drawn while the setting was bad is redrawn on the first Start (crew#1603); the second launches it.
    expect((await r.go()).body).toMatchObject({ code: 'seats_redrawn' });
    expect(r.launcher.launched).toEqual([]);
    expect((await r.go()).code).toBe(200);
    expect(r.launcher.launched).toHaveLength(1);
  });

  it.each([
    ['not JSON', () => writeFileSync(file, '{"newWorkSeats": ["claude"')],
    ['not a JSON object', () => writeFileSync(file, '["claude"]')],
    ['a directory where the file should be', () => mkdirSync(file)],
    ['a settings link whose target is gone', () => symlinkSync(join(home, 'moved-away.json'), file)],
  ])('settings file unreadable (%s): the job reads blocked and Start refuses settings_unavailable; nothing starts', async (_label, arrange) => {
    arrange();
    // What made it widen: the lenient reader serves the defaults, where no pick reads as every seat.
    expect((await adapter.getSettings()).newWorkSeats ?? null).toBeNull();
    const r = prod();
    expect((await r.pick()).code).toBe(201);
    const shown = await r.served();
    expect(shown.blocked).toMatch(/newWorkSeats/);
    expect(shown.blocked).toMatch(/won't start new work on every seat/);
    const go = await r.go();
    expect(go.code).toBe(409);
    expect(go.body).toMatchObject({ code: 'settings_unavailable' });
    expect(errorOf(go)).toMatch(/newWorkSeats/);
    expect(r.launcher.launched).toEqual([]);
  });

  it('an invalid pick survives an unrelated settings write, so the write cannot quietly widen the pool', async () => {
    writeFileSync(file, '{"newWorkSeats": "claude"}');
    // Served settings keep the API's type (no invalid value in GET /settings or a PUT's answer)...
    expect(await adapter.getSettings()).not.toHaveProperty('newWorkSeats');
    expect(await adapter.updateSettings({ graphNodeLimit: 200 })).not.toHaveProperty('newWorkSeats');
    // ...while the file keeps it, so new work still refuses instead of reading "not set".
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ newWorkSeats: 'claude', graphNodeLimit: 200 });
    const r = prod();
    expect((await r.pick()).code).toBe(201);
    expect((await r.go()).body).toMatchObject({ code: 'setting_invalid' });
  });

  it("a seat's job block under an invalid setting yields a proposal served blocked; fixed, that same proposal starts", async () => {
    writeFileSync(file, '{"newWorkSeats": [1]}');
    const r = prod();
    // The person's own words for that turn agree with the block (else the reading asks first and holds Start).
    const said = { at: 900, kind: 'user', turnId: 't1', owner: true, text: 'plan the move to node 22', seats: ['claude'] } as const;
    r.deps.append(CHAT, said as never);
    const p = await r.svc.resolveDetected({ chatId: CHAT, turnId: 't1', seat: 'claude', records: [said as never],
      block: { op: 'entry', entry: 'plan-it', confidence: 0.95, sources: [], repos: [] } as never });
    expect(p).not.toBeNull();
    // Published as the reply handler publishes it (a `proposal` record on the transcript).
    r.deps.append(CHAT, { at: 1_000, turnId: 't1', kind: 'proposal', proposal: p! });
    expect((await r.served()).blocked).toMatch(/newWorkSeats/);
    expect(r.open().blocked, JSON.stringify(r.open().question ?? null)).toBeNull();
    const go = await r.go();
    expect(go.code).toBe(409);
    expect(go.body).toMatchObject({ code: 'setting_invalid' });
    writeFileSync(file, '{"newWorkSeats": null}');
    expect((await r.served()).blocked).toBeNull();
    expect((await r.go()).body).toMatchObject({ code: 'seats_redrawn' });
    const started = await r.go();
    expect(started.code, JSON.stringify(started.body)).toBe(200);
    expect(r.launcher.launched).toHaveLength(1);
  });
});

