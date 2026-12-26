/**
 * The daemon's identity/actor seam (task #88, locked decision #6).
 *
 * LOCAL IS SACRED: the default deployment stays exactly what it was — a
 * 127.0.0.1-bound daemon with loopback CORS and NO auth, where every request
 * implicitly acts as the full-trust local operator. Nothing in this module
 * runs a verifier, reads a token file, or changes a response in that mode; it
 * only pins ONE actor shape onto the request so downstream code (audit trail,
 * bus events, gate decisions) never branches on "was there auth".
 *
 * TEAM/HOSTED REQUIRES AUTH: `WICKED_RUNTIME=team` or `WICKED_CREW_AUTH=required`
 * arms a bearer-token check on `/api/v1/*` and the `/ws` upgrade paths.
 * Verification is pluggable behind {@link TokenVerifier}; v1 ships the static
 * workload-token verifier (hashed-at-rest file, {@link loadTokenFile}) and the
 * OIDC verifier ({@link OidcConfig} + {@link createOidcVerifier}, crew#249):
 * JWTs checked against the issuer's JWKS (discovery or an explicit `jwksUri`),
 * `iss`/`aud`/expiry enforced. A malformed OIDC config fails the boot loudly
 * rather than running with a verifier that was never configured.
 *
 * Deny semantics: missing/unknown token in required mode → 401 (with
 * `WWW-Authenticate: Bearer`); an authenticated actor below a route's rung on
 * the trust ladder → 403. The ladder is {@link requiredTrust} — minimal and
 * documented (docs/auth.md), not a per-route registry.
 */

import { ENTRY_ROUTE_SHAPE, verifyEntryGrant } from '../editors/entry-grant.js';
import { FRAME_ROUTE_SHAPE, verifyFrameGrant } from '../interactive/frame-grant.js';
import { BRIDGE_ACTOR, bridgeKeyOf, judgeBridgeCall, type BridgeGate } from '../interactive/bridge-credential.js';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { constants, createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Actor, ActorKind, TrustLevel } from '../core/types.js';
import { type AddressPolicy, dialFetch, type DialOptions, exactRangesFor, validateAllowRanges } from '../sources/dialer.js';
import { API_PREFIX } from './api-prefix.js';
import type { InstallConsent } from './install-consent.js';
import { TokenStore } from './auth-tokens.js';

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * The authenticated actor — or {@link LOCAL_ACTOR} when auth is off. Set by
     * the identity hook for every request under `/api/v1` and `/ws`; routes
     * outside that scope (SPA assets) never read it. The two unit-token routes
     * ({@link isUnitTokenRoute}) are the one exception inside the scope: they
     * carry no actor, the body's capability token is their credential.
     */
    actor: Actor;
  }
}

export type AuthMode = 'required' | 'off';

/**
 * The implicit full-trust local operator. `admin` is the ladder's top rung —
 * the local single-operator deployment has exactly one human and no boundary
 * to enforce between that human and the daemon, so "full trust" and "admin"
 * are the same fact spelled once.
 */
export const LOCAL_ACTOR: Actor = Object.freeze({
  id: 'local',
  kind: 'human',
  trust: 'admin',
}) as Actor;

/** The caller an editor entry grant stands for: it may read that one bundle and nothing else. */
export const ENTRY_GRANT_ACTOR: Actor = Object.freeze({ id: 'editor-entry-grant', kind: 'system', trust: 'observer' }) as Actor;

/** The caller a document frame grant stands for (crew#2216): it may read that one rendered document version. */
export const FRAME_GRANT_ACTOR: Actor = Object.freeze({ id: 'doc-frame-grant', kind: 'system', trust: 'observer' }) as Actor;
const VIDEO_PALETTE_ACTOR: Actor = Object.freeze({ ...BRIDGE_ACTOR, trust: 'observer' });

const TRUST_RANK: Record<TrustLevel, number> = { observer: 0, operator: 1, admin: 2 };
const KINDS: ReadonlySet<string> = new Set<ActorKind>(['human', 'agent', 'system', 'plugin']);
const TRUSTS: ReadonlySet<string> = new Set<TrustLevel>(['observer', 'operator', 'admin']);

/** True when `actor` sits at or above `min` on the ladder. */
export function trustAtLeast(actor: Actor, min: TrustLevel): boolean {
  return TRUST_RANK[actor.trust] >= TRUST_RANK[min];
}

/**
 * Resolve the daemon's auth mode. DENY-DOMINANT: `WICKED_RUNTIME=team` forces
 * `required` and nothing can talk it back down — a team runtime with auth
 * switched off is exactly the silently-ungoverned state this seam exists to
 * prevent. Outside team runtime, `WICKED_CREW_AUTH` (`required`|`off`) is
 * explicit; unset means the local default, off.
 */
export function resolveAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  if (env['WICKED_RUNTIME']?.trim().toLowerCase() === 'team') return 'required';
  const explicit = env['WICKED_CREW_AUTH']?.trim().toLowerCase();
  if (explicit === undefined || explicit === '' || explicit === 'off') return 'off';
  if (explicit === 'required') return 'required';
  // An unknown value fails LOUD rather than defaulting to off: a typo'd
  // `WICKED_CREW_AUTH=reqired` silently running unauthenticated is the worst
  // possible reading of an operator's stated intent to authenticate.
  throw new Error(`WICKED_CREW_AUTH must be 'required' or 'off' (got '${explicit}')`);
}

// ── Token verification (pluggable) ────────────────────────────────────────────

/**
 * The verifier seam. A verifier resolves a presented bearer token to an
 * {@link Actor}, or `null` when the token is not one of its. Verifiers are
 * tried in order; the first non-null answer wins: the static workload-token
 * verifier, then the OIDC verifier when `auth.json` configures one
 * (docs/auth.md § "The OIDC seam").
 */
export interface TokenVerifier {
  /** Names the verifier in logs and errors (`static-tokens`, `oidc`). */
  readonly name: string;
  verify(token: string): Promise<Actor | null>;
}

/** Where the workload-token file lives unless overridden. */
export function defaultTokensPath(env: NodeJS.ProcessEnv = process.env): string {
  return env['WICKED_CREW_TOKENS'] ?? join(homedir(), '.config', 'wicked-crew', 'tokens.json');
}

/** One entry of `tokens.json` — the HASH of a token, never the token itself. */
export interface TokenFileEntry {
  /** Lowercase hex SHA-256 of the bearer token (64 chars). */
  sha256: string;
  actor: Actor;
  /** Operator note ("ci runner", "maria's laptop"); never used for decisions. */
  label?: string;
}

/** The sha256 of the static token a request authenticated with (never the token). Read when a WebSocket binds. */
const BEARER_HASH = new WeakMap<object, string>();
export function bearerHashOf(req: object): string | null {
  return BEARER_HASH.get(req) ?? null;
}

/** `sha256` hex of a presented token — the only form the daemon stores or compares. */
export function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Parse a tokens.json payload into a hash→actor map. FAILS CLOSED on any
 * malformed entry: a typo'd trust level that silently skipped its entry would
 * lock an operator out (or, worse, a hand-edit that half-parsed would demote
 * someone) with nothing saying so. The error names the entry index and field.
 */
