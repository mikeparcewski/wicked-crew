// SPDX-License-Identifier: MIT
/**
 * (DES-MCP-OAUTH) Sign in to a remote MCP server: the MCP authorization flow (OAuth 2.1) for any `mcp-http` server that
 * answers 401 with OAuth metadata. Discovery (RFC 9728 protected-resource metadata, then RFC 8414 authorization-server
 * metadata), dynamic client registration (RFC 7591), authorization code + PKCE S256, the resource indicator (RFC 8707),
 * a loopback redirect to this daemon, refresh. The MCP SDK's own client functions do each step; every request goes
 * through crew's ONE dialer (no redirect followed, TLS unless the address policy says otherwise).
 *
 * What is kept, and where:
 * - The STORED form (the server's own keychain item, `keychain:wicked-mcp/<account>`, the same reference a typed token
 *   uses): the client this sign-in registered (a public client: no secret), the endpoints, the scopes asked for, the
 *   refresh token and a random grant id. The access token only when the server granted no refresh token (then it is
 *   the only credential, until it expires).
 * - The ACCESS token: this process's memory only, keyed by grant id, with its expiry. A restart costs one refresh.
 * - A pending sign-in (verifier, state, client): memory only, for 10 minutes, used once.
 * No token is in a route answer, a log, an audit entry, a file or an error message.
 */

import { randomBytes, randomUUID } from 'node:crypto';

import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthError as SdkOAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationServerMetadata, OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';

import type { AddressPolicy, DialOptions } from '../sources/dialer.js';
import { boundFetch } from '../sources/dialer.js';
import { scrubSecrets, type SecretStore } from './secrets.js';

/** How long a person has to finish signing in at the server's page. */
export const SIGNIN_TTL_MS = 10 * 60_000;
/** An access token with less than this left is renewed before it is sent. */
const REFRESH_MARGIN_MS = 60_000;
/** Without `expires_in`, an access token is treated as good for this long, then renewed. */
const DEFAULT_ACCESS_TTL_MS = 15 * 60_000;
const MAX_PENDING = 32;
/** Every request a sign-in or a refresh makes ends by then, body included (a server that never finishes is cut off). */
const OAUTH_DEADLINE_MS = 30_000;
/** The most an OAuth answer may hold (metadata, registration, tokens are a few KB): counted before anything buffers it. */
export const OAUTH_RESPONSE_MAX_BYTES = 1024 * 1024;
const MCP_PROTOCOL_VERSION = '2025-06-18';

/** The stored form: one keychain item. */
export interface OAuthStored {
  v: 1;
  /** Random, minted at sign-in: the credential's identity (stable across refresh; a new sign-in is a new grant). */
  grant: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  /** A public client (`token_endpoint_auth_method: none`): crew registers no other kind, and keeps no client secret. */
  clientId: string;
  /** The canonical server URL the tokens are bound to (RFC 8707): sent nowhere else. */
  resource: string;
  /** The scopes a PM source's sign-in asked for (its profile's); absent: the server's own selection. */
  scope?: string;
  refreshToken?: string;
  /** Only when no refresh token was granted: then the access token is the only credential, so a restart keeps it. */
  accessToken?: string;
  accessExpiresAt?: number;
}

export type SigninStatus = 'pending' | 'signed-in' | 'failed' | 'expired';

