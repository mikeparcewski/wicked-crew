/**
 * crew#2024 item 2: what a reader answers when the engine cannot vouch for a run's history.
 *
 * Since wicked-core#2052 (core-ts 0.18.0) `runEvents` either resolves the run's complete history (holes as
 * `eventLogGap` entries) or REJECTS: the log writer did not drain within its bound, the log exists and cannot be
 * read, or records were lost and the file does not mark them yet. The adapter passes the rejection through
 * (`null` stays "no binding", `[]` stays "nothing recorded"). A rejection is "cannot tell now": never "nothing
 * happened", never a 500, and nothing derived from it is kept (the crew#1880 run-facts rule).
 */

/** The wire code every "cannot tell" answer about one run's history carries. */
export const HISTORY_UNREADABLE = 'history_unreadable';

/** One wording for every surface: which run, the engine's reason, and that it is not a fact about the run. */
export function historyUnreadableMessage(runId: string, cause: unknown): string {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return `the event log of run ${runId} cannot be read now (${reason}); retry. This says nothing about what the run did.`;
}

/** The 503 body a route answers with. */
export function historyUnreadableBody(runId: string, cause: unknown): { code: typeof HISTORY_UNREADABLE; error: string } {
  return { code: HISTORY_UNREADABLE, error: historyUnreadableMessage(runId, cause) };
}

/** A fold over several runs' logs stops at the first it cannot read, naming it (its route answers 503). */
export class RunHistoryUnreadable extends Error {
  readonly code = HISTORY_UNREADABLE;
  constructor(readonly runId: string, cause: unknown) {
    super(historyUnreadableMessage(runId, cause));
    this.name = 'RunHistoryUnreadable';
  }
}

/** `read(runId)`, with a rejection turned into {@link RunHistoryUnreadable} for that run. */
export async function readRunHistory<T>(runId: string, read: (runId: string) => Promise<T>): Promise<T> {
  try {
    return await read(runId);
  } catch (err) {
    throw err instanceof RunHistoryUnreadable ? err : new RunHistoryUnreadable(runId, err);
  }
}

/**
 * crew#2044 (and crew#2024 item 1): lost records in a history that resolved.
 *
 * wicked-core's log writer (src/event_log.rs, core#2051) turns records it failed to write into ONE `eventLogGap` record
 * (`session`, `reason: 'writeFailed'`, `dropped`, and the `seq`/`ts` of the LAST lost record), written into the file
 * right before the next record that lands. So a lost record's `ts` is at most its gap's, and it sat, in file order, just
 * before the gap. Unlike a rejection (transient: retry), a gap is permanent: reading the log again never fills it.
 *
 * The one rule: a reader whose answer rests on records a gap could hide asks {@link lostFrom} for that range and gives
 * its own existing "unknown" / "cannot tell" answer. Nothing derived from a gapped range is kept as final (crew#1880).
 * A reader that only shows the log passes the gap through.
 */
export const EVENT_LOG_GAP = 'eventLogGap';

/** One `eventLogGap` record, read loosely. */
export interface LostRecords {
  ts: number;
  seq: number | null;
  dropped: number | null;
}

/** The gaps that could hide a record at or after `fromTs` (a gap whose `ts` is at least `fromTs`), in log order.
 *  The default range is the whole log. */
export function lostFrom(events: ReadonlyArray<unknown> | null | undefined, fromTs = Number.NEGATIVE_INFINITY): LostRecords[] {
  const out: LostRecords[] = [];
  for (const e of events ?? []) {
    if (typeof e !== 'object' || e === null) continue;
    const r = e as Record<string, unknown>;
    if (r['type'] !== EVENT_LOG_GAP) continue;
    // A gap with no readable `ts` could hide anything: it is in every range.
    const ts = typeof r['ts'] === 'number' && Number.isFinite(r['ts']) ? r['ts'] : Number.POSITIVE_INFINITY;
    if (ts < fromTs) continue;
    out.push({
      ts,
      seq: typeof r['seq'] === 'number' ? r['seq'] : null,
      dropped: typeof r['dropped'] === 'number' ? r['dropped'] : null,
    });
  }
  return out;
}

/** One wording for a gapped history: which run, how much was lost, and that it is permanent (no "retry"). */
export function lostRecordsMessage(runId: string, gaps: readonly LostRecords[]): string {
  const counted = gaps.every((g) => g.dropped !== null);
  const n = gaps.reduce((a, g) => a + (g.dropped ?? 0), 0);
  const what = counted ? `${n} record${n === 1 ? '' : 's'}` : 'records';
  return `the event log of run ${runId} lost ${what} (eventLogGap): what the run did there cannot be told, now or on a re-read.`;
}

/** A history with a gap in the range a reader rests on: thrown into the reader's existing "cannot tell" path
 *  ({@link RunHistoryUnreadable}, same wire code), with the gap's own wording. */
export class RunHistoryLost extends RunHistoryUnreadable {
  constructor(runId: string, readonly gaps: readonly LostRecords[]) {
    super(runId, new Error('lost records'));
    this.message = lostRecordsMessage(runId, gaps);
    this.name = 'RunHistoryLost';
  }
}

/** `events` unchanged, or a {@link RunHistoryLost} thrown when a gap could hide a record at or after `fromTs`. */
export function wholeFrom<T extends ReadonlyArray<unknown> | null>(runId: string, events: T, fromTs?: number): T {
  const gaps = lostFrom(events, fromTs);
  if (gaps.length > 0) throw new RunHistoryLost(runId, gaps);
  return events;
}
