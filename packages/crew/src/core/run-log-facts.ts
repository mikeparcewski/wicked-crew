// crew#1880 (DES-1880): the facts a run's event log answers that never change once written, kept beside the store so
// a daemon start does not read every run's log again. At 4k runs the first run list after a start read ~8,000 logs
// (each terminal run twice: its launch name for `run_identity`, its terminal frame for `ended_at`) and took 7-80 s.
//
// Kept: only POSITIVE facts, each the FIRST of its frame kind (a later frame, e.g. after a resume, never changes it):
// the first `sessionStarted.workflowId` and the first terminal frame's `ts`. A negative (no launch frame, no terminal
// frame) is never kept, so a run whose log later gains the frame is read again on the next start, as before.
// Bound to the store by a header (the db file's dev, inode and birth time: a new file discards everything) and each
// line to its run by a hash of the run's `problem` and the engine's `finished_at` (a run id can be caller-chosen and
// reused by another store; crew#1891: a different store copied over the live file in place keeps the inode, so the
// header alone cannot tell them apart). Residual: a reused id with the same problem AND the same finished_at (or with no
// finished_at on both, an engine before the field) still matches, as on main. A file found at start and started over
// says why, once (crew#1891); a missing or empty one says nothing.
import { appendFile } from 'node:fs/promises';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

import type { RecordedEvent } from './types.js';
import { lostFrom } from './run-history.js';

/** The engine's terminal frames (the same set `RunTimingIndex` dates a run from). */
export const TERMINAL_EVENTS: ReadonlySet<string> = new Set(['sessionCompleted', 'sessionFailed', 'runCancelled']);

/** What one read of a run's log answers. `launched`: string | null (free text) when the log holds a `sessionStarted`,
 *  `undefined` when it holds none. `endedAt`: the first terminal frame's capture `ts` (millis), or null. */
export interface LogFacts {
  launched: string | null | undefined;
  endedAt: number | null;
}

export function factsFromEvents(events: readonly RecordedEvent[]): LogFacts {
  // crew#2044: each fact is the FIRST of its frame kind, so records lost BEFORE the frame found (a gap ahead of it in the
  // log; records lost after it lie after it) may have held an earlier one: that fact is not known (as with no frame).
  const firstUnlessLost = (match: (e: RecordedEvent) => boolean): RecordedEvent | undefined => {
    const at = events.findIndex(match);
    return at >= 0 && lostFrom(events.slice(0, at)).length === 0 ? events[at] : undefined;
  };
  const started = firstUnlessLost((e) => e.type === 'sessionStarted') as Record<string, unknown> | undefined;
  // The engine spells it `workflowId` on the frame (core-ts `CoreEventJson`).
  const raw = started?.['workflowId'];
  const terminal = firstUnlessLost((e) => TERMINAL_EVENTS.has(e.type) && typeof e.ts === 'number' && e.ts > 0);
  return {
    launched: started === undefined ? undefined : typeof raw === 'string' ? raw : null,
    endedAt: terminal !== undefined ? (terminal.ts as number) : null,
  };
}

/** The per-run binding: a short hash of the run's `problem` (no crew code rewrites it) and the engine's `finished_at`
 *  (unix millis at terminal; only terminal runs' facts are kept). crew#1891: another store's run under the same id and
 *  problem matches only when it also ended in the same millisecond. An engine without `finished_at` binds by the
 *  problem alone, as main did. */
export function runFingerprint(problem: unknown, finishedAt?: unknown): string {
  const end = typeof finishedAt === 'number' && Number.isFinite(finishedAt) ? String(finishedAt) : '';
  return createHash('sha256').update(typeof problem === 'string' ? problem : '').update('\0').update(end).digest('hex').slice(0, 16);
}

/** The line and header format. 2 (crew#1891): lines bound by `finished_at` too; a file in an older format is started
 *  over (one re-read per terminal run), since its lines were bound by the problem alone. */
const FORMAT = 2;

/** A kept fact set: a key is present only when its fact is (positive facts only). */
export interface KeptFacts {
  fp: string;
  launched?: string | null;
  endedAt?: number;
  /** crew#2051: 1 when derived by a crew that reads `eventLogGap` records (crew#2044); every line written from now on
   *  carries it. A line without it may come from crew 0.22.0, which skipped them (see {@link GAPS_POSSIBLE_SINCE}). */
  g?: 1;
}

