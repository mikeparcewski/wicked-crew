/**
 * THE CONTEXT DOCUMENT AND STEERING FROM IT (program DES-POWER-MODE §8.3, §9; spike 3). Called the working document
 * before the engine kept a context block; the wire and code names (`/working-doc`, `WorkingDoc*`) are unchanged.
 *
 *  - Each run may have ONE context document: a wicked-interactive document (kind `phase-report`) in the run's
 *    project, bound by crew (`store.ts`). Versions are interactive's: write-once, parent-linked, each batch with
 *    its `author`. A section is rewritten with one deterministic `content-edit`: no model, never a governed run.
 *  - Attribution is crew's to decide. A person's edit (`author: 'operator'`) is accepted only from a HUMAN actor and
 *    is recorded as theirs, with the plugin that hosted it named as the surface. A plugin's own generated lines
 *    (`author: 'plugin'`) are recorded as `plugin:<id>@<version>` and may touch only the plugin's own section.
 *    Nothing a plugin writes is ever recorded as a person's, and a plugin's lines never steer.
 *  - THE CONTEXT BLOCK (context-doc-switch, core#1325). When the engine keeps one (`supportsRunContext` +
 *    `setRunContext`), the person's CURRENT Goal, Approach and Constraints (each section whose latest write is a
 *    person's, capped visibly) are set as the run's block after every version that touches them and once per live
 *    document at daemon start; the engine hands it to every seat the run spawns (workers, judges, rule judges, QE,
 *    councils). Never clipped silently: a cut section says so in its text and on the view (`context.cut`); a refused
 *    block's reason is on the view (`context.error`, which studio shows with the document) and the engine's block is
 *    cleared; an unanswered set is retried.
 *    Next still goes to the next step once, as a note.
 *  - STEERING NOTES. A person's version becomes ONE note for the run, sent through the operator's existing back-channel
 *    (`injectWorkerMessage`, the `POST /runs/:id/inject` path): queued by the engine, it rides the next step's
 *    prompt as an operator context block, and `workerMessageInjected` says which step picked it up.
 *    Without the engine's block (the bridge, operator ruling 2026-11-06), the person's CURRENT Goal, Approach and
 *    Constraints are ONE STANDING steer, re-sent before every later worker step until a later edit replaces it. Next
 *    goes to the next step once. Decisions and Open questions are recorded, not sent.
 *  - DOCUMENT TEXT HAS NO POWER OVER GATES. Its only engine writes are `injectWorkerMessage` and `setRunContext`
 *    (it also reads `supportsRunContext`): no gate answer, no plan edit, no intent amendment, no rigor change. A note says in its first
 *    line that it adds to the step's brief and changes no gate, check or review; the block's framing is the engine's
 *    and says the same. (Tested: `tests/working-doc.test.ts`.)
 */

import { randomUUID } from 'node:crypto';
import { stripRulesBrief } from '../decisions/rules-brief.js';

import type { CoreEvent } from '../core/types.js';
import {
  PLUGIN_SECTIONS, SECTION_LABELS, SECTION_MAX_CHARS, SECTION_STEER, anchorOf, changedSections, encodeSectionText, initialHtml, isSectionId,
  sectionsOf, writtenText, type SectionId,
} from './sections.js';
import { CONTEXT_SEEN_MAX, type ContextRecipient, type ContextRecord, type DocAuthor, type SteerRecord, type TrailEntry, type WorkingDocRecord, type WorkingDocStore } from './store.js';
import { lostFrom } from '../core/run-history.js';
import {
  LEGACY_GENERATED_DECISION, LINE_EVENTS, PHASE_REPORT_AUTHOR, docLines, foldLines, isGenerated, planApproach, planSettled, reconcileSection, type PersonNote,
} from './event-lines.js';

/** How crew reads and writes interactive documents (the bridge in production, a fake in tests). */
export interface DocBackend {
  /** Create the document with its first version; marks it `phase-report` (the sidecar) before it is used. */
  create(projectId: string, docId: string, runId: string, html: string): Promise<{ head: number }>;
  /** The head version and ITS HTML (one version, never a torn pair), or null when the document is gone. */
  read(projectId: string, docId: string): Promise<{ head: number; html: string } | null>;
  /** One version's HTML, or null when there is no such version (yet). */
  readVersion(projectId: string, docId: string, version: number): Promise<string | null>;
  /** One feedback batch of content edits on `expectHead`; resolves when ITS version landed (checked by content), or
   *  `headMoved` when the base was stale. Throws {@link UndeterminedWriteError} when the outcome is not known. */
  edit(projectId: string, docId: string, batch: { expectHead: number; items: Array<{ selector: string; value: string }>; author: string }):
    Promise<{ version: number; parent: number } | { headMoved: true; head: number }>;
}

/** The run's context block as crew hands it to the engine (core `run_context::RunContext`, whole-block replace). */
export interface RunContextBlock {
  /** The document version the block was read from. */
  version: number;
  /** Only a person's sections, in order; `[]` clears the block. */
  sections: Array<{ id: SectionId; text: string; author: { kind: 'human'; id: string }; version: number }>;
  set_by: { kind: 'human' | 'system'; id: string };
}

/** The engine calls steering makes (and one read of what the engine can do). Nothing here answers a gate. */
export interface SteerEngine {
  injectWorkerMessage(runId: string, message: string, target: string): Promise<string>;
  /** (core lane context-block-core) The engine keeps a per-run context block it hands every seat it spawns. Absent or
   *  false: crew's STANDING CONTEXT NOTE carries the person's Goal, Approach and Constraints to every later worker step
   *  instead (the bridge). True (with {@link setRunContext}): crew feeds the block and the note retires itself. */
  supportsRunContext?(): boolean;
  /** (core#1325) Replace the run's context block whole. Rejects `bad_request:` (refused whole, never clipped),
   *  `not_found:` or `conflict:` (the run has ended). An older or equal version is a no-op (`accepted: false`). */
  setRunContext?(runId: string, ctx: RunContextBlock): Promise<{ version: number; accepted: boolean }>;
}

/** The sections a person's context is made of (what every agent of the run hears). */
export const CONTEXT_SECTIONS: readonly SectionId[] = ['goal', 'approach', 'constraints'];
/** Most characters of one section, and of all of them, the context carries (DESIGN §8 caps; the engine refuses more). */
export const CONTEXT_SECTION_MAX = 1_500;
export const CONTEXT_MAX = 4_000;
/** How long crew waits for the engine to answer a set before it records the set as unanswered. */
export const CONTEXT_SET_TIMEOUT_MS = 10_000;

/** A person's text in the shape the engine takes it: line breaks as LF, and the invisible characters it refuses (a
 *  control character from a paste, a Unicode line separator) as LF or dropped. Nothing visible is changed. */
export function contextText(text: string): string {
  return text
    .replace(/\r\n?|[\u2028\u2029\v\f]/gu, '\n')
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/gu, '')
    .trim();
}

/** The person's sections under the caps: each at most {@link CONTEXT_SECTION_MAX}, all of them at most
 *  {@link CONTEXT_MAX} (short sections keep all of theirs, the long ones share the rest). A cut section ends saying where
 *  it was cut, and is named in `cut` so the document's thread says so too: never a silent clip. */
export function capBlock<T extends { id: SectionId; text: string }>(sections: readonly T[]): { sections: T[]; cut: SectionId[] } {
  const len = sections.map((s) => Math.min(s.text.length, CONTEXT_SECTION_MAX));
  let cap = CONTEXT_SECTION_MAX;
  while (cap > 1 && len.reduce((a, l) => a + Math.min(l, cap), 0) > CONTEXT_MAX) cap -= 1;
  const cut: SectionId[] = [];
  const out = sections.map((s) => {
    const text = capContext(s.text, cap);
    if (text !== s.text.trim()) cut.push(s.id);
    return { ...s, text };
  });
  return { sections: out, cut };
}

/** The seats the engine names in `runContextDelivered` (core `run_context`). */
export const CONTEXT_RECIPIENTS: ReadonlySet<string> = new Set(['unit', 'judge', 'triage', 'council', 'team_member', 'qe', 'team_review', 'send_back']);

const EMPTY_SIG = '[]';

/**
 * Whether a document owes the engine a context set, from crew's own record alone (no engine call, no document read):
 * a set owed or never answered, or a person's Goal, Approach or Constraints newer than the last block the engine took.
 * A document with none of the person's context and nothing owed needs nothing at start-up (F35).
 */
export function contextOwed(rec: WorkingDocRecord): boolean {
  const c = rec.context;
  if (c?.retry === true) return true;
  // A write of unknown outcome touching the person's context: settling it may set the block (xreview F35 r1).
  if (rec.pending != null && Object.keys(rec.pending.values).some((k) => CONTEXT_SECTIONS.includes(k as SectionId))) return true;
  if (c != null && c.attempted !== null && (c.sentVersion ?? -1) < c.attempted) return true;
  let newest = -1;
  for (const sid of CONTEXT_SECTIONS) {
    const last = [...rec.trail].reverse().find((t) => t.sections.includes(sid));
    if (last?.author.kind === 'human') newest = Math.max(newest, last.version);
  }
  return newest > (c?.sentVersion ?? -1);
}
/** What a block says (sections, their versions, authors and texts): an unchanged block is not sent again. */
function contextSig(b: RunContextBlock): string {
  return JSON.stringify(b.sections.map((x) => [x.id, x.version, x.author.id, x.text]));
}

/** An author id as the seats read it (`local` is the operator); an id the engine would refuse reads "a person". */
export function contextAuthorId(id: string): string {
  if (id === 'local') return 'the operator';
  return id.trim() === '' || id.length > 200 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(id) ? 'a person' : id;
}

