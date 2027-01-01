/**
 * The audit shipper (crew#2155, DES-governance slice B): the daemon's `audit.log`, `decisions/*.jsonl` and `mcp/calls.ndjson` reach
 * the team store without changing a single writer.
 *
 * The files are already durable and append-only, so the file IS the write-ahead buffer. A tick reads each file from a persisted byte
 * offset, hands the COMPLETE lines to the engine (`Core.appendTeamRecords`: one transaction, idempotent by the id built here), and
 * moves the offset only after the engine says they are stored. A crash re-sends a batch under the same ids (a no-op); an outage
 * leaves the offset where it was and the shipper backs off. Nothing here blocks a writer or the engine.
 *
 * Ids are `<source>[.e<epoch>]/<file>/<byte offset>`: `source` is a random id kept in the state home (it names this install's copy,
 * never a person), the offset is the line's first byte, unique within an append-only file. A file that is SHORTER than its cursor
 * (it was replaced) starts a new epoch, so a record is never overwritten and the event is reported.
 *
 * The broker ledger (`mcp/calls.ndjson`) is the one file its writer REWRITES (the 30-day compaction drops old lines and moves the
 * rest), so its offsets are not stable. Its ids are the line's content (`<source>/<file>/h<sha256>`: a re-send is a no-op whatever
 * its offset) and its cursor carries an anchor, the hash of the last line shipped: when the bytes before the cursor are no longer
 * that line, the shipper finds the anchor line again (or starts over, which the content ids make harmless). A call older than 30
 * days that was never shipped (an outage longer than that) is folded into the daily archive and is not shipped as a call.
 */

import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type TeamRecordKind = 'audit_record' | 'decision_line' | 'broker_call';

/** The ONE table from the short names the read route and the CLI speak to the engine's record kinds (its `valid_kind`). */
export const TEAM_KIND_BY_NAME = { audit: 'audit_record', decisions: 'decision_line', broker: 'broker_call' } as const satisfies Record<string, TeamRecordKind>;
export type TeamKindName = keyof typeof TEAM_KIND_BY_NAME;

export interface ShipSource {
  /** Path relative to the state home (`audit.log`, `decisions/_unscoped.jsonl`): the file key in every id. */
  file: string;
  kind: TeamRecordKind;
}

export interface AppendReport {
  received: number;
  appended: number;
  already_present: number;
  dry_run: boolean;
  rejected: Array<[number, string]>;
  target_missing?: boolean;
}

export type AppendFn = (kind: TeamRecordKind, recordsJson: string, dryRun: boolean) => Promise<AppendReport>;

export interface ShipperDeps {
  /** The daemon's state home (`audit.log` lives directly in it). */
  stateHome: string;
  append: AppendFn;
  now?: () => number;
  log?: (message: string) => void;
}

interface Cursor {
  offset: number;
  epoch: number;
  /** The last shipped line: its byte length (newline included) and sha256. Checked for the rewritten broker ledger. */
  anchor?: { len: number; sha: string };
  /** The first up-to-4096 bytes of the file when the cursor last moved (length and sha256): a longer file that REPLACED this one
   *  (same size or larger than the offset) no longer starts with them, and is shipped again as a new epoch. */
  head?: { len: number; sha: string };
}

interface CursorFile {
  version: 1;
  files: Record<string, Cursor>;
}

export interface ShipperStatus {
  /** Bytes in the files beyond their cursors (what the team store does not have yet). */
  unshippedBytes: number;
  /** The `ts` of the oldest unshipped record found at the last tick, or `null`. */
  oldestUnshippedTs: number | null;
  lastAckAt: number | null;
  lastError: string | null;
  deadLetters: number;
  epochs: number;
}

/** The files this install ships: the fixed ones, plus every decision ledger present. */
export function shipSources(stateHome: string): ShipSource[] {
  const out: ShipSource[] = [{ file: 'audit.log', kind: 'audit_record' }];
  try {
    for (const n of readdirSync(join(stateHome, 'decisions')).sort()) {
      if (DECISION_FILE.test(n)) out.push({ file: `decisions/${n}`, kind: 'decision_line' });
    }
  } catch {
    /* no decisions yet */
  }
  out.push({ file: join('mcp', 'calls.ndjson').replace(/\\/g, '/'), kind: 'broker_call' });
  return out;
}

