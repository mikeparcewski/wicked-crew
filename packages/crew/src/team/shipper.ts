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
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type TeamRecordKind = 'audit_record' | 'decision_line' | 'broker_call';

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
      if (/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}\.jsonl$/.test(n)) out.push({ file: `decisions/${n}`, kind: 'decision_line' });
    }
  } catch {
    /* no decisions yet */
  }
  out.push({ file: join('mcp', 'calls.ndjson').replace(/\\/g, '/'), kind: 'broker_call' });
  return out;
}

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

export class AuditShipper {
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly source: string;
  private cursors: CursorFile;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private running = false;
  private delay = 2_000;
  private status: ShipperStatus = { unshippedBytes: 0, oldestUnshippedTs: null, lastAckAt: null, lastError: null, deadLetters: 0, epochs: 0 };

  constructor(private readonly deps: ShipperDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((m) => console.warn(`[crew] ${m}`));
    this.source = this.loadSource();
    this.cursors = this.loadCursors();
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
  idOf(file: string, epoch: number, offset: number): string {
    return `${this.source}${epoch > 0 ? `.e${epoch}` : ''}/${file}/${offset}`;
  }

  /**
   * One pass over every file. Resolves `'idle'` (nothing to ship), `'shipped'`, or `'failed'` (the engine could not store a batch:
   * the offsets did not move). Never throws.
   */
  async tick(): Promise<'idle' | 'shipped' | 'failed'> {
    if (this.running) return 'idle';
    this.running = true;
    try {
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
        if (size < cur.offset) {
          // Replaced or truncated: a new epoch, never an overwrite of what the team store holds.
          cur = { offset: 0, epoch: cur.epoch + 1 };
          this.cursors.files[src.file] = cur;
          this.status.epochs += 1;
          this.log(`${src.file} is shorter than its shipped offset: shipping it again as epoch ${cur.epoch} (the team store keeps the earlier records)`);
          this.saveCursors();
        }
        // Drain this file, a batch at a time, until it is caught up or a batch fails.
        for (;;) {
          const batch = this.readBatch(abs, cur.offset);
          if (batch === null || batch.lines.length === 0) break;
          const records = batch.lines.map((l) => ({ id: this.idOf(src.file, cur.epoch, l.offset), line: l.value }));
          try {
            const report = await this.shipWithIsolation(src, records);
            void report;
          } catch (err) {
            this.status.lastError = redact(err instanceof Error ? err.message : String(err));
            this.delay = Math.min(this.delay * 2, 60_000);
            const left = size - cur.offset;
            unshipped += left;
            const ts = batch.lines[0]?.ts;
            if (typeof ts === 'number' && (oldest === null || ts < oldest)) oldest = ts;
            this.status.unshippedBytes = unshipped;
            this.status.oldestUnshippedTs = oldest;
            return 'failed';
          }
          cur = { offset: batch.end, epoch: cur.epoch };
          this.cursors.files[src.file] = cur;
          this.saveCursors();
          this.status.lastAckAt = this.now();
          this.status.lastError = null;
          this.delay = 2_000;
          shipped = true;
        }
        unshipped += Math.max(0, size - cur.offset);
      }
      this.status.unshippedBytes = unshipped;
      this.status.oldestUnshippedTs = oldest;
      return shipped ? 'shipped' : 'idle';
    } finally {
      this.running = false;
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
        if (rec !== undefined) {
          appendFileSync(this.path(DEAD_FILE), `${JSON.stringify({ id: rec.id, kind: src.kind, reason: why, at: this.now() })}\n`, { mode: 0o600 });
          this.status.deadLetters += 1;
        }
      }
      batch = batch.filter((_, i) => !bad.has(i));
    }
    if (batch.length > 0) throw new Error('the engine kept rejecting records after they were isolated');
  }

  /** Complete lines from `offset`, at most a batch; `end` is the offset after the last complete line. */
  private readBatch(abs: string, offset: number): { lines: Array<{ offset: number; value: unknown; ts?: number }>; end: number } | null {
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
      const lines: Array<{ offset: number; value: unknown; ts?: number }> = [];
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
            value = { malformed: true, raw: text.slice(0, 4096) };
          }
          const ts = (value as { ts?: unknown } | null)?.ts;
          lines.push({ offset: offset + start, value, ...(typeof ts === 'number' ? { ts } : {}) });
        }
        start = i + 1;
        consumed = start;
      }
      // A first line longer than the buffer would never complete: ship it as malformed so the shipper cannot wedge.
      if (lines.length === 0 && consumed === 0 && n === MAX_BATCH_BYTES) {
        const text = chunk.toString('utf8');
        return { lines: [{ offset, value: { malformed: true, raw: text.slice(0, 4096) } }], end: offset + n };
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

/** Text safe to log: URL userinfo to the last `@` of the run of non-space text. */
export function redact(text: string): string {
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)\S*@/g, '$1***@');
}

let active: AuditShipper | null = null;

/** The daemon's running shipper (for diagnostics); `null` when none runs (local daemon, old engine). */
export function setActiveShipper(s: AuditShipper | null): void {
  active = s;
}
export function activeShipperStatus(): ShipperStatus | null {
  return active === null ? null : active.getStatus();
}

/** How long unshipped records may wait before diagnostics warns: the shipper normally lands them within seconds. */
export const SHIPPER_LAG_WARN_MS = 2 * 60_000;
