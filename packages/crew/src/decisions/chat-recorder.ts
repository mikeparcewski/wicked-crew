/**
 * The studio chat recorder (DES-decision-capture §4.3.3, DC-S4b; DOC-4: the pair framing).
 *
 * A chat seat is asked (the scope statement's `## Decisions` section, `chat-scope.ts`) to end every
 * reply with a fenced `wicked-decisions` JSON block labelling the OPERATOR'S words of the turn it is
 * answering. This module is the whole host:
 *
 *  - {@link splitDecisionsBlock} / {@link DecisionFenceFilter}: the block never reaches a reader. The
 *    `chatReply` text is cut before persist and broadcast (`ChatTranscriptStore.rewriteEvent`), and the
 *    streamed `chatDelta` frames hold back a tail that could still become the fence, then drop
 *    everything from the fence on until the turn's reply (review S4 / N8).
 *  - {@link ChatDecisionRecorder}: the recorder is chosen deterministically from the turn's audience
 *    (the first `claude` seat, else the first seat in roster order — review N3); its items become
 *    records when their quote is found, whitespace-normalised, in the SAME turn's operator message
 *    (the model may label words, never invent them); every other seat's items are `labels.votes`.
 *  - It fails OPEN with no regex fallback: a missing or malformed block leaves the turn
 *    "unclassified" (a counter on `/diagnostics`) and the operator's words are STILL recorded, so the
 *    deterministic derivation (`derive.ts`) runs with no model at all. The model only adds offers.
 *  - DOC-4: an item that `approves_proposal` carries `decision_text` written from the seat's approved
 *    proposal; that text becomes the record's statement and the record names the proposal (the
 *    previous turn, the recorder seat). A bare "lets do it" therefore yields a decision whose text is
 *    the proposal's, never auto (`derive.ts` refuses auto for an approval).
 *
 * Words enter the ledger only through `ingestDecision` (§4.3.1): the actor is the one who SENT the
 * message (`noteSend`, from the route), so an agent token's chat message records nothing.
 */

import { z } from '../zod.js';

import type { ChatTranscriptStore } from '../api/chat-transcripts.js';
import { CHAT_TURN_STALE_BUDGETS, chatTurnStaleAfterMs } from '../api/chat-turns.js';
import type { Actor, CoreEvent, DecisionView, DiagnosticsDecisions, SteeringType } from '../core/types.js';
import { ingestDecision } from './ingest.js';
import type { DecisionService } from './land.js';
import type { DecisionModelLabels, DecisionRecord, DecisionType } from './types.js';

/** The opening fence, exactly as the codebook (`skills/mem/refs/decision-report.md`) spells it. */
export const DECISIONS_FENCE = '```wicked-decisions';
/**
 * DES-CHAT-ARTIFACTS-001 §4.1 (slice A2): a seat proposes an artifact job in a fenced `wicked-make` block, cut out of
 * the reply and hidden while streaming on exactly this mechanism (`chat-proposals.ts` resolves it).
 */
export const MAKE_FENCE = '```wicked-make';
/** Every fence a reader never sees, held back and dropped by {@link DecisionFenceFilter}. */
const HIDDEN_FENCES: ReadonlyArray<string> = [DECISIONS_FENCE, MAKE_FENCE];

const STEERING_TYPES = [
  'architecture',
  'development',
  'security',
  'testing',
  'operations',
  'compliance',
  'design-ux',
] as const satisfies ReadonlyArray<SteeringType>;

/** One labelled span, as the codebook defines it. `none` is crew's label, never an item. */
export interface DecisionReportItem {
  quote: string;
  decision_text?: string;
  type: Exclude<DecisionType, 'none'>;
  codify: boolean;
  ambiguous: boolean;
  steering_type: SteeringType;
  approves_proposal: boolean;
  same_as: string | null;
}

export interface ParsedDecisionsBlock {
  items: DecisionReportItem[];
  /** Items the block carried that did not parse (dropped one by one; the block still counts). */
  dropped: number;
}

const ItemSchema = z.object({
  quote: z.string().min(1).max(4000),
  decision_text: z.string().max(600).nullish(),
  type: z.enum(['rule', 'correction', 'scope', 'exception', 'choice', 'confirmation']),
  codify: z.boolean().default(false),
  ambiguous: z.boolean().default(false),
  steering_type: z.enum(STEERING_TYPES).default('development'),
  approves_proposal: z.boolean().default(false),
  same_as: z.string().nullable().default(null),
});

const BlockSchema = z.object({ items: z.array(z.unknown()) });

