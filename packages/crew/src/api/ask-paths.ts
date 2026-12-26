/**
 * The daemon's record of each chat's ASK PATH (DES-ASK-TEAM-CHAT-001 §5.1): who was eligible when
 * the chat opened, the seat the operator chose (if any), and — once the first message launched it —
 * the run the conversation IS and the answer steps it has added. In memory, like the chat scope
 * index it sits beside: a chat is a session of this daemon; the run and its transcript are durable.
 *
 * Crew owns ELIGIBILITY and the launch COMMAND; the engine owns the PICK (`path.started.cli`,
 * `selection`) and every fact after it. `pa` here is what this daemon has seen of the engine's
 * pick (the relay fills it from `path.started`; a chosen seat is known at once).
 */

import { seatGovernanceMode, type GovernanceScopeKind, type GovernanceSeatInput, type SeatGovernanceMode } from './seat-governance.js';
import type { ChatWorkflow } from './chat-workflow.js';
export interface AskPath {
  chatId: string;
  /** Seats admitted to the chat at open (signed in, not benched, allowed for the scope). */
  eligible: string[];
  /** The operator's choice, one of `eligible`; `undefined` ⇒ the engine picks at random. */
  primary?: string;
  /** The run the conversation is, once the first message launched it. */
  runId?: string;
  /** crew#1020: the graph binding actually used at launch; a run cannot acquire a new one. */
  launchGraphBinding?: string | null;
  /** crew#1034: the read roots the run was launched with (sorted). The engine fixes a run's read
   *  boundary at launch, so a run cannot acquire a repository attached after it started either. */
  launchReadRoots?: string[];
  /** A message of this chat is in flight on this daemon — launching the run or continuing it
   *  (status read → proposal → approval) — so a second one meanwhile is `turn_in_flight`. */
  busy?: boolean;
  /** Bumped on open; a launch that resolves after the chat was closed and
   *  reopened must not attach its run to the newcomer. */
  generation: number;
  /** The answer steps added so far (`answer-1`, `answer-2`, …). */
  steps: string[];
  /** The engine's pick as this daemon has seen it. */
  pa: string | null;
  selection: 'chosen' | 'random';
  reviewer: string | null;
  helpers: string[];
  /** IG1-crew-1: the eligible seats' records (as admitted) and the ask's scope kind — the PA's
   *  governance mode is derived from them, with the engine's class as the run reports it. */
  seats?: Record<string, GovernanceSeatInput>;
  scopeKind?: GovernanceScopeKind;
  /** The engine's class per seat, from `path.started.governance` / `member.joined.governance_class`. */
  classes: Record<string, string>;
  /** crew#1157: the read-only workflow every answer step of this chat runs (`POST /chats {workflow}`). */
  workflow?: ChatWorkflow;
}

export class AskPathIndex {
  private readonly paths = new Map<string, AskPath>();
  /** Per chat id, across closes — a close-and-reopen must read as a NEW generation. */
  private readonly generations = new Map<string, number>();

  /** Record an opened chat's eligibility and the operator's choice. */
  open(
    chatId: string,
    eligible: readonly string[],
    primary?: string,
    governance?: { seats: readonly GovernanceSeatInput[]; scopeKind: GovernanceScopeKind },
    workflow?: ChatWorkflow,
  ): AskPath {
    const seats: Record<string, GovernanceSeatInput> = {};
    for (const seat of governance?.seats ?? []) if (eligible.includes(seat.key)) seats[seat.key] = seat;
    const path: AskPath = {
      ...(governance !== undefined ? { seats, scopeKind: governance.scopeKind } : {}),
      ...(workflow !== undefined ? { workflow } : {}),
      classes: {},
      chatId,
      eligible: [...eligible],
      ...(primary !== undefined ? { primary } : {}),
      steps: [],
      generation: this.nextGeneration(chatId),
      // One eligible seat is a certain voice (the engine's random pick over a roster of one):
      // the turn index and the transcript can name it before `path.started` lands.
      pa: primary ?? (eligible.length === 1 ? eligible[0]! : null),
      selection: primary !== undefined ? 'chosen' : 'random',
      reviewer: null,
      helpers: [],
    };
    this.paths.set(chatId, path);
    return path;
  }

  get(chatId: string): AskPath | undefined {
    return this.paths.get(chatId);
  }

  /** studio#1094: a first repository pick changes governance only before the answer run launches. */
  rescope(chatId: string, scopeKind: GovernanceScopeKind): void {
    const path = this.paths.get(chatId);
    if (path !== undefined && path.runId === undefined) path.scopeKind = scopeKind;
  }

