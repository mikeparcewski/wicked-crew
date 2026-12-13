/**
 * The consented install step's identity (crew#2169).
 *
 * A governed editor-plugin or MCP-server job ends in a Tool unit behind a `consent_before` gate: garden's
 * `scripts/editor/install.py` (or `scripts/mcp/install.py`) `--from-run`, run by the engine after the person chose
 * "Install for this daemon". The script registers with its own daemon over `$WICKED_CREW_URL`. Under
 * `WICKED_CREW_AUTH=required` that daemon refused it (401): the install routes are a human operator's, and the step
 * held no credential.
 *
 * The step now holds the engine's own per-unit capability (`WICKED_MCP_TOKEN`: minted for that one attempt of that one
 * unit, bound to it by the engine, revoked when the unit ends; wicked-core arms it for an install Tool unit as it does
 * for an Apps check). The script sends it in `x-wicked-unit-token`, never `Authorization`, so it is no bearer and no
 * operator token: crew sends it to the engine to name the unit (`resolveEstateScope`) and never stores or logs it. Crew
 * mints nothing and nothing is written to any file. On every call crew then re-checks the protected fact from the engine:
 *
 *  1. the engine names a unit for the token (a revoked or unknown token names none);
 *  2. the request is one of the few install routes of the matching install script (a table, never a prefix) and the
 *     peer is the daemon's own machine;
 *  3. the run is live (not waiting on a person, not finished) and the unit is an unfinished Tool unit whose command is
 *     exactly the shipped preset's install command for that family, with a recorded consent choice of the plan's shape
 *     (the engine writes it only for a choice the person's answer named). Honest limit: the grant is route-scoped, not
 *     content-scoped: crew does not compare the pack or server spec in the request to what was shown, so garden's own
 *     staging and digest check is the validator of the content;
 *  4. each route is allowed a fixed number of times per token (the editor install once), so a replay is refused.
 *
 * The caller then acts as a consent-scoped human operator for exactly those routes. A caller that has no unit token (an
 * observer reading run ids, a remote host, a process that only knows the run and its choice) is not identified.
 */

import { createHash } from 'node:crypto';

import type { FastifyRequest } from 'fastify';

import type { Actor, SessionView } from '../core/types.js';
import { API_PREFIX } from './api-prefix.js';

/** The header the install step sends its unit's capability in (never `Authorization`: it is no operator bearer). */
export const UNIT_TOKEN_HEADER = 'x-wicked-unit-token';

type Family = 'editor' | 'mcp';

/** The routes a consented install step may call, with how many times each may be called for one consent. */
const ROUTES: ReadonlyMap<string, { family: Family; max: number }> = new Map([
  [`POST ${API_PREFIX}/editors`, { family: 'editor', max: 1 }],
  // garden's mcp installer reads the registry twice (before staging, again right before the save), previews once, saves once.
  [`GET ${API_PREFIX}/mcp/servers`, { family: 'mcp', max: 2 }],
  [`POST ${API_PREFIX}/mcp/servers/preview`, { family: 'mcp', max: 1 }],
  [`POST ${API_PREFIX}/mcp/servers`, { family: 'mcp', max: 1 }],
]);

/**
 * The ONE command each family's consented install unit has, exactly as wicked-core's shipped presets write it
 * (`src/presets/editor-plugin.json` and `mcp-server.json`, phase `install`): `bash -c 'exec "$WICKED_GARDEN_ROOT/scripts/wicked-garden"
 * run scripts/<family>/install.py --from-run --target "$WICKED_CONSENT_CHOICE" --json'`. Anchored, three argv words: a command that only
 * mentions the script (an echo, a longer flag, another path) is not it. The `${VAR:?message}` texts are the preset's own words.
 */
const SCRIPT_RE: Record<Family, RegExp> = {
  editor: /^exec "\$\{WICKED_GARDEN_ROOT:\?[^}"]*\}\/scripts\/wicked-garden" run scripts\/editor\/install\.py --from-run --target "\$\{WICKED_CONSENT_CHOICE:\?[^}"]*\}" --json$/u,
  mcp: /^exec "\$\{WICKED_GARDEN_ROOT:\?[^}"]*\}\/scripts\/wicked-garden" run scripts\/mcp\/install\.py --from-run --target "\$\{WICKED_CONSENT_CHOICE:\?[^}"]*\}" --json$/u,
};

function isInstallUnitCmd(family: Family, cmd: readonly string[] | null | undefined): boolean {
  return Array.isArray(cmd) && cmd.length === 3 && cmd[0] === 'bash' && cmd[1] === '-c' && SCRIPT_RE[family].test(cmd[2] ?? '');
}

