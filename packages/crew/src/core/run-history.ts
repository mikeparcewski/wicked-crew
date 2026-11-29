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