/**
 * Parse a block body. `null` when the JSON is malformed or the body is not `{items: [...]}`; an item
 * that fails its own shape is dropped and counted, the rest survive.
 */
export function parseDecisionsBlock(body: string): ParsedDecisionsBlock | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  const block = BlockSchema.safeParse(raw);
  if (!block.success) return null;
  const items: DecisionReportItem[] = [];
  let dropped = 0;
  for (const candidate of block.data.items) {
    const item = ItemSchema.safeParse(candidate);
    if (!item.success) {
      dropped += 1;
      continue;
    }
    const d = item.data;
    items.push({
      quote: d.quote,
      ...(typeof d.decision_text === 'string' && d.decision_text.trim() !== '' ? { decision_text: d.decision_text.trim() } : {}),
      type: d.type,
      codify: d.codify,
      ambiguous: d.ambiguous,
      steering_type: d.steering_type,
      approves_proposal: d.approves_proposal,
      same_as: d.same_as,
    });
  }
  return { items, dropped };
}

function trimEnd(text: string): string {
  return text.replace(/\s+$/u, '');
}

/**
 * Cut the LAST fenced `wicked-decisions` block out of a reply. The opening fence must be a line of
 * its own (leading indentation allowed — a list item or a quoted block is still a block; a mention of
 * the fence inside a sentence is prose, codex r1). An opening fence with no closing fence — a reply
 * cut off mid-block — is removed from its line on and reported `truncated`; nothing of a block ever
 * reaches a reader.
 */