/**
 * What the shipper cannot ship from `decisions/`: a directory it cannot read (`unreadable`, the error code), and ledger-looking files
 * (`*.jsonl`) whose name is outside the shipper's pattern (`outside`: they are neither shipped nor proven, so the proof says so).
 */
export function decisionsCoverage(stateHome: string): { unreadable: string | null; outside: string[] } {
  try {
    const names = readdirSync(join(stateHome, 'decisions')).sort();
    return { unreadable: null, outside: names.filter((n) => n.endsWith('.jsonl') && !DECISION_FILE.test(n)) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { unreadable: code === 'ENOENT' || code === 'ENOTDIR' ? null : (code ?? 'error'), outside: [] };
  }
}

const DECISION_FILE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}\.jsonl$/;
const MAX_BATCH_LINES = 500;
const MAX_BATCH_BYTES = 1024 * 1024;
const CURSOR_FILE = 'daemon-shipper-cursors.json';
const SOURCE_FILE = 'daemon-shipper-source.json';
const DEAD_FILE = 'daemon-shipper-dead.ndjson';

/** Atomic write: temp file, fsync, rename. */
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/** The id of a shipped line: by content for the rewritten broker ledger, else by epoch and byte offset. */
export function recordId(source: string, file: string, epoch: number, offset: number, contentSha?: string): string {
  if (contentSha !== undefined) return `${source}/${file}/h${contentSha.slice(0, 32)}`;
  return `${source}${epoch > 0 ? `.e${epoch}` : ''}/${file}/${offset}`;
}

/**
 * The ids the files in the state home should have in the team store (every complete, non-blank line of the CURRENT file of each
 * source, under the id the shipper gives it), by record kind. Reads only. `null` when this install's shipper never ran (no source id).
 * The proof step (`wicked-crew audit prove`) checks that every one of them is stored.
 */
export function expectedIds(stateHome: string): Record<TeamRecordKind, string[]> | null {
  const files = expectedIdsByFile(stateHome);
  if (files === null) return null;
  const out: Record<TeamRecordKind, string[]> = { audit_record: [], decision_line: [], broker_call: [] };
  for (const f of files) out[f.kind].push(...f.ids);
  return out;
}

/** {@link expectedIds} per file (the key every id carries), for the proof's per-file verdict. */
export function expectedIdsByFile(stateHome: string): Array<{ file: string; kind: TeamRecordKind; ids: string[]; unknownEpoch?: true }> | null {
  let source: string;
  try {
    const v = (JSON.parse(readFileSync(join(stateHome, SOURCE_FILE), 'utf8')) as { source?: unknown }).source;
    if (typeof v !== 'string' || !/^[0-9a-f]{16,64}$/.test(v)) return null;
    source = v;
  } catch {
    return null;
  }
  // A missing or corrupt cursor file is NOT "nothing shipped": the epochs of the records already stored are unknown, so a replaced
  // file's old epoch-0 ids could certify it. Such a file is returned with `unknownEpoch` and the proof will not certify it.
  let cursors: Record<string, Cursor> = {};
  let cursorsKnown = true;
  try {
    const parsed = JSON.parse(readFileSync(join(stateHome, CURSOR_FILE), 'utf8')) as CursorFile;
    if (typeof parsed.files !== 'object' || parsed.files === null) throw new Error('no files');
    cursors = parsed.files;
  } catch {
    cursorsKnown = false;
  }
  const out: Array<{ file: string; kind: TeamRecordKind; ids: string[]; unknownEpoch?: true }> = [];
  for (const src of shipSources(stateHome)) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(stateHome, src.file));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue; // no such file: nothing to prove
      // A file that cannot be read cannot be proven: say so, never skip it into a clean "ok".
      throw new Error(`cannot read ${src.file} to prove it (${code ?? 'error'})`);
    }
    const cur = cursors[src.file];
    let epoch = cur?.epoch ?? 0;
    // A file replaced since the shipper last looked is shipped again as the NEXT epoch: its records are not on the team store
    // until then, and the proof must not certify the old epoch's ids that happen to share its offsets.
    if (src.kind !== 'broker_call' && cur !== undefined && replacedUnderCursor(join(stateHome, src.file), cur, bytes.length)) epoch += 1;
    const ids: string[] = [];
    let start = 0;
    for (let i = bytes.indexOf(0x0a); i !== -1; start = i + 1, i = bytes.indexOf(0x0a, start)) {
      const line = bytes.subarray(start, i);
      if (line.toString('utf8').trim() === '') continue;
      ids.push(recordId(source, src.file, epoch, start, src.kind === 'broker_call' ? sha256(line) : undefined));
    }
    out.push({ file: src.file, kind: src.kind, ids, ...(!cursorsKnown && src.kind !== 'broker_call' && ids.length > 0 ? { unknownEpoch: true as const } : {}) });
  }
  return out;
}