/** A person's section cut to `max` characters at a word boundary, saying so. */
export function capContext(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const tail = ` … (cut at ${max.toLocaleString('en-US')} characters)`;
  const room = Math.max(1, max - tail.length);
  let end = room;
  // The last whitespace of any kind (a line break, a tab) at or before the cut; an unbroken run is cut where it is.
  let space = room;
  while (space > 0 && !/\s/u.test(t[space] ?? '')) space -= 1;
  if (space > room / 2) end = space;
  const last = t.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${t.slice(0, end).trimEnd()}${tail}`;
}

/** The person's current context as note lines: each section capped so that all of them fit {@link CONTEXT_MAX}. */
export function contextLines(context: ReadonlyArray<{ id: SectionId; text: string }>): string[] {
  const per = Math.min(CONTEXT_SECTION_MAX, Math.floor(CONTEXT_MAX / Math.max(1, context.length)));
  return context.map((c) => `- ${SECTION_LABELS[c.id]}: ${capContext(c.text, per)}`);
}

/** (bridge) The one note a person's version becomes when it touches their context: the context, standing, and any
 *  one-step section (Next) or cleared section with it. */
export function contextSteerNote(version: number, by: string, context: ReadonlyArray<{ id: SectionId; text: string }>, once: Array<{ id: SectionId; text: string }>, marker: string): string {
  const head = context.length > 0
    ? `Operator steering from the job's context document (version ${version}, by ${by}). The person's ${context.map((c) => SECTION_LABELS[c.id]).join(', ')} below are standing: follow them in this step and every later one until they are replaced. They replace any standing context or constraint from an earlier version.`
    : `Operator steering from the job's context document (version ${version}, by ${by}).`;
  const rest = once.map((t) => `- ${SECTION_LABELS[t.id]}${t.id === 'next' && context.length > 0 ? ' (this step)' : ''}: ${t.text.trim() === '' ? '(cleared)' : t.text.trim()}`);
  return [head, NO_GATE_LINE, ...contextLines(context), ...rest, marker].join('\n');
}

/** (bridge) The person's context alone, re-sent before every later step. */
export function contextStandingNote(version: number, by: string, context: ReadonlyArray<{ id: SectionId; text: string }>, marker: string): string {
  return [
    `Standing operator context from the job's context document (version ${version}, by ${by}): the person's current ${context.map((c) => SECTION_LABELS[c.id]).join(', ')}. Follow it in this step and every later one until it is replaced. If you also see standing context from a later version, that one applies instead.`,
    NO_GATE_LINE,
    ...contextLines(context),
    marker,
  ].join('\n');
}

export interface RunFacts {
  title: string;
  problem: string;
  projectId: string;
  /** `completed`, `cancelled`, `failed`: nothing can be steered any more. */
  terminal: boolean;
  /** A unit's step id (its `phase_ref`), for "picked up at Fix". */
  stepOf(ord: number): string | null;
  /** (workdoc-all-runs) A power run: its Approach is the orchestrator's, never the plan's. */
  power?: boolean;
  /** (workdoc-all-runs) The run's current plan, the engine's own unit list: each step's name and the seat it ran on. */
  steps?: ReadonlyArray<{ ord: number; name: string | null; seat: string | null }>;
}

/** How many live runs with no document a daemon start brings up to date (newest first, one at a time). The rest get
 *  theirs on their next event. Rig 2026-11-06: 98 parked runs, 26 of them from the last day. */
export const CATCH_UP_LIVE_MAX = 40;

export interface WorkingDocDeps {
  store: WorkingDocStore;
  backend: DocBackend;
  engine: SteerEngine;
  run(runId: string): Promise<RunFacts | null>;
  /** A change worth telling studio about (`workingDocChanged` on `/ws`). */
  changed?(runId: string, head: number | null): void;
  audit?(action: string, actor: { id: string; kind: string }, runId: string, detail: Record<string, unknown>): void;
  /** The run's recorded events (the engine's log), from which crew writes the document's event-derived lines
   *  (Decisions answered, Open questions, Next). `null` when the log cannot be read. Absent: no such lines. */
  events?(runId: string): Promise<readonly CoreEvent[] | null>;
  /** (workdoc-all-runs) A person's answers with their words, from crew's trail (`PersonNotesIndex`), oldest first: they
   *  become Decisions. Absent: no such lines. */
  notes?(runId: string): Promise<readonly PersonNote[]>;
  /** (workdoc-all-runs) How long the start-up catch-up waits between runs (default 250 ms: it never crowds the engine). */
  catchUpGapMs?: number;
  /** (workdoc-all-runs) The runs not finished (not completed, cancelled or failed), for the start-up catch-up. */
  liveRuns?(): Promise<ReadonlyArray<{ runId: string; createdAt: number }>>;
  /** How long after a line-relevant event the lines are brought up to date (one write per burst). */
  linesDelayMs?: number;
  /** How long to wait before trying the lines again while a person's write of unknown outcome settles. */
  linesRetryMs?: number;
  /** (context-doc-switch) How long a context set may take before it is recorded as unanswered and retried. */
  contextTimeoutMs?: number;
  /** (context-doc-switch) When an unanswered or failed context set is tried again (default 15 s, 1 min, 5 min). */
  contextRetryMs?: readonly number[];
  now?(): number;
  log?(m: string): void;
}

export interface WorkingDocView {
  runId: string;
  doc: { projectId: string; docId: string; head: number } | null;
  sections: Record<SectionId, string> | null;
  labels: Record<SectionId, string>;
  trail: TrailEntry[];
  steers: SteerRecord[];
  /** Crew writes the event-derived lines itself ({@link WorkingDocService.syncLines}): a host plugin writes none. */
  eventLines: boolean;
  /** (context-doc-switch) The engine's context block: the person's Goal, Approach and Constraints in every agent the run
   *  spawns. Absent when the engine keeps none and crew never fed one. */
  context?: WorkingDocContextView;
}

/** What the document's thread says about the engine's context block. */
export interface WorkingDocContextView {
  /** The linked engine keeps a context block (crew feeds it; no standing note). */
  engine: boolean;
  /** The version of the block the engine holds (a block withdrawn after a refusal holds no sections), or null. */
  version: number | null;
  /** The person's sections in it (empty: none of the person's, or cleared after a refusal). */
  sections: SectionId[];
  /** Sections crew cut to fit the caps (each ends saying where it was cut). */
  cut: SectionId[];
  at: number | null;
  /** The last version that did not reach the agents, and why (e.g. too long once framed). `cleared`: the earlier
   *  block was withdrawn so no replaced words stay in force. */
  error: { version: number; reason: string; at: number; cleared: boolean } | null;
  /** The seats the engine handed `version` to (builder, reviewer, gate judge, rule judge, QE, council …). */
  seenBy: ContextRecipient[];
}

export type ProposeResult =
  | { ok: true; version: number | null; unchanged: boolean; steer: SteerRecord | null; view: WorkingDocView }
  | { ok: false; code: 400 | 403 | 404 | 409; error: string; head?: number };

export interface ProposeInput {
  base: number;
  sections: Record<string, unknown>;
  /** Who wrote it, as the HOST decided: the operator typing, or the plugin's own generated text. */
  author: 'operator' | 'plugin';
  /** The plugin that hosted the edit (`operator`) or wrote it (`plugin`). */
  plugin?: { id: string; version: string } | undefined;
  /** (api-types 0.161.0, DES-VOICE) A person's edit said by voice and confirmed on screen: kept on its steer and
   *  audit line, so the thread says "You (by voice)". A person's (`author: 'operator'`) only. */
  input?: 'voice' | undefined;
}

const PLUGIN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const PLUGIN_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

/** A unit's step name: its `phase_ref`, unless that is the engine's execution id (`wf-<run>:unit-4:a1`, which a run's
 *  unit carries once it ran: xreview r2, rig run W12), else its description's head ("pa-scope — Fixes …" → "pa-scope"). */
export function workingDocStep(u: { phase_ref?: string | null; description?: unknown } | undefined): string | null {
  if (u === undefined) return null;
  const ref = u.phase_ref;
  if (typeof ref === 'string' && ref !== '' && !/^wf-|:unit-\d/u.test(ref)) return ref;
  const head = typeof u.description === 'string' ? (u.description.split(/\s+[—-]\s+/u)[0]?.trim() ?? '') : '';
  return head === '' ? null : head;
}

/** A doc name interactive accepts (lowercase, digits, hyphens; ≤ 64): one per run. */
export function workingDocName(runId: string): string {
  const slug = runId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '');
  return `working-${slug === '' ? 'run' : slug}`;
}

/** The marker a note ends with, by which `workerMessageInjected` is matched back to its steer. */
export function steerMarker(runId: string, steerId: string): string {
  return `[working-doc ${runId.slice(0, 8)}:${steerId}]`;
}

/** The one note a person's version becomes: the sections that steer once, and the standing constraint, together. */
export function steerNote(version: number, by: string, standing: boolean, texts: Array<{ id: SectionId; text: string }>, marker: string): string {
  const head = standing
    ? `Operator steering from the job's context document (version ${version}, by ${by}). Its Constraints and steering is standing: follow it in this step and every later one until it is replaced. It replaces any standing constraint from an earlier version.`
    : `Operator steering from the job's context document (version ${version}, by ${by}).`;
  const lines = texts.map((t) => `- ${SECTION_LABELS[t.id]}: ${t.text.trim() === '' ? '(cleared)' : t.text.trim()}`);
  return [head, NO_GATE_LINE, ...lines, marker].join('\n');
}

/** The standing constraint alone, re-sent before every later step. */
export function standingNote(version: number, by: string, text: string, marker: string): string {
  return [
    `Standing operator constraint from the job's context document (version ${version}, by ${by}). Follow it in this step and every later one until it is replaced. If you also see a standing constraint from a later version, that one applies instead.`,
    NO_GATE_LINE,
    `- ${SECTION_LABELS.constraints}: ${text.trim()}`,
    marker,
  ].join('\n');
}

/** Every note's second line. */
export const NO_GATE_LINE = 'It adds to your brief. It does not answer, skip or change any gate, check, review or QE step.';

const GOAL_MAX_CHARS = 1_500;
const LINKED_ISSUES_MARKER = '<!-- wicked-crew:linked-issues -->';