export function splitDecisionsBlock(text: string): { text: string; block: string | null; truncated: boolean } {
  const openings = [...text.matchAll(/(^|\n)[ \t]*```wicked-decisions[ \t]*(?=\r?\n|$)/gu)];
  const opening = openings[openings.length - 1];
  if (opening === undefined || opening.index === undefined) return { text, block: null, truncated: false };
  const lineStart = opening.index + opening[1]!.length;
  const afterOpen = text.indexOf('\n', lineStart);
  if (afterOpen === -1) return { text: trimEnd(text.slice(0, lineStart)), block: null, truncated: true };
  // A close is a line of three backticks alone (A2): another fence's opening (```wicked-make, ```json) never ends it,
  // so one hidden block can never leave another's body in the reply.
  const close = /\n[ \t]*```[ \t]*(?=\r?\n|$)/u.exec(text.slice(afterOpen));
  if (close === null) return { text: trimEnd(text.slice(0, lineStart)), block: null, truncated: true };
  const closeAt = afterOpen + close.index;
  const body = text.slice(afterOpen + 1, closeAt).trim();
  const rest = text.slice(closeAt + close[0].length).replace(/^[ \t]*\r?\n?/u, '');
  return { text: trimEnd(text.slice(0, lineStart) + rest), block: body, truncated: false };
}

/**
 * DES-CHAT-ARTIFACTS-001 §4.1 (A2): cut EVERY fenced `wicked-make` block out of a reply, in order, with the same line
 * rule as {@link splitDecisionsBlock} (an opening fence on a line of its own; a mention inside a sentence is prose).
 * The caller takes the last block that parses (`chat-proposals.ts`). An opening with no closing fence removes the reply
 * from its line on and is reported `truncated` (its body is not a block): nothing of a block ever reaches a reader.
 */
/** Blocks taken from one reply, at most; from the next opening on, the reply is cut (hidden, never shown). */
const MAKE_BLOCKS_MAX = 16;

export function splitMakeBlocks(text: string): { text: string; blocks: string[]; truncated: boolean } {
  const blocks: string[] = [];
  let out = text;
  for (;;) {
    // Bounded work on an untrusted reply: past the cap, everything from the next opening on is cut in one step.
    if (blocks.length >= MAKE_BLOCKS_MAX) {
      const more = /(^|\n)[ \t]*```wicked-make[ \t]*(?=\r?\n|$)/u.exec(out);
      return more === null ? { text: out, blocks, truncated: false } : { text: trimEnd(out.slice(0, more.index + more[1]!.length)), blocks, truncated: true };
    }
    const opening = /(^|\n)[ \t]*```wicked-make[ \t]*(?=\r?\n|$)/u.exec(out);
    if (opening === null) return { text: out, blocks, truncated: false };
    const lineStart = opening.index + opening[1]!.length;
    const afterOpen = out.indexOf('\n', lineStart);
    // The close is a line of its own: three backticks and nothing else. Another opening (```wicked-make, ```json) is
    // not a close, so it can never end a block early and leave the rest of a block in the reply.
    const close = afterOpen === -1 ? null : /\n[ \t]*```[ \t]*(?=\r?\n|$)/u.exec(out.slice(afterOpen));
    if (afterOpen === -1 || close === null) return { text: trimEnd(out.slice(0, lineStart)), blocks, truncated: true };
    const closeAt = afterOpen + close.index;
    blocks.push(out.slice(afterOpen + 1, closeAt).trim());
    const rest = out.slice(closeAt + close[0].length).replace(/^[ \t]*\r?\n?/u, '');
    out = trimEnd(out.slice(0, lineStart) + rest);
  }
}

/**
 * The `chatDelta` filter: per (chat, seat), hold back the longest tail that is still a prefix of a
 * hidden fence (`wicked-decisions`, or A2's `wicked-make`) so a fence split across frames is caught,
 * and from the first fence on drop every character until {@link reset} (the turn's `chatReply`, which
 * carries the clean full text anyway).
 */
export class DecisionFenceFilter {
  private readonly state = new Map<string, { held: string; dropping: boolean }>();

  private static key(chat: string, cliKey: string): string {
    return `${chat}\u0000${cliKey}`;
  }

  delta(chat: string, cliKey: string, text: string): string {
    const key = DecisionFenceFilter.key(chat, cliKey);
    const s = this.state.get(key) ?? { held: '', dropping: false };
    if (s.dropping) {
      this.state.set(key, s);
      return '';
    }
    const buf = s.held + text;
    const hits = HIDDEN_FENCES.map((f) => buf.indexOf(f)).filter((i) => i !== -1);
    if (hits.length > 0) {
      this.state.set(key, { held: '', dropping: true });
      return buf.slice(0, Math.min(...hits));
    }
    const longest = Math.max(...HIDDEN_FENCES.map((f) => f.length)) - 1;
    let hold = 0;
    for (let n = Math.min(buf.length, longest); n > 0; n -= 1) {
      const tail = buf.slice(buf.length - n);
      if (HIDDEN_FENCES.some((f) => f.startsWith(tail))) {
        hold = n;
        break;
      }
    }
    if (hold === 0) {
      this.state.delete(key);
      return buf;
    }
    this.state.set(key, { held: buf.slice(buf.length - hold), dropping: false });
    return buf.slice(0, buf.length - hold);
  }

  reset(chat: string, cliKey: string): void {
    this.state.delete(DecisionFenceFilter.key(chat, cliKey));
  }
}

/** Whitespace-normalised: the only normalisation quote matching applies. */
function norm(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** The recorder of a turn: the first `claude` seat of its audience, else the first seat (review N3). */
export function pickRecorder(seats: ReadonlyArray<string>): string | undefined {
  return seats.find((s) => s === 'claude' || s.startsWith('claude')) ?? seats[0];
}

interface TurnState {
  chat: string;
  instance?: string;
  turnId: string;
  at: number;
  actor: Actor;
  text: string;
  seats: string[];
  /** cliKey → the seat's parsed block (`null`: no block, or a malformed one). */
  replies: Map<string, ParsedDecisionsBlock | null>;
  prevTurnId?: string;
  /** The lost-turn window when the send was recorded: a later save of the chat budget never shortens a running turn (crew#2013). */
  staleAfterMs: number;
}

export interface ChatRecorderDeps {
  service: DecisionService;
  transcripts: ChatTranscriptStore;
  broadcast: (frame: CoreEvent) => void;
  projectOf: (chatId: string) => string | undefined;
  now?: () => number;
  /** A turn whose seats never all answer is closed after this (default: the turn index's stale budget). */
  staleAfterMs?: number;
  /** How long `closed()` waits for the chat's recordings in flight before the close proceeds
   *  (default 15 s). A recording that outlives it is FENCED: it writes nothing to the chat's
   *  transcript or /ws (the chat's epoch moved), only the ledger under the project it captured. */
  closeDrainMs?: number;
  /** DC-S7: every finalized turn is handed on (the Consideration + its fact), before the words are judged. */
  onTurnRecorded?: (chat: string, turnId: string) => Promise<void>;
  log?: (msg: string) => void;
}

export interface ChatReplyInput {
  chat: string;
  cliKey: string;
  turnId?: string;
  ok: boolean;
  /** The block body `ChatTranscriptStore.rewriteEvent` cut out of the reply, or `null`. */
  block: string | null;
  /** `failed`: a `chatSessionFailed` frame ended the seat's part with no reply (not counted). */
  kind?: 'reply' | 'failed';
}

export class ChatDecisionRecorder {
  private readonly turns = new Map<string, TurnState>();
  private readonly lastTurn = new Map<string, string>();
  private readonly counters = new Map<string, { replies: number; blocks: number; malformed: number }>();
  private unclassified = 0;
  private recorded = 0;
  private readonly now: () => number;
  /** A fixed window (tests); unset, it follows the saved turn budget at each sweep (crew#2013). */
  private readonly staleAfterMs: number | undefined;
  private readonly inFlight = new Set<Promise<unknown>>();
  /** Per chat: the recordings in flight (a sweep's or a reply's), so a close can drain them. */
  private readonly inFlightByChat = new Map<string, Set<Promise<unknown>>>();
  /** Per chat: bumped by `closed()` — a recording started under an older epoch writes nothing
   *  to the transcript or /ws (the id may belong to a newer conversation by then). */
  private readonly epochs = new Map<string, number>();
  private readonly closeDrainMs: number;
  /** (chat, turnId) → replies that arrived BEFORE the route recorded the send (ASK-C2: the PA can
   *  answer while the route still awaits the engine's acceptance). Replayed by `noteSend`. */
  private readonly early = new Map<string, { at: number; replies: ChatReplyInput[] }>();

  constructor(private readonly deps: ChatRecorderDeps) {
    this.now = deps.now ?? Date.now;
    this.staleAfterMs = deps.staleAfterMs;
    this.closeDrainMs = deps.closeDrainMs ?? 15_000;
  }

  private static key(chat: string, turnId: string): string {
    return `${chat}\u0000${turnId}`;
  }

  private log(msg: string): void {
    this.deps.log?.(msg);
  }

  private counter(cliKey: string): { replies: number; blocks: number; malformed: number } {
    let c = this.counters.get(cliKey);
    if (c === undefined) {
      c = { replies: 0, blocks: 0, malformed: 0 };
      this.counters.set(cliKey, c);
    }
    return c;
  }

  /** The route recorded a send: who said it (the actor), to whom (the audience the engine reached). */
  /** `turnBudgetSecs`: the budget the route read once for this message and gave its answer step, so the
   *  turn's stale window is that message's own even if the setting is saved during the launch (R-B). */
  noteSend(chat: string, turnId: string, actor: Actor, text: string, seats: ReadonlyArray<string>, turnBudgetSecs?: number, instance?: string): void {
    // codex r1: a send sweeps too, so a chat whose seat went quiet does not keep its stale turns
    // until some reply happens to arrive. Tracked, never awaited on the route.
    this.track(this.sweep());
    const prev = this.lastTurn.get(chat);
    const key = ChatDecisionRecorder.key(chat, turnId);
    this.turns.set(key, {
      chat,
      ...(instance !== undefined ? { instance } : {}),
      turnId,
      at: this.now(),
      actor,
      text,
      seats: [...new Set(seats)],
      replies: new Map(),
      ...(prev !== undefined ? { prevTurnId: prev } : {}),
      staleAfterMs: this.staleAfterMs ?? (turnBudgetSecs !== undefined ? CHAT_TURN_STALE_BUDGETS * turnBudgetSecs * 1000 : chatTurnStaleAfterMs()),
    });
    this.lastTurn.set(chat, turnId);
    // A reply that beat the send record (codex on #810 r3, 3) is folded now.
    const early = this.early.get(key);
    if (early !== undefined) {
      this.early.delete(key);
      for (const r of early.replies) this.track(this.fold(r, false)); // counted when it first arrived
    }
  }

  /** ASK-C2: the turn's audience as the engine settled it (a random pick's PA, a re-pick) — the
   *  recorder is chosen from THIS set, so a turn reserved for the eligible roster records the
   *  PA's block, not a seat that never answered. */
  reconcile(chat: string, turnId: string, seats: readonly string[]): void {
    const turn = this.turns.get(ChatDecisionRecorder.key(chat, turnId));
    if (turn === undefined) return;
    turn.seats = [...new Set(seats)];
  }

  /** A seat ended its part of a turn. Resolves once any recording it triggered has settled. */
  onReply(input: ChatReplyInput): Promise<void> {
    return this.fold(input, true);
  }

  private async fold(input: ChatReplyInput, count: boolean): Promise<void> {
    let parsed: ParsedDecisionsBlock | null = null;
    if (input.kind !== 'failed') {
      const c = this.counter(input.cliKey);
      if (count) c.replies += 1;
      if (input.block !== null) {
        parsed = parseDecisionsBlock(input.block);
        if (count) {
          if (parsed === null) c.malformed += 1;
          else c.blocks += 1;
        }
      }
    }
    await this.sweep();
    if (input.turnId === undefined) return;
    const key = ChatDecisionRecorder.key(input.chat, input.turnId);
    const turn = this.turns.get(key);
    if (turn === undefined) {
      // Either a turn this daemon never saw sent (a restart) — nothing to record — or a reply that
      // beat the route's send record (the engine accepted and answered while the route still
      // awaited): held for `noteSend`, bounded (ASK-C2; codex on #810 r3, 3).
      if (input.kind === 'failed') return;
      const slot = this.early.get(key) ?? { at: this.now(), replies: [] };
      if (slot.replies.length < 8) slot.replies.push({ ...input, block: input.block });
      this.early.set(key, slot);
      return;
    }
    turn.replies.set(input.cliKey, parsed);
    if (turn.seats.every((s) => turn.replies.has(s))) await this.finalize(turn);
  }

  /** The chat is gone: whatever its open turns gathered is recorded now. */
  async closed(chat: string): Promise<void> {
    // Wall clock on purpose: the injected `now` is the turn-staleness clock (tests freeze it).
    const deadline = Date.now() + this.closeDrainMs;
    // The chat's pending turns are finalized now — STARTED, not awaited one by one: each registers
    // its recording in `inFlightByChat` synchronously, so the bounded drain below covers them too
    // (codex on #808 r7: a pending turn's recording can await an engine read that never answers).
    for (const turn of [...this.turns.values()]) {
      if (turn.chat === chat) void this.finalize(turn);
    }
    // Then the chat's epoch moves: every recording started so far (before the close or by it)
    // carries the old epoch — it completes into this chat within the bound, and past the bound it
    // can no longer write to this id's transcript or /ws (a reuse may own them; r6, 1).
    this.epochs.set(chat, (this.epochs.get(chat) ?? 0) + 1);
    // The close waits for the chat's recordings — bounded (r6, 2).
    for (;;) {
      const pending = this.inFlightByChat.get(chat);
      if (pending === undefined || pending.size === 0) break;
      const left = deadline - Date.now();
      if (left <= 0) {
        this.log(`[decisions] chat ${chat}: ${pending.size} recording(s) still in flight after ${this.closeDrainMs} ms — closing without them (fenced)`);
        break;
      }
      await Promise.race([Promise.all([...pending]), new Promise<void>((r) => setTimeout(r, Math.min(left, 250)))]);
    }
    this.lastTurn.delete(chat);
  }

  private track(work: Promise<unknown>): void {
    const tracked: Promise<unknown> = work
      .catch((err: unknown) => this.log(`[decisions] chat recorder: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => this.inFlight.delete(tracked));
    this.inFlight.add(tracked);
  }

  /** Resolves once every recording in flight has settled (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  diagnostics(): DiagnosticsDecisions {
    const recorder: DiagnosticsDecisions['recorder'] = {};
    for (const [k, v] of this.counters) recorder[k] = { ...v };
    return { mode: this.deps.service.mode, recorder, unclassified_turns: this.unclassified, recorded_turns: this.recorded };
  }

  private async sweep(): Promise<void> {
    const now = this.now();
    const staleAfterMs = this.staleAfterMs ?? chatTurnStaleAfterMs();
    for (const [key, slot] of [...this.early]) if (now - slot.at >= staleAfterMs) this.early.delete(key);
    for (const turn of [...this.turns.values()]) {
      if (now - turn.at >= turn.staleAfterMs) await this.finalize(turn);
    }
  }

  private async finalize(turn: TurnState): Promise<void> {
    // Claim atomically: a sweep's snapshot may hold a turn another path (a close, a reply) has
    // finalized meanwhile — recording it twice would land the old words on whatever the id is
    // now (codex on #808 r6, 1).
    const key = ChatDecisionRecorder.key(turn.chat, turn.turnId);
    if (this.turns.get(key) !== turn) return;
    this.turns.delete(key);
    const work = this.record(turn).catch((err: unknown) =>
      this.log(`[decisions] chat ${turn.chat} turn ${turn.turnId}: ${err instanceof Error ? err.message : String(err)}`),
    );
    this.track(work);
    let byChat = this.inFlightByChat.get(turn.chat);
    if (byChat === undefined) {
      byChat = new Set();
      this.inFlightByChat.set(turn.chat, byChat);
    }
    const mine: Promise<unknown> = work.finally(() => {
      byChat.delete(mine);
      if (byChat.size === 0) this.inFlightByChat.delete(turn.chat);
    });
    byChat.add(mine);
    await mine;
  }

  private async record(turn: TurnState): Promise<void> {
    // Captured BEFORE any await: the project this conversation was filed under and its epoch —
    // a close (and a reuse of the id) meanwhile must not re-point either.
    const epoch = this.epochs.get(turn.chat) ?? 0;
    const projectId = this.deps.projectOf(turn.chat) ?? null;
    const sameEpoch = (): boolean => (this.epochs.get(turn.chat) ?? 0) === epoch;
    // DC-S7: what the seats considered and cited this turn — whoever sent the message.
    if (this.deps.onTurnRecorded !== undefined) {
      await this.deps.onTurnRecorded(turn.chat, turn.turnId).catch((err: unknown) =>
        this.log(`[decisions] considered for chat ${turn.chat} turn ${turn.turnId}: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    // §4.3.1: an agent's words are not a decision source. The block was still stripped and counted.
    if (turn.actor.kind !== 'human') return;
    const recorder = pickRecorder(turn.seats);
    const own = recorder !== undefined ? (turn.replies.get(recorder) ?? null) : null;
    if (own === null) this.unclassified += 1;
    const haystack = norm(turn.text);
    const records: DecisionRecord[] = [];
    if (own !== null && recorder !== undefined) {
      for (const item of own.items) {
        const quote = norm(item.quote);
        if (quote === '' || !haystack.includes(quote)) {
          this.log(`[decisions] chat ${turn.chat} turn ${turn.turnId}: ${recorder} quote not found in the operator's message; dropped`);
          continue;
        }
        const labels: DecisionModelLabels = {
          is_decision: true,
          type: item.type,
          codify: item.codify,
          ambiguous: item.ambiguous,
          steering_type: item.steering_type,
          same_as: item.same_as,
          approves_proposal: item.approves_proposal,
          recorder,
        };
        const votes: Array<{ cli_key: string; type: DecisionType; codify: boolean }> = [];
        for (const [cliKey, other] of turn.replies) {
          if (cliKey === recorder || other === null) continue;
          const vote = other.items.find((o) => norm(o.quote) === quote);
          if (vote !== undefined) votes.push({ cli_key: cliKey, type: vote.type, codify: vote.codify });
        }
        const approved = item.approves_proposal && item.decision_text !== undefined;
        const record = await ingestDecision(this.deps.service, {
          host: 'studio-chat',
          actor: turn.actor,
          words: quote,
          projectId,
          chatId: turn.chat,
          ...(turn.instance !== undefined ? { chatInstance: turn.instance } : {}),
          turnId: turn.turnId,
          labels,
          votes,
          proposal:
            approved && turn.prevTurnId !== undefined
              ? { turn_id: turn.prevTurnId, cli_key: recorder, excerpt: item.decision_text!.slice(0, 300) }
              : null,
          ...(approved ? { statement: item.decision_text } : {}),
        });
        if (record !== null) records.push(record);
      }
    }
    if (records.length === 0) {
      // No usable block, or no quote that matched: the words are recorded as typed, and the
      // deterministic derivation alone decides the route (§4.3.3 fails open, no regex fallback).
      const record = await ingestDecision(this.deps.service, {
        host: 'studio-chat',
        actor: turn.actor,
        words: turn.text,
        projectId,
        chatId: turn.chat,
        ...(turn.instance !== undefined ? { chatInstance: turn.instance } : {}),
        turnId: turn.turnId,
      });
      if (record !== null) records.push(record);
    }
    if (records.length === 0) return; // WICKED_DECISIONS=off, or nothing to record
    this.recorded += 1;
    const items: DecisionView[] = [];
    for (const r of records) {
      const view = this.deps.service.deps.ledger.view(r.id);
      if (view !== null) items.push(view);
    }
    const frame = {
      type: 'chatDecisions',
      chat: turn.chat,
      turn_id: turn.turnId,
      items,
      ...(projectId !== null ? { project_id: projectId } : {}),
    };
    if (!sameEpoch()) {
      this.log(`[decisions] chat ${turn.chat} turn ${turn.turnId}: recorded in the ledger after the chat closed — not written to the (possibly reused) chat`);
      return;
    }
    this.deps.broadcast(frame as unknown as CoreEvent);
    this.deps.transcripts.recordDecisions({ chat: turn.chat, turnId: turn.turnId, items });
  }
}