/**
 * crew#2051: the earliest `finished_at` (unix millis) of a run whose log can hold an `eventLogGap` record. Only
 * core-ts 0.18.0 and later write one (core#2052, published 2026-11-29T05:14Z), and a kept fact is wrong only when
 * records were lost AHEAD of its frame, so that frame, and the run's end after it, landed after gap records existed.
 * The engine sets `finished_at` at every terminal transition. This is 2026-11-28T00:00Z: a day of margin for a host
 * clock. An unstamped line of a run that finished since then is not served; the caller reads that run's log instead.
 * A log that settles (crew#2044: no gap ahead of either fact) is kept stamped and not read again; one with records
 * lost ahead of a fact keeps nothing and is read again on a later start, as any such log. Every other line answers
 * with no read (no crew#1880 cold start, no format bump).
 */
export const GAPS_POSSIBLE_SINCE = Date.parse('2026-11-28T00:00:00Z');

interface Header {
  v: typeof FORMAT;
  store: { dev: number; ino: number; birth: number };
}

function storeIdentity(dbPath: string): Header['store'] | null {
  try {
    const s = statSync(dbPath);
    return { dev: s.dev, ino: s.ino, birth: Math.round(s.birthtimeMs) };
  } catch {
    return null;
  }
}

/** How long kept lines wait to be written together. */
const FLUSH_DELAY_MS = 500;
/** Lines beyond twice the distinct runs that a file may hold before it is compacted at the next start. */
const COMPACT_SLACK = 64;

/** Why a file found at start is not this store's (crew#1891: said once, in closed-set words), or null when it is. */
function foreignBecause(a: Header['store'], h: Partial<Header> | undefined): string | null {
  if (h === undefined || typeof h !== 'object' || h === null || typeof h.v !== 'number') return 'unreadable header';
  if (h.v < FORMAT) return 'older format';
  if (h.v !== FORMAT) return 'unknown format';
  const o = h.store as Partial<Header['store']> | null | undefined;
  if (o == null) return 'unreadable header';
  const differ = (['dev', 'ino', 'birth'] as const).filter((k) => o[k] !== a[k]);
  if (differ.length === 0) return null;
  const words = { dev: 'device', ino: 'inode', birth: 'birth time' } as const;
  return `another store file (${differ.map((k) => words[k]).join(', ')})`;
}

/**
 * `<db>.run-facts.jsonl` (a `core.db`-prefix sidecar: classified in the state-home registry, fenced from workers).
 * Opened lazily on first use, when the engine has the store open. One process writes it; two daemons on one store
 * (not fenced) append whole lines derived from the same logs, so an interleave only duplicates (last line wins).
 */
export class RunFactsFile {
  private kept: Map<string, KeptFacts> | null = null;
  /** Lines waiting for the next flush (one append per batch, not one write per run). */
  private pending: string[] = [];
  /** The append in flight (one at a time; each writes every line pending when it starts). */
  private writing: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Set when the file could not be written: memory only for this process. */
  private off = false;
  /** The file's header names the store now at `dbPath` (read or written by this process). */
  private bound = false;
  /** The file ends inside a line (a torn write): the next append starts a new line first. */
  private torn = false;

  constructor(
    readonly path: string,
    private readonly dbPath: string,
    /** One line when a file found at start is started over (crew#1891). */
    private readonly say: (line: string) => void = (line) => console.warn(line),
  ) {}

  /** The kept facts for `runId`, when they were derived from the run with this fingerprint. crew#2051: not an
   *  unstamped line of a run that finished on or after {@link GAPS_POSSIBLE_SINCE} (`finishedAt`: the engine's
   *  `finished_at`, unix millis; absent on an engine before the field, which never wrote gap records). */
  get(runId: string, fp: string, finishedAt?: unknown): KeptFacts | undefined {
    const k = this.load().get(runId);
    if (k === undefined || k.fp !== fp) return undefined;
    const since = typeof finishedAt === 'number' && Number.isFinite(finishedAt) && finishedAt >= GAPS_POSSIBLE_SINCE;
    return k.g === 1 || !since ? k : undefined;
  }

  /** Keep a run's positive facts (no-op when there is none or they are already kept). */
  put(runId: string, fp: string, facts: LogFacts): void {
    const kept: KeptFacts = { fp };
    if (facts.launched !== undefined) kept.launched = facts.launched;
    if (facts.endedAt !== null) kept.endedAt = facts.endedAt;
    if (kept.launched === undefined && kept.endedAt === undefined) return;
    kept.g = 1;
    const prior = this.load().get(runId);
    // An unstamped prior with the same facts is written again, stamped (crew#2051: checked once, then never again).
    if (prior !== undefined && prior.fp === fp && prior.launched === kept.launched && prior.endedAt === kept.endedAt && prior.g === 1) return;
    this.load().set(runId, kept);
    if (this.off) return;
    this.pending.push(JSON.stringify({ v: FORMAT, run: runId, ...kept }) + '\n');
    // Batched by time, not by turn: a first list derives runs as their reads land, spread over seconds.
    this.arm();
  }