/** The run's problem as Goal text: the hidden linked-issues block dropped, cut at a word boundary with an ellipsis if too long. */
export function goalFrom(problem: string): string {
  const text = stripRulesBrief(problem).replace(/\r\n?/g, '\n');
  const at = text.indexOf(LINKED_ISSUES_MARKER);
  const body = (at === -1 ? text : text.slice(0, at)).trim();
  if (body.length <= GOAL_MAX_CHARS) return body;
  // Room for the ellipsis inside the cap; back up to the last whitespace (any Unicode space, the
  // same `\s` as the boundary test) unless the cut already fell on one.
  const room = GOAL_MAX_CHARS - 1;
  let end = room;
  if (!/\s/u.test(body[room] ?? '')) {
    const head = body.slice(0, room);
    let space = head.length - 1;
    while (space > 0 && !/\s/u.test(head[space] ?? '')) space -= 1;
    if (space > 0) end = space;
  }
  // Never between the two halves of a surrogate pair (an emoji, a long unbroken token).
  const last = body.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  const kept = body.slice(0, end).trimEnd();
  return `${kept}…`;
}

function blankSections(): Record<SectionId, string> {
  return { goal: '', approach: '', decisions: '', constraints: '', questions: '', next: '' };
}

/** A write whose outcome is not known (no version in time, or a version that is not this batch's). */
/** The orchestrator's notes for one write (from the engine's `powerWorkingNotes` frame). */
export interface AgentNotes {
  seat: string;
  turn: number;
  approach: string | null;
  decisions: Array<{ text: string; why: string | null }>;
}

/** A seat name as it may appear in an author id. */
const AGENT_SEAT = /^[a-z0-9][a-z0-9-]{0,31}$/;

export class UndeterminedWriteError extends Error {
  constructor(message: string) { super(message); this.name = 'UndeterminedWriteError'; }
}

export class WorkingDocService {
  private readonly now: () => number;
  /** The newest dispatch of each run (unit and attempt): the step a note injected now is picked up by. */
  private readonly lastDispatch = new Map<string, { ord: number; attempt: number }>();
  /** A standing constraint with a copy queued and not yet picked up. */
  private readonly queued = new Map<string, boolean>();
  /** One write per run at a time (a second waits its turn); steering renewals take the same turn. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** A standing steer is re-queued once per dispatch that picked it up (a live worker hears it once, not in a loop). */
  private readonly renewedFor = new Map<string, string | null>();
  /** One pending event-lines write per run (a burst of events becomes one write). */
  private readonly linesDue = new Map<string, ReturnType<typeof setTimeout>>();
  /** The run's line syncs, one after another. */
  private readonly linesChain = new Map<string, Promise<unknown>>();
  /** Whether the engine's event log can be read here: unknown until the first read (studio keeps writing if not). */
  private eventLog: boolean | null = null;
  /** Runs whose orchestrator wrote its own APPROACH line: its turn summaries then never replace it. */
  private readonly approachNoted = new Set<string>();
  /** Runs whose pending line sync may MAKE the document (a live event came for it, or the start-up catch-up chose it). */
  private readonly mayCreate = new Set<string>();
  /** Per run, the settled plan's event signature the Approach was last checked against (the run's view is read again
   *  only when it moves). */
  private readonly planChecked = new Map<string, string>();
  /** (context-doc-switch) Per run, how many retries of an unanswered context set are scheduled so far. */
  private readonly contextRetries = new Map<string, number>();
  /** The start-up context catch-up (once per daemon). */
  private contextCaughtUp: Promise<void> | null = null;

  constructor(private readonly d: WorkingDocDeps) {
    this.now = d.now ?? Date.now;
  }

  private exclusive<T>(runId: string, f: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(runId) ?? Promise.resolve();
    const next = prev.then(f, f);
    this.locks.set(runId, next.catch(() => undefined));
    return next;
  }

  async view(runId: string): Promise<WorkingDocView> {
    // An edit whose outcome was unknown is settled on every read, not only by the next edit.
    if (this.d.store.get(runId)?.pending != null) await this.exclusive(runId, () => this.reconcile(runId));
    const rec = this.d.store.get(runId);
    const ctx = rec !== undefined ? this.contextView(rec) : null;
    const base = {
      runId, labels: { ...SECTION_LABELS }, trail: rec?.trail ?? [], steers: rec?.steers ?? [], eventLines: await this.eventLines(runId),
      ...(ctx !== null ? { context: ctx } : {}),
    };
    if (rec === undefined) return { ...base, doc: null, sections: null };
    const head = await this.d.backend.read(rec.projectId, rec.docId);
    if (head === null) return { ...base, doc: null, sections: null };
    return { ...base, doc: { projectId: rec.projectId, docId: rec.docId, head: head.head }, sections: { ...blankSections(), ...sectionsOf(head.html) } };
  }

  /** Whether crew writes the event lines: it has an event log it can read (probed once when unknown). A daemon whose
   *  engine binding has no log says false, so the studio plugin keeps writing them (xreview on #1224). */
  private async eventLines(runId: string): Promise<boolean> {
    if (this.d.events === undefined) return false;
    if (this.eventLog === null) {
      try {
        this.eventLog = (await this.d.events(runId)) !== null;
      } catch {
        return false;
      }
    }
    return this.eventLog;
  }