export function parseTokenFile(json: string, source: string): Map<string, Actor> {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    throw new Error(`${source}: not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  const file = raw as { version?: unknown; tokens?: unknown };
  if (typeof file !== 'object' || file === null || !Array.isArray(file.tokens)) {
    throw new Error(`${source}: expected { "version": 1, "tokens": [...] }`);
  }
  if (file.version !== undefined && file.version !== 1) {
    throw new Error(`${source}: unsupported version ${JSON.stringify(file.version)} (this build reads version 1)`);
  }
  const map = new Map<string, Actor>();
  file.tokens.forEach((entry: unknown, i: number) => {
    const e = entry as Partial<TokenFileEntry>;
    const at = `${source}: tokens[${i}]`;
    if (typeof e?.sha256 !== 'string' || !SHA256_HEX.test(e.sha256)) {
      throw new Error(`${at}: 'sha256' must be 64 lowercase hex chars (sha256 of the token)`);
    }
    const a = e.actor as Partial<Actor> | undefined;
    if (typeof a?.id !== 'string' || a.id.length === 0 || a.id.length > 128) {
      throw new Error(`${at}: 'actor.id' must be a non-empty string (≤128 chars)`);
    }
    if (typeof a.kind !== 'string' || !KINDS.has(a.kind)) {
      throw new Error(`${at}: 'actor.kind' must be 'human' | 'agent' | 'system' | 'plugin'`);
    }
    if (typeof a.trust !== 'string' || !TRUSTS.has(a.trust)) {
      throw new Error(`${at}: 'actor.trust' must be 'observer' | 'operator' | 'admin'`);
    }
    // A plugin acts read-only (DES-PLUGIN-EVENTS §3.4): its one write, its own working-document section, is allowed
    // by kind at that route, never by trust. A token file that grants it more is refused.
    if (a.kind === 'plugin' && (a.trust !== 'observer' || !/^plugin:[a-z0-9]+(?:-[a-z0-9]+)*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(a.id))) {
      throw new Error(`${at}: a plugin actor is 'observer' trust with id 'plugin:<id>@<version>'`);
    }
    if (map.has(e.sha256)) {
      throw new Error(`${at}: duplicate token hash (also used by an earlier entry)`);
    }
    map.set(e.sha256, Object.freeze({ id: a.id, kind: a.kind, trust: a.trust }) as Actor);
  });
  return map;
}

/**
 * Load `tokens.json` from disk into a static verifier. A MISSING file is a
 * loud warning, not a boot failure: the daemon still starts and every request
 * 401s, which is the honest fail-closed posture (an unreachable daemon tells
 * the operator less than one that answers "no tokens are registered").
 * A PRESENT-but-malformed file fails the boot — see {@link parseTokenFile}.
 */
export function loadTokenFile(path: string, warn: (msg: string) => void): Map<string, Actor> {
  let json: string;
  try {
    json = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      warn(
        `[auth] required mode with NO token file at ${path} — every /api/v1 and /ws request will 401 ` +
          `until tokens are registered (docs/auth.md § "Workload tokens")`,
      );
      return new Map();
    }
    throw new Error(`[auth] cannot read token file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Hashes, not tokens, live in this file — but its actor/trust mappings are
  // still authorization state, so a group/world-writable file is worth a shout.
  if (process.platform !== 'win32') {
    try {
      const mode = statSync(path).mode & 0o077;
      if (mode !== 0) {
        warn(`[auth] ${path} is group/world-accessible (mode ${(statSync(path).mode & 0o777).toString(8)}) — chmod 600 recommended`);
      }
    } catch {
      /* stat raced a delete; the read above already succeeded */
    }
  }
  return parseTokenFile(json, path);
}

/** The static workload-token verifier: sha256 the presented token, look it up. */
export function createStaticVerifier(entries: Map<string, Actor>): TokenVerifier {
  return {
    name: 'static-tokens',
    verify: (token) => Promise.resolve(entries.get(tokenHash(token)) ?? null),
  };
}

// ── The OIDC verifier (crew#249) ─────────────────────────────────────────────

/**
 * The OIDC verifier's config shape. Lives in `~/.config/wicked-crew/auth.json`
 * as `{ "oidc": … }`.
 */
export interface OidcConfig {
  /** The issuer URL — discovery happens at `<issuer>/.well-known/openid-configuration`. */
  issuer: string;
  /** The audience (`aud`) access tokens must carry to be accepted by this daemon. */
  audience: string;
  /** Explicit JWKS URI; omit to use the discovery document's `jwks_uri`. */
  jwksUri?: string;
  /**
   * (DES-APPS-001 §5.2) Loopback/private CIDR ranges the issuer and its keys may be reached at, when
   * the IdP is named by a host NAME on a private network. An issuer (or `jwksUri`) written as a
   * loopback/private IP literal, or as `localhost`, is confirmed by itself; anything else is global
   * unicast only. A discovery document's `jwks_uri` never widens this.
   */
  allowRanges?: string[];
  /**
   * Claim mapping. `id` defaults to `sub`; `trust` names a claim whose value is
   * a {@link TrustLevel} (defaults to the `defaultTrust` below when absent).
   * OIDC-verified principals are always `kind: 'human'` — workloads use tokens.
   */
  claims?: { id?: string; trust?: string };
  /** Trust assigned when the trust claim is absent (default `observer` — least privilege). */
  defaultTrust?: TrustLevel;
}

/** Where the auth config (OIDC seam) lives unless overridden. */
export function defaultAuthConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env['WICKED_CREW_AUTH_CONFIG'] ?? join(homedir(), '.config', 'wicked-crew', 'auth.json');
}

// ── OIDC internals ────────────────────────────────────────────────────────────

/** JSON Web Key (RFC 7517). Only the fields needed for verification. */
interface Jwk {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
  [key: string]: unknown;
}

interface JwksResponse { keys: Jwk[] }
interface DiscoveryDoc { jwks_uri: string }

/** Per-issuer JWKS cache: keys indexed by kid (or by alg when kid is absent). */
const JWKS_CACHE = new Map<string, { keys: Map<string, Jwk>; fetchedAt: number }>();
const JWKS_TTL_MS = 5 * 60 * 1000; // 5-min TTL; synchronous re-fetch on stale or unknown kid
/** An unknown kid re-fetches the keys at most this often (a rotated key is picked up within it). */
const JWKS_REFETCH_MIN_MS = 30 * 1000;
/**
 * How long keys already fetched keep verifying when the issuer cannot be reached to refresh them (stale while
 * revalidating): a refresh that fails, or is still running, never signs out a viewer whose key is known.
 */
const JWKS_STALE_MAX_MS = 24 * 60 * 60 * 1000;
/**
 * Per issuer: the one key refresh in flight (concurrent requests wait on it), and when the last refresh STARTED
 * (stamped before any I/O, so a failing issuer is not asked again on every request either).
 */
const JWKS_INFLIGHT = new Map<string, Promise<Map<string, Jwk>>>();
const JWKS_ATTEMPT = new Map<string, number>();

