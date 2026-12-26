/**
 * The system chat's HISTORY (DES-SYSTEM-CHAT "Crew" §1, api-types 0.137.0).
 *
 * A chat's live transcript (`chat-transcripts.ts`) lives as long as the chat. The history keeps it
 * after: every chat opened on this daemon gets an entry (`<state home>/chats/history/<id>.json`:
 * who opened it, where, which CLI, when, open or closed), and when the chat ends — Close, the
 * engine's idle or pool-cap close, a daemon restart — its transcript is COPIED beside the entry
 * (`<id>.jsonl`). Only `DELETE /chats/:id` removes an entry, with its transcript and attachments.
 *
 * Title, message count and last activity are DERIVED from the transcript when read (the live file
 * for an open chat, the kept copy for a closed one), never stored twice.
 *
 * A chat id is minted by the client and may be reused. Opening an id whose history is closed moves
 * the old entry to `<id>--<closedAt ms>` first, so a reuse never overwrites a past conversation.
 */

import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type { ChatHistoryEntry, ChatStartedOn, ChatTranscriptRecord } from '../core/types.js';
import { crewStateHome } from '../projects/state-home.js';
import type { ChatAttachmentStore } from './chat-attachments.js';
import { CHAT_ID } from './chat-scope.js';
import { tornTailPrefix } from './chat-transcripts.js';

export const CHAT_HISTORY_DEFAULT_LIMIT = 20;
export const CHAT_HISTORY_MAX_LIMIT = 100;
const TITLE_MAX = 80;

export function defaultChatHistoryDir(): string {
  return join(crewStateHome(), 'chats', 'history');
}

/** What is stored per entry; the rest is derived from the transcript. */
interface StoredEntry {
  id: string;
  startedOn: ChatStartedOn | null;
  cli: string | null;
  createdAt: number;
  status: 'open' | 'closed';
  closedAt?: number;
  /** The opener's actor id (filters the list under `auth: required`). */
  actorId: string | null;
  /** A2: this opening's own nonce (an id reused later, even in the same millisecond, is a different instance). Absent
   *  on entries written before it existed: `createdAt` stands in. */
  instance?: string;
  /** A2: the project the chat was filed in, so an ended chat's proposal frames still say it. */
  projectId?: string | null;
  /** What the chat was opened with, so a closed one can be RESUMED the same way (never a seat or scope the person did not have). */
  opening?: ChatOpening;
  /** Why it closed; absent on an entry closed before this was recorded. */
  closeReason?: ChatCloseReason;
}

/**
 * What a chat was opened with: ids and names only (no token, credential, path or free text), each list bounded. Enough to open the
 * same chat again under the same id: the scope kind, its project and repositories, and the lead seat (`primary`).
 */
/** Why a chat is closed: the boot fold of a daemon restart, the person's own Close, or the engine (idle or pool-cap close). */
export type ChatCloseReason = 'restart_orphan' | 'closed_by_person' | 'engine_closed';

export interface ChatOpening {
  scopeKind?: string;
  projectId?: string;
  repoRefs?: string[];
  primary?: string;
  clis?: string[];
  /** This chat was resumed from an entry that recorded no scope: its project scope was proven only while the project held no repositories, so EVERY resume proves it again. */
  legacy?: true;
}
const OPENING_IDS_MAX = 32;
const OPENING_ID_LEN = 128;
/** The opening as stored: only the known fields, strings cut to {@link OPENING_ID_LEN}, lists to {@link OPENING_IDS_MAX}. */
export function boundedOpening(o: ChatOpening): ChatOpening {
  const id = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v.slice(0, OPENING_ID_LEN) : undefined);
  const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(id).filter((x): x is string => x !== undefined).slice(0, OPENING_IDS_MAX) : undefined);
  const out: ChatOpening = {};
  const sk = id(o.scopeKind);
  const pj = id(o.projectId);
  const pr = id(o.primary);
  const refs = list(o.repoRefs);
  const clis = list(o.clis);
  if (sk !== undefined) out.scopeKind = sk;
  if (pj !== undefined) out.projectId = pj;
  if (pr !== undefined) out.primary = pr;
  if (refs !== undefined && refs.length > 0) out.repoRefs = refs;
  if (clis !== undefined && clis.length > 0) out.clis = clis;
  if (o.legacy === true) out.legacy = true;
  return out;
}

