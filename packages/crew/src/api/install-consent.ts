/**
 * The consented install step's identity (crew#2169).
 *
 * A governed editor-plugin or MCP-server job ends in a Tool unit behind a `consent_before` gate: garden's
 * `scripts/editor/install.py` (or `scripts/mcp/install.py`) `--from-run`, run by the engine after the person chose
 * "Install for this daemon". The script registers with its own daemon over `$WICKED_CREW_URL`. Under
 * `WICKED_CREW_AUTH=required` that daemon refused it (401): the engine hands a generic Tool unit no bearer, and the
 * install routes are a human operator's.
 *
 * The fix mints NOTHING: no bearer is put in any process's environment, argv, files or logs. The consent IS the
 * authority, and the engine holds the record of it. The step names itself with the three run variables the engine
 * already hands every Tool unit (`WICKED_RUN_ID`, `WICKED_RUN_UNIT`, `WICKED_CONSENT_CHOICE`), sent as headers, and
 * crew re-checks the protected fact at the point of use, from the engine, on every call:
 *
 *  1. the peer is this machine (the socket's own address, never a forwarded header);
 *  2. the request is one of the few install routes of the matching install script (a table, never a prefix);
 *  3. the run is live (not waiting on a person, not finished) and the named unit is an unfinished Tool unit whose
 *     command IS that install script with `--from-run`;
 *  4. the unit's recorded consent choice equals the one presented (the engine writes it only for a choice the
 *     person's answer named, and rewrites it on every answer, so a retry never rides an old choice);
 *  5. each route is allowed a fixed number of times per consent (the editor install once), so a replay is refused.
 *
 * The caller then acts as a consent-scoped human operator for exactly those routes. Honest limit: a process on this
 * machine that already knows a live run id, its unit number and the offered choice id can use the same few routes
 * inside that one window; under `auth=off` every same-uid caller can do that anyway, and a stolen bearer would have
 * been strictly worse (it works anywhere, for everything, until revoked).
 */

import type { FastifyRequest } from 'fastify';

import type { Actor, SessionView } from '../core/types.js';
import { API_PREFIX } from './api-prefix.js';

/** The three headers the install step sends (its own run variables; none is a secret). */
export const CONSENT_RUN_HEADER = 'x-wicked-run';
export const CONSENT_UNIT_HEADER = 'x-wicked-unit';
export const CONSENT_CHOICE_HEADER = 'x-wicked-consent';

type Family = 'editor' | 'mcp';

/** The routes a consented install step may call, with how many times each may be called for one consent. */
const ROUTES: ReadonlyMap<string, { family: Family; max: number }> = new Map([
  [`POST ${API_PREFIX}/editors`, { family: 'editor', max: 1 }],
  // garden's mcp installer reads the registry twice (before staging, again right before the save), previews once, saves once.
  [`GET ${API_PREFIX}/mcp/servers`, { family: 'mcp', max: 2 }],
  [`POST ${API_PREFIX}/mcp/servers/preview`, { family: 'mcp', max: 1 }],
  [`POST ${API_PREFIX}/mcp/servers`, { family: 'mcp', max: 1 }],
]);

const SCRIPT: Record<Family, RegExp> = {
  editor: /scripts\/editor\/install\.py\b/u,
  mcp: /scripts\/mcp\/install\.py\b/u,
};

/** The statuses of a run whose Tool unit may be running now (a run waiting on a person, or finished, is not). */
const LIVE_RUN = new Set(['executing', 'distributing']);
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const RUN_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const CHOICE = /^[A-Za-z0-9_-]{1,64}$/u;
/** The longest a consent's uses are remembered (the daemon's own conformance run alone may take 300 s). */
const USE_TTL_MS = 30 * 60_000;

export type ConsentVerdict = { actor: Actor } | { refused: string } | null;

