/**
 * What the team-audit read tells the caller when the engine's read throws (crew#2155). The engine refuses a request it cannot
 * serve (a window over 400 days, a bad cursor): that is the caller's to fix, 400 with the (scrubbed) reason. Anything else is
 * the store: unreachable, refusing the login, timing out: 503 with a fixed message, because an engine message can carry a
 * libpq `host=... password=...` string that no URL scrub would catch.
 */

const STORE_TROUBLE = /connect|connection|refused|timeout|timed out|unreachable|resolve|ENOTFOUND|ECONN|authentication|password|tls|ssl|role |database |server closed|pool/i;
const BAD_REQUEST = /window|400 days|cursor|since|until|limit|unknown team record kind|invalid|bad request|too (long|many|large)/i;

export function classifyTeamAuditError(err: unknown): { status: 400 | 503; message: string } {
  const text = err instanceof Error ? err.message : String(err);
  if (BAD_REQUEST.test(text) && !STORE_TROUBLE.test(text)) {
    return { status: 400, message: text.replace(/[a-z]+:\/\/\S+/gi, '<url>').replace(/(password|pwd|passwd)\s*=\s*\S+/gi, '$1=***').slice(0, 300) };
  }
  return { status: 503, message: 'the team store could not be read right now (unreachable or refusing the connection); the daemon is up, try again shortly' };
}