function base64urlDecode(s: string): Buffer {
  const pad = (4 - (s.length % 4)) % 4;
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad), 'base64');
}

/** The largest discovery or JWKS document crew reads. */
const OIDC_DOC_MAX_BYTES = 1024 * 1024;

/**
 * (DES-APPS-001 §5.2, S10) OIDC discovery and keys go through the ONE dialer: resolved once, every
 * address checked and pinned, redirects refused. The issuer is the operator's own configuration, so
 * only the ranges it names are allowed ({@link oidcAddressPolicy}); metadata, link-local and the
 * other always-refused ranges never are, even when a discovery document names them as `jwks_uri`.
 */
async function fetchJson<T>(url: string, policy: AddressPolicy, dial: DialOptions = {}): Promise<T> {
  const res = await dialFetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } }, policy, dial);
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    if (reader === undefined) break;
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > OIDC_DOC_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`the document at ${url} is larger than ${OIDC_DOC_MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') throw new Error(`the document at ${url} is empty`);
  return JSON.parse(text) as T;
}

/**
 * (DES-APPS-001 §5.2) Where the daemon may reach its IdP: the ranges its own configuration names
 * (`allowRanges`), and the exact loopback/private address an issuer or `jwksUri` written as an IP
 * literal (or `localhost`) names. One policy for discovery AND keys: a discovery document cannot
 * add a destination the operator did not configure.
 */
export function oidcAddressPolicy(config: Pick<OidcConfig, 'issuer' | 'jwksUri' | 'allowRanges'>): AddressPolicy {
  return { allow: [...(config.allowRanges ?? []), ...exactRangesFor(config.issuer), ...exactRangesFor(config.jwksUri)], plaintext: false };
}

/** A test seam: how a verifier's IdP connections resolve and trust (resolver, CA). Production passes none. */
const OIDC_DIAL = new WeakMap<OidcConfig, DialOptions>();

async function fetchJwks(jwksUri: string, policy: AddressPolicy, dial: DialOptions): Promise<Map<string, Jwk>> {
  const doc = await fetchJson<JwksResponse>(jwksUri, policy, dial);
  const map = new Map<string, Jwk>();
  for (const key of doc.keys ?? []) {
    if (key.use !== undefined && key.use !== 'sig') continue;
    // Index by kid; fall back to alg when kid is absent.
    const index = key.kid ?? key.alg ?? key.kty;
    map.set(index, key);
  }
  return map;
}

async function resolveJwksUri(config: OidcConfig): Promise<string> {
  if (config.jwksUri) return config.jwksUri;
  const discovery = await fetchJson<DiscoveryDoc>(
    `${config.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
    oidcAddressPolicy(config),
    OIDC_DIAL.get(config) ?? {},
  );
  return discovery.jwks_uri;
}

async function getJwk(
  config: OidcConfig,
  kid: string,
  allowRefresh: boolean,
): Promise<Jwk | null> {
  const iss = config.issuer;
  const cached = JWKS_CACHE.get(iss);
  const stale = !cached || Date.now() - cached.fetchedAt > JWKS_TTL_MS;
  const last = JWKS_ATTEMPT.get(iss);
  // A refresh at most once per JWKS_REFETCH_MIN_MS per issuer, counted from when it STARTED, success or not: a
  // token carrying a made-up kid, or an issuer that is down, never makes the verifier fetch the issuer's keys on
  // every request (DES-APPS-001 §8.2: the app server faces the internet).
  const cooling = last !== undefined && Date.now() - last < JWKS_REFETCH_MIN_MS && !JWKS_INFLIGHT.has(iss);
  const known = cached?.keys.get(kid);
  if (cached && !stale) {
    if (known) return known;
    if (!allowRefresh || cooling) return null;
  } else if (cooling) {
    // Stale (or never fetched) and a refresh just ran: the keys we have, until the next one may start.
    return known !== undefined && Date.now() - cached!.fetchedAt <= JWKS_STALE_MAX_MS ? known : null;
  }
  const startRefresh = (): Promise<Map<string, Jwk>> => {
    const running = JWKS_INFLIGHT.get(iss);
    if (running !== undefined) return running;
    JWKS_ATTEMPT.set(iss, Date.now());
    const refresh = (async () => fetchJwks(await resolveJwksUri(config), oidcAddressPolicy(config), OIDC_DIAL.get(config) ?? {}))();
    JWKS_INFLIGHT.set(iss, refresh);
    void refresh.then(
      (keys) => {
        JWKS_CACHE.set(iss, { keys, fetchedAt: Date.now() });
        JWKS_INFLIGHT.delete(iss);
      },
      () => JWKS_INFLIGHT.delete(iss),
    );
    return refresh;
  };
  // A known kid in a stale cache verifies at once while the keys refresh behind it (bounded by JWKS_STALE_MAX_MS).
  if (known !== undefined && cached !== undefined && Date.now() - cached.fetchedAt <= JWKS_STALE_MAX_MS) {
    void startRefresh().catch(() => undefined);
    return known;
  }
  const keys = await startRefresh();
  return keys.get(kid) ?? null;
}

// Supported algorithm → hash algorithm pairs.
const ALG_HASH: Record<string, string> = {
  RS256: 'SHA256', RS384: 'SHA384', RS512: 'SHA512',
  ES256: 'SHA256', ES384: 'SHA384', ES512: 'SHA512',
  PS256: 'SHA256', PS384: 'SHA384', PS512: 'SHA512',
};

function verifySignature(headerPayload: string, sig: Buffer, jwk: Jwk, alg: string): boolean {
  const hashAlg = ALG_HASH[alg];
  if (!hashAlg) return false;
  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const opts = alg.startsWith('PS')
      ? ({ padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } as object)
      : alg.startsWith('ES')
        ? ({ dsaEncoding: 'ieee-p1363' } as object)
        : ({} as object);
    return cryptoVerify(hashAlg, Buffer.from(headerPayload), { key, ...opts }, sig);
  } catch {
    return false;
  }
}

interface JwtPayload {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  exp?: number;
  nbf?: number;
  [claim: string]: unknown;
}

/**
 * Verify a raw JWT string against the issuer's JWKS. Returns the decoded
 * payload on success or throws a descriptive error on failure.
 */