export interface InstallConsentOptions {
  /** One run as the engine records it, or undefined when it has none (the adapter's `runView`). */
  runView(runId: string): Promise<SessionView | undefined>;
  /** (tests) The clock. */
  now?: () => number;
  /** A line for the daemon's log. Never carries a header value. */
  log?: (line: string) => void;
}

function one(v: string | string[] | undefined): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

export class InstallConsent {
  private readonly uses = new Map<string, { count: number; at: number }>();
  private readonly now: () => number;

  constructor(private readonly opts: InstallConsentOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Who is this unauthenticated request? `null` when it does not claim to be an install step (the caller goes on to the
   * ordinary 401); `{ refused }` when it claims to be one and is not (a 403, nothing runs); `{ actor }` when the
   * engine's own record backs it.
   */
  async identify(req: FastifyRequest, method: string, path: string): Promise<ConsentVerdict> {
    const run = one(req.headers[CONSENT_RUN_HEADER]);
    const unitRaw = one(req.headers[CONSENT_UNIT_HEADER]);
    const choice = one(req.headers[CONSENT_CHOICE_HEADER]);
    if (run === null && unitRaw === null && choice === null) return null;
    const route = ROUTES.get(`${method.toUpperCase()} ${path}`);
    if (route === undefined) return { refused: 'a consented install step may call only the install routes' };
    if (run === null || unitRaw === null || choice === null || !RUN_ID.test(run) || !/^\d{1,6}$/u.test(unitRaw) || !CHOICE.test(choice)) {
      return { refused: 'the install step must name its run, unit and consent choice' };
    }
    // A request a proxy relayed carries the marks of it; the step itself connects straight to the daemon.
    const relayed = ['x-forwarded-for', 'forwarded', 'x-real-ip'].some((h) => req.headers[h] !== undefined);
    if (relayed || !LOOPBACK.has(req.socket.remoteAddress ?? '')) return { refused: 'a consented install step runs on the daemon\'s own machine' };
    const ord = Number(unitRaw);
    let view: SessionView | undefined;
    try {
      view = await this.opts.runView(run);
    } catch {
      return { refused: 'the engine could not confirm the consent, so nothing was changed; try again' };
    }
    const unit = view?.units.find((u) => u.ord === ord);
    const cmd = Array.isArray(unit?.tool_cmd) ? unit.tool_cmd.join(' ') : '';
    const recorded = (unit as { consent_choice?: unknown } | undefined)?.consent_choice;
    const key = `${run}\u0000${ord}\u0000${choice}`;
    const live =
      view !== undefined &&
      unit !== undefined &&
      LIVE_RUN.has(view.session.status) &&
      (unit.status === 'pending' || unit.status === 'distributed') &&
      SCRIPT[route.family].test(cmd) &&
      /--from-run\b/u.test(cmd) &&
      recorded === choice;
    if (!live) {
      this.forget(key);
      return { refused: 'no consented install is running for that run and unit' };
    }
    const routeKey = `${key}\u0000${method.toUpperCase()} ${path}`;
    const used = this.live(routeKey);
    if (used >= route.max) return { refused: 'this consent was already used for that install call' };
    this.uses.set(routeKey, { count: used + 1, at: this.now() });
    this.opts.log?.(`[install-consent] ${method.toUpperCase()} ${path.slice(API_PREFIX.length)} authorised by the consent on run ${run} unit ${ord}`);
    return { actor: { id: `consent:${run}:${ord}`, kind: 'human', trust: 'operator' } };
  }

  private live(routeKey: string): number {
    const row = this.uses.get(routeKey);
    if (row === undefined) return 0;
    if (this.now() - row.at > USE_TTL_MS) {
      this.uses.delete(routeKey);
      return 0;
    }
    return row.count;
  }

  /** The unit is no longer running: its consent is over, so a later answer starts with no uses spent. */
  private forget(key: string): void {
    for (const k of [...this.uses.keys()]) if (k.startsWith(`${key}\u0000`)) this.uses.delete(k);
  }
}