export class AuditShipper {
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly source: string;
  private cursors: CursorFile;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private running = false;
  private delay = 2_000;
  private failingSince: number | null = null;
  private readonly deadIds = new Set<string>();
  private status: ShipperStatus = { unshippedBytes: 0, oldestUnshippedTs: null, lastAckAt: null, lastError: null, deadLetters: 0, epochs: 0 };

  constructor(private readonly deps: ShipperDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((m) => console.warn(`[crew] ${m}`));
    this.source = this.loadSource();
    this.cursors = this.loadCursors();
    try {
      for (const l of readFileSync(this.path(DEAD_FILE), 'utf8').split('\n')) {
        if (l.trim() === '') continue;
        const id = (JSON.parse(l) as { id?: unknown }).id;
        if (typeof id === 'string') this.deadIds.add(id);
      }
    } catch {
      /* no dead-letter file yet */
    }
    this.status.deadLetters = this.deadIds.size;
  }

  private path(name: string): string {
    return join(this.deps.stateHome, name);
  }

  private loadSource(): string {
    const p = this.path(SOURCE_FILE);
    try {
      const v = (JSON.parse(readFileSync(p, 'utf8')) as { source?: unknown }).source;
      if (typeof v === 'string' && /^[0-9a-f]{16,64}$/.test(v)) return v;
    } catch {
      /* first start */
    }
    const source = randomBytes(8).toString('hex');
    writeAtomic(p, `${JSON.stringify({ source })}\n`);
    return source;
  }

  private loadCursors(): CursorFile {
    try {
      const v = JSON.parse(readFileSync(this.path(CURSOR_FILE), 'utf8')) as CursorFile;
      if (v.version === 1 && typeof v.files === 'object' && v.files !== null) return v;
    } catch {
      /* none yet: start at offset 0, which ships the history */
    }
    return { version: 1, files: {} };
  }

  private saveCursors(): void {
    writeAtomic(this.path(CURSOR_FILE), `${JSON.stringify(this.cursors)}\n`);
  }

  getStatus(): ShipperStatus {
    return { ...this.status };
  }

  /** The id of the record at `offset` of `file` in this cursor's epoch. */
  idOf(file: string, epoch: number, offset: number, contentSha?: string): string {
    return recordId(this.source, file, epoch, offset, contentSha);
  }

  /**
   * One pass over every file. Resolves `'idle'` (nothing to ship), `'shipped'`, or `'failed'` (the engine could not store a batch:
   * the offsets did not move). Never throws.
   */
  async tick(): Promise<'idle' | 'shipped' | 'failed'> {
    if (this.running) return 'idle';
    this.running = true;
    try {
      return await this.pass();
    } catch (err) {
      // A cursor write that fails after the engine acked (disk full) re-sends the batch next time under the same ids: a no-op.
      this.status.lastError = redact(err instanceof Error ? err.message : String(err));
      this.delay = Math.min(this.delay * 2, 60_000);
      return 'failed';
    } finally {
      this.running = false;
    }
  }

