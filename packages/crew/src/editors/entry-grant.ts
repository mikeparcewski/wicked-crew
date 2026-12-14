/**
 * The editor entry grant (crew#2213). A browser iframe navigation cannot send an `Authorization` header, so on an
 * auth-required daemon the studio asks (with its bearer, `POST /editors/:id/:version/entry-grant`) for a URL that
 * carries a short-lived grant instead. The grant opens exactly one thing: `GET /editors/:id/:version/entry` for that
 * one editor, that one version and that one bundle hash, for {@link ENTRY_GRANT_TTL_MS}. It is an HMAC over those
 * facts with a key made when the daemon started (a restart voids every grant), so it carries no identity, opens no
 * other route and cannot be turned into a bearer. The person's bearer never goes into a URL.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const ENTRY_GRANT_TTL_MS = 60_000;
const KEY = randomBytes(32);

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
const sign = (body: string): string => createHmac('sha256', KEY).update(body).digest('base64url');

/** A grant for one editor build: `<b64 json {id,v,sha,exp}>.<hmac>`. */
export function mintEntryGrant(id: string, version: string, sha256: string, now: number = Date.now()): string {
  const body = b64(JSON.stringify({ id, v: version, sha: sha256, exp: now + ENTRY_GRANT_TTL_MS }));
  return `${body}.${sign(body)}`;
}

/** True only for an unexpired grant minted by this process for exactly this editor, version and bundle hash. */
export function verifyEntryGrant(grant: unknown, id: string, version: string, sha256: unknown, now: number = Date.now()): boolean {
  if (typeof grant !== 'string' || typeof sha256 !== 'string' || grant.length > 1024) return false;
  const dot = grant.indexOf('.');
  if (dot < 1) return false;
  const body = grant.slice(0, dot);
  const given = Buffer.from(grant.slice(dot + 1));
  const want = Buffer.from(sign(body));
  if (given.length !== want.length || !timingSafeEqual(given, want)) return false;
  try {
    const c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { id?: unknown; v?: unknown; sha?: unknown; exp?: unknown };
    return c.id === id && c.v === version && c.sha === sha256 && typeof c.exp === 'number' && c.exp > now;
  } catch {
    return false;
  }
}

/** The route the grant opens, in the shape `routeShape` gives a matched route. */
export const ENTRY_ROUTE_SHAPE = '/api/v1/editors/x/x/entry';