  /** The chat a run was launched from, if it is an ask path of this daemon. */
  chatOf(runId: string): string | undefined {
    for (const p of this.paths.values()) if (p.runId === runId) return p.chatId;
    return undefined;
  }

  private nextGeneration(chatId: string): number {
    const g = (this.generations.get(chatId) ?? 0) + 1;
    this.generations.set(chatId, g);
    return g;
  }

  /** Reserve the chat for one message (a launch or a continuation): the lease (the chat's
   *  generation) to hand back to {@link release}; `null` when a message is in flight. */
  reserve(chatId: string): number | null {
    const p = this.paths.get(chatId);
    if (p === undefined || p.busy === true) return null;
    p.busy = true;
    return p.generation;
  }

  /** Give a lease back — only the generation that holds it (codex on #808 r2, 1: a request of a
   *  closed-and-reopened chat must not free the newcomer's reservation). */
  release(chatId: string, lease: number): void {
    const p = this.paths.get(chatId);
    if (p !== undefined && p.generation === lease) p.busy = false;
  }

  /** A caller holding the path lease has established a completed answer checkpoint. */
  changeLead(chatId: string, lease: number, seat: GovernanceSeatInput): boolean {
    const path = this.paths.get(chatId);
    if (path === undefined || path.generation !== lease || path.busy !== true) return false;
    path.eligible = [seat.key];
    path.primary = seat.key;
    path.pa = seat.key;
    path.selection = 'chosen';
    path.steps = [];
    path.reviewer = null;
    path.helpers = [];
    path.classes = {};
    path.seats = { [seat.key]: seat };
    delete path.runId;
    delete path.launchGraphBinding;
    delete path.launchReadRoots;
    return true;
  }

  /** The first message launched the run; `stepId` is its answer step. False when the chat was
   *  closed (or closed and reopened) while the launch was in flight: the caller cancels the run. */
  started(
    chatId: string,
    generation: number,
    runId: string,
    stepId: string,
    codeGraphDb: string | null = null,
    readRoots: readonly string[] = [],
  ): boolean {
    const p = this.paths.get(chatId);
    if (p === undefined || p.generation !== generation) return false;
    p.busy = false;
    p.runId = runId;
    p.launchGraphBinding = codeGraphDb;
    p.launchReadRoots = [...new Set(readRoots)].sort();
    p.steps.push(stepId);
    return true;
  }

  /** A later message added an answer step. Returns the new step id. */
  /** A message of this chat is in flight right now (launching or continuing). */
  busy(chatId: string): boolean {
    return this.paths.get(chatId)?.busy === true;
  }

  /** The continuation the engine accepted landed on the chat: records the step — only on the
   *  generation that holds the lease (codex on #808 r3, 2: a continuation of a closed-and-reopened
   *  chat must not write into the newcomer's record). */
  continued(chatId: string, lease: number, stepId: string): boolean {
    const p = this.paths.get(chatId);
    if (p === undefined || p.generation !== lease) return false;
    p.steps.push(stepId);
    return true;
  }

  /** The id the NEXT answer step takes (`answer-N`); nothing is recorded until {@link continued}. */
  nextStep(chatId: string): string {
    const p = this.paths.get(chatId);
    return `answer-${(p?.steps.length ?? 0) + 1}`;
  }


  /** A re-seat REPLACES the roster (before the first message): the eligible seats become exactly
   *  `seats`, in the order given. An empty list changes nothing (the caller says so). A chosen
   *  seat that is no longer eligible is cleared, and the pre-launch `pa`/`selection` follow the
   *  new roster the way {@link open} derives them. Returns the roster as it now stands. */
  admit(chatId: string, seats: readonly string[]): string[] {
    const p = this.paths.get(chatId);
    if (p === undefined) return [];
    const next = [...new Set(seats)];
    if (next.length === 0) return [...p.eligible];
    p.eligible = next;
    if (p.primary !== undefined && !next.includes(p.primary)) delete p.primary;
    if (p.runId === undefined) {
      p.pa = p.primary ?? (next.length === 1 ? next[0]! : null);
      p.selection = p.primary !== undefined ? 'chosen' : 'random';
    }
    if (p.seats !== undefined) {
      for (const k of Object.keys(p.seats)) if (!next.includes(k)) delete p.seats[k];
    }
    return [...p.eligible];
  }