async function verifyJwt(token: string, config: OidcConfig): Promise<JwtPayload> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed JWT: expected 3 dot-separated parts');

  let header: { kid?: string; alg?: string };
  let payload: JwtPayload;
  try {
    header = JSON.parse(base64urlDecode(parts[0]!).toString('utf8')) as typeof header;
    payload = JSON.parse(base64urlDecode(parts[1]!).toString('utf8')) as JwtPayload;
  } catch {
    throw new Error('malformed JWT: header or payload is not valid base64url JSON');
  }

  const alg = header.alg ?? '';
  if (!ALG_HASH[alg]) throw new Error(`unsupported JWT algorithm: ${alg}`);

  const kid = header.kid ?? alg;
  const sig = base64urlDecode(parts[2]!);
  const headerPayload = `${parts[0]}.${parts[1]}`;

  // Try cached key first; re-fetch once on unknown kid.
  const jwk = await getJwk(config, kid, true);
  if (!jwk) throw new Error(`no JWKS key found for kid=${JSON.stringify(kid)}`);

  if (!verifySignature(headerPayload, sig, jwk, alg)) {
    throw new Error('JWT signature verification failed');
  }

  // Claim validation.
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.iss !== 'string' || payload.iss !== config.issuer) {
    throw new Error(`JWT issuer mismatch: expected ${config.issuer}, got ${JSON.stringify(payload.iss)}`);
  }
  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audList.includes(config.audience)) {
    throw new Error(`JWT audience mismatch: expected ${config.audience}, got ${JSON.stringify(payload.aud)}`);
  }
  if (typeof payload.exp !== 'number') {
    throw new Error('JWT is missing required exp claim');
  }
  if (payload.exp <= now) {
    throw new Error('JWT has expired (exp)');
  }
  if (typeof payload.nbf === 'number' && payload.nbf > now) {
    throw new Error('JWT is not yet valid (nbf)');
  }

  return payload;
}

/**
 * (DES-APPS-001 §8.2) Verify a JWT exactly as the daemon's OIDC verifier does (the issuer's keys
 * through the dialer; signature, `iss`, `aud`, `exp`, `nbf`) and answer its claims as they are. The
 * daemon flattens a token to `{id, kind, trust}`; the app server keeps `email`, `email_verified`,
 * `groups`, `tid`, `oid`, `upn`, `roles` and `scp` for its audience rules. Throws a descriptive error
 * on any failure; the token itself is never in the message.
 */
export async function verifyOidcClaims(token: string, config: OidcConfig, deps: { dial?: DialOptions } = {}): Promise<Readonly<Record<string, unknown>>> {
  if (!config.issuer || !config.issuer.startsWith('https://')) {
    throw new Error(`[auth] OIDC config: 'issuer' must be an https:// URL (got ${JSON.stringify(config.issuer)})`);
  }
  if (!config.audience) throw new Error(`[auth] OIDC config: 'audience' is required`);
  if (deps.dial !== undefined) OIDC_DIAL.set(config, deps.dial);
  return Object.freeze(await verifyJwt(token, config));
}

function mapOidcActor(payload: JwtPayload, config: OidcConfig): Actor {
  const idClaim = config.claims?.id ?? 'sub';
  const rawId = payload[idClaim];
  const id = typeof rawId === 'string' && rawId.length > 0 ? rawId : payload.sub ?? '';
  if (!id) throw new Error(`JWT has no value for id claim '${idClaim}' or 'sub'`);

  const trustClaim = config.claims?.trust;
  const rawTrust = trustClaim ? payload[trustClaim] : undefined;
  const defaultTrust = config.defaultTrust ?? 'observer';
  const rawTrustStr = String(rawTrust);
  const trust: TrustLevel = TRUSTS.has(rawTrustStr) ? (rawTrustStr as TrustLevel) : defaultTrust;

  return Object.freeze({ id, kind: 'human', trust }) as Actor;
}

/**
 * Create an OIDC verifier that validates JWTs against the issuer's JWKS.
 * Supports RS256/384/512, ES256/384/512, PS256/384/512. JWKS keys are cached
 * per issuer with a 5-minute TTL and auto-refreshed on unknown kid.
 */
export function createOidcVerifier(config: OidcConfig, deps: { dial?: DialOptions } = {}): TokenVerifier {
  if (deps.dial !== undefined) OIDC_DIAL.set(config, deps.dial);
  // Validate config at creation time — a misconfigured issuer URL is caught
  // immediately at boot rather than silently during the first verification.
  if (!config.issuer || !config.issuer.startsWith('https://')) {
    throw new Error(`[auth] OIDC config: 'issuer' must be an https:// URL (got ${JSON.stringify(config.issuer)})`);
  }
  if (config.defaultTrust !== undefined && !TRUSTS.has(config.defaultTrust)) {
    throw new Error(`[auth] OIDC config: 'defaultTrust' must be observer|operator|admin (got ${JSON.stringify(config.defaultTrust)})`);
  }
  if (!config.audience) {
    throw new Error(`[auth] OIDC config: 'audience' is required`);
  }
  if (config.allowRanges !== undefined) {
    const problem = Array.isArray(config.allowRanges) && config.allowRanges.every((r) => typeof r === 'string') ? validateAllowRanges(config.allowRanges) : 'it must be a list of CIDR strings';
    if (problem !== null) throw new Error(`[auth] OIDC config: 'allowRanges': ${problem}`);
  }
  return {
    name: 'oidc',
    async verify(token: string): Promise<Actor | null> {
      // A JWT has exactly 3 base64url segments separated by dots. Static
      // workload tokens are opaque strings and won't have this shape — the
      // verifier chain tries static-tokens first, so if we get called the
      // token isn't a known workload token. But don't assume it's a JWT either.
      if (!token.includes('.')) return null; // clearly not a JWT; pass through
      try {
        const payload = await verifyJwt(token, config);
        return mapOidcActor(payload, config);
      } catch {
        // Any verification failure → null so the chain can try the next
        // verifier (or 401 if none match). The deny-401 path logs the failure.
        return null;
      }
    },
  };
}

// ── Terminals ────────────────────────────────────────────────────────────────

/** The human trust that opens a terminal in required mode: `admin`, unless the server's operator set
 *  `WICKED_CREW_TERMINAL_TRUST=operator`. An unknown value fails the boot, like {@link resolveAuthMode}. */
function resolveTerminalTrust(env: NodeJS.ProcessEnv = process.env): 'admin' | 'operator' {
  const set = env['WICKED_CREW_TERMINAL_TRUST']?.trim().toLowerCase();
  if (set === undefined || set === '' || set === 'admin') return 'admin';
  if (set === 'operator') return 'operator';
  throw new Error(`WICKED_CREW_TERMINAL_TRUST must be 'admin' or 'operator' (got '${set}')`);
}

/** How many sign-in and sign-out terminals crew remembers the starter of (the oldest is forgotten first). */
const MAX_COMMAND_TERMINALS = 1000;

/**
 * Who may use a terminal. A terminal is a shell on the daemon host as the daemon's user, so it reads whatever that user
 * can: a human admin's only (see {@link resolveTerminalTrust}). A seat's sign-in or sign-out runs one fixed command in a
 * terminal the daemon opened, so the human operator who started it may attach to, resize and close that one.
 */
export class TerminalAccess {
  /** Command terminal id -> the actor id that started it. Kept past its exit: a short command ends before its socket attaches. */
  private readonly startedBy = new Map<string, string>();

  constructor(private readonly trust: 'admin' | 'operator' = 'admin') {}

  /** Whether `actor` may open a terminal of their own choosing (and so use any). */
  mayOpen(actor: Actor): boolean {
    return actor.kind === 'human' && trustAtLeast(actor, this.trust);
  }

  /** The daemon opened terminal `id` to run one seat command for `actor`. */
  started(id: string, actor: Actor): void {
    this.startedBy.set(id, actor.id);
    if (this.startedBy.size > MAX_COMMAND_TERMINALS) this.startedBy.delete(this.startedBy.keys().next().value!);
  }