/** A named refusal; `message` carries hosts and the authorization server's own words, never a token. */
export class McpOAuthError extends Error {
  constructor(
    readonly status: 404 | 409 | 502,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function mcpOAuthErrorOf(err: unknown): McpOAuthError | null {
  return err instanceof McpOAuthError ? err : null;
}

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export interface McpOAuthDeps {
  secrets: SecretStore;
  /** The fetch a sign-in or a refresh uses under `policy`; default: crew's dialer. A seam for tests. */
  fetchFor?: (policy: AddressPolicy) => FetchLike;
  dial?: DialOptions;
  now?: () => number;
  /** Each OAuth request's deadline (default 30 s). A seam for tests. */
  deadlineMs?: number;
}

interface Pending {
  id: string;
  state: string;
  name: string;
  url: string;
  host: string;
  verifier: string;
  redirectUri: string;
  issuer: string;
  metadata: AuthorizationServerMetadata;
  client: OAuthClientInformationFull;
  resource: string;
  /** The scopes a PM profile named, as sent (`null`: the server's own selection): taken only by an entry that names the same. */
  asked: string | null;
  policy: AddressPolicy;
  expiresAt: number;
  status: SigninStatus;
  words?: string;
  /** Set once the code is exchanged; handed out once by `take`. */
  stored?: string;
}

interface Access {
  token: string;
  expiresAt: number;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The canonical server URI (RFC 8707 / MCP spec): no fragment; a lone trailing slash on the path dropped. */
export function canonicalResource(url: string): string {
  const u = new URL(url);
  u.hash = '';
  let s = u.href;
  if (u.pathname === '/' && u.search === '') s = s.slice(0, -1);
  return s;
}

function sameResource(a: string, b: string): boolean {
  try {
    return canonicalResource(a) === canonicalResource(b);
  } catch {
    return false;
  }
}

/** Parse a stored form; `null` = not one (a typed token, or a damaged item). */
export function parseOAuthStored(value: string): OAuthStored | null {
  if (!value.startsWith('{')) return null;
  try {
    const o = JSON.parse(value) as Partial<OAuthStored>;
    if (o.v !== 1 || typeof o.grant !== 'string' || typeof o.tokenEndpoint !== 'string' || typeof o.clientId !== 'string' || typeof o.resource !== 'string' || typeof o.issuer !== 'string') return null;
    return o as OAuthStored;
  } catch {
    return null;
  }
}

/** The identity a credential is pinned by (gate-pm's `credential`): the grant, never a token. */
export function oauthIdentity(stored: string): string {
  const s = parseOAuthStored(stored);
  return s === null ? stored : `oauth-grant:${s.grant}`;
}

/**
 * `text` scrubbed of every secret in play, as sent and as a form post or a query string encodes it (a server may echo
 * the code, the verifier or a token it was sent, in any of those).
 */
function scrubbed(text: string, secrets: ReadonlyArray<string | undefined>): string {
  const forms = new Set<string>();
  for (const x of secrets) {
    if (x === undefined || x === '') continue;
    forms.add(x);
    forms.add(encodeURIComponent(x));
    forms.add(new URLSearchParams({ x }).toString().slice(2));
  }
  return scrubSecrets(text, [...forms]);
}

/** The authorization server's own words for a failure, scrubbed (`scrubbed`). */
function asWords(err: unknown, secrets: ReadonlyArray<string | undefined>): string {
  const raw = err instanceof SdkOAuthError ? (err.message !== '' ? `${err.errorCode}: ${err.message}` : err.errorCode) : err instanceof Error ? err.message : String(err);
  return scrubbed(raw, secrets);
}

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * A page the person's browser is sent to: https; or plain http on a loopback host only from an authorization server that
 * is itself plain http on that host (a local one the person confirmed). A remote https server never sends the browser to
 * a local service.
 */
function browserSafe(url: string, issuer: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') return true;
    const i = new URL(issuer);
    return u.protocol === 'http:' && LOOPBACK_NAMES.has(u.hostname) && i.protocol === 'http:' && i.hostname === u.hostname;
  } catch {
    return false;
  }
}

/** Where a pending sign-in's tokens are revoked: RFC 8414's field (the SDK's OpenID-metadata branch does not name it). */
function revocationOf(p: Pending): Pick<OAuthStored, 'revocationEndpoint' | 'clientId'> {
  const r = (p.metadata as { revocation_endpoint?: unknown }).revocation_endpoint;
  return { clientId: p.client.client_id, ...(typeof r === 'string' ? { revocationEndpoint: r } : {}) };
}

function isInvalidGrant(err: unknown): boolean {
  return err instanceof SdkOAuthError && err.errorCode === 'invalid_grant';
}

export class McpOAuth {
  private readonly pending = new Map<string, Pending>();
  private readonly byState = new Map<string, string>();
  private readonly access = new Map<string, Access>();
  private readonly refreshing = new Map<string, Promise<string>>();
  /** The newest stored form per grant (a staged sign-in's refresh rotates it before Save commits it). */
  private readonly latest = new Map<string, string>();
  /** Grants signed out here: never remembered again by a refresh that finishes late. */
  private readonly ended = new Set<string>();
  /** Grants whose newest refresh token is in memory only (its keychain write failed): the next refresh writes it. */
  private readonly unsaved = new Set<string>();
  /** Per keychain account: the tail of the writes queued by {@link withAccount}. */
  private readonly accountTails = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(private readonly deps: McpOAuthDeps) {
    this.now = deps.now ?? Date.now;
  }

  private fetchFor(policy: AddressPolicy): FetchLike {
    const f = this.deps.fetchFor?.(policy) ?? (boundFetch(policy, this.deps.dial ?? {}) as unknown as FetchLike);
    const deadline = this.deps.deadlineMs ?? OAUTH_DEADLINE_MS;
    // The SDK sends its form posts (token, refresh) as URLSearchParams; the dialer sends a string or bytes. Every request
    // carries the deadline (the dialer aborts the body read with it too).
    return async (url, init) => {
      const r = await f(url, { ...init, ...(init?.body instanceof URLSearchParams ? { body: init.body.toString() } : {}), signal: init?.signal ?? AbortSignal.timeout(deadline) });
      if (r.body === null) return r;
      // Counted as it streams, before the SDK buffers it as JSON or text (as the MCP probe's transport is, crew#1297).
      let bytes = 0;
      const body = r.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > OAUTH_RESPONSE_MAX_BYTES) {
            controller.error(new Error(`the answer from ${hostOf(String(url))} was over ${OAUTH_RESPONSE_MAX_BYTES} bytes`));
            return;
          }
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
    };
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, p] of this.pending) {
      if (p.expiresAt + SIGNIN_TTL_MS <= now) {
        this.pending.delete(id);
        this.byState.delete(p.state);
        // A finished sign-in nobody took: its tokens are dropped with it.
        const grant = p.stored === undefined ? null : parseOAuthStored(p.stored)?.grant;
        if (grant != null) this.end(grant);
      } else if (p.expiresAt <= now && p.status === 'pending') {
        p.status = 'expired';
        this.byState.delete(p.state);
      }
    }
  }

  /**
   * Start a sign-in to the MCP server at `url` for the entry `name`. Answers the page the person opens. Nothing is
   * stored: the result is held until `take` (a new entry's preview, or a saved entry's sign in again).
   *
   * `scopes`: what the caller's tools need (a PM system's profile), asked for exactly; each must be one the server lists
   * when it lists any, else the sign-in is refused (never widened to the full list). Without it, the spec's selection:
   * the 401's `scope`, else every scope the server lists.
   */
  async start(input: { name: string; url: string; redirectUri: string; policy: AddressPolicy; scopes?: readonly string[] }): Promise<{ id: string; authorizeUrl: string; host: string }> {
    this.sweep();
    if (this.pending.size >= MAX_PENDING) throw new McpOAuthError(409, 'oauth_busy', 'too many sign-ins are open; finish or wait for one to expire');
    const host = hostOf(input.url);
    const resource = canonicalResource(input.url);
    const fetchFn = this.fetchFor(input.policy);
    // The server's own 401 names its metadata (RFC 9728 §5.1); with none, the well-known location under the server's path.
    let resourceMetadataUrl: URL | undefined;
    let scopeHint: string | undefined;
    try {
      const r = await fetchFn(input.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'wicked-crew', version: '0' } } }),
      });
      await r.body?.cancel().catch(() => undefined);
      if (r.status === 401) {
        ({ resourceMetadataUrl, scope: scopeHint } = extractWWWAuthenticateParams(r));
      } else {
        throw new McpOAuthError(409, 'oauth_not_offered', `${host} did not ask for a sign-in (it answered ${r.status} without one); use an API token instead`);
      }
    } catch (err) {
      if (err instanceof McpOAuthError) throw err;
      throw new McpOAuthError(502, 'oauth_unreachable', `${host} could not be reached to start a sign-in: ${asWords(err, [])}`);
    }
    let prm;
    try {
      prm = await discoverOAuthProtectedResourceMetadata(input.url, { protocolVersion: MCP_PROTOCOL_VERSION, ...(resourceMetadataUrl !== undefined ? { resourceMetadataUrl } : {}) }, fetchFn);
    } catch {
      throw new McpOAuthError(409, 'oauth_not_offered', `${host} did not ask for a sign-in (no OAuth details in its answer); use an API token instead`);
    }
    if (!sameResource(prm.resource, input.url)) {
      throw new McpOAuthError(409, 'oauth_resource_mismatch', `${host}'s sign-in details are for another server (${prm.resource})`);
    }
    const listed = prm.scopes_supported ?? [];
    // A server that lists its scopes must list each one the tools need (an empty list lists none of them).
    const unknown = input.scopes === undefined || prm.scopes_supported === undefined ? [] : input.scopes.filter((x) => !listed.includes(x));
    if (unknown.length > 0) {
      throw new McpOAuthError(409, 'oauth_scope_unknown', `${host} no longer offers ${unknown.join(', ')}, which crew's tools need; this crew cannot sign in there (use an API token instead, and update crew)`);
    }
    const issuer = prm.authorization_servers?.[0];
    if (issuer === undefined) throw new McpOAuthError(409, 'oauth_not_offered', `${host} names no sign-in server; use an API token instead`);
    let metadata: AuthorizationServerMetadata | undefined;
    try {
      metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn, protocolVersion: MCP_PROTOCOL_VERSION });
    } catch (err) {
      throw new McpOAuthError(502, 'oauth_unreachable', `${hostOf(issuer)} could not be read for its sign-in details: ${asWords(err, [])}`);
    }
    if (metadata === undefined) throw new McpOAuthError(409, 'oauth_not_offered', `${hostOf(issuer)} publishes no sign-in details; use an API token instead`);
    // RFC 8414 §3.3: the metadata is for the issuer it was fetched for, or it is not used.
    if (metadata.issuer !== issuer) throw new McpOAuthError(409, 'oauth_issuer_mismatch', `${hostOf(issuer)}'s sign-in details name another issuer (${metadata.issuer})`);
    if (!browserSafe(String(metadata.authorization_endpoint), issuer)) {
      throw new McpOAuthError(409, 'oauth_insecure_endpoint', `${hostOf(issuer)}'s sign-in page is not https, so crew will not send your browser there; use an API token instead`);
    }
    if (!(metadata.code_challenge_methods_supported ?? []).includes('S256')) {
      throw new McpOAuthError(409, 'oauth_no_pkce', `${hostOf(issuer)} does not offer PKCE (S256), so crew will not sign in there; use an API token instead`);
    }
    if (metadata.registration_endpoint === undefined) {
      throw new McpOAuthError(409, 'oauth_no_registration', `${hostOf(issuer)} does not let apps register themselves, so crew cannot sign in on its own; use an API token instead`);
    }
    const scope = input.scopes !== undefined ? input.scopes.join(' ') : scopeHint ?? (listed.length > 0 ? listed.join(' ') : undefined);
    let client: OAuthClientInformationFull;
    try {
      // The scope is registered too: a server that limits a client to its registered scopes then allows the same set.
      client = await registerClient(issuer, {
        metadata,
        clientMetadata: { client_name: 'wicked crew', redirect_uris: [input.redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(scope !== undefined ? { scope } : {}) },
        fetchFn,
      });
    } catch (err) {
      throw new McpOAuthError(502, 'oauth_registration_failed', `${hostOf(issuer)} refused to register crew: ${asWords(err, [])}`);
    }
    if ((client.token_endpoint_auth_method ?? 'none') !== 'none') {
      throw new McpOAuthError(502, 'oauth_registration_failed', `${hostOf(issuer)} registered crew as a client with a secret (${client.token_endpoint_auth_method}); crew signs in only as a public client`);
    }
    // A server may hand back a secret even for a public client (Atlassian does): it is never used or kept.
    client = { ...client };
    delete client.client_secret;
    const state = randomBytes(32).toString('base64url');
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
      metadata,
      clientInformation: client,
      redirectUrl: input.redirectUri,
      state,
      resource: new URL(resource),
      ...(scope !== undefined ? { scope } : {}),
    });
    const id = randomUUID();
    this.pending.set(id, { id, state, name: input.name, url: input.url, host, verifier: codeVerifier, redirectUri: input.redirectUri, issuer, metadata, client, resource, asked: input.scopes?.join(' ') ?? null, policy: input.policy, expiresAt: this.now() + SIGNIN_TTL_MS, status: 'pending' });
    this.byState.set(state, id);
    return { id, authorizeUrl: authorizationUrl.href, host };
  }

  /**
   * The browser's return to the daemon. `state` is the credential (32 random bytes, used once). Answers the words the
   * page shows; never a token.
   */
  async callback(q: { state?: string | undefined; code?: string | undefined; error?: string | undefined; error_description?: string | undefined; iss?: string | undefined }): Promise<{ ok: boolean; host: string | null; words: string }> {
    this.sweep();
    const id = q.state === undefined ? undefined : this.byState.get(q.state);
    const p = id === undefined ? undefined : this.pending.get(id);
    if (p === undefined || p.status !== 'pending') {
      return { ok: false, host: null, words: 'This sign-in is not known here, was already used or took over 10 minutes. Start it again in studio.' };
    }
    this.byState.delete(p.state);
    // RFC 9207: an answer that names its issuer names this sign-in's, and one is required where the server says it sends it.
    const issRequired = (p.metadata as { authorization_response_iss_parameter_supported?: unknown }).authorization_response_iss_parameter_supported === true;
    if ((q.iss !== undefined && q.iss !== p.issuer) || (q.iss === undefined && issRequired)) {
      p.status = 'failed';
      p.words = `The answer did not come from ${hostOf(p.issuer)}, the server this sign-in was started at. Start it again in studio.`;
      return { ok: false, host: p.host, words: p.words };
    }
    if (q.error !== undefined) {
      p.status = 'failed';
      p.words = scrubbed(`${hostOf(p.issuer)} did not sign you in: ${q.error}${q.error_description !== undefined && q.error_description !== '' ? `: ${q.error_description}` : ''}`, [q.code, p.verifier, p.state]);
      return { ok: false, host: p.host, words: p.words };
    }
    if (q.code === undefined || q.code === '') {
      p.status = 'failed';
      p.words = `${hostOf(p.issuer)} sent no sign-in code back. Start it again in studio.`;
      return { ok: false, host: p.host, words: p.words };
    }
    let tokens: OAuthTokens;
    try {
      tokens = await exchangeAuthorization(p.issuer, {
        metadata: p.metadata,
        clientInformation: p.client,
        authorizationCode: q.code,
        codeVerifier: p.verifier,
        redirectUri: p.redirectUri,
        resource: new URL(p.resource),
        fetchFn: this.fetchFor(p.policy),
      });
    } catch (err) {
      p.status = 'failed';
      p.words = `${hostOf(p.issuer)} refused the sign-in code: ${asWords(err, [q.code, p.verifier, p.state])}. Start it again in studio.`;
      return { ok: false, host: p.host, words: p.words };
    }
    // A PM source's sign-in must carry what its tools need (a token answer without `scope` granted what was asked, RFC
    // 6749 §5.1). `offline_access` is shown by the refresh token itself.
    if (p.asked !== null && typeof tokens.scope === 'string') {
      const granted = new Set(tokens.scope.split(' '));
      const missing = p.asked.split(' ').filter((x) => x !== 'offline_access' && !granted.has(x));
      if (missing.length > 0) {
        await this.revoke(revocationOf(p), tokens.refresh_token ?? tokens.access_token, tokens.refresh_token !== undefined ? 'refresh_token' : 'access_token', p.policy);
        p.status = 'failed';
        p.words = `${hostOf(p.issuer)} signed you in without ${missing.join(', ')}, which crew's tools for this source need. Start it again and allow them, or use an API token instead.`;
        return { ok: false, host: p.host, words: p.words };
      }
    }
    // The 10 minutes ran out while the code was exchanged (studio was told it expired): the grant is not kept.
    if (p.status !== 'pending') {
      await this.revoke(revocationOf(p), tokens.refresh_token ?? tokens.access_token, tokens.refresh_token !== undefined ? 'refresh_token' : 'access_token', p.policy);
      return { ok: false, host: p.host, words: 'This sign-in took over 10 minutes. Start it again in studio.' };
    }
    const grant = randomUUID();
    const revocation = revocationOf(p).revocationEndpoint;
    const expiresAt = this.remember(grant, tokens);
    const stored: OAuthStored = {
      v: 1,
      grant,
      issuer: p.issuer,
      tokenEndpoint: String(p.metadata.token_endpoint),
      ...(revocation !== undefined ? { revocationEndpoint: revocation } : {}),
      clientId: p.client.client_id,
      resource: p.resource,
      ...(p.asked !== null ? { scope: p.asked } : {}),
      ...(tokens.refresh_token !== undefined ? { refreshToken: tokens.refresh_token } : { accessToken: tokens.access_token, accessExpiresAt: expiresAt }),
    };
    p.stored = JSON.stringify(stored);
    this.latest.set(grant, p.stored);
    p.status = 'signed-in';
    p.words = `Signed in to ${p.host}.`;
    return { ok: true, host: p.host, words: `Signed in to ${p.host}. You can close this tab and go back to studio.` };
  }

  /** Where a sign-in stands, for studio's poll. */
  status(id: string): { status: SigninStatus; host: string; words?: string } {
    this.sweep();
    const p = this.pending.get(id);
    if (p === undefined) throw new McpOAuthError(404, 'oauth_signin_unknown', 'this sign-in is not known or took over 10 minutes; start it again');
    return { status: p.status, host: p.host, ...(p.words !== undefined ? { words: p.words } : {}) };
  }

  /** Hand out a finished sign-in's stored form ONCE, for the entry, server and scopes it was started for. */
  take(id: string, name: string, url: string, scopes: readonly string[] | undefined): string {
    this.sweep();
    const p = this.pending.get(id);
    if (p === undefined) throw new McpOAuthError(404, 'oauth_signin_unknown', 'this sign-in is not known or took over 10 minutes; start it again');
    if (p.name !== name || !sameResource(p.url, url)) throw new McpOAuthError(409, 'oauth_signin_other', `this sign-in was started for ${p.name} at ${p.host}; start one for this entry`);
    if ((scopes?.join(' ') ?? null) !== p.asked) throw new McpOAuthError(409, 'oauth_signin_other', `this sign-in to ${p.host} asked for other access than this entry's tools need; start one for this entry`);
    if (p.status !== 'signed-in' || p.stored === undefined) throw new McpOAuthError(409, 'oauth_signin_not_finished', p.status === 'pending' ? `the sign-in to ${p.host} is not finished yet` : `the sign-in to ${p.host} did not finish; start it again`);
    const stored = p.stored;
    this.pending.delete(id);
    return stored;
  }

  private remember(grant: string, tokens: OAuthTokens): number {
    const ttl = typeof tokens.expires_in === 'number' && tokens.expires_in > 0 ? tokens.expires_in * 1000 : DEFAULT_ACCESS_TTL_MS;
    const expiresAt = this.now() + ttl;
    if (!this.ended.has(grant)) this.access.set(grant, { token: tokens.access_token, expiresAt });
    return expiresAt;
  }

  /** Forget a grant: signed out, replaced by a new sign-in, or never taken. A refresh that finishes later answers nothing. */
  end(grant: string): void {
    this.ended.add(grant);
    this.access.delete(grant);
    this.latest.delete(grant);
    this.unsaved.delete(grant);
  }

  /**
   * Run `fn` alone for keychain `account`, after every earlier call for it (a failed one included). Every write of an
   * item that may hold a sign-in takes it: the registry's saves, re-keys, sign-ins again and removals, a sign-out, and a
   * refresh's write-back. Keyed by the account, which a rename does not change (the entry's name does).
   */
  withAccount<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.accountTails.get(account) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.accountTails.set(account, tail);
    void tail.then(() => {
      if (this.accountTails.get(account) === tail) this.accountTails.delete(account);
    });
    return run;
  }

  /** The newest stored form of `stored`'s grant (what Save commits for a staged sign-in that refreshed meanwhile). */
  current(stored: string): string {
    const s = parseOAuthStored(stored);
    return s === null ? stored : (this.latest.get(s.grant) ?? stored);
  }

  /**
   * The access token to send for `stored` now, to the server at `use.url` only (the one the sign-in is bound to) and, for
   * a PM source, only from a sign-in that asked for its tools' scopes (`use.scopes`). The cached one while it has more
   * than a minute left, else a refresh (one at a time per grant). A rotated refresh token is written back to `account`'s
   * keychain item before the token is answered, when `persist` (a stored entry; a staged sign-in is never written here).
   */
  async accessToken(account: string, stored: string, policy: AddressPolicy, persist: boolean, use: { url: string; scopes: readonly string[] | undefined }): Promise<string> {
    const s = parseOAuthStored(stored);
    if (s === null) throw new McpOAuthError(409, 'oauth_signin_expired', 'the sign-in kept for this server cannot be read; sign in again');
    if (!sameResource(s.resource, use.url)) throw new McpOAuthError(409, 'oauth_resource_mismatch', `the sign-in kept here is for ${s.resource}, not ${hostOf(use.url)}: sign in to that server`);
    if (use.scopes !== undefined && s.scope !== use.scopes.join(' ')) throw new McpOAuthError(409, 'oauth_signin_other', `the sign-in kept here did not ask for what this source's tools need: sign in again`);
    if (this.ended.has(s.grant)) throw new McpOAuthError(409, 'oauth_signin_expired', `the sign-in to ${hostOf(s.resource)} was signed out: sign in again`);
    const cached = this.access.get(s.grant);
    // A token that can be renewed is renewed a minute early; one that cannot is used to its last second.
    const margin = s.refreshToken !== undefined ? REFRESH_MARGIN_MS : 0;
    if (cached !== undefined && cached.expiresAt - margin > this.now()) return cached.token;
    // No refresh token was granted: the kept access token is the credential until it expires.
    if (s.accessToken !== undefined && s.accessExpiresAt !== undefined && s.accessExpiresAt > this.now()) return s.accessToken;
    const inFlight = this.refreshing.get(s.grant);
    if (inFlight !== undefined) return inFlight;
    const run = this.refresh(account, s, policy, persist).finally(() => this.refreshing.delete(s.grant));
    this.refreshing.set(s.grant, run);
    return run;
  }

  private async refresh(account: string, s: OAuthStored, policy: AddressPolicy, persist: boolean): Promise<string> {
    const host = hostOf(s.resource);
    const latest = parseOAuthStored(this.latest.get(s.grant) ?? '') ?? s;
    if (latest.refreshToken === undefined) throw new McpOAuthError(409, 'oauth_signin_expired', `the sign-in to ${host} has ended (no renewal was granted): sign in again`);
    let tokens: OAuthTokens;
    try {
      tokens = await refreshAuthorization(s.issuer, {
        metadata: { issuer: s.issuer, token_endpoint: s.tokenEndpoint, authorization_endpoint: s.tokenEndpoint, response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'] } as AuthorizationServerMetadata,
        clientInformation: { client_id: s.clientId, token_endpoint_auth_method: 'none' } as OAuthClientInformationFull,
        refreshToken: latest.refreshToken,
        resource: new URL(s.resource),
        fetchFn: this.fetchFor(policy),
      });
    } catch (err) {
      // The server may echo any credential it holds for this grant, the access token still cached too.
      const words = asWords(err, [latest.refreshToken, this.access.get(s.grant)?.token, s.accessToken]);
      this.access.delete(s.grant);
      if (isInvalidGrant(err)) throw new McpOAuthError(409, 'oauth_signin_expired', `the sign-in to ${host} has ended or was revoked (${words}): sign in again`);
      throw new McpOAuthError(502, 'oauth_refresh_failed', `${hostOf(s.tokenEndpoint)} could not renew the sign-in to ${host} (${words})`);
    }
    // Signed out (or signed in again) while this ran: the new tokens answer nothing, and a rotated refresh token is
    // revoked rather than left live (best effort).
    if (this.ended.has(s.grant)) {
      if (tokens.refresh_token !== undefined && tokens.refresh_token !== latest.refreshToken) await this.revoke(s, tokens.refresh_token, 'refresh_token', policy);
      throw new McpOAuthError(409, 'oauth_signin_expired', `the sign-in to ${host} was signed out: sign in again`);
    }
    const rt = tokens.refresh_token;
    const rotated = rt !== undefined && rt !== latest.refreshToken;
    if (rotated) this.latest.set(s.grant, JSON.stringify({ ...latest, refreshToken: rt } satisfies OAuthStored));
    // A rotation whose write failed earlier is written now too, even when this renewal kept the token.
    if (persist && (rotated || this.unsaved.has(s.grant))) {
      await this.writeBack(account, s.grant, this.latest.get(s.grant) ?? JSON.stringify(latest));
      // The write-back waited behind the account's lock, where a sign-out or a new sign-in may have ended this grant.
      if (this.ended.has(s.grant)) throw new McpOAuthError(409, 'oauth_signin_expired', `the sign-in to ${host} was signed out: sign in again`);
    }
    this.remember(s.grant, tokens);
    return tokens.access_token;
  }

  /**
   * Write a rotated refresh token back, under the account's lock, only while the item still holds this grant: a
   * sign-out or a new sign-in that landed meanwhile is never overwritten. A failed write is remembered and retried by
   * the next refresh (the keychain would otherwise keep a refresh token the server no longer takes).
   */
  private async writeBack(account: string, grant: string, next: string): Promise<void> {
    await this.withAccount(account, async () => {
      if (this.ended.has(grant)) return;
      const now = await this.deps.secrets.get(account);
      if (now === null || parseOAuthStored(now)?.grant !== grant) return;
      try {
        await this.deps.secrets.set(account, next);
      } catch (err) {
        if (!this.ended.has(grant)) this.unsaved.add(grant);
        throw err;
      }
      this.unsaved.delete(grant);
    });
  }

  /** Revoke `token` at the server where it offers revocation (RFC 7009, a public client). Answers whether it confirmed. */
  private async revoke(s: Pick<OAuthStored, 'revocationEndpoint' | 'clientId'>, token: string, hint: 'refresh_token' | 'access_token', policy: AddressPolicy): Promise<boolean> {
    if (s.revocationEndpoint === undefined) return false;
    try {
      const body = new URLSearchParams({ token, token_type_hint: hint, client_id: s.clientId });
      const r = await this.fetchFor(policy)(s.revocationEndpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
      await r.body?.cancel().catch(() => undefined);
      return r.ok;
    } catch {
      return false;
    }
  }

  /**
   * Sign out: revoke the refresh token where the server offers revocation (best effort), forget the access token, delete
   * the keychain item, and check it is gone. Answers whether the server confirmed the revocation.
   */
  async signOut(account: string, policy: AddressPolicy): Promise<{ revoked: boolean }> {
    return this.withAccount(account, () => this.signOutNow(account, policy));
  }

  private async signOutNow(account: string, policy: AddressPolicy): Promise<{ revoked: boolean }> {
    const stored = await this.deps.secrets.get(account);
    const s = stored === null ? null : parseOAuthStored(stored);
    let revoked = false;
    if (s !== null) {
      const token = parseOAuthStored(this.latest.get(s.grant) ?? '')?.refreshToken ?? s.refreshToken ?? s.accessToken ?? null;
      this.end(s.grant);
      if (token !== null) revoked = await this.revoke(s, token, s.refreshToken !== undefined ? 'refresh_token' : 'access_token', policy);
    }
    await this.deps.secrets.delete(account);
    // The stores do not report a failed delete: a sign-in still there after it is not signed out (it would be back after a restart).
    if (await this.deps.secrets.has(account)) throw new McpOAuthError(502, 'oauth_signout_failed', 'the sign-in could not be deleted from the keychain; it is still kept there');
    return { revoked };
  }
}