/** The choice ids a consent plan offers: editor `daemon`/`daemon-off` with the plan's digest; MCP `worker`/`operator` (garden's `--target`). */
const CHOICE_RE: Record<Family, RegExp> = {
  editor: /^(?:daemon|daemon-off)_[A-Za-z0-9_-]{21}$/u,
  mcp: /^(?:worker|operator)(?:_[A-Za-z0-9_-]+)?$/u,
};

/** The statuses of a run whose Tool unit may be running now (a run waiting on a person, or finished, is not). */
const LIVE_RUN = new Set(['executing', 'distributing']);
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const TOKEN = /^[A-Za-z0-9._~+/=-]{8,512}$/u;
/** The most spent allowances remembered; the oldest go first. A spent token is never forgotten by age (a unit can outlive any TTL). */
const MAX_USES = 4096;

export type ConsentVerdict = { actor: Actor } | { refused: string } | null;

export interface InstallConsentOptions {
  /** The unit the engine bound the token to, or null when it names none (`resolveEstateScope`); a throw refuses too. */
  resolveUnit(token: string): Promise<{ runId: string; ord: number } | null>;
  /** One run as the engine records it, or undefined when it has none (the adapter's `runView`). */
  runView(runId: string): Promise<SessionView | undefined>;
  /** (tests) The clock. */
  now?: () => number;
  /** A line for the daemon's log. Never carries the token. */
  log?: (line: string) => void;
}

/** The engine's `resolveEstateScope` as the unit a token names: a refusal or an answer without a unit is no unit; no engine throws. */
export function installUnitResolver(resolve: ((requestJson: string) => Promise<string>) | null): InstallConsentOptions['resolveUnit'] {
  return async (token) => {
    if (resolve === null) throw new Error('no engine to ask');
    let raw: string;
    try {
      raw = await resolve(JSON.stringify({ token }));
    } catch (err) {
      if (/^invalid_token\b/u.test(err instanceof Error ? err.message : String(err))) return null;
      throw err;
    }
    const unit = (JSON.parse(raw) as { unit?: { runId?: unknown; ord?: unknown } }).unit;
    return typeof unit?.runId === 'string' && typeof unit.ord === 'number' ? { runId: unit.runId, ord: unit.ord } : null;
  };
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
   * Who is this unauthenticated request? `null` when it carries no unit token (the caller goes on to the ordinary
   * 401); `{ refused }` when it carries one and the engine's record does not back it (a 403, nothing runs); `{ actor }`
   * when it does.
   */
  async identify(req: FastifyRequest, method: string, path: string): Promise<ConsentVerdict> {
    const token = one(req.headers[UNIT_TOKEN_HEADER]);
    if (token === null) return null;
    const route = ROUTES.get(`${method.toUpperCase()} ${path}`);
    if (route === undefined) return { refused: 'a consented install step may call only the install routes' };
    if (!TOKEN.test(token)) return { refused: 'the install step\'s capability is malformed' };
    if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) return { refused: 'a consented install step runs on the daemon\'s own machine' };
    let named: { runId: string; ord: number } | null;
    let view: SessionView | undefined;
    try {
      named = await this.opts.resolveUnit(token);
      view = named === null ? undefined : await this.opts.runView(named.runId);
    } catch {
      return { refused: 'the engine could not confirm the consent, so nothing was changed; try again' };
    }
    const unit = named === null ? undefined : view?.units.find((u) => u.ord === named.ord);
    const recorded = (unit as { consent_choice?: unknown } | undefined)?.consent_choice;
    const live =
      named !== null &&
      view !== undefined &&
      unit !== undefined &&
      LIVE_RUN.has(view.session.status) &&
      (unit.status === 'pending' || unit.status === 'distributed' || unit.status === 'rejected') &&
      isInstallUnitCmd(route.family, unit.tool_cmd) &&
      typeof recorded === 'string' &&
      CHOICE_RE[route.family].test(recorded);
    if (!live || named === null) return { refused: 'no consented install is running for that unit' };
    this.sweep();
    const routeKey = `${createHash('sha256').update(token).digest('hex')}\u0000${method.toUpperCase()} ${path}`;
    const used = this.uses.get(routeKey)?.count ?? 0;
    if (used >= route.max) return { refused: 'this consent was already used for that install call' };
    this.uses.delete(routeKey);
    this.uses.set(routeKey, { count: used + 1, at: this.now() });
    this.opts.log?.(`[install-consent] ${method.toUpperCase()} ${path.slice(API_PREFIX.length)} authorised by the consent on run ${named.runId} unit ${named.ord}`);
    return { actor: { id: `consent:${named.runId}:${named.ord}`, kind: 'human', trust: 'operator' } };
  }

  /** Bound the map: the oldest entries go (insertion order), never by age. */
  private sweep(): void {
    for (const k of this.uses.keys()) {
      if (this.uses.size < MAX_USES) break;
      this.uses.delete(k);
    }
  }
}