  /** Whether `actor` may attach to, resize or close terminal `id`. */
  mayUse(id: string | undefined, actor: Actor): boolean {
    if (this.mayOpen(actor)) return true;
    return id !== undefined && actor.kind === 'human' && trustAtLeast(actor, 'operator') && this.startedBy.get(id) === actor.id;
  }

  /** Why `actor` may not open a terminal, in words for that person. */
  reason(actor: Actor): string {
    const who = this.trust === 'admin' ? 'a human admin' : 'a human operator or admin';
    return `a terminal runs programs on the daemon host as the daemon's user: only ${who} may open one (you are ${actor.kind === 'human' ? '' : `${actor.kind}/`}'${actor.trust}')`;
  }
}

/** The code of a terminal refused to a person ({@link TerminalAccess}). */
export const TERMINAL_ADMIN_ONLY = 'terminal_admin_only';

const isTerminalPath = (path: string): boolean => /^(?:\/api\/v1|\/ws)\/terminals(?:\/|$)/.test(path);

// ── Resolution + hook installation ───────────────────────────────────────────

/** `createServer`'s auth options — everything defaults to env/file resolution. */
export interface AuthOptions {
  /** Override mode resolution (tests / embedders). Default: {@link resolveAuthMode}. */
  mode?: AuthMode;
  /** Token file path. Default: `WICKED_CREW_TOKENS` or `~/.config/wicked-crew/tokens.json`. */
  tokensPath?: string;
  /** auth.json path (the OIDC seam's config). Default: `~/.config/wicked-crew/auth.json`. */
  configPath?: string;
  /**
   * Replace the default verifier chain entirely (tests / embedders with their
   * own identity source). When set, the token file and auth.json are not read.
   */
  verifiers?: TokenVerifier[];
  /**
   * Origins allowed CORS when auth is required, beyond loopback. Default:
   * `WICKED_CREW_ALLOWED_ORIGINS` (comma-separated) or — when unset — ANY
   * origin: bearer auth carries no ambient credential, so cross-origin JS
   * without a token holds nothing (docs/auth.md § "CORS pairing").
   */
  allowedOrigins?: string[];
}

/** The resolved auth state `createServer` builds once and hooks consult per request. */
export interface ResolvedAuth {
  mode: AuthMode;
  verifiers: TokenVerifier[];
  /** `null` = any origin (required mode's default); else an allowlist. Studio's dev origin always passes (origin-guard.ts). */
  allowedOrigins: string[] | null;
  /** The token file's owner (null when the embedder replaced the verifiers). Idle in local mode: no file is read or created. */
  tokens?: TokenStore | null;
  /** Who may use a terminal; the seat routes record the terminals they open here. Absent (an embedder) = a human admin's. */
  terminals?: TerminalAccess;
}