  /**
   * After a daemon restart no further event may come for a run (a parked run waits on a person): bring every document
   * crew holds up to date, and make one for the {@link CATCH_UP_LIVE_MAX} newest live runs that have none (rig run W12
   * 9dd4f6d1: parked, never viewed, no document). One run at a time, so a start is never a storm. A finished run with no
   * document gets none here: hundreds of finished runs would each be a document nobody asked for. Resolves when done;
   * never rejects.
   */
  async catchUp(): Promise<void> {
    await this.contextCatchUp();
    if (this.d.events === undefined) return;
    const held = this.d.store.all().map((r) => r.runId);
    let fresh: string[] = [];
    if (this.d.liveRuns !== undefined) {
      try {
        const have = new Set(held);
        fresh = [...await this.d.liveRuns()]
          .filter((r) => !have.has(r.runId))
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, CATCH_UP_LIVE_MAX)
          .map((r) => r.runId);
      } catch (err) {
        this.d.log?.(`[working-doc] catch-up could not list live runs: ${String(err)}`);
      }
    }
    const gap = this.d.catchUpGapMs ?? 250;
    const pause = (): Promise<void> => (gap > 0 ? new Promise((r) => { const t = setTimeout(r, gap); (t as { unref?: () => void }).unref?.(); }) : Promise.resolve());
    for (const runId of held) {
      await this.syncLines(runId).catch((err: unknown) => this.d.log?.(`[working-doc] catch-up ${runId}: ${String(err)}`));
      await pause();
    }
    for (const runId of fresh) {
      await this.syncLines(runId, { create: true }).catch((err: unknown) => this.d.log?.(`[working-doc] catch-up ${runId}: ${String(err)}`));
      await pause();
    }
  }

  /** The run's working document, created on first ask (its Goal seeded from the run's intent, by crew). The view is
   *  read after the lock is released: `view()` settles a pending write under the same lock (review on #1218: reading it
   *  inside deadlocked the run's document). */
  async ensure(runId: string): Promise<WorkingDocView | null> {
    if (!(await this.ensureDoc(runId))) return null;
    // A document made after the run's last line-relevant event still gets its lines (xreview on #1224).
    this.linesSoon(runId);
    return this.view(runId);
  }

  /** Make the run's document if it has none; `false` when the run is unknown. */
  private ensureDoc(runId: string): Promise<boolean> {
    return this.exclusive(runId, async () => {
      if (this.d.store.get(runId) !== undefined) return true;
      const run = await this.d.run(runId);
      if (run === null) return false;
      const docId = workingDocName(runId);
      const html = initialHtml(run.title, { goal: goalFrom(run.problem) });
      const { head } = await this.d.backend.create(run.projectId, docId, runId, html);
      const rec: WorkingDocRecord = {
        runId, projectId: run.projectId, docId, createdAt: this.now(),
        trail: [{ version: head, parent: null, author: { kind: 'system', id: 'crew' }, surface: null, sections: ['goal'], at: this.now(), steerId: null }],
        steers: [],
      };
      this.d.store.put(rec);
      this.d.changed?.(runId, head);
      return true;
    });
  }

  /**
   * One version from the block. `actor` is the HTTP caller: only a person may write as the operator.
   */
  propose(runId: string, input: ProposeInput, actor: { id: string; kind: string }): Promise<ProposeResult> {
    return this.exclusive(runId, () => this.proposeNow(runId, input, actor));
  }

  private async proposeNow(runId: string, input: ProposeInput, actor: { id: string; kind: string }): Promise<ProposeResult> {
    const rec = this.d.store.get(runId);
    if (rec === undefined) return { ok: false, code: 404, error: 'this job has no context document yet' };
    if (!Number.isInteger(input.base)) return { ok: false, code: 400, error: 'base must be the version the edit was made on' };
    const plugin = input.plugin;
    if (plugin !== undefined && (!PLUGIN_ID.test(plugin.id) || !PLUGIN_VERSION.test(plugin.version))) {
      return { ok: false, code: 400, error: 'plugin must be {id, version}' };
    }
    if (input.input !== undefined && (input.input !== 'voice' || input.author !== 'operator')) {
      return { ok: false, code: 400, error: "input is 'voice', on a person's own edit (author 'operator') only" };
    }
    let author: DocAuthor;
    if (input.author === 'operator') {
      // A person's words are a person's only: a worker, system or plugin caller never writes as the operator.
      if (actor.kind !== 'human') return { ok: false, code: 403, error: 'only a person can edit the context document as the operator' };
      author = { kind: 'human', id: actor.id };
    } else if (input.author === 'plugin') {
      if (plugin === undefined) return { ok: false, code: 400, error: 'a plugin-written version names its plugin' };
      const pluginActor = `plugin:${plugin.id}@${plugin.version}`;
      // A plugin's lines come from the plugin itself (its own actor) or from the person's studio hosting it; a worker or
      // system caller never writes as any plugin.
      if (!(actor.kind === 'human' || (actor.kind === 'plugin' && actor.id === pluginActor))) {
        return { ok: false, code: 403, error: 'only the plugin itself, or the studio hosting it, writes a plugin’s lines' };
      }
      author = { kind: 'plugin', id: pluginActor };
    } else {
      return { ok: false, code: 400, error: "author is 'operator' or 'plugin'" };
    }
    const wanted: Partial<Record<SectionId, string>> = {};
    for (const [k, v] of Object.entries(input.sections ?? {})) {
      if (!isSectionId(k)) return { ok: false, code: 400, error: `unknown section ${JSON.stringify(k)}` };
      if (typeof v !== 'string' || v.length > SECTION_MAX_CHARS) return { ok: false, code: 400, error: `section ${k} is text of at most ${SECTION_MAX_CHARS} characters` };
      if (author.kind === 'plugin' && !PLUGIN_SECTIONS.has(k)) {
        return { ok: false, code: 403, error: `a plugin writes only its own section (${[...PLUGIN_SECTIONS].join(', ')}), not ${k}` };
      }
      wanted[k] = v.replace(/\r\n?/g, '\n');
    }
    await this.reconcile(runId);
    const head = await this.d.backend.read(rec.projectId, rec.docId);
    if (head === null) return { ok: false, code: 404, error: 'the context document is gone' };
    if (head.head !== input.base) return { ok: false, code: 409, error: 'the context document changed since', head: head.head };
    if (this.d.store.get(runId)?.pending != null) return { ok: false, code: 409, error: 'an earlier edit may still land; read the document again', head: head.head };
    const before = sectionsOf(head.html);
    const changed = changedSections(before, wanted);
    if (changed.length === 0) return { ok: true, version: null, unchanged: true, steer: null, view: await this.view(runId) };
    const surface = plugin !== undefined ? `plugin:${plugin.id}@${plugin.version}` : null;
    const values: Partial<Record<SectionId, string>> = {};
    for (const id of changed) values[id] = wanted[id] ?? '';
    const written = await this.submit(runId, rec, {
      expectHead: input.base,
      // interactive's item selector is the bare anchor id (its own `[data-wid=…]` lookup).
      items: changed.map((id) => ({ selector: anchorOf(id), value: encodeSectionText(values[id] ?? '') })),
      // interactive records the batch's author; crew's trail records the full attribution and the surface.
      author: author.kind === 'human' ? `${author.id}${surface !== null ? ` via ${surface}` : ''}` : author.id,
    }, { author, surface, values, actor, ...(input.input !== undefined ? { spoken: input.input } : {}) });
    if ('headMoved' in written) return { ok: false, code: 409, error: 'the context document changed since', head: written.head };
    // The version's sections, from what it was made on and what it changed (never a second, fallible read: xreview b1).
    const steer = await this.record(runId, written.version, written.parent, author, surface, changed, values, actor, input.input, { ...before, ...values });
    return { ok: true, version: written.version, unchanged: false, steer, view: await this.view(runId) };
  }

  /**
   * (power mode) The orchestrator's own working notes, from the engine's `powerWorkingNotes` frame, written as one
   * version by `agent:<seat>`. It never steers: only a person's version does. Approach is replaced, unless a person
   * wrote the current Approach: their edit stands, and the agent's restatement is recorded under Decisions instead.
   * Each decision is appended under Decisions with its reason. A person's edit racing this write wins: the agent
   * re-reads and writes again on top of it (twice at most). Resolves to the version written, or `null`.
   */
  async agentNotes(runId: string, notes: AgentNotes): Promise<number | null> {
    const seat = AGENT_SEAT.test(notes.seat) ? notes.seat : 'agent';
    const id = `agent:${seat}`;
    if (!(await this.ensureDoc(runId))) return null;
    return this.exclusive(runId, async () => {
      const rec = this.d.store.get(runId);
      if (rec === undefined) return null;
      await this.reconcile(runId);
      if (this.d.store.get(runId)?.pending != null) return null;
      const tag = `${seat}, turn ${notes.turn}`;
      const humanApproach = [...rec.trail].reverse().find((t) => t.sections.includes('approach'))?.author.kind === 'human';
      for (let attempt = 0; attempt < 3; attempt++) {
        const head = await this.d.backend.read(rec.projectId, rec.docId);
        if (head === null) return null;
        const before = { ...blankSections(), ...sectionsOf(head.html) };
        const wanted: Partial<Record<SectionId, string>> = {};
        const lines: string[] = [];
        const approach = notes.approach?.trim() ?? '';
        if (approach !== '') {
          if (humanApproach) lines.push(`- Approach now (${tag}): ${approach}. Your edit to Approach stands.`);
          else wanted.approach = approach.slice(0, SECTION_MAX_CHARS);
        }
        for (const d of notes.decisions) {
          const text = d.text.trim();
          if (text === '') continue;
          const why = d.why?.trim() ?? '';
          lines.push(`- ${text}${why !== '' ? `${/[.!?]$/u.test(text) ? '' : '.'} Why: ${why}` : ''} (${tag})`);
        }
        if (lines.length > 0) {
          // The newest lines are kept when the section is full: the oldest are dropped first.
          const all = [...(before.decisions ?? '').split('\n').filter((l) => l.trim() !== ''), ...lines];
          while (all.join('\n').length > SECTION_MAX_CHARS && all.length > 1) all.shift();
          wanted.decisions = all.join('\n').slice(0, SECTION_MAX_CHARS);
        }
        const changed = changedSections(before, wanted);
        if (changed.length === 0) return null;
        const values: Partial<Record<SectionId, string>> = {};
        for (const sid of changed) values[sid] = wanted[sid] ?? '';
        // Not known whether it landed: the same recovery as a person's write (review on #1218).
        const written = await this.submit(runId, rec, {
          expectHead: head.head,
          items: changed.map((sid) => ({ selector: anchorOf(sid), value: encodeSectionText(values[sid] ?? '') })),
          author: id,
        }, { author: { kind: 'agent', id }, surface: null, values, actor: { id, kind: 'agent' } });
        if ('headMoved' in written) continue;
        await this.record(runId, written.version, written.parent, { kind: 'agent', id }, null, changed, values, { id, kind: 'agent' }, undefined, { ...before, ...values });
        return written.version;
      }
      return null;
    });
  }

  /**
   * The document's EVENT-DERIVED lines (Decisions answered, Open questions, Next), brought up to date from the run's
   * own recorded events and written by crew as the Phase report plugin's actor ({@link PHASE_REPORT_AUTHOR}), whether
   * or not anyone has the run open (rig run ea73afc0: only a viewing tab wrote them). Like every plugin line they
   * never steer, and a person's own lines in those sections stay as they are, in place. With `create` (a live event
   * came for the run, or the start-up catch-up chose it) a run of any kind gets its document here if it has none
   * (workdoc-all-runs, rig run W12: only power runs did). A phased run's Approach is its settled plan
   * ({@link planApproach}), written as the plan's author seat. A person's edit racing a write wins: crew re-reads and
   * writes again on top of it (3 tries at most). Resolves to the last version written, or `null` (nothing to change,
   * no log, no document).
   */
  async syncLines(runId: string, opts: { create?: boolean } = {}): Promise<number | null> {
    // One sync per run at a time, each reading the log afresh (xreview on #1224: two overlapping reads could let an
    // older snapshot restore an answered question after a newer one wrote).
    const create = opts.create === true;
    const prev = this.linesChain.get(runId) ?? Promise.resolve();
    const next = prev.then(() => this.syncLinesNow(runId, create), () => this.syncLinesNow(runId, create));
    this.linesChain.set(runId, next.catch(() => null));
    return next;
  }

  private async syncLinesNow(runId: string, create: boolean): Promise<number | null> {
    if (this.d.events === undefined) return null;
    const events = await this.d.events(runId);
    if (events === null) {
      this.eventLog = false;
      return null;
    }
    this.eventLog = true;
    const model = foldLines(events);
    // A power run makes its document on any sync, as before; any other run when a live event or the catch-up asks.
    if (this.d.store.get(runId) === undefined && !create && !model.power) return null;
    if (!(await this.ensureDoc(runId))) return null;
    let notes: readonly PersonNote[] = [];
    if (this.d.notes !== undefined) {
      // The person's words are an addition: a trail that cannot be read leaves the engine-derived lines to be written
      // (xreview r1), and Decisions never takes a line back, so the ones already there stay.
      try {
        notes = await this.d.notes(runId);
      } catch (err) {
        this.d.log?.(`[working-doc] the person's answers for ${runId} could not be read: ${String(err)}`);
      }
    }
    const lines = docLines(model, notes);
    // crew#2044: a log that lost records may have lost a newer plan gate: no Approach is written as approved from it.
    const approach = lostFrom(events).length > 0 ? null : await this.planText(runId, model);
    return this.exclusive(runId, async () => {
      if (this.d.store.get(runId) === undefined) return null;
      await this.reconcile(runId);
      // Read after `reconcile`: it may just have recorded a person's write (xreview r1).
      const rec = this.d.store.get(runId);
      if (rec === undefined) return null;
      if (rec.pending != null) {
        // A person's write of unknown outcome is still settling: try again once it has (it settles within ~75 s).
        this.planChecked.delete(runId);
        this.linesSoon(runId, this.d.linesRetryMs ?? 15_000);
        return null;
      }
      let wrote: number | null = null;
      if (approach !== null) {
        // A person's Approach stands: a plan (even a revised one) never replaces it. Asked again on every try, against
        // the run's own trail as it is then.
        const personsApproach = (): boolean =>
          [...(this.d.store.get(runId)?.trail ?? [])].reverse().find((t) => t.sections.includes('approach'))?.author.kind === 'human';
        let r: number | 'same' | null;
        try {
          r = await this.writeAs(runId, rec, approach.author, () => (personsApproach() ? {} : { approach: approach.text.slice(0, SECTION_MAX_CHARS) }));
        } catch (err) {
          // Not known whether it landed: the lines wait for it to settle, then come (xreview r2: they were stranded).
          if (err instanceof UndeterminedWriteError) this.linesSoon(runId, this.d.linesRetryMs ?? 15_000);
          throw err;
        }
        // Only a settled outcome is remembered: a write that gave up is tried again on the next sync (xreview r1).
        if (r !== null) this.planChecked.set(runId, approach.key);
        if (typeof r === 'number') wrote = r;
      }
      let owned = new Set<string>();
      let decisionsAfter = '';
      // What crew's lines in Decisions are after the write (a person's edit of one makes it theirs: its text no longer
      // matches).
      const mineAfter = (): string[] => decisionsAfter.split('\n').map((l) => l.trim())
        .filter((l) => l !== '' && isGenerated('decisions', l) && (lines.decisions.includes(l) || owned.has(l)));
      const v = await this.writeAs(runId, rec, { kind: 'plugin', id: PHASE_REPORT_AUTHOR }, (before) => {
        // A record from before crew kept its own lines: the lines main treated as crew's (the legacy generated shape),
        // so nothing a person had is newly treated as crew's (xreview r7: renamed gate words, refined pauses).
        const kept = this.d.store.get(runId)?.ownedDecisions;
        owned = new Set(kept ?? before.decisions.split('\n').map((l) => l.trim()).filter((l) => LEGACY_GENERATED_DECISION.test(l)));
        const wanted: Partial<Record<SectionId, string>> = {};
        for (const sid of ['decisions', 'questions', 'next'] as const) {
          const text = reconcileSection(sid, before[sid], lines[sid], SECTION_MAX_CHARS, sid === 'decisions' ? owned : undefined);
          if (text !== null) wanted[sid] = text;
        }
        decisionsAfter = wanted.decisions ?? before.decisions;
        return wanted;
      }, mineAfter);
      if (v !== null) {
        const mineNow = mineAfter();
        if (mineNow.join('\n') !== (this.d.store.get(runId)?.ownedDecisions ?? []).join('\n')) {
          this.d.store.update(runId, (r) => { r.ownedDecisions = mineNow; });
        }
      }
      return typeof v === 'number' ? v : wrote;
    });
  }

  /**
   * (crew#1408) The person's CURRENT Goal, Approach and Constraints in the run's document: each section whose latest
   * write is a person's (crew's trail), with its text at the head, as the engine's block carries them. `[]` when the run
   * has no document, or none of it is a person's. What a finished run's learnings read: with the engine's block a
   * person's context no longer travels as queued notes. A write of unknown outcome is settled first; one still
   * unsettled throws (the context is not known yet), as does a document that cannot be read.
   */
  async personContextOf(runId: string): Promise<Array<{ id: SectionId; text: string }>> {
    if (this.d.store.get(runId) === undefined) return [];
    return this.exclusive(runId, async () => {
      await this.reconcile(runId);
      const rec = this.d.store.get(runId);
      if (rec === undefined) return [];
      // Only a write that may change the person's context (Goal, Approach, Constraints) holds the read back, as for
      // `contextOwed`; crew's own Decisions or Next lines settling never stall a run's learnings (coord C1).
      if (rec.pending != null && Object.keys(rec.pending.values).some((k) => CONTEXT_SECTIONS.includes(k as SectionId))) {
        throw new Error('a write of unknown outcome has not settled yet');
      }
      const head = await this.d.backend.read(rec.projectId, rec.docId);
      if (head === null) return [];
      return this.contextBlock(runId, head.head, sectionsOf(head.html), { kind: 'system', id: 'crew' }).block.sections.map((x) => ({ id: x.id, text: x.text }));
    });
  }

  /** (workdoc-all-runs) Something the run's document shows changed outside the engine's log (a person's answer
   *  recorded in crew's trail): bring it up to date shortly, making it if the run has none. */
  nudge(runId: string): void {
    this.linesSoon(runId, undefined, true);
  }

  /**
   * (workdoc-all-runs) A phased run's Approach: its plan once settled ({@link planSettled}), read from the run's own
   * unit list, by the seat that wrote the plan (the plan gate's reviewed step) when known, else by crew. `null` for a
   * power run (its orchestrator writes Approach), before the plan is settled, or when nothing moved since the last look.
   */
  private async planText(runId: string, model: ReturnType<typeof foldLines>): Promise<{ text: string; author: DocAuthor; key: string } | null> {
    if (model.power || this.approachNoted.has(runId)) return null;
    const settled = planSettled(model);
    if (settled === null) return null;
    const key = `${settled.approvedAt}|${settled.authorOrd}|${model.started.join(',')}|${model.gates.length}|${model.planned}`;
    if (this.planChecked.get(runId) === key) return null;
    const run = await this.d.run(runId);
    if (run === null || run.power === true || run.steps === undefined) return null;
    // The plan the unit list shows must be the one the events settled: a revision (and its new plan gate) landing
    // between the two reads would be written as approved (xreview r3). The event that changed it brings its own sync.
    const again = this.d.events !== undefined ? await this.d.events(runId) : null;
    // crew#2044 (xreview r2): records lost since the first read may be the revision's own plan gate.
    if (again === null || lostFrom(again).length > 0) return null;
    const now = foldLines(again);
    const settledNow = planSettled(now);
    if (settledNow === null || `${settledNow.approvedAt}|${settledNow.authorOrd}|${now.started.join(',')}|${now.gates.length}|${now.planned}` !== key) return null;
    const steps = [...run.steps].sort((a, b) => a.ord - b.ord);
    const text = planApproach(steps.map((x) => x.name), settled.approvedAt);
    if (text === null) return null;
    const seat = settled.authorOrd !== null ? steps.find((x) => x.ord === settled.authorOrd)?.seat ?? null : null;
    return { text, key, author: seat !== null && AGENT_SEAT.test(seat) ? { kind: 'agent', id: `agent:${seat}` } : { kind: 'system', id: 'crew' } };
  }

  /** Crew's own write of some sections, as `author` (never a person, so it never steers), on the newest head; a person's
   *  edit racing it wins and the sections are computed again on top of it (3 tries at most). Inside the run's turn.
   *  Resolves to the version written, `'same'` when nothing needed changing, or `null` (gave up, or the doc is gone). */
  private async writeAs(runId: string, rec: WorkingDocRecord, author: DocAuthor, compute: (before: Record<SectionId, string>) => Partial<Record<SectionId, string>>, ownedAfter?: () => string[]): Promise<number | 'same' | null> {
    const batchAuthor = author.kind === 'system' ? 'crew' : author.id;
    for (let attempt = 0; attempt < 3; attempt++) {
      const head = await this.d.backend.read(rec.projectId, rec.docId);
      if (head === null) return null;
      const before = { ...blankSections(), ...sectionsOf(head.html) };
      const wanted = compute(before);
      const changed = changedSections(before, wanted);
      if (changed.length === 0) return 'same';
      const values: Partial<Record<SectionId, string>> = {};
      for (const sid of changed) values[sid] = wanted[sid] ?? '';
      // Crew's own Decisions lines if this write landed travel with it, installed when it is confirmed (xreview r6).
      const owns = ownedAfter?.();
      const written = await this.submit(runId, rec, {
        expectHead: head.head,
        items: changed.map((sid) => ({ selector: anchorOf(sid), value: encodeSectionText(values[sid] ?? '') })),
        author: batchAuthor,
      }, { author, surface: null, values, actor: { id: batchAuthor, kind: author.kind }, ...(owns !== undefined ? { ownedDecisions: owns } : {}) });
      if ('headMoved' in written) continue;
      await this.record(runId, written.version, written.parent, author, null, changed, values, { id: batchAuthor, kind: author.kind }, undefined, { ...before, ...values });
      return written.version;
    }
    return null;
  }

  /** Bring the event-derived lines up to date shortly (a burst of events becomes one write). `create`: the sync may
   *  make the run's document (a live event came for it). */
  private linesSoon(runId: string, delayMs?: number, create = false): void {
    if (this.d.events === undefined) return;
    if (create) this.mayCreate.add(runId);
    if (this.linesDue.has(runId)) return;
    const t = setTimeout(() => {
      this.linesDue.delete(runId);
      const made = this.mayCreate.delete(runId);
      void this.syncLines(runId, { create: made }).catch((err: unknown) => this.d.log?.(`[working-doc] lines for ${runId}: ${String(err)}`));
    }, delayMs ?? this.d.linesDelayMs ?? 1_500);
    (t as { unref?: () => void }).unref?.();
    this.linesDue.set(runId, t);
  }

  /**
   * (crew#1409) One batch to interactive, JOURNALED first: the write's values and author are saved as the run's
   * `pending` record BEFORE interactive is asked, so a daemon that dies after interactive committed the version and
   * before crew saved its trail entry still attributes it after a restart (`reconcile`, on the next read, write or
   * context catch-up), never leaving a person's section out of the engine's block. A known outcome clears the journal:
   * `record` in the same save as the trail entry, a moved head or a refusal here. An unknown outcome keeps it and is
   * looked at again on its own shortly. Inside the run's turn.
   */
  private async submit(runId: string, rec: WorkingDocRecord, batch: { expectHead: number; items: Array<{ selector: string; value: string }>; author: string },
    j: { author: DocAuthor; surface: string | null; values: Partial<Record<SectionId, string>>; actor: { id: string; kind: string }; spoken?: 'voice'; ownedDecisions?: string[] }):
    Promise<{ version: number; parent: number } | { headMoved: true; head: number }> {
    // One save: the write and (crew's lines write only) the ownership it carries (xreview r7).
    this.d.store.update(runId, (r) => {
      r.pending = {
        expectHead: batch.expectHead, author: j.author, surface: j.surface, values: j.values, at: this.now(), actor: { id: j.actor.id, kind: j.actor.kind },
        ...(j.spoken !== undefined ? { input: j.spoken } : {}), ...(j.ownedDecisions !== undefined ? { ownedDecisions: j.ownedDecisions } : {}),
      };
    });
    const forget = (): void => { this.d.store.update(runId, (r) => { if (r.pending?.expectHead === batch.expectHead) r.pending = null; }); };
    let written: { version: number; parent: number } | { headMoved: true; head: number };
    try {
      written = await this.d.backend.edit(rec.projectId, rec.docId, batch);
    } catch (err) {
      if (err instanceof UndeterminedWriteError) this.settleLater(runId);
      else forget();
      throw err;
    }
    if ('headMoved' in written) forget();
    return written;
  }

  /** A write whose outcome is not known (its journal stays): looked at again on its own shortly, so a later read
   *  attributes it if it lands, never to the next caller, and its steer (a person's) is not left waiting for a reader. */
  private settleLater(runId: string): void {
    for (const ms of [30_000, 75_000]) {
      // Once settled, the event lines come too: a write that stalled may have kept them from being written (xreview r2).
      const t = setTimeout(() => { void this.exclusive(runId, () => this.reconcile(runId)).then(() => this.linesSoon(runId), () => undefined); }, ms);
      (t as { unref?: () => void }).unref?.();
    }
  }

  /** A version that landed: its trail entry, its steer (a person's only), its audit line and the change frame. */
  private async record(runId: string, version: number, parent: number, author: DocAuthor, surface: string | null, changed: SectionId[], values: Partial<Record<SectionId, string>>, actor: { id: string; kind: string }, spoken?: 'voice', after?: Partial<Record<SectionId, string>>): Promise<SteerRecord | null> {
    // The version's trail entry first (its steer, if any, is named on it below): the block and the steer read the trail.
    const entry: TrailEntry = { version, parent, author, surface, sections: changed, at: this.now(), steerId: null };
    // (crew#1409) The write's journal settles in the same save as its trail entry, with the ownership it carried.
    this.d.store.update(runId, (r) => {
      r.trail.push(entry);
      if (r.pending != null && r.pending.expectHead === parent) {
        if (r.pending.ownedDecisions !== undefined) r.ownedDecisions = r.pending.ownedDecisions;
        r.pending = null;
      }
    });
    // (context-doc-switch) A version that touched the person's context: the engine's block is set from THIS version's
    // own sections and the trail up to it, inside the run's turn (so no later version is sent ahead of it), and BEFORE
    // the version's Next note is queued, so the next step never takes Next under the context it replaced.
    const owed = this.d.store.get(runId)?.context?.retry === true;
    const block = this.blockMode() && (owed || changed.some((x) => CONTEXT_SECTIONS.includes(x))) && after !== undefined
      ? this.contextBlock(runId, version, after, author.kind === 'human' ? { kind: 'human', id: contextAuthorId(author.id) } : { kind: 'system', id: 'crew' })
      : null;
    if (block !== null) {
      // A new version gets its own retries.
      this.contextRetries.delete(runId);
      await this.sendContext(runId, block);
    }
    const steer = author.kind === 'human' ? await this.steer(runId, version, changed, values, author.id, spoken, after ?? values) : null;
    if (steer !== null) this.d.store.update(runId, (r) => { const t = r.trail.find((x) => x.version === version && x.steerId === null); if (t !== undefined) t.steerId = steer.id; });
    this.d.audit?.('run.steered.doc', actor, runId, {
      version, sections: changed, author: author.kind === 'human' ? 'operator' : author.id,
      ...(surface !== null ? { surface } : {}),
      ...(steer !== null ? { steer: steer.id, kind: steer.kind, steered: steer.sections, sent: steer.error === null } : {}),
      ...(spoken !== undefined && author.kind === 'human' ? { input: spoken } : {}),
      ...(block !== null ? { context: block.block.sections.map((x) => x.id) } : {}),
    });
    this.d.changed?.(runId, version);
    return steer;
  }

  /** An edit whose outcome was unknown: once the head moved past it, the version is checked against what it wrote and
   *  recorded as its author's if (and only if) it is that write. */
  private async reconcile(runId: string): Promise<void> {
    const rec = this.d.store.get(runId);
    const p = rec?.pending;
    if (rec === undefined || p == null) return;
    const v = p.expectHead + 1;
    const html = await this.d.backend.readVersion(rec.projectId, rec.docId, v);
    if (html === null) {
      const head = await this.d.backend.read(rec.projectId, rec.docId);
      // Still nothing after it: the batch is gone (interactive refused it). Only a wait of a minute settles that.
      if (head !== null && head.head === p.expectHead && this.now() - p.at > 60_000) this.d.store.update(runId, (r) => { r.pending = null; });
      return;
    }
    const got = sectionsOf(html);
    const ids = Object.keys(p.values) as SectionId[];
    const landed = ids.every((id) => got[id] === writtenText(p.values[id] ?? ''));
    if (landed) {
      // `record` settles the journal, and installs the ownership it carries (xreview r7), in the same save as the
      // version's trail entry: a crash between the two never leaves the version unattributed (coord C3).
      await this.record(runId, v, p.expectHead, p.author, p.surface, ids, p.values, p.actor, p.input, got);
    } else {
      this.d.store.update(runId, (r) => { r.pending = null; });
    }
  }

  /**
   * A person's version → ONE steering note for the run (§9). With the engine's context block (`blockMode`): Goal,
   * Approach and Constraints are in the block (set in `record`), every standing note is replaced, and only Next makes a
   * note, for the next step. Without it (the bridge): the person's CURRENT Goal, Approach and Constraints stand together,
   * replaced by the next edit of any of them, with Next for the next step and a cleared section said once. An engine
   * that reports the block but has no way to set it (none in production): Goal, Approach and Next once, Constraints
   * standing. The record is stored BEFORE the engine is asked, so a pickup reported at
   * once is never lost. `after` is the version's sections as written.
   */
  private async steer(runId: string, version: number, changed: SectionId[], values: Partial<Record<SectionId, string>>, by: string, spoken: 'voice' | undefined, after: Partial<Record<SectionId, string>>): Promise<SteerRecord | null> {
    const steered = changed.filter((id) => SECTION_STEER[id] !== 'record');
    if (steered.length === 0) return null;
    const who = by === 'local' ? 'the operator' : by;
    const id = randomUUID().slice(0, 8);
    const marker = steerMarker(runId, id);
    let standing: boolean;
    let note: string;
    let standingText: string | null = null;
    // Which earlier standing steer this one replaces: any edit of the sections that stand.
    let replaces: boolean;
    if (this.blockMode()) {
      // (context-doc-switch) The engine keeps the person's Goal, Approach and Constraints as the run's context block and
      // hands it to every seat it spawns (crew sets it in `record`): no note carries them, and every standing note is
      // replaced by an edit of them. Only Next still goes to the next step, once.
      const once = steered.filter((x) => !CONTEXT_SECTIONS.includes(x));
      replaces = steered.some((x) => CONTEXT_SECTIONS.includes(x));
      if (replaces) {
        this.d.store.update(runId, (r) => { for (const old of r.steers) if (old.kind === 'standing' && old.supersededBy == null) old.supersededBy = `v${version}`; });
      }
      if (once.length === 0) return null;
      standing = false;
      replaces = false;
      note = steerNote(version, who, false, once.map((x) => ({ id: x, text: values[x] ?? '' })), marker);
    } else if (this.d.engine.supportsRunContext?.() !== true) {
      // (bridge, operator ruling 2026-11-06) The person's CURRENT Goal, Approach and Constraints (each section whose
      // latest version is a person's, never crew's or an agent's) stand together, re-sent before every later worker step
      // until the engine keeps a context block of its own. Next is still for the next step only.
      replaces = steered.some((x) => CONTEXT_SECTIONS.includes(x));
      const context = replaces ? this.personContext(runId, changed, after) : [];
      standing = context.length > 0;
      const inContext = new Set(context.map((c) => c.id));
      note = contextSteerNote(version, who, context, steered.filter((x) => !inContext.has(x)).map((x) => ({ id: x, text: after[x] ?? values[x] ?? '' })), marker);
      if (standing) standingText = contextStandingNote(version, who, context, marker);
    } else {
      const constraints = values.constraints;
      standing = steered.includes('constraints') && constraints !== undefined && constraints.trim() !== '';
      // A bridge note from before the engine had its block is replaced by any edit of what it carried (xreview b1).
      replaces = steered.includes('constraints') || (steered.some((x) => CONTEXT_SECTIONS.includes(x))
        && (this.d.store.get(runId)?.steers ?? []).some((o) => o.kind === 'standing' && o.supersededBy == null && o.context === true));
      note = steerNote(version, who, standing, steered.map((x) => ({ id: x, text: values[x] ?? '' })), marker);
      if (standing) standingText = standingNote(version, who, constraints ?? '', marker);
    }
    const s: SteerRecord = {
      id, version, sections: this.blockMode() ? steered.filter((x) => !CONTEXT_SECTIONS.includes(x)) : steered, kind: standing ? 'standing' : 'next',
      ...(standing && this.d.engine.supportsRunContext?.() !== true ? { context: true } : {}),
      note,
      ...(standingText !== null ? { standingNote: standingText, supersededBy: null, renewals: 0 } : {}),
      at: this.now(), by, queuedAt: null, pickedUp: null, error: null,
      ...(spoken !== undefined ? { input: spoken } : {}),
    };
    const run = await this.d.run(runId);
    if (run === null || run.terminal) s.error = 'the job has ended, so there is no next step to steer';
    this.d.store.update(runId, (r) => {
      // An edit of what stands (a new text, or emptied) replaces the standing steer before it.
      if (replaces) for (const old of r.steers) if (old.kind === 'standing' && old.supersededBy == null) old.supersededBy = id;
      r.steers.push(s);
    });
    if (s.error !== null) return s;
    try {
      await this.d.engine.injectWorkerMessage(runId, s.note, 'all');
      this.d.store.update(runId, (r) => { const x = r.steers.find((y) => y.id === id); if (x !== undefined) x.queuedAt = this.now(); });
    } catch (err) {
      this.d.store.update(runId, (r) => { const x = r.steers.find((y) => y.id === id); if (x !== undefined) x.error = err instanceof Error ? err.message : String(err); });
    }
    return this.d.store.get(runId)?.steers.find((y) => y.id === id) ?? s;
  }

  /**
   * (bridge) The person's current context in a version (`after`, its sections as written): each of Goal, Approach and
   * Constraints whose latest write is a person's (this version's sections are). Crew's seeded Goal, a plan's Approach and
   * an agent's notes are never in it: only a person's words steer.
   */
  private personContext(runId: string, changed: SectionId[], after: Partial<Record<SectionId, string>>): Array<{ id: SectionId; text: string }> {
    const rec = this.d.store.get(runId);
    if (rec === undefined) return [];
    const out: Array<{ id: SectionId; text: string }> = [];
    for (const sid of CONTEXT_SECTIONS) {
      const persons = changed.includes(sid) || [...rec.trail].reverse().find((t) => t.sections.includes(sid))?.author.kind === 'human';
      const text = after[sid] ?? '';
      if (persons && text.trim() !== '') out.push({ id: sid, text });
    }
    return out;
  }

  // ── the engine's context block (context-doc-switch; core#1325) ────────────────────────────────────────────────────

  /** The linked engine keeps a context block crew can set: the person's context goes there, not in notes. */
  private blockMode(): boolean {
    return this.d.engine.supportsRunContext?.() === true && typeof this.d.engine.setRunContext === 'function';
  }

  /** The engine holds the run's block at `version` or later (crew heard it say so). */
  private blockCovers(runId: string, version: number): boolean {
    const inForce = this.d.store.get(runId)?.context?.inForce;
    return this.blockMode() && typeof inForce === 'number' && inForce >= version;
  }

  /**
   * The block of one version: each of Goal, Approach and Constraints whose newest write at or before `version` is a
   * person's (crew's trail), with that version's text. Crew's seeded Goal, a plan's Approach, an agent's or a plugin's
   * lines are never in it. Capped visibly ({@link capBlock}). `sections` are the version's own sections as written.
   */
  private contextBlock(runId: string, version: number, sections: Partial<Record<SectionId, string>>, setBy: RunContextBlock['set_by']): { block: RunContextBlock; cut: SectionId[] } {
    const trail = (this.d.store.get(runId)?.trail ?? []).filter((t) => t.version <= version);
    const mine: Array<RunContextBlock['sections'][number]> = [];
    for (const sid of CONTEXT_SECTIONS) {
      const last = [...trail].reverse().find((t) => t.sections.includes(sid));
      if (last === undefined || last.author.kind !== 'human') continue;
      const text = contextText(sections[sid] ?? '');
      if (text === '') continue;
      mine.push({ id: sid, text, author: { kind: 'human', id: contextAuthorId(last.author.id) }, version: last.version });
    }
    const capped = capBlock(mine);
    return { block: { version, sections: capped.sections, set_by: setBy }, cut: capped.cut };
  }

  /**
   * Set the run's block (inside the run's turn), unless it is the block crew last set and the engine took (the engine
   * keeps it durably). The engine keeps the higher version, so an older block sent late is a no-op.
   *
   *  - The attempt is recorded BEFORE the engine is asked: an answer lost (a timeout, a restart) never lets a later
   *    empty block be skipped as "nothing was ever set".
   *  - A refusal (`bad_request`, e.g. too long once framed) is recorded with the engine's reason, and the engine's block
   *    is CLEARED at that version, so no words the person has since replaced stay in force.
   *  - Any other failure (no answer in time, the engine down) and a clear that fails are retried from the document's
   *    head ({@link resyncContext}) a few times, then at the next start or edit; the view says so meanwhile.
   *  - An ended run (`conflict`) or one the engine does not know (`not_found`) is recorded, not retried.
   *
   * Never throws: the version is written whatever the engine says. The state is on the view (`context`), which studio
   * shows with the document.
   */
  private async sendContext(runId: string, b: { block: RunContextBlock; cut: SectionId[] }): Promise<void> {
    const set = this.d.engine.setRunContext;
    if (set === undefined) return;
    const v = b.block.version;
    const sig = contextSig(b.block);
    const prior = this.d.store.get(runId)?.context;
    // An attempt whose answer crew never recorded (a restart mid-call) is unresolved: the block is sent again whatever
    // its signature says (xreview r2).
    const unresolved = (prior?.attempted ?? null) !== null && (prior?.sentVersion ?? -1) < (prior?.attempted ?? -1);
    if (!unresolved && prior?.retry !== true && (prior?.sig ?? EMPTY_SIG) === sig && prior?.error == null) return;
    // Nothing of the person's, and nothing ever tried: there is no block to clear.
    if (b.block.sections.length === 0 && (prior?.attempted ?? null) === null) return;
    const timeoutMs = this.d.contextTimeoutMs ?? CONTEXT_SET_TIMEOUT_MS;
    const call = async (ctx: RunContextBlock): Promise<{ version: number; accepted: boolean }> => {
      // The set is owed until the engine's answer is recorded (xreview r3): a restart mid-call leaves it owed, so every
      // recovery path (the start-up sync, its re-arm, the next version) sends it again.
      this.updateContext(runId, (c) => { c.attempted = Math.max(c.attempted ?? 0, ctx.version); c.retry = true; });
      const answer = set.call(this.d.engine, runId, ctx);
      // An answer after the timeout is not awaited by anyone: its rejection must not go unhandled.
      answer.catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the engine did not answer in time')), timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      });
      try {
        return await Promise.race([answer, late]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    /** The engine holds exactly version `v`: a block's content at a version is fixed by the trail up to it, so it is
     *  this block (or, after a refusal, the clear). */
    const holds = (c: ContextRecord, ack: { version: number }, sections: RunContextBlock['sections'], cut: SectionId[], s: string): void => {
      c.inForce = Math.max(c.inForce ?? 0, ack.version);
      if (ack.version !== v) return; // a newer block is in force: its metadata came with it
      c.sig = s; c.sentVersion = v; c.sections = sections.map((x) => x.id); c.cut = cut; c.at = this.now();
    };
    let retry = false;
    try {
      const ack = await call(b.block);
      this.updateContext(runId, (c) => {
        holds(c, ack, b.block.sections, b.cut, sig);
        if (c.error !== null && c.error.version <= Math.max(v, ack.version)) c.error = null;
        c.retry = false;
      });
      this.contextRetries.delete(runId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let reason = msg.replace(/^bad_request:\s*(run context refused:\s*)?/u, '');
      let cleared = false;
      if (/^conflict:/u.test(msg)) { reason = 'the job has ended'; this.updateContext(runId, (c) => { c.retry = false; }); }
      else if (/^not_found:/u.test(msg)) { reason = 'the engine does not know this job'; this.updateContext(runId, (c) => { c.retry = false; }); }
      else if (/^bad_request:/u.test(msg)) {
        // Refused whole: withdraw the block in force, so the agents never keep the words the person has just replaced.
        const hadBlock = (prior?.sections.length ?? 0) > 0;
        try {
          const ack = await call({ version: v, sections: [], set_by: b.block.set_by });
          this.updateContext(runId, (c) => { holds(c, ack, [], [], EMPTY_SIG); c.retry = false; });
          cleared = hadBlock && ack.version === v;
          this.contextRetries.delete(runId);
        } catch (e2) {
          retry = true;
          reason = `${reason}; the earlier context could not be taken out yet, trying again`;
          this.d.log?.(`[working-doc] clearing the context block of ${runId} after a refusal failed: ${String(e2)}`);
        }
      } else {
        retry = true;
        reason = `${reason}; trying again`;
      }
      this.updateContext(runId, (c) => { c.error = { version: v, reason: reason.slice(0, 400), at: this.now(), cleared }; });
      this.d.log?.(`[working-doc] the context block v${v} of ${runId} was not set: ${msg}`);
    }
    if (retry) this.updateContext(runId, (c) => { c.retry = true; });
    this.d.changed?.(runId, null);
    if (retry) this.scheduleContextRetry(runId);
  }

  private updateContext(runId: string, f: (c: ContextRecord) => void): void {
    this.d.store.update(runId, (r) => {
      r.context ??= { inForce: null, attempted: null, sig: null, sentVersion: null, sections: [], cut: [], at: null, error: null, retry: false, seenVersion: null, seenBy: [] };
      f(r.context);
    });
  }

  /** Try the run's block again later (a set with no answer, a clear that failed, a retry that could not read the
   *  document): a few times, then the next start or the run's next version of any section (`record`). */
  private scheduleContextRetry(runId: string): void {
    const delays = this.d.contextRetryMs ?? [15_000, 60_000, 300_000];
    const n = this.contextRetries.get(runId) ?? 0;
    if (n >= delays.length) {
      // Out of tries for now: the view stops promising one (pi r2). The next version of any section, or the next start,
      // sends it again (`retry` stays set).
      this.updateContext(runId, (c) => { if (c.error !== null) c.error.reason = c.error.reason.replace(/trying again$/u, 'tried again at your next edit or the next start'); });
      this.d.changed?.(runId, null);
      return;
    }
    this.contextRetries.set(runId, n + 1);
    const t = setTimeout(() => {
      void this.resyncContext(runId).catch((err: unknown) => this.d.log?.(`[working-doc] context retry ${runId}: ${String(err)}`));
    }, delays[n]);
    (t as { unref?: () => void }).unref?.();
  }

  /**
   * Set the run's block from its document's head (one read: the version and its HTML), inside the run's turn, after an
   * unknown-outcome write has settled: at daemon start ({@link contextCatchUp}) and on a retry. A finished run is
   * skipped. Never rejects.
   */
  async resyncContext(runId: string, knownLive = false): Promise<void> {
    if (!this.blockMode()) return;
    try {
      // `run()` reads every run's view (the engine's whole-store fold): the start-up sync passes `knownLive` from its one
      // read instead of a fold per document (F35).
      if (!knownLive) {
        const run = await this.d.run(runId);
        if (run === null || run.terminal) return;
      }
      await this.exclusive(runId, async () => {
        await this.reconcile(runId);
        const now = this.d.store.get(runId);
        if (now === undefined) return;
        // A write of unknown outcome: its settling (`record`) sets the block, or the retry comes back for it.
        if (now.pending != null) { if (now.context?.retry === true || contextOwed(now)) this.scheduleContextRetry(runId); return; }
        const head = await this.d.backend.read(now.projectId, now.docId);
        if (head === null) return;
        await this.sendContext(runId, this.contextBlock(runId, head.head, sectionsOf(head.html), { kind: 'system', id: 'crew' }));
      });
    } catch (err) {
      this.d.log?.(`[working-doc] context sync ${runId}: ${String(err)}`);
      // The document or the run could not be read: a retry owed stays owed, and so does a person's context write still
      // of unknown outcome (xreview F35 r2).
      const rec = this.d.store.get(runId);
      if (rec !== undefined && (rec.context?.retry === true || (rec.pending != null && contextOwed(rec)))) this.scheduleContextRetry(runId);
    }
  }

  /** Once per document at daemon start (as soon as the daemon is up, ahead of the slower line catch-up): set every live
   *  run's block from its head, so a block the engine lacks (an upgrade, a lost answer) is in force before the run's
   *  next step. Serial, once per daemon; never rejects. */
  contextCatchUp(): Promise<void> {
    this.contextCaughtUp ??= (async () => {
      if (!this.blockMode()) return;
      // F35 (rig :7721 heap OOM): this used to visit EVERY held document (139 on the rig), each visit reading every run's
      // view (`run()`, an engine whole-store fold of ~30 MB parsed per caller) and the document through interactive, at
      // boot while studio's tabs reload. Now only the documents crew's own record says owe the engine a set are visited,
      // and which runs are live is read ONCE.
      const todo = this.d.store.all().filter((r) => contextOwed(r)).map((r) => r.runId);
      if (todo.length === 0) return;
      let live: Set<string> | null = null;
      if (this.d.liveRuns !== undefined) {
        try {
          live = new Set((await this.d.liveRuns()).map((r) => r.runId));
        } catch (err) {
          this.d.log?.(`[working-doc] context catch-up could not list live runs: ${String(err)}`);
        }
      }
      const gap = this.d.catchUpGapMs ?? 250;
      for (const runId of todo) {
        // Not in the live list (archived, or the list could not be read): its own check, bounded by the owed set.
        await this.resyncContext(runId, live?.has(runId) === true);
        if (gap > 0) await new Promise((r) => { const t = setTimeout(r, gap); (t as { unref?: () => void }).unref?.(); });
      }
    })();
    return this.contextCaughtUp;
  }

  /** What the document's view says about the block, or null when there is nothing to say (no block engine, never fed). */
  private contextView(rec: WorkingDocRecord): WorkingDocContextView | null {
    const engine = this.blockMode();
    const c = rec.context;
    if (!engine && c === undefined) return null;
    return {
      engine,
      version: c?.inForce ?? null,
      sections: [...(c?.sections ?? [])],
      cut: [...(c?.cut ?? [])],
      at: c?.at ?? null,
      error: c?.error ?? null,
      seenBy: c !== undefined && c.seenVersion !== null && c.seenVersion === c.inForce ? [...c.seenBy] : [],
    };
  }

  /**
   * `runContextDelivered`: one seat the engine built a prompt for with the block (no text in the frame). It only names
   * who saw a version crew itself set: a version crew never tried, a malformed value or an unknown recipient is dropped,
   * and it never moves the version in force (only the engine's answers to crew's own sets do).
   */
  private delivered(runId: string, ev: Record<string, unknown>): void {
    const version = ev['version'];
    const recipient = ev['recipient'];
    const cli = ev['recipientCli'];
    const ord = ev['ord'];
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return;
    if (typeof recipient !== 'string' || !CONTEXT_RECIPIENTS.has(recipient)) return;
    const attempted = this.d.store.get(runId)?.context?.attempted ?? null;
    if (attempted === null || version > attempted) return;
    const seat = typeof cli === 'string' && /^[a-z0-9][a-z0-9._-]{0,39}$/u.test(cli) ? cli : '';
    const at = typeof ord === 'number' && Number.isSafeInteger(ord) && ord >= 0 ? ord : 0;
    let changed = false;
    // One synchronous update (no await inside): atomic against the run's other context writes.
    this.updateContext(runId, (c) => {
      if (c.seenVersion !== null && version < c.seenVersion) return;
      if (c.seenVersion !== version) { c.seenVersion = version; c.seenBy = []; changed = true; }
      if (c.seenBy.some((x) => x.recipient === recipient && x.cli === seat) || c.seenBy.length >= CONTEXT_SEEN_MAX) return;
      c.seenBy.push({ recipient, cli: seat, ord: at });
      changed = true;
    });
    if (changed) this.d.changed?.(runId, null);
  }

  /**
   * The daemon's CoreEvent tap.
   *
   *  - `unitDispatched` / `unitExecuting` (every run, also before its document exists): the dispatch a note injected now
   *    is picked up by, as `ord` + `attempt` (a retry of the same unit is another dispatch).
   *  - `workerMessageInjected`: the step whose prompt carried a note (recorded at once, its name read after).
   *  - A STANDING constraint is kept one copy ahead: when a dispatch picks a copy up, the next copy is queued at once
   *    (once per dispatch), so the next dispatch finds it waiting — never raced against `unitDone`. A live worker that
   *    takes the copy in the same dispatch leaves none waiting; then the step's `unitDone` queues it. Every copy says it
   *    replaces any earlier standing constraint, so a copy already queued when a person replaces it is overruled by the
   *    newer one (the engine has no way to withdraw a queued note).
   */
  onEvent(e: CoreEvent): void {
    const ev = e as unknown as Record<string, unknown>;
    const runId = typeof ev['session'] === 'string' ? ev['session'] : null;
    if (runId === null) return;
    // Any run, power or not, viewed or not: a live line event makes the run's document if it has none (rig run W12).
    if (LINE_EVENTS.has(ev['type'] as string)) this.linesSoon(runId, undefined, true);
    if ((ev['type'] as string) === 'powerTurnCompleted') {
      // (rig run 1d372696) The orchestrator wrote no APPROACH line, so the document stayed empty. Its own turn
      // summary is the Approach, as the agent, unless it stated one itself or a person wrote it (agentNotes).
      const summary = typeof ev['summary'] === 'string' ? ev['summary'].trim() : '';
      if (summary !== '' && !this.approachNoted.has(runId)) {
        void this.agentNotes(runId, {
          seat: typeof ev['cli'] === 'string' ? ev['cli'] : 'agent',
          turn: typeof ev['turn'] === 'number' ? ev['turn'] : 0,
          approach: summary,
          decisions: [],
        }).catch(() => undefined);
      }
      return;
    }
    if ((ev['type'] as string) === 'powerWorkingNotes') {
      if (typeof ev['approach'] === 'string' && ev['approach'].trim() !== '') this.approachNoted.add(runId);
      const decisions = Array.isArray(ev['decisions'])
        ? (ev['decisions'] as Array<Record<string, unknown>>)
            .filter((d) => typeof d['text'] === 'string')
            .map((d) => ({ text: d['text'] as string, why: typeof d['why'] === 'string' ? d['why'] : null }))
        : [];
      void this.agentNotes(runId, {
        seat: typeof ev['seat'] === 'string' ? ev['seat'] : 'agent',
        turn: typeof ev['turn'] === 'number' ? ev['turn'] : 0,
        approach: typeof ev['approach'] === 'string' ? ev['approach'] : null,
        decisions,
      }).catch(() => undefined);
      return;
    }
    if ((e.type === 'unitDispatched' || e.type === 'unitExecuting') && typeof ev['ord'] === 'number') {
      const attempt = typeof ev['attempt'] === 'number' ? ev['attempt'] : (this.lastDispatch.get(runId)?.ord === ev['ord'] ? this.lastDispatch.get(runId)?.attempt ?? 0 : 0);
      this.lastDispatch.set(runId, { ord: ev['ord'], attempt });
      return;
    }
    const rec = this.d.store.get(runId);
    if (rec === undefined) return;
    if ((ev['type'] as string) === 'runContextDelivered') { this.delivered(runId, ev); return; }
    if (e.type === 'unitDone' || e.type === 'unitDenied') {
      for (const s of rec.steers) {
        if (s.kind === 'standing' && s.supersededBy == null && s.error === null && s.pickedUp !== null && this.queued.get(s.id) !== true) this.renew(runId, s.id, null);
      }
      return;
    }
    if (e.type !== 'workerMessageInjected' || typeof ev['message'] !== 'string') return;
    const message = ev['message'];
    const steer = rec.steers.find((s) => message.includes(steerMarker(runId, s.id)));
    if (steer === undefined) return;
    const at = this.lastDispatch.get(runId) ?? null;
    const ord = at?.ord ?? null;
    this.queued.set(steer.id, false);
    if (steer.pickedUp === null) {
      this.d.store.update(runId, (r) => { const s = r.steers.find((x) => x.id === steer.id); if (s !== undefined && s.pickedUp === null) s.pickedUp = { ord, step: null, at: this.now() }; });
      this.d.changed?.(runId, null);
      // The step's name, once the run's view is read.
      void this.d.run(runId).then((run) => {
        this.d.store.update(runId, (r) => { const s = r.steers.find((x) => x.id === steer.id); if (s?.pickedUp != null && s.pickedUp.step === null && ord !== null) s.pickedUp.step = run?.stepOf(ord) ?? null; });
        this.d.changed?.(runId, null);
      }).catch((err: unknown) => this.d.log?.(`[working-doc] pickup of ${steer.id} on ${runId}: ${String(err)}`));
    }
    if (steer.kind !== 'standing' || steer.standingNote == null) return;
    const dispatch = at === null ? null : `${at.ord}:${at.attempt}`;
    if (this.renewedFor.has(steer.id) && this.renewedFor.get(steer.id) === dispatch) return;
    this.renewedFor.set(steer.id, dispatch);
    this.renew(runId, steer.id, dispatch);
  }

  /** Queue one copy of a standing constraint, inside the run's turn, if it is still the one in force. */
  private renew(runId: string, steerId: string, dispatch: string | null): void {
    this.queued.set(steerId, true);
    void this.exclusive(runId, async () => {
      const current = this.d.store.get(runId)?.steers.find((x) => x.id === steerId);
      if (current === undefined || current.supersededBy != null || current.error !== null || current.standingNote == null) { this.queued.set(steerId, false); return; }
      // A bridge note is not re-sent once the engine keeps a context block of its own (xreview b1): crew feeds that.
      if (current.context === true && this.d.engine.supportsRunContext?.() === true && !this.blockMode()) { this.queued.set(steerId, false); return; }
      // (context-doc-switch) No standing note is re-sent once the engine holds the run's block at this note's version or
      // later: the block carries the person's context to every seat. Until then (a daemon just started, the catch-up not
      // yet run) the note keeps the person's words in front of the next step.
      if (this.blockCovers(runId, current.version)) { this.queued.set(steerId, false); return; }
      const run = await this.d.run(runId);
      if (run === null || run.terminal || this.d.store.get(runId)?.steers.find((x) => x.id === steerId)?.supersededBy != null) { this.queued.set(steerId, false); return; }
      await this.d.engine.injectWorkerMessage(runId, current.standingNote, 'all');
      this.d.store.update(runId, (r) => { const x = r.steers.find((y) => y.id === steerId); if (x !== undefined) x.renewals = (x.renewals ?? 0) + 1; });
      this.d.changed?.(runId, null);
      void dispatch;
    }).catch((err: unknown) => { this.queued.set(steerId, false); this.d.log?.(`[working-doc] standing steer ${steerId} on ${runId}: ${String(err)}`); });
  }
}