/** The transcript reader the history derives from (the live store). */
export interface TranscriptReader {
  /** `<dir>/<id>.jsonl` of the LIVE transcript, or null for a refused id. */
  pathOf(chatId: string): string | null;
}

/** Workflow-only chats have a person-made root proposal in place of an ordinary first turn. */
export function titleOf(records: readonly ChatTranscriptRecord[]): string {
  const first = records.find((r) => r.kind === 'user');
  let words = first?.text ?? '';
  if (first === undefined) {
    // Only the recorded command and the person's own words can name a workflow.
    // Generated briefs, later revisions and helper proposals are not user messages.
    const root = records.find((r) => r.kind === 'proposal' && r.proposal?.request?.id && !r.proposal.revises);
    if (root?.kind === 'proposal') {
      const { command, words: intent } = root.proposal;
      words = [command, intent].filter((value) => typeof value === 'string').join(' ');
    }
  }
  const t = words.replace(/\s+/g, ' ').trim();
  if (t === '') return 'New chat';
  return t.length <= TITLE_MAX ? t : `${t.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

function readRecords(path: string): ChatTranscriptRecord[] {
  if (!existsSync(path)) return [];
  const out: ChatTranscriptRecord[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      out.push(JSON.parse(line) as ChatTranscriptRecord);
    } catch {
      // a torn last line (a crash mid-append) costs that line only
    }
  }
  return out;
}

/** An opaque page cursor: the last item's `updatedAt` ms and id. */
function encodeCursor(updatedAt: number, id: string): string {
  return Buffer.from(JSON.stringify([updatedAt, id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { updatedAt: number; id: string } | null {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'string') return { updatedAt: v[0], id: v[1] };
  } catch {
    /* fall through */
  }
  return null;
}

export interface SeedRequest {
  instance: string;
  digest: string;
  actorId: string;
  at: number;
}

/** A seeded open's identity survives closing or deleting its chat. */
export class SeedRequestStore {
  constructor(private readonly dir = join(crewStateHome(), 'chats', 'seed-requests')) {}

  get(chatId: string): SeedRequest | null {
    try {
      const record = JSON.parse(readFileSync(join(this.dir, `${chatId}.json`), 'utf8')) as SeedRequest;
      if (typeof record.instance !== 'string' || typeof record.digest !== 'string' || typeof record.actorId !== 'string' || typeof record.at !== 'number') {
        throw new Error(`invalid seed request record for ${chatId}`);
      }
      return record;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  set(chatId: string, record: SeedRequest): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, `${chatId}.json`), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  }
}

export class ChatHistoryStore {
  readonly dir: string;
  private readonly now: () => number;

  constructor(
    private readonly transcripts: TranscriptReader,
    private readonly attachments: ChatAttachmentStore | null,
    opts: { dir?: string; now?: () => number } = {},
  ) {
    this.dir = opts.dir ?? defaultChatHistoryDir();
    this.now = opts.now ?? Date.now;
  }

  private valid(id: string): boolean {
    return CHAT_ID.test(id) && id !== '.' && id !== '..';
  }

  private metaPath(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  private keptPath(id: string): string {
    return join(this.dir, `${id}.jsonl`);
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(this.dir, 0o700);
  }

  private read(id: string): StoredEntry | null {
    if (!this.valid(id)) return null;
    try {
      return JSON.parse(readFileSync(this.metaPath(id), 'utf8')) as StoredEntry;
    } catch {
      return null;
    }
  }

  private write(e: StoredEntry): void {
    this.ensureDir();
    const tmp = `${this.metaPath(e.id)}.tmp`;
    writeFileSync(tmp, JSON.stringify(e), { mode: 0o600 });
    renameSync(tmp, this.metaPath(e.id));
  }

  /** A chat was opened: a fresh entry. A CLOSED entry under the same id is kept under a new id. */
  opened(id: string, opts: { startedOn?: ChatStartedOn | undefined; cli: string | null; actorId: string | null; projectId?: string | null; opening?: ChatOpening; resume?: boolean }): void {
    if (!this.valid(id)) return;
    let prev = this.read(id);
    // A RESUME reopens the SAME conversation: the entry (its id, instance, opener and start time) stays, the kept transcript is put
    // back as the live one, and nothing is archived under `<id>--<closedAt>`. Only a closed entry resumes.
    if (opts.resume === true) {
      if (prev === null || prev.status !== 'closed') throw new Error(`chat ${id} is not a closed chat: nothing to resume`);
      const kept = this.keptPath(id);
      const live = this.transcripts.pathOf(id);
      if (live !== null && existsSync(kept) && !existsSync(live)) {
        mkdirSync(join(live, '..'), { recursive: true, mode: 0o700 });
        copyFileSync(kept, live);
        if (process.platform !== 'win32') chmodSync(live, 0o600);
      }
      const rest: StoredEntry = { ...prev };
      delete rest.closedAt;
      delete rest.closeReason;
      this.write({ ...rest, status: 'open', cli: opts.cli ?? prev.cli, ...(opts.opening !== undefined ? { opening: boundedOpening(opts.opening) } : {}) });
      return;
    }
    // An entry still `open` here is stale: this daemon only opens an id it does not hold, so that
    // chat ended without the close fold seeing it. Close it (keeping its transcript) first.
    if (prev !== null && prev.status === 'open') {
      this.closed(id);
      prev = this.read(id);
    }
    if (prev !== null) {
      const keptId = this.freeArchiveId(id, prev.closedAt ?? this.now());
      this.attachments?.rename(id, keptId);
      if (existsSync(this.keptPath(id))) renameSync(this.keptPath(id), this.keptPath(keptId));
      this.write({ ...prev, id: keptId });
      rmSync(this.metaPath(id), { force: true });
    }
    this.write({
      id,
      startedOn: opts.startedOn ?? null,
      cli: opts.cli,
      createdAt: this.now(),
      status: 'open',
      actorId: opts.actorId,
      instance: randomUUID(),
      ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(opts.opening !== undefined ? { opening: boundedOpening(opts.opening) } : {}),
    });
  }

  /** An archive id for a reused chat id that names NOTHING yet — no entry, no kept transcript, no
   *  attachments (a client may have chosen `x--T` itself; it is never overwritten). */
  private freeArchiveId(id: string, closedAt: number): string {
    const base = `${id}--${closedAt}`;
    for (let n = 0; ; n += 1) {
      const candidate = n === 0 ? base : `${base}-${n}`;
      if (!existsSync(this.metaPath(candidate)) && !existsSync(this.keptPath(candidate)) && !(this.attachments?.exists(candidate) ?? false)) {
        return candidate;
      }
    }
  }

  /** The chat's answering CLI became known (the path's primary agent). */
  setCli(id: string, cli: string): void {
    const e = this.read(id);
    if (e !== null && e.cli !== cli) this.write({ ...e, cli });
  }

  /** The chat ended (any reason): keep its transcript. Idempotent; no entry ⇒ nothing (a chat this
   *  daemon never opened). */
  /** In-memory: a close the PERSON asked for is about to run its fold, which would otherwise read as the engine's. */
  private readonly intended = new Map<string, ChatCloseReason>();
  intendClose(id: string, reason: ChatCloseReason): void {
    this.intended.set(id, reason);
  }

  closed(id: string, given?: ChatCloseReason): void {
    const reason = this.intended.get(id) ?? given;
    this.intended.delete(id);
    const e = this.read(id);
    if (e === null || e.status === 'closed') return;
    const live = this.transcripts.pathOf(id);
    if (live !== null && existsSync(live)) {
      this.ensureDir();
      copyFileSync(live, this.keptPath(id));
      if (process.platform !== 'win32') chmodSync(this.keptPath(id), 0o600);
      // The copy keeps the conversation's own last-activity time (the list sorts on it), never the
      // moment of the close (xreview r1 on #1140).
      const st = statSync(live);
      utimesSync(this.keptPath(id), st.atime, st.mtime);
    }
    this.write({ ...e, status: 'closed', closedAt: this.now(), ...(reason !== undefined ? { closeReason: reason } : {}) });
  }

  /** `DELETE /chats/:id`: the entry, its kept transcript and its attachments go. */
  remove(id: string): void {
    if (!this.valid(id)) return;
    rmSync(this.metaPath(id), { force: true });
    rmSync(this.keptPath(id), { force: true });
    this.attachments?.removeChat(id);
  }

  /** Daemon boot: every entry still `open` belonged to the previous process — close it (keeping its
   *  transcript) BEFORE the live transcripts are cleared. */
  closeOrphaned(): number {
    if (!existsSync(this.dir)) return 0;
    let n = 0;
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      const e = this.read(f.slice(0, -5));
      if (e?.status === 'open') {
        this.closed(e.id, 'restart_orphan');
        n += 1;
      }
    }
    return n;
  }

  /**
   * DES-CHAT-ARTIFACTS-001 §4.3 (A2): an ended chat's open proposal stays answerable from its card, so its proposal
   * records (`proposal_accepting`, `proposal_decided`, a re-resolution) are appended to the KEPT copy. `false` when
   * the entry is not closed or kept nothing (an entry with no transcript has no proposal to answer).
   */
  appendKept(id: string, record: ChatTranscriptRecord): boolean {
    const e = this.read(id);
    if (e === null || e.status !== 'closed') return false;
    const kept = this.keptPath(e.id);
    if (!existsSync(kept)) return false;
    appendFileSync(kept, `${tornTailPrefix(kept)}${JSON.stringify(record)}\n`, { mode: 0o600 });
    return true;
  }

  /**
   * DES-CHAT-ARTIFACTS-001 (A3): the id a chat INSTANCE is kept under now — its own id, or the archive id
   * (`<id>--<closedAt ms>`) a reuse of the id moved it to; `null` when it is gone. A chat-made document's binding reads
   * its chat through this, never the other chat that reused the id.
   */
  idOfInstance(id: string, instance: string | null): string | null {
    if (instance === null) return this.has(id) ? id : null;
    if (this.stateOf(id)?.instance === instance) return id;
    if (!existsSync(this.dir)) return null;
    for (const f of readdirSync(this.dir)) {
      if (!f.startsWith(`${id}--`) || !f.endsWith('.json')) continue;
      const other = f.slice(0, -5);
      if (this.stateOf(other)?.instance === instance) return other;
    }
    return null;
  }

  /** Whether this id has an entry (open, or kept after a close or a restart). Ask this, not `stateOf(id) !== undefined`:
   *  `stateOf` answers `null` for an unknown id, so that comparison is always true (F36). */
  has(id: string): boolean {
    return this.read(id) !== null;
  }

  /** What the chat was opened with (a chat opened before this was kept has none), and when it closed. */
  resumeInfoOf(id: string): { opening: ChatOpening | null; cli: string | null; closedAt: number | null; projectId: string | null } | null {
    const e = this.read(id);
    return e === null ? null : { opening: e.opening ?? null, cli: e.cli, closedAt: e.closedAt ?? null, projectId: e.projectId ?? null };
  }

  /** The entry's status, instance (its own nonce; `createdAt` for an older entry) and project, or null. */
  stateOf(id: string): { status: 'open' | 'closed'; instance: string; actorId: string | null; projectId: string | null } | null {
    const e = this.read(id);
    return e === null ? null : { status: e.status, instance: e.instance ?? String(e.createdAt), actorId: e.actorId, projectId: e.projectId ?? null };
  }

  /** The records of a chat: the live transcript while open, the kept copy once closed. */
  messages(id: string): ChatTranscriptRecord[] | null {
    const e = this.read(id);
    if (e === null) return null;
    return readRecords(this.sourceOf(e) ?? '');
  }

  private sourceOf(e: StoredEntry): string | null {
    if (e.status === 'closed') return this.keptPath(e.id);
    const live = this.transcripts.pathOf(e.id);
    return live;
  }

  private updatedAtOf(e: StoredEntry): number {
    const src = this.sourceOf(e);
    try {
      if (src !== null) return Math.max(e.createdAt, Math.floor(statSync(src).mtimeMs));
    } catch {
      /* no transcript yet */
    }
    return e.createdAt;
  }

  private view(e: StoredEntry, updatedAt: number, liveCli?: string | null, isLive?: (id: string) => boolean): ChatHistoryEntry {
    // An entry still marked open whose chat this daemon no longer holds ended without the close fold
    // seeing it (a route set without the fold): it reads closed, never a live chat that is not.
    const records = readRecords(this.sourceOf(e) ?? '');
    // An entry still marked open whose chat this daemon does not hold belongs to a previous process: it reads (and resumes) as closed by that restart.
    if (e.status === 'open' && isLive !== undefined && !isLive(e.id)) e = { ...e, status: 'closed', closeReason: e.closeReason ?? 'restart_orphan' };
    // Resumable: closed, with a lead seat on record: exactly what `POST /chats/:id/resume` accepts.
    const resumable = e.status === 'closed' && (e.opening?.primary ?? e.cli) !== null && (e.opening?.primary ?? e.cli) !== undefined;
    return {
      id: e.id,
      title: titleOf(records),
      startedOn: e.startedOn,
      cli: liveCli ?? e.cli,
      createdAt: new Date(e.createdAt).toISOString(),
      updatedAt: new Date(updatedAt).toISOString(),
      messageCount: records.filter((r) => r.kind === 'user' || r.kind === 'seat').length,
      attachmentCount: this.attachments?.count(e.id) ?? 0,
      status: e.status,
      ...(e.status === 'closed' && e.closedAt !== undefined ? { closedAt: new Date(e.closedAt).toISOString() } : {}),
      ...(e.status === 'closed' && e.closeReason !== undefined ? { closeReason: e.closeReason } : {}),
      resumable,
    };
  }

  /** Whether `actorId` may see the entry: entries are per opener under `auth: required`
   *  (`actorId` null = local mode, everyone). An unknown id is nobody's. */
  visibleTo(id: string, actorId: string | null): boolean {
    // A chat created before authentication has no team owner, even if its direct link is known.
    return actorId === null ? this.read(id) !== null : this.ownedBy(id, actorId);
  }

  // ── Durable private-run marks ─────────────────────────────────────────────────────────────────────────────────────────
  // A chat's own run (the ask-path run) is private to the chat's opener. The mark that says so lives HERE, with the chat's
  // ownership data, one small file per session id under `<dir>/private-runs/`, written and fsynced BEFORE the run launches:
  // it does not depend on the audit trail (rotation, truncation, a failed boot read) or on a flag in a launch entry.
  private readonly markCache = new Map<string, { chatId: string; instance?: string } | null>();

  /** Backfill pre-mark team conversations before serving reads or running Learn. Only a server-authored
   *  answer.runId belongs to the chat. Proposal, artifact and quoted job references are never adopted.
   *  A run with no proven owner gets a durable `unresolved` mark: it is hidden from everyone even after the audit
   *  trail rotates, and only such a mark is judged again on a later start. Any other mark stays as it is. */
  recoverPrivateRuns(index: Pick<import('./run-timing-index.js').RunTimingIndex,
    'privateLaunchCandidates' | 'principalFor' | 'launchedAtMsFor' | 'chatIdFor' | 'markLaunchHistoryUnreadable'>): void {
    const recover = (run: string, chat: string): void => {
      if (this.markPath(run) === null) return;
      const unresolved = this.hasUnresolvedMark(run);
      if (unresolved ? chat === '' : this.privateRunMark(run) !== 'none') return;
      try {
        this.writeMark(run, chat, chat === '');
      } catch {
        if (unresolved) return; // its mark on disk still hides it
        // Read-only store: keep the run hidden for this boot and retry on the next.
        this.markCache.set(run, { chatId: '' });
        index.markLaunchHistoryUnreadable();
      }
    };
    // The transcript preserves the original chat instance after reuse of the id or rotation of the audit.
    if (existsSync(this.dir)) {
      try {
        for (const file of readdirSync(this.dir)) {
          if (!file.endsWith('.json')) continue;
          const id = file.slice(0, -5);
          for (const m of this.messages(id) ?? []) {
            if (m?.kind !== 'user' || typeof m.answer?.runId !== 'string') continue;
            const run = m.answer.runId;
            if (this.hasUnresolvedMark(run) && index.principalFor(run) !== this.read(id)?.actorId) continue;
            recover(run, id);
          }
        }
      } catch {
        index.markLaunchHistoryUnreadable();
      }
    }
    // A deleted or newer chat is never enough to claim an older run.
    for (const run of index.privateLaunchCandidates()) {
      const id = index.chatIdFor(run);
      const entry = id === undefined ? null : this.read(id);
      const launchedAt = index.launchedAtMsFor(run);
      // Both times are unix millis, never rounded: a chat opened later in the launch's own second may be a reuse of the id.
      const matches = entry !== null && entry.actorId !== null && entry.actorId === index.principalFor(run)
        && launchedAt !== undefined && entry.createdAt < launchedAt;
      recover(run, matches ? entry.id : '');
    }
  }

  private markPath(sessionId: string): string | null {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(sessionId) ? join(this.dir, 'private-runs', `${sessionId}.json`) : null;
  }

  /** The original recovery pass wrote an empty mark for daemon-launched document drafts.
   *  Only that exact file, or an exact `unresolved` one, is repairable by a document's own proof. The read path
   *  deliberately also returns an empty chat id for corrupt marks, which must stay closed. */
  hasEmptyRecoveryMark(sessionId: string): boolean {
    return this.isExactMark(sessionId, {}) || this.hasUnresolvedMark(sessionId);
  }

  /** The mark of a run whose owner no start has proven yet: `unresolved: true` beside the empty chat id. A daemon that
   *  does not know the field reads an empty mark, so it hides the run too and never rewrites the file. */
  private hasUnresolvedMark(sessionId: string): boolean {
    return this.isExactMark(sessionId, { unresolved: true });
  }

  private isExactMark(sessionId: string, extra: { unresolved?: true }): boolean {
    const path = this.markPath(sessionId);
    if (path === null) return false;
    try {
      if (!lstatSync(path).isFile()) return false;
      const raw = readFileSync(path, 'utf8');
      const { at } = JSON.parse(raw) as { at?: number };
      return typeof at === 'number' && Number.isSafeInteger(at) && at > 0 && raw === JSON.stringify({ sessionId, chatId: '', ...extra, at });
    } catch {
      return false;
    }
  }

  /** Retain a deny-all result for this boot even if an unresolved legacy binding
   *  has lost its launch record and the mark store is unavailable. */
  private readonly temporaryHold = { chatId: '' };

  withholdUnmarkedRun(sessionId: string): void {
    const prior = this.privateRunMark(sessionId);
    if (prior === 'none') this.markCache.set(sessionId, this.temporaryHold);
    if (prior === 'unreadable') this.markCache.set(sessionId, { chatId: '' });
  }

  /** Never mistake a durable mark (even a broken one) for a provisional boot hold. */
  hasOnlyTemporaryHold(sessionId: string): boolean {
    const path = this.markPath(sessionId);
    return path !== null && this.markCache.get(sessionId) === this.temporaryHold &&
      lstatSync(path, { throwIfNoEntry: false }) === undefined;
  }

  /** Write (atomic: temp file, fsync, rename, fsync of the directory) the private mark for a run about to launch. Throws when it
   *  cannot be made durable: the caller must then NOT launch the run. */
  markPrivateRun(sessionId: string, chatId: string): void {
    this.writeMark(sessionId, chatId, false);
  }

  private writeMark(sessionId: string, chatId: string, unresolved: boolean): void {
    const path = this.markPath(sessionId);
    if (path === null) throw new Error(`session id ${JSON.stringify(sessionId)} cannot carry a private mark`);
    const dir = join(this.dir, 'private-runs');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Bind to the chat instance. A reusable route id alone does not establish ownership.
    const instance = this.stateOf(chatId)?.instance;
    const mark = { chatId, ...(instance !== undefined ? { instance } : {}) };
    const tmp = `${path}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify({ sessionId, ...mark, ...(unresolved ? { unresolved } : {}), at: this.now() }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    try {
      const dfd = openSync(dir, 'r');
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    } catch { /* a directory fsync is not available on every platform: the file itself is synced */ }
    this.markCache.set(sessionId, mark);
  }

  /** The private mark of a run: `{chatId}` (marked), `'none'` (the store answers: no mark) or `'unreadable'` (a mark may exist
   *  but cannot be read: callers fail closed). */
  privateRunMark(sessionId: string): { chatId: string; instance?: string } | 'none' | 'unreadable' {
    const cached = this.markCache.get(sessionId);
    if (cached !== undefined) return cached ?? 'none';
    const path = this.markPath(sessionId);
    if (path === null) return 'none';
    try {
      const m = JSON.parse(readFileSync(path, 'utf8')) as { sessionId?: unknown; chatId?: unknown; instance?: unknown };
      const found = {
        chatId: m.sessionId === sessionId && typeof m.chatId === 'string' ? m.chatId : '',
        ...(typeof m.instance === 'string' ? { instance: m.instance } : {}),
      };
      this.markCache.set(sessionId, found);
      return found;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        this.markCache.set(sessionId, null);
        return 'none';
      }
      // Present but unreadable or torn: the run IS marked as far as anyone can tell (never cached as "none").
      return code === undefined && existsSync(path) ? { chatId: '' } : 'unreadable';
    }
  }

  /** Strict owner check for private-by-owner reads (a chat-path run, a live chat's frames and search hits): true only when
   *  the entry exists, records an opener, and that opener is `actorId`. A missing entry or an old entry with no recorded
   *  opener is nobody's in team mode. */
  ownedBy(id: string, actorId: string | null): boolean {
    const e = this.read(id);
    return e !== null && e.actorId !== null && actorId !== null && e.actorId === actorId;
  }

  /** Earlier records have a time instead of an instance. Only the person who owned the chat at
   *  that time may see them. A later opener cannot inherit a prior decision by choosing the same id. */
  ownedAt(id: string, actorId: string, at: number): boolean {
    if (!this.valid(id) || !actorId || !Number.isFinite(at)) return false;
    const current = this.read(id);
    if (current !== null && current.createdAt <= at) return current.actorId === actorId;
    if (!existsSync(this.dir)) return false;
    const prefix = id + '--';
    for (const file of readdirSync(this.dir)) {
      if (!file.startsWith(prefix) || !file.endsWith('.json')) continue;
      const prior = this.read(file.slice(0, -5));
      if (prior === null || prior.actorId !== actorId || prior.closedAt === undefined) continue;
      const suffix = file.slice(prefix.length, -5);
      if (suffix !== String(prior.closedAt) && !suffix.startsWith(String(prior.closedAt) + '-')) continue;
      if (prior.createdAt <= at && at <= prior.closedAt) return true;
    }
    return false;
  }

  /** One entry, or null. `liveCli`: the answering CLI the live path knows now. */
  entry(id: string, liveCli?: string | null, isLive?: (id: string) => boolean): ChatHistoryEntry | null {
    const e = this.read(id);
    return e === null ? null : this.view(e, this.updatedAtOf(e), liveCli, isLive);
  }

  /** A page of entries, newest activity first. */
  list(opts: {
    limit?: number;
    cursor?: string | null;
    status?: 'open' | 'closed' | 'all';
    actorId?: string | null;
    liveCli?: (id: string) => string | null;
    include?: (id: string) => boolean;
    /** Whether the chat is held live by this daemon now. */
    isLive?: (id: string) => boolean;
  }): { items: ChatHistoryEntry[]; nextCursor: string | null } {
    const limit = Math.min(Math.max(opts.limit ?? CHAT_HISTORY_DEFAULT_LIMIT, 1), CHAT_HISTORY_MAX_LIMIT);
    if (!existsSync(this.dir)) return { items: [], nextCursor: null };
    const after = opts.cursor ? decodeCursor(opts.cursor) : null;
    const all = readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => this.read(f.slice(0, -5)))
      .filter((e): e is StoredEntry => e !== null)
      .filter((e) => opts.include?.(e.id) ?? true)
      // The EFFECTIVE status (an `open` entry whose chat is not live reads closed) is what filters.
      .map((e) => (e.status === 'open' && opts.isLive !== undefined && !opts.isLive(e.id) ? { ...e, status: 'closed' as const } : e))
      .filter((e) => opts.status === undefined || opts.status === 'all' || e.status === opts.status)
      .filter((e) => opts.actorId === undefined || opts.actorId === null || e.actorId === opts.actorId)
      .map((e) => ({ e, at: this.updatedAtOf(e) }))
      .sort((a, b) => b.at - a.at || b.e.id.localeCompare(a.e.id));
    const start = after === null ? 0 : all.findIndex((x) => x.at < after.updatedAt || (x.at === after.updatedAt && x.e.id.localeCompare(after.id) < 0));
    const page = start < 0 ? [] : all.slice(start, start + limit);
    const last = page[page.length - 1];
    const more = start >= 0 && start + limit < all.length;
    return {
      items: page.map(({ e, at }) => this.view(e, at, e.status === 'open' ? opts.liveCli?.(e.id) ?? null : null, opts.isLive)),
      nextCursor: more && last !== undefined ? encodeCursor(last.at, last.e.id) : null,
    };
  }
}