/** Resolve mode + verifier chain. Reads files ONLY in required mode. */
export function resolveAuth(options: AuthOptions | undefined, warn: (msg: string) => void): ResolvedAuth {
  const mode = options?.mode ?? resolveAuthMode();
  const originsEnv = process.env['WICKED_CREW_ALLOWED_ORIGINS'];
  const allowedOrigins =
    options?.allowedOrigins ??
    (originsEnv !== undefined && originsEnv.trim() !== ''
      ? originsEnv.split(',').map((o) => o.trim()).filter(Boolean)
      : null);
  if (mode === 'off') {
    // Local default: no verifier exists, no file is read, no request is denied.
    return { mode, verifiers: [], allowedOrigins, tokens: new TokenStore(options?.tokensPath ?? defaultTokensPath(), warn), terminals: new TerminalAccess() };
  }
  const terminals = new TerminalAccess(resolveTerminalTrust());
  if (options?.verifiers !== undefined) {
    return { mode, verifiers: options.verifiers, allowedOrigins, tokens: null, terminals };
  }
  const tokens = new TokenStore(options?.tokensPath ?? defaultTokensPath(), warn);
  tokens.loadAtBoot();
  // The store re-reads the file when it changes, so a minted or revoked token is live with no restart.
  const verifiers: TokenVerifier[] = [{ name: 'static-tokens', verify: (t) => Promise.resolve(tokens.verify(t)) }];
  // The OIDC verifier is optional: an `auth.json` with an `oidc` block registers it, and a
  // malformed one fails the boot loudly rather than being silently skipped.
  const configPath = options?.configPath ?? defaultAuthConfigPath();
  let configJson: string | null = null;
  try {
    configJson = readFileSync(configPath, 'utf8');
  } catch (err) {
    // ONLY a missing file is the ordinary case. An unreadable-but-present
    // auth.json (EACCES, EISDIR, …) silently skipping a configured OIDC block
    // would be exactly the quiet misconfiguration this seam refuses to be
    // (Copilot, #250) — so anything else fails the boot, named.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(
        `[auth] cannot read ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    configJson = null; // no auth.json — the ordinary case
  }
  if (configJson !== null) {
    let parsed: { oidc?: OidcConfig };
    try {
      parsed = JSON.parse(configJson) as { oidc?: OidcConfig };
    } catch (err) {
      throw new Error(`[auth] ${configPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (parsed.oidc !== undefined) {
      verifiers.push(createOidcVerifier(parsed.oidc)); // throws only on a malformed config
    }
  }
  return { mode, verifiers, allowedOrigins, tokens, terminals };
}

// ── The trust ladder over routes ─────────────────────────────────────────────

/** `POST /runs/:id/working-doc/versions`: the one write a plugin actor may make (its own lines, checked by the route). */
const WORKING_DOC_VERSIONS_PATH = new RegExp(`^${API_PREFIX}/runs/[^/]+/working-doc/versions$`);

/** `POST /apps/:app/query` (DES-APPS-001 §7.2): a read of live data, so an observer may make it. */
/** Minting an editor entry grant (crew#2213) is a read: an observer may open an editor to look. */
const ENTRY_GRANT_PATH = new RegExp(`^${API_PREFIX}/editors/[^/]+/[^/]+/entry-grant$`);
/** Minting a document frame grant (crew#2216) is a read: an observer may open a document to look. */
const FRAME_GRANT_PATH = new RegExp(`^${API_PREFIX}/projects/[^/]+/interactive-frames/[^/]+/[^/]+/grant$`);
const APP_QUERY_PATH = new RegExp(`^${API_PREFIX}/apps/[^/]+/query$`);

/** `PATCH /projects/:id` (exactly one segment after /projects) — see {@link requiredTrust}. */
const PROJECT_DETAIL_PATH = new RegExp(`^${API_PREFIX}/projects/[^/]+$`);

/**
 * (DES-KNOWLEDGE-DATA-001 §5.2, crew#1310) A source's MANAGEMENT READS: its catalog, a describe, its privilege
 * report, a query check, the table safety check and Test connection. They answer a source's structure or what its
 * login can do, so they are a HUMAN actor's only, whatever another actor's trust: agents get structure only through
 * estate and the gate. (`test-call`, `ask`, `query` and `allow-writes` are human-only in their routes already.)
 */
const SOURCE_MANAGEMENT_READ = new RegExp(`^${API_PREFIX}/sources/[^/]+/(?:catalog|describe|privileges|check|safety|test)$`);
const SOURCE_MANAGEMENT_ROUTES: ReadonlySet<string> = new Set(['catalog', 'describe', 'privileges', 'check', 'safety', 'test'].map((r) => `${API_PREFIX}/sources/:name/${r}`));

/** `methods` narrows a rule to those verbs (another verb on the same path stays as it was); absent = every verb. */
const HUMAN_ONLY_RULES: ReadonlyArray<{ routes: ReadonlySet<string>; path: RegExp; reason: string; methods?: ReadonlySet<string> }> = [
  {
    routes: new Set([`${API_PREFIX}/system/restart`, `${API_PREFIX}/system/cluster/install`, `${API_PREFIX}/system/cluster/inspect`, `${API_PREFIX}/system/cluster/setup`]),
    path: new RegExp(`^${API_PREFIX}/system/(?:restart|cluster/(?:install|inspect|setup))$`),
    reason: "restarting the daemon or installing its cluster is a human admin's only",
  },
  {
    routes: new Set([`${API_PREFIX}/auth/tokens`, `${API_PREFIX}/auth/tokens/:id`]),
    path: new RegExp(`^${API_PREFIX}/auth/tokens(?:/|$)`),
    reason: 'tokens are managed by a human admin only',
  },
  {
    routes: SOURCE_MANAGEMENT_ROUTES,
    path: SOURCE_MANAGEMENT_READ,
    reason: "a source's management reads are a human operator's only",
  },
  {
    // (operator order 2026-12-05) The live forge access check runs reads through the daemon's own gh/glab sign-in and
    // answers its account and what it can do on any registered repository: a person's check, never an agent's.
    routes: new Set([`${API_PREFIX}/repos/:id/access-check`]),
    path: new RegExp(`^${API_PREFIX}/repos/[^/]+/access-check$`),
    reason: "a forge access check reads what the daemon's forge sign-in can do: a human operator's only",
  },
  {
    routes: new Set([`${API_PREFIX}/terminals`, `${API_PREFIX}/terminals/:id/resize`, `${API_PREFIX}/terminals/:id/close`, '/ws/terminals/:id']),
    path: new RegExp(`^(?:${API_PREFIX}/terminals|/ws/terminals)(?:/|$)`),
    reason: "a terminal runs programs on the daemon host: a person's only",
  },
  {
    // (core#2202 PR2, codex r1) A pasted sign-in address completes a host sign-in with whatever account authorized it:
    // a person's step, never an agent's (an agent that saw the authorize URL could sign the seat in to its own account).
    routes: new Set([`${API_PREFIX}/seats/:cli/login-callback`]),
    path: new RegExp(`^${API_PREFIX}/seats/[^/]+/login-callback$`),
    reason: "a pasted sign-in address completes a seat's sign-in: a human operator's only",
  },
  // (crew#1323) The other routes that put a program on the daemon host or start one there. Fields that name a program
  // inside a wider request (a plan step's executor, a campaign tool, a seat record) are judged by `host-program.ts`.
  {
    routes: new Set([`${API_PREFIX}/scripts`]),
    path: new RegExp(`^${API_PREFIX}/scripts$`),
    reason: "saving a script puts a program on the daemon host: a human operator's only",
  },
  {
    routes: new Set([`${API_PREFIX}/open`]),
    path: new RegExp(`^${API_PREFIX}/open$`),
    reason: "opening a file starts a program on the daemon host: a human operator's only",
  },
  {
    // The outcome read (`GET …/container-login`) starts nothing and stays an observer's.
    methods: new Set(['POST', 'DELETE']),
    routes: new Set(['logout', 'container-login', 'container-logout'].map((r) => `${API_PREFIX}/seats/:cli/${r}`)),
    path: new RegExp(`^${API_PREFIX}/seats/[^/]+/(?:logout|container-login|container-logout)$`),
    reason: "signing a seat in or out runs a program on the daemon host: a human operator's only",
  },
];

/**
 * Why a request is a human actor's only (403 `human_only` for any other actor).
 * Judged on the route the router MATCHED (`routeUrl`, the registered pattern), so another spelling of the same path
 * (percent-encoding the router decodes) cannot slip past, and on the raw path as well.
 */
export function humanOnlyReason(routeUrl: string | undefined, path: string, method?: string): string | null {
  return HUMAN_ONLY_RULES.find((rule) => (rule.methods === undefined || (method !== undefined && rule.methods.has(method))) && ((routeUrl !== undefined && rule.routes.has(routeUrl)) || rule.path.test(path)))?.reason ?? null;
}

/**
 * (DES-KNOWLEDGE-DATA-001 §5.2) Which view of a source's connection data an actor gets. The FULL view is a human
 * actor's; every other actor (agent, plugin, system) gets the agent-safe projection: no host, port, database,
 * login, URL, path, secret reference or descriptor. The one rule behind `GET /mcp/servers`, the preview,
 * `GET /audit` (crew#1317) and the Apps detail (crew#1317).
 */
export function viewOf(actor: Actor | null | undefined): 'full' | 'agent' {
  return actor?.kind === 'human' ? 'full' : 'agent';
}

/**
 * Minimum trust for a request. Minimal by design (the task's rule: no
 * deny-by-default registry over unknown routes):
 *
 * - terminals (`/terminals`, `/ws/terminals` and any sub-path, whatever the method: the socket's
 *   inbound frames are raw PTY stdin) → `admin`. The hook asks {@link TerminalAccess} instead, which
 *   knows the server's setting and the sign-in terminals a human operator may drive
 * - reads (GET/HEAD), the main `/ws` stream and `POST /apps/:app/query` (a named read) → `observer`
 * - governance writes, settings writes, project archive/restore → `admin`
 * - every other mutation (launch, gate, cancel, chats, repos,
 *   workflows, project CRUD/membership) → `operator`
 *
 * `body` is consulted for exactly one rule: `PATCH /projects/:id` is an
 * `operator` rename/describe unless the patch carries `status` (archive or
 * restore), which changes what the whole team can attach work to — `admin`.
 */
export function requiredTrust(method: string, path: string, body: unknown): TrustLevel {
  if (isTerminalPath(path)) return 'admin';
  // Token management (a list names who may sign in): admin for every verb, GET included.
  if (path === `${API_PREFIX}/auth/tokens` || path.startsWith(`${API_PREFIX}/auth/tokens/`)) return 'admin';
  // The team audit read (who did what, the decisions, the broker's calls): admin for every verb, GET included (crew#2155).
  if (path === `${API_PREFIX}/team-audit` || path.startsWith(`${API_PREFIX}/team-audit/`)) return 'admin';
  if (method === 'GET' || method === 'HEAD') return 'observer';
  // A named query of an accepted app version is a read: the route itself checks the receipt.
  if (method === 'POST' && APP_QUERY_PATH.test(path)) return 'observer';
  if (method === 'POST' && (ENTRY_GRANT_PATH.test(path) || path === `${API_PREFIX}/editors/x/x/entry-grant`)) return 'observer';
  if (method === 'POST' && (FRAME_GRANT_PATH.test(path) || path === `${API_PREFIX}/projects/x/interactive-frames/x/x/grant`)) return 'observer';
  if (path.startsWith(`${API_PREFIX}/governance/`)) return 'admin';
  if (path === `${API_PREFIX}/settings`) return 'admin';
  // Settings' system actions (restart the daemon, install its cluster) are an admin's.
  if (path === `${API_PREFIX}/system/restart` || path === `${API_PREFIX}/system/cluster/install`
    || path === `${API_PREFIX}/system/cluster/inspect` || path === `${API_PREFIX}/system/cluster/setup`) return 'admin';
  if (
    method === 'PATCH' &&
    PROJECT_DETAIL_PATH.test(path) &&
    typeof body === 'object' &&
    body !== null &&
    'status' in body
  ) {
    return 'admin';
  }
  return 'operator';
}

/** Path without the query string or fragment, as the client sent it. */
function rawPathOf(req: FastifyRequest): string {
  const url = req.raw.url ?? req.url;
  const end = url.search(/[?#]/);
  return end >= 0 ? url.slice(0, end) : url;
}

/**
 * A request path percent-decoded as the router decodes a path before it matches: `decodeURI`, which leaves the
 * reserved characters such as `/` encoded, except that `%25` stays `%25` (the router keeps it too; plain `decodeURI`
 * would turn it into `%`). Null when the path does not decode, which the router also refuses. Used only to decide
 * whether an UNMATCHED request is protected; a matched request is judged on its route.
 */
export function routedPath(raw: string): string | null {
  try {
    return raw
      .split(/%25/i)
      .map((part) => decodeURI(part))
      .join('%25');
  } catch {
    return null;
  }
}

/** A matched route pattern with each parameter (and a trailing wildcard) filled by one plain segment. */
function routeShape(route: string): string {
  return route.replace(/:[A-Za-z0-9_]+/g, 'x').replace(/\*/g, 'x');
}

/**
 * What the boundary judges a request on.
 * - **Protected** when any reading of the request a route could be served under is a protected path: the route the
 *   router matched, the path as the router decodes it, or the raw path. So no spelling of a protected route (an
 *   encoded character, an absolute-form target) skips the check, and an unmatched protected path still needs a token.
 * - **The rules** (trust, human-only, unit-token, token extraction) read the matched route's own shape whenever a route
 *   matched, never the request's spelling of it; only an unmatched request (nothing is served) is read by its path.
 */
function boundaryOf(req: FastifyRequest): { guarded: boolean; path: string | null } {
  const raw = rawPathOf(req);
  const decoded = routedPath(raw);
  const route = req.routeOptions?.url;
  const guarded =
    isProtectedPath(raw) || (decoded !== null && isProtectedPath(decoded)) || (route !== undefined && isProtectedPath(route));
  return { guarded, path: route !== undefined ? routeShape(route) : decoded };
}

/** True for the paths the auth boundary covers: the API and the WS upgrades. */
export function isProtectedPath(path: string): boolean {
  return (
    path === API_PREFIX ||
    path.startsWith(`${API_PREFIX}/`) ||
    path === '/ws' ||
    path.startsWith('/ws/')
  );
}

/**
 * WORKER-facing MCP routes. A governed worker holds its per-unit capability token
 * (`WICKED_MCP_TOKEN`), verified by the ENGINE. `/mcp/call` and `/mcp/tools` carry it in
 * the body; `/mcp/ask` carries it in the Authorization header. That header must never be
 * treated as an operator bearer. Only these exact method+path pairs bypass operator auth.
 * Every other `/api/v1/mcp/*` route
 * (servers, approvals, usage, …) is operator work and stays behind the bearer.
 */
const UNIT_TOKEN_ROUTES: ReadonlySet<string> = new Set([
  `POST ${API_PREFIX}/mcp/call`,
  `POST ${API_PREFIX}/mcp/tools`,
  `POST ${API_PREFIX}/mcp/ask`,
  `GET ${API_PREFIX}/mcp/ask`,
  `DELETE ${API_PREFIX}/mcp/ask`,
  // DES-APPS-001 §9.2: the `apps_check` Tool's route; the body's unit token is its credential (verified there).
  `POST ${API_PREFIX}/apps/check`,
  `POST ${API_PREFIX}/apps/produce`,
  // DES-CATALOG-002 CS6: the `run-cost` facts Tool's route; the body's unit token is its credential (verified there).
  `POST ${API_PREFIX}/insights/facts`,
  // (crew#1885) A deliver script's request for its run's PR text; the body's read key is its credential (verified there against the key file, `core/deliver-key.ts`).
  `POST ${API_PREFIX}/deliver/text`,
]);

/** True for exactly the unit-token routes above (method and path both exact). */
export function isUnitTokenRoute(method: string, path: string): boolean {
  return UNIT_TOKEN_ROUTES.has(`${method.toUpperCase()} ${path}`);
}

export const WS_BEARER_PROTOCOL = 'wicked.bearer';
/** The subprotocol that carries a token: `wicked.token.` + the token base64url-encoded (a protocol name must be an
 *  RFC 7230 token, which a raw token need not be). */
export const WS_TOKEN_PROTOCOL_PREFIX = 'wicked.token.';

/** The token a browser sends on a WebSocket upgrade as `new WebSocket(url, ['wicked.bearer', 'wicked.token.<b64url>'])`:
 *  a request header (`Sec-WebSocket-Protocol`), so the secret is in no URL and no access log. Needs both entries. */
export function subprotocolToken(header: string | string[] | undefined): string | null {
  const offered = (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map((p) => p.trim());
  if (!offered.includes(WS_BEARER_PROTOCOL)) return null;
  const carrier = offered.find((p) => p.startsWith(WS_TOKEN_PROTOCOL_PREFIX));
  if (carrier === undefined) return null;
  const encoded = carrier.slice(WS_TOKEN_PROTOCOL_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const token = Buffer.from(encoded, 'base64url').toString('utf8');
  return token === '' || /\s/.test(token) ? null : token;
}

/** `ws` `handleProtocols`: agree to `wicked.bearer` only, never echo the carrier of the token back. */
export function selectWsProtocol(protocols: Set<string>): string | false {
  return protocols.has(WS_BEARER_PROTOCOL) ? WS_BEARER_PROTOCOL : false;
}

/**
 * Extract the presented bearer token. `Authorization: Bearer <t>` everywhere;
 * the `/ws` upgrade paths ALSO accept the token as a WebSocket subprotocol
 * ({@link subprotocolToken}: a header, no URL) and `?access_token=` (RFC 6750 §2.3),
 * because the browser `WebSocket` constructor cannot set headers. Order: Authorization
 * header, subprotocol, query.
 */
export function extractToken(req: FastifyRequest, path: string): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string') {
    const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (m) return m[1] ?? null;
    return null; // a malformed Authorization header is not a token
  }
  if (path === '/ws' || path.startsWith('/ws/')) {
    const viaProtocol = subprotocolToken(req.headers['sec-websocket-protocol']);
    if (viaProtocol !== null) return viaProtocol;
    const raw = (req.query as { access_token?: string | string[] } | undefined)?.access_token;
    const first = Array.isArray(raw) ? raw[0] : raw;
    if (typeof first === 'string' && first !== '') return first;
  }
  return null;
}

async function deny401(reply: FastifyReply, error: string): Promise<void> {
  await reply
    .code(401)
    .header('WWW-Authenticate', 'Bearer realm="wicked-crew"')
    .send({ error });
}

/**
 * Install the identity (401) and trust (403) hooks.
 *
 * Identity runs at `onRequest` — before body parsing, and (per
 * `@fastify/websocket`) before the upgrade completes, so a bad token is an
 * HTTP 401 on the wire for REST and WS alike. Trust runs at `preHandler`,
 * where the parsed body exists (the one body-dependent rule is the project
 * archive); terminals go to {@link TerminalAccess}. Both scope to
 * {@link isProtectedPath}; the SPA shell and its assets stay public so a hosted
 * skin can load and ASK for a token.
 */
export function registerAuthHooks(app: FastifyInstance, auth: ResolvedAuth, consent?: InstallConsent, bridge?: BridgeGate): void {
  app.decorateRequest('actor', null as unknown as Actor);
  const terminals = auth.terminals ?? new TerminalAccess();

  app.addHook('onRequest', async (req, reply) => {
    const { guarded, path } = boundaryOf(req);
    if (!guarded) return;
    if (path === null) return reply.code(400).send({ error: 'Malformed request path' });
    // The engine verifies the capability token, including /mcp/ask's Authorization header.
    if (isUnitTokenRoute(req.method, path)) return;
    // crew#2206: the interactive bridge arrives under its per-spawn `/_bridge/<key>` base, not a bearer. Only an
    // auth-required daemon has a gate; the key alone decides, whatever else the request carries.
    const bridgeKey = bridge === undefined ? undefined : bridgeKeyOf(req.raw);
    if (bridge !== undefined && bridgeKey !== undefined && auth.mode !== 'off') {
      const verdict = await judgeBridgeCall(bridge, {
        key: bridgeKey,
        method: req.method,
        route: path,
        projectId: (req.params as { id?: string } | undefined)?.id ?? '',
        peer: req.socket.remoteAddress ?? '',
      });
      if (!verdict.ok) {
        if (verdict.status === 401) return deny401(reply, verdict.error);
        return reply.code(403).send({ error: verdict.error });
      }
      const projectId = verdict.paletteProjectId ?? (req.params as { id?: string } | undefined)?.id;
      bridge.audit?.(verdict.user, { via: 'bridge', bridge: BRIDGE_ACTOR.id, spawn: verdict.spawn, call: `${req.method} ${path}`, projectId });
      req.actor = verdict.paletteProjectId === undefined ? BRIDGE_ACTOR as unknown as Actor : VIDEO_PALETTE_ACTOR;
      return;
    }
    if (auth.mode === 'off') {
      req.actor = LOCAL_ACTOR;
      return;
    }
    const token = extractToken(req, path);
    if (token === null) {
      // crew#2169: a consented install step carries no bearer; the engine's record of the consent identifies it.
      const verdict = consent === undefined ? null : await consent.identify(req, req.method, path);
      if (verdict !== null) {
        if ('actor' in verdict) {
          req.actor = verdict.actor;
          return;
        }
        return reply.code(403).send({ code: 'install_consent_refused', error: verdict.refused });
      }
      // crew#2213: an editor's iframe cannot send a header; its entry URL carries a grant for that one editor build.
      if (req.method === 'GET' && path === ENTRY_ROUTE_SHAPE) {
        const q = req.query as { grant?: unknown; sha?: unknown } | undefined;
        const p = req.params as { id?: string; version?: string } | undefined;
        if (q?.grant !== undefined && verifyEntryGrant(q.grant, p?.id ?? '', p?.version ?? '', q.sha)) {
          req.actor = ENTRY_GRANT_ACTOR;
          return;
        }
      }
      // crew#2216: a document frame cannot send a header either; its URL carries a grant for that one path.
      if (req.method === 'GET' && path === FRAME_ROUTE_SHAPE) {
        const g = (req.query as { grant?: unknown } | undefined)?.grant;
        if (g !== undefined && verifyFrameGrant(g, rawPathOf(req))) {
          req.actor = FRAME_GRANT_ACTOR;
          return;
        }
      }
      return deny401(reply, 'Authentication required: send Authorization: Bearer <token>');
    }
    for (const verifier of auth.verifiers) {
      const actor = await verifier.verify(token);
      if (actor !== null) {
        req.actor = actor;
        // A socket opened with this bearer is closed if the token is revoked (auth-tokens.ts `bind`).
        if (verifier.name === 'static-tokens') BEARER_HASH.set(req, tokenHash(token));
        return;
      }
    }
    return deny401(reply, 'Invalid or unknown token');
  });

  app.addHook('preHandler', async (req, reply) => {
    const { guarded, path } = boundaryOf(req);
    if (!guarded) return;
    if (path === null) return reply.code(400).send({ error: 'Malformed request path' });
    if (isUnitTokenRoute(req.method, path)) return; // no actor to rank: the engine judged the token
    // The onRequest hook either assigned an actor or already answered 401 (which skips the rest of the lifecycle).
    // Fail closed all the same: a protected route never reaches its handler without one.
    if (req.actor === null || req.actor === undefined) {
      return deny401(reply, 'Authentication required: send Authorization: Bearer <token>');
    }
    // Spike 3: a plugin actor (observer) writes its OWN working-document lines; the route checks that it writes only
    // as itself and only its own section. Nothing else a plugin sends passes this boundary.
    if (req.actor?.kind === 'plugin' && req.method === 'POST' && WORKING_DOC_VERSIONS_PATH.test(path)) return;
    // The bridge may attach a document only; any other member kind is a person's (a repo, a run).
    if (req.actor === (BRIDGE_ACTOR as unknown as Actor) && req.method === 'POST') {
      const kind = (req.body as { kind?: unknown } | null | undefined)?.kind;
      if (kind !== 'interactive.doc') return reply.code(403).send({ error: 'the interactive bridge may only attach interactive.doc members' });
    }
    const humanOnly = humanOnlyReason(req.routeOptions?.url, path, req.method);
    if (humanOnly !== null && req.actor?.kind !== 'human') {
      return reply.code(403).send({ error: `${humanOnly}; you are ${req.actor?.kind ?? 'unknown'}/${req.actor?.trust ?? 'none'}`, code: 'human_only' });
    }
    if (isTerminalPath(path)) {
      if (terminals.mayUse((req.params as { id?: string } | undefined)?.id, req.actor)) return;
      return reply.code(403).send({ error: terminals.reason(req.actor), code: TERMINAL_ADMIN_ONLY });
    }
    const need = requiredTrust(req.method, path, req.body);
    if (!trustAtLeast(req.actor, need)) {
      // RETURN the reply — the idiomatic guarantee that the lifecycle stops
      // here and the route handler is never reached (Copilot, #250).
      return reply.code(403).send({
        error: `Insufficient trust: this action requires '${need}' (you are '${req.actor.trust}')`,
      });
    }
  });
}