  private async pass(): Promise<'idle' | 'shipped' | 'failed'> {
    {
      let shipped = false;
      let unshipped = 0;
      let oldest: number | null = null;
      for (const src of shipSources(this.deps.stateHome)) {
        const abs = this.path(src.file);
        let size: number;
        try {
          size = statSync(abs).size;
        } catch {
          continue; // no such file yet
        }
        let cur = this.cursors.files[src.file] ?? { offset: 0, epoch: 0 };
        if (src.kind === 'broker_call') {
          if (cur.offset > 0 && !anchorHolds(abs, cur, size)) {
            cur = { offset: relocateAnchor(abs, cur), epoch: 0 };
            this.cursors.files[src.file] = cur;
            this.status.epochs += 1;
            this.log(`${src.file} was rewritten under its cursor: continuing from the last shipped call (content ids make a re-send a no-op)`);
            this.saveCursors();
          }
        } else if (replacedUnderCursor(abs, cur, size)) {
          // Replaced or truncated: a new epoch, never an overwrite of what the team store holds. (A replacement as long as the old
          // file or longer is told by its first bytes no longer being the ones the cursor saw.)
          cur = { offset: 0, epoch: cur.epoch + 1 };
          this.cursors.files[src.file] = cur;
          this.status.epochs += 1;
          this.log(`${src.file} was replaced under its cursor (shorter, or no longer starts as it did): shipping it again as epoch ${cur.epoch} (the team store keeps the earlier records)`);
          this.saveCursors();
        }
        // Drain this file, a batch at a time, until it is caught up or a batch fails.
        for (let n = 0; ; n++) {
          // Let the daemon's other work run between batches (the reads and the cursor fsync are synchronous).
          if (n > 0) await new Promise<void>((r) => setImmediate(r));
          if (n >= 8) break;
          const batch = this.readBatch(abs, cur.offset);
          if (batch === null || batch.lines.length === 0) break;
          const records = batch.lines.map((l) => ({ id: this.idOf(src.file, cur.epoch, l.offset, src.kind === 'broker_call' ? l.sha : undefined), line: l.value }));
          try {
            const report = await this.shipWithIsolation(src, records);
            void report;
          } catch (err) {
            this.status.lastError = redact(err instanceof Error ? err.message : String(err));
            this.delay = Math.min(this.delay * 2, 60_000);
            const left = size - cur.offset;
            unshipped += left;
            // The oldest waiting record's own stamp (`ts`, a decision's `at`, a broker call's `start`); a record with none
            // counts from the first failure, so the lag warning waits its two minutes instead of firing on the first failed tick.
            this.failingSince ??= this.now();
            const ts = batch.lines[0]?.ts ?? this.failingSince;
            if (oldest === null || ts < oldest) oldest = ts;
            this.status.unshippedBytes = unshipped;
            this.status.oldestUnshippedTs = oldest;
            return 'failed';
          }
          const last = batch.lines[batch.lines.length - 1];
          cur = { offset: batch.end, epoch: cur.epoch, ...(last !== undefined ? { anchor: { len: last.len, sha: last.sha } } : {}), ...headOf(abs, batch.end) };
          this.cursors.files[src.file] = cur;
          this.saveCursors();
          this.status.lastAckAt = this.now();
          this.status.lastError = null;
          this.failingSince = null;
          this.delay = 2_000;
          shipped = true;
        }
        unshipped += Math.max(0, size - cur.offset);
      }
      this.status.unshippedBytes = unshipped;
      this.status.oldestUnshippedTs = oldest;
      return shipped ? 'shipped' : 'idle';
    }
  }

  /**
   * Hand a batch to the engine. A batch with a rejected record (a bad id, an id that holds a DIFFERENT record: append-only) writes
   * nothing engine-side, so the rejected records go to the dead-letter file and the rest is sent again; a thrown error (store away)
   * propagates and nothing moves.
   */
  private async shipWithIsolation(src: ShipSource, records: Array<{ id: string; line: unknown }>): Promise<void> {
    let batch = records;
    for (let round = 0; round < 3 && batch.length > 0; round++) {
      const report = await this.deps.append(src.kind, JSON.stringify(batch), false);
      if (report.rejected.length === 0) return;
      const bad = new Set(report.rejected.map(([i]) => i));
      for (const [i, why] of report.rejected) {
        const rec = batch[i];
        if (rec !== undefined && !this.deadIds.has(rec.id)) {
          // Once per id: a batch re-sent after a failed cursor write or an outage would otherwise add the same line again.
          appendFileSync(this.path(DEAD_FILE), `${JSON.stringify({ id: rec.id, kind: src.kind, reason: why, at: this.now() })}\n`, { mode: 0o600 });
          this.deadIds.add(rec.id);
          this.status.deadLetters = this.deadIds.size;
        }
      }
      batch = batch.filter((_, i) => !bad.has(i));
    }
    if (batch.length > 0) throw new Error('the engine kept rejecting records after they were isolated');
  }