  /** Write everything pending now and wait for it (tests; `close`). Never throws: a failed write turns the file off
   *  for this process (memory only) and costs one re-read per run on the next start. */
  async flush(): Promise<void> {
    while (this.writing !== null || (this.pending.length > 0 && !this.off && this.bound)) await this.writeOnce();
  }

  /** At most one append per FLUSH_DELAY_MS: lines kept meanwhile wait for the next window. */
  private arm(): void {
    if (this.timer !== null || this.writing !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.writeOnce();
    }, FLUSH_DELAY_MS);
    this.timer.unref?.();
  }

  /** One append of every pending line; one in flight at a time (a caller meanwhile waits for it). */
  private writeOnce(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.writing !== null) return this.writing;
    if (this.pending.length === 0 || this.off || !this.bound) return Promise.resolve();
    const lines = (this.torn ? '\n' : '') + this.pending.join('');
    this.pending = [];
    this.torn = false;
    const run = appendFile(this.path, lines).then(
      () => undefined,
      () => {
        this.off = true;
        this.pending = [];
      },
    );
    this.writing = run;
    void run.then(() => {
      this.writing = null;
      if (this.pending.length > 0 && !this.off) this.arm();
    });
    return run;
  }

  /** Start the file over for this store (its header first). */
  private bind(store: Header['store']): void {
    try {
      writeFileSync(this.path, JSON.stringify({ v: FORMAT, store } satisfies Header) + '\n');
      this.bound = true;
      this.torn = false;
    } catch {
      this.off = true;
    }
  }

  private load(): Map<string, KeptFacts> {
    if (this.kept !== null) return this.kept;
    this.kept = new Map();
    const store = storeIdentity(this.dbPath);
    // No store file to bind to: memory only for this process. (A daemon's first fold has the engine's store open, so
    // the file exists by the time a fact is asked for; only a fake engine meets this.)
    if (store === null) {
      this.off = true;
      return this.kept;
    }
    let text = '';
    try {
      text = readFileSync(this.path, 'utf8');
    } catch {
      text = ''; // no file yet (a first start): written with its header, nothing to say
    }
    const lines = text.split('\n');
    let header: unknown;
    try {
      header = JSON.parse(lines[0] ?? '');
    } catch {
      header = undefined;
    }
    const because = text === '' ? 'empty' : foreignBecause(store, header as Partial<Header> | undefined);
    if (because !== null) {
      // A missing, unreadable or foreign file (a new store at this path): start it over. crew#1891: a file that was
      // there is named with why (a disk without a stable birth time otherwise re-reads every run each start, silently).
      if (because !== 'empty') this.say(`[crew] run-facts ${this.path} started over: ${because}; each terminal run's log is read once again`);
      this.bind(store);
      return this.kept;
    }
    this.bound = true;
    let rows = 0;
    for (const line of lines.slice(1)) {
      if (line === '') continue;
      rows++;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // a torn or malformed line: that run is derived again
      }
      if (row === null || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const run = r['run'];
      const fp = r['fp'];
      if (r['v'] !== FORMAT || typeof run !== 'string' || typeof fp !== 'string') continue;
      const kept: KeptFacts = { fp };
      const launched = r['launched'];
      if (typeof launched === 'string' || launched === null) kept.launched = launched;
      const endedAt = r['endedAt'];
      if (typeof endedAt === 'number' && endedAt > 0) kept.endedAt = endedAt;
      if (r['g'] === 1) kept.g = 1;
      this.kept.set(run, kept);
    }
    this.torn = text.length > 0 && !text.endsWith('\n');
    // Compaction: a run is re-appended only when its facts change (a reused id), so lines track distinct runs; a file
    // that has grown past twice them is rewritten once, here, from what was just read.
    if (rows > 2 * this.kept.size + COMPACT_SLACK) this.compact(store, this.kept);
    return this.kept;
  }

  private compact(store: Header['store'], all: ReadonlyMap<string, KeptFacts>): void {
    const out = [JSON.stringify({ v: FORMAT, store } satisfies Header)];
    for (const [run, kept] of all) out.push(JSON.stringify({ v: FORMAT, run, ...kept }));
    try {
      writeFileSync(this.path, out.join('\n') + '\n');
      this.torn = false;
    } catch {
      // A rewrite that failed part-way may have left a partial row: memory only for this process (the next start
      // reads what is there, skipping a torn row).
      this.off = true;
    }
  }
}
