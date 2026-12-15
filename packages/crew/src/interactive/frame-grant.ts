/**
 * The document frame grant (crew#2216, the same family as the editor entry grant of crew#2213). The studio shows a
 * document version in an iframe: `GET /projects/:p/interactive/d/:doc/doc/:version`. A browser iframe navigation cannot
 * send an `Authorization` header, so on an auth-required daemon it would 401. With its bearer the studio asks
 * (`POST /projects/:p/interactive-frames/:doc/:version/grant`) for a URL that carries a grant instead.
 *
 * The grant is an HMAC over the exact request path (project, document and version in it), `GET` and an expiry, made with a
 * key born when the daemon started (a restart voids every grant). It carries no identity, opens no other path (not another
 * version, document, project or route), is good for {@link FRAME_GRANT_TTL_MS}, and is not a bearer. The bearer goes into
 * no URL, and `?access_token=` stays refused. Downloads and media (export files, recordings, a run's zip) need no grant:
 * the studio fetches them with its bearer and hands the browser a blob.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const FRAME_GRANT_TTL_MS = 60_000;
const KEY = randomBytes(32);

const mac = (path: string, exp: number): string => createHmac('sha256', KEY).update(`frame\0GET\0${path}\0${exp}`).digest('base64url');

/** The one path shape a frame grant can name. A document slug and a plain version number: nothing else. */
export const FRAME_PATH = /^\/api\/v1\/projects\/[^/?#]+\/interactive\/d\/[a-z0-9][a-z0-9-]{0,63}\/doc\/[1-9][0-9]{0,8}$/;
export const FRAME_DOC = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const FRAME_VERSION = /^[1-9][0-9]{0,8}$/;

/** The route `routeShape` gives the interactive proxy's wildcard: where a frame request arrives. */
export const FRAME_ROUTE_SHAPE = '/api/v1/projects/x/interactive/x';

/** A grant for `GET <path>`: `<exp>.<hmac>`. Refuses (throws) a path that is not a document frame. */
export function mintFrameGrant(path: string, now: number = Date.now()): string {
  if (!FRAME_PATH.test(path)) throw new Error('not a document frame path');
  const exp = now + FRAME_GRANT_TTL_MS;
  return `${exp}.${mac(path, exp)}`;
}

/** True only for an unexpired grant minted by this process for exactly this path. */
export function verifyFrameGrant(grant: unknown, path: string, now: number = Date.now()): boolean {
  if (typeof grant !== 'string' || grant.length > 128 || !FRAME_PATH.test(path)) return false;
  const m = /^([0-9]{1,16})\.([A-Za-z0-9_-]{1,64})$/.exec(grant);
  if (m === null) return false;
  const exp = Number(m[1]);
  if (!Number.isSafeInteger(exp) || exp <= now) return false;
  const given = Buffer.from(m[2]!);
  const want = Buffer.from(mac(path, exp));
  return given.length === want.length && timingSafeEqual(given, want);
}

/** The request target with every `grant` parameter taken out (the name compared as the router decodes it, so `%67rant`
 *  is one too), whoever made the request: the bridge never sees a grant. Other bytes of the query are kept as sent. */
export function withoutGrant(target: string): string {
  const q = target.indexOf('?');
  if (q < 0) return target;
  const isGrant = (p: string): boolean => {
    const name = p.split('=')[0]!.replace(/\+/g, ' ');
    try { return decodeURIComponent(name).toLowerCase() === 'grant'; } catch { return /^grant$/i.test(name); }
  };
  const kept = target.slice(q + 1).split('&').filter((p) => !isGrant(p));
  return kept.length > 0 ? `${target.slice(0, q)}?${kept.join('&')}` : target.slice(0, q);
}