  /** What the relay learned from the run's `path.started` / `member.joined` / `help.answered`. */
  observe(
    runId: string,
    fact: {
      pa?: string;
      selection?: 'chosen' | 'random';
      reviewer?: string | null;
      helper?: string;
      /** The engine's governance class per seat (`path.started.governance`, `member.joined`). */
      classes?: Record<string, string>;
    },
  ): void {
    const chatId = this.chatOf(runId);
    const p = chatId !== undefined ? this.paths.get(chatId) : undefined;
    if (p === undefined) return;
    if (fact.classes !== undefined) Object.assign(p.classes, fact.classes);
    if (fact.pa !== undefined) p.pa = fact.pa;
    if (fact.selection !== undefined) p.selection = fact.selection;
    if (fact.reviewer !== undefined) p.reviewer = fact.reviewer;
    if (fact.helper !== undefined && !p.helpers.includes(fact.helper)) p.helpers.push(fact.helper);
  }

  /** Every chat this daemon holds a path record for (`GET /chats`). */
  list(): AskPath[] {
    return [...this.paths.values()];
  }

  /** The PA's governance mode for the ask's scope: its admitted record with the class the run's
   *  frames report (the engine's, when it has spoken), else the roster's. Absent until the PA is
   *  known, or on a path opened without seat records. */
  private paMode(p: AskPath): SeatGovernanceMode | undefined {
    if (p.pa === null || p.scopeKind === undefined) return undefined;
    const engineClass = p.classes[p.pa];
    const known = p.seats?.[p.pa];
    // A PA with no admitted record and no class from the frames is unknown — never a fabricated `none`.
    if (known === undefined && engineClass === undefined) return undefined;
    const record = known ?? { key: p.pa };
    return seatGovernanceMode(engineClass !== undefined ? { ...record, governance_class: engineClass } : record, p.scopeKind);
  }

  close(chatId: string): AskPath | undefined {
    const p = this.paths.get(chatId);
    this.paths.delete(chatId);
    return p;
  }

  /** The wire view (`ChatDetailResponse.path`). */
  view(chatId: string):
    | {
        runId: string;
        pa: string | null;
        selection: 'chosen' | 'random';
        reviewer: string | null;
        helpers: string[];
        stepId: string;
        governance_mode?: SeatGovernanceMode;
      }
    | undefined {
    const p = this.paths.get(chatId);
    if (p?.runId === undefined) return undefined;
    const mode = this.paMode(p);
    return {
      ...(mode !== undefined ? { governance_mode: mode } : {}),
      runId: p.runId,
      pa: p.pa,
      selection: p.selection,
      reviewer: p.reviewer,
      helpers: [...p.helpers],
      stepId: p.steps[p.steps.length - 1] ?? 'answer-1',
    };
  }
}

/**
 * The one answer step shape an ask adds per message (DES-ASK-TEAM-CHAT-001 §3, §4.4). `budgetSecs` is
 * the turn budget the route read once for this message (chat-turns.ts `chatTurnBudgetSecs`: the saved
 * chatTurnSecs, crew#2013), the same value it hands the turn index.
 */
export function answerStep(stepId: string, text: string, budgetSecs: number): { catalog: string; id: string; [k: string]: unknown } {
  return {
    catalog: 'understand',
    id: stepId,
    gate: { human_confirm: { unconditional: true } },
    budget_secs: budgetSecs,
    instructions: text,
  };
}

/**
 * crew#854: does an ask's run wait at its TURN gate — `awaiting_human` after an answer step, every
 * unit on the run an answer step (`<run>:answer-N`), every one done? That gate (the engine's
 * def / terminal HumanConfirm on the answer step, §4.7) is answered by the chat's next message, so it
 * is never a Needs-you gate. Anything else — a research or creator step, Continue in Build — fails
 * closed: the gate is a real one.
 */
export function isAskTurn(view: { session: { id: string; status: string }; units: ReadonlyArray<{ id: string; status: string }> }): boolean {
  if (view.session.status !== 'awaiting_human' || view.units.length === 0) return false;
  const answer = new RegExp(`^${view.session.id.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}:answer-\\d+$`, 'u');
  // Every answer DONE: an answer unit held at an escalation (a governance denial, a dead seat) is
  // not done, and that gate is a real one (rig run 68c26704 was hidden this way).
  return view.units.every((u) => answer.test(u.id) && u.status === 'done');
}

/** A failed answer can give way to another helper after the engine stops it. The active
 *  path's registered steps distinguish this from a governed job or an open escalation. */
export function isLeadChangeCheckpoint(
  view: Parameters<typeof isAskTurn>[0], path: Pick<AskPath, 'runId' | 'steps'>,
): boolean {
  if (view.session.id !== path.runId) return false;
  if (isAskTurn(view)) return true;
  return (view.session.status === 'failed' || view.session.status === 'cancelled')
    && view.units.length > 0
    && view.units.every((unit) => path.steps.some((step) => unit.id === `${path.runId}:${step}`));
}