  /** Complete lines from `offset`, at most a batch; `end` is the offset after the last complete line. */
  private readBatch(abs: string, offset: number): { lines: BatchLine[]; end: number } | null {
    let fd: number;
    try {
      fd = openSync(abs, 'r');
    } catch {
      return null;
    }
    try {
      const buf = Buffer.alloc(MAX_BATCH_BYTES);
      const n = readSync(fd, buf, 0, buf.length, offset);
      if (n <= 0) return { lines: [], end: offset };
      const chunk = buf.subarray(0, n);
      const lines: BatchLine[] = [];
      let start = 0;
      let consumed = 0;
      for (let i = 0; i < n && lines.length < MAX_BATCH_LINES; i++) {
        if (chunk[i] !== 0x0a) continue;
        const text = chunk.subarray(start, i).toString('utf8');
        if (text.trim() !== '') {
          let value: unknown;
          try {
            value = JSON.parse(text);
          } catch {
            // Never wedge on a torn or foreign line: it ships as a marked raw record, so the offset still moves.
            value = { malformed: true, raw: text.slice(0, 4096), bytes: i - start, sha256: sha256(chunk.subarray(start, i)) };
          }
          const ts = stampOf(value);
          lines.push({ offset: offset + start, len: i + 1 - start, sha: sha256(chunk.subarray(start, i)), value, ...(ts !== null ? { ts } : {}) });
        }
        start = i + 1;
        consumed = start;
      }
      // A first line longer than the buffer: measure it to its newline and ship a marker that says how long it was and its hash
      // (the engine takes records up to 1 MiB, so it cannot be stored whole). No newline yet: a write in progress, wait for it.
      if (lines.length === 0 && consumed === 0 && n === MAX_BATCH_BYTES) {
        const big = measureLongLine(fd, offset);
        if (big === null) return { lines: [], end: offset };
        return {
          lines: [{ offset, len: big.len, sha: big.sha, value: { oversize: true, bytes: big.len - 1, sha256: big.sha, head: chunk.subarray(0, 4096).toString('utf8') } }],
          end: offset + big.len,
        };
      }
      return { lines, end: offset + consumed };
    } finally {
      closeSync(fd);
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = (): void => {
      if (this.stopped) return;
      void this.tick().finally(() => {
        if (this.stopped) return;
        this.timer = setTimeout(loop, this.delay);
        this.timer.unref();
      });
    };
    loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

interface BatchLine {
  offset: number;
  /** Bytes of the line, newline included. */
  len: number;
  /** sha256 of the line without its newline. */
  sha: string;
  value: unknown;
  ts?: number;
}

const HEAD_BYTES = 4096;

/** The head fingerprint to store with a cursor at `offset` (`{}` when the file cannot be read). */
function headOf(abs: string, offset: number): { head?: { len: number; sha: string } } {
  const len = Math.min(HEAD_BYTES, offset);
  if (len <= 0) return {};
  let fd: number;
  try {
    fd = openSync(abs, 'r');
  } catch {
    return {};
  }
  try {
    const buf = Buffer.alloc(len);
    return readSync(fd, buf, 0, len, 0) === len ? { head: { len, sha: sha256(buf) } } : {};
  } finally {
    closeSync(fd);
  }
}

/** Whether the file still starts with the bytes the cursor saw (a cursor without a fingerprint, from an older daemon, holds). */
function headHolds(abs: string, cur: Cursor): boolean {
  if (cur.head === undefined) return true;
  let fd: number;
  try {
    fd = openSync(abs, 'r');
  } catch {
    return true;
  }
  try {
    const buf = Buffer.alloc(cur.head.len);
    return readSync(fd, buf, 0, buf.length, 0) === buf.length && sha256(buf) === cur.head.sha;
  } finally {
    closeSync(fd);
  }
}

/** A non-broker file that is shorter than its cursor, or no longer starts as it did, is a replacement. */
function replacedUnderCursor(abs: string, cur: Cursor, size: number): boolean {
  return size < cur.offset || (cur.offset > 0 && !headHolds(abs, cur));
}

/** When a record happened, in ms: the audit trail's `ts`, a decision line's `at`, a broker call's ISO `start`; `null` when it has none. */
export function stampOf(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  for (const k of ['ts', 'at', 'start']) {
    const x = v[k];
    if (typeof x === 'number' && Number.isFinite(x)) return x;
    if (typeof x === 'string') {
      const t = Date.parse(x);
      if (!Number.isNaN(t)) return t;
    }
  }
  return null;
}

/** Whether the bytes just before the cursor are still the last line shipped (a rewritten file moves them). */
export function anchorHolds(abs: string, cur: { offset: number; anchor?: { len: number; sha: string } }, size: number): boolean {
  if (cur.anchor === undefined || size < cur.offset || cur.anchor.len > cur.offset) return false;
  let fd: number;
  try {
    fd = openSync(abs, 'r');
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(cur.anchor.len);
    return readSync(fd, buf, 0, buf.length, cur.offset - cur.anchor.len) === buf.length && sha256(buf.subarray(0, buf.length - 1)) === cur.anchor.sha;
  } finally {
    closeSync(fd);
  }
}

/** The offset after the last copy of the anchor line in the file, or 0 when it is gone. Streams the file in pieces (a ledger can be large). */
export function relocateAnchor(abs: string, cur: { anchor?: { len: number; sha: string } }): number {
  if (cur.anchor === undefined) return 0;
  let fd: number;
  try {
    fd = openSync(abs, 'r');
  } catch {
    return 0;
  }
  try {
    const buf = Buffer.alloc(MAX_BATCH_BYTES);
    let carry: Buffer = Buffer.alloc(0);
    let pos = 0; // file offset of the start of `carry`
    let found = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos + carry.length);
      if (n <= 0) break;
      let text: Buffer = carry.length > 0 ? Buffer.concat([carry, buf.subarray(0, n)]) : Buffer.from(buf.subarray(0, n));
      let start = 0;
      for (let i = text.indexOf(0x0a); i !== -1; i = text.indexOf(0x0a, start)) {
        if (sha256(text.subarray(start, i)) === cur.anchor.sha) found = pos + i + 1;
        start = i + 1;
      }
      pos += start;
      text = text.subarray(start);
      carry = Buffer.from(text);
    }
    return found;
  } finally {
    closeSync(fd);
  }
}

/** Complete (newline-ended, non-blank) lines from `from` to the end of the file, counted in pieces: never the file in memory. */
export function countLinesFrom(abs: string, from: number): number {
  let fd: number;
  try {
    fd = openSync(abs, 'r');
  } catch {
    return 0;
  }
  try {
    const buf = Buffer.alloc(MAX_BATCH_BYTES);
    let pos = from;
    let lines = 0;
    let blank = true; // the current line holds only whitespace so far
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) {
        const c = buf[i] as number;
        if (c === 0x0a) {
          if (!blank) lines += 1;
          blank = true;
        } else if (blank && c !== 0x20 && c !== 0x09 && c !== 0x0d) blank = false;
      }
      pos += n;
    }
    return lines;
  } finally {
    closeSync(fd);
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Length (newline included) and sha256 of the line starting at `offset`, read in pieces; `null` when it has no newline yet. */
function measureLongLine(fd: number, offset: number): { len: number; sha: string } | null {
  const hash = createHash('sha256');
  const buf = Buffer.alloc(MAX_BATCH_BYTES);
  let pos = offset;
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, pos);
    if (n <= 0) return null;
    const nl = buf.subarray(0, n).indexOf(0x0a);
    if (nl !== -1) {
      hash.update(buf.subarray(0, nl));
      return { len: pos - offset + nl + 1, sha: hash.digest('hex') };
    }
    hash.update(buf.subarray(0, n));
    pos += n;
  }
}

/** Text safe to log: URL userinfo to the last `@` of the run of non-space text. */
export function redact(text: string): string {
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)\S*@/g, '$1***@');
}

let active: AuditShipper | null = null;

/** The daemon's running shipper (for diagnostics); `null` when none runs (local daemon, old engine). */
export function setActiveShipper(s: AuditShipper | null): void {
  active = s;
}
export function stopActiveShipper(): void {
  active?.stop();
}
export function activeShipperStatus(): ShipperStatus | null {
  return active === null ? null : active.getStatus();
}

/** How long unshipped records may wait before diagnostics warns: the shipper normally lands them within seconds. */
export const SHIPPER_LAG_WARN_MS = 2 * 60_000;
