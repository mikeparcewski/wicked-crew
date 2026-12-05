// SPDX-License-Identifier: MIT
// (DES-MCP-OAUTH) Sign in to a remote MCP server: discovery from the server's 401, client registration, PKCE S256, the
// loopback callback, refresh, sign-out. The servers are loopback fakes in Atlassian's captured shapes
// (tests/support/fake-oauth-mcp.ts); every request goes through crew's real dialer.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { McpOAuth, McpOAuthError, oauthIdentity, parseOAuthStored } from '../src/mcp/oauth.js';
import type { SecretStore } from '../src/mcp/secrets.js';
import type { AddressPolicy } from '../src/sources/dialer.js';
import { jiraProfile } from '../src/knowledge/trackers/profiles/jira.js';
import { ATLASSIAN_SCOPES, type FakeOAuthMcp, startFakeOAuthMcp } from './support/fake-oauth-mcp.js';

class MemorySecretStore implements SecretStore {
  readonly available = true;
  readonly values = new Map<string, string>();
  writes = 0;
  async get(account: string): Promise<string | null> {
    return this.values.get(account) ?? null;
  }
  async has(account: string): Promise<boolean> {
    return this.values.has(account);
  }
  async set(account: string, value: string): Promise<void> {
    this.writes += 1;
    this.values.set(account, value);
  }
  async delete(account: string): Promise<void> {
    this.values.delete(account);
  }
}

const LOOPBACK: AddressPolicy = { allow: ['127.0.0.1/32'], plaintext: false };
const REDIRECT = 'http://127.0.0.1:7742/oauth/mcp/callback';

let fake: FakeOAuthMcp;
let secrets: MemorySecretStore;
let clock: number;
let oauth: McpOAuth;

beforeEach(async () => {
  fake = await startFakeOAuthMcp();
  secrets = new MemorySecretStore();
  clock = 1_000_000;
  oauth = new McpOAuth({ secrets, now: () => clock });
});

afterEach(async () => {
  await fake.close();
});

/** Where a token is sent: the fake's server, no PM scopes. */
const use = (): { url: string; scopes: readonly string[] | undefined } => ({ url: fake.mcpUrl, scopes: undefined });

async function signIn(name = 'jira'): Promise<{ id: string; stored: string }> {
  const { id, authorizeUrl } = await oauth.start({ name, url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
  const back = new URL(fake.approve(authorizeUrl));
  const r = await oauth.callback(Object.fromEntries(back.searchParams));
  expect(r.ok, r.words).toBe(true);
  return { id, stored: oauth.take(id, name, fake.mcpUrl, undefined) };
}

describe('McpOAuth.start: discovery from the 401, registration, the authorize URL', () => {
  it('finds the authorization server through the 401, registers a public client and builds a PKCE S256 URL', async () => {
    const { authorizeUrl, host } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    const u = new URL(authorizeUrl);
    expect(u.origin + u.pathname).toBe(`${fake.base}/authorize`);
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(u.searchParams.get('resource')).toBe(fake.mcpUrl);
    expect(u.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // No scopes named by the caller: the protected resource's scopes_supported (the spec's selection when the 401 names none).
    expect(u.searchParams.get('scope')).toBe(ATLASSIAN_SCOPES.join(' '));
    expect(fake.seen.register).toBe(1);
    expect(host).toBe(new URL(fake.base).host);
  });

  it('asks for exactly the scopes the caller names (Jira: its profile\'s six of the 40 Atlassian lists), never the full list', async () => {
    const scopes = jiraProfile.oauthScopes!;
    expect(scopes).toEqual(['read:jira:agent-interface', 'search:jira:agent-interface', 'write:jira:agent-interface', 'read:me', 'read:account', 'offline_access']);
    for (const x of scopes) expect(ATLASSIAN_SCOPES).toContain(x);
    const { id, authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK, scopes });
    expect(new URL(authorizeUrl).searchParams.get('scope')).toBe(scopes.join(' '));
    // Registered with the same scopes: a server that limits a client to them allows this request.
    expect(fake.seen.lastRegister?.['scope']).toBe(scopes.join(' '));
    const back = new URL(fake.approve(authorizeUrl));
    expect((await oauth.callback(Object.fromEntries(back.searchParams))).ok).toBe(true);
    // Taken only for an entry that asks the same: a sign-in with the server's own selection, or other scopes, is not it.
    expect(() => oauth.take(id, 'jira', fake.mcpUrl, ['read:me'])).toThrow(/other access/);
    expect(parseOAuthStored(oauth.take(id, 'jira', fake.mcpUrl, scopes))?.grant).toBeTruthy();
  });

  it('a sign-in with the server\'s own selection is not taken for an entry whose tools name scopes', async () => {
    const { id, authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    const back = new URL(fake.approve(authorizeUrl));
    expect((await oauth.callback(Object.fromEntries(back.searchParams))).ok).toBe(true);
    expect(() => oauth.take(id, 'jira', fake.mcpUrl, jiraProfile.oauthScopes)).toThrow(/other access/);
  });

  it('refuses, before registering, when the server no longer lists a scope the tools need (no widening to the full list)', async () => {
    fake.opts.scopes = ATLASSIAN_SCOPES.filter((x) => x !== 'search:jira:agent-interface');
    await expect(oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK, scopes: jiraProfile.oauthScopes! })).rejects.toMatchObject({ code: 'oauth_scope_unknown', message: expect.stringContaining('search:jira:agent-interface') });
    expect(fake.seen.register).toBe(0);
  });

  it('a server that lists no scopes at all lists none the tools need; one that omits the list gets the declared set', async () => {
    fake.opts.scopes = [];
    await expect(oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK, scopes: jiraProfile.oauthScopes! })).rejects.toMatchObject({ code: 'oauth_scope_unknown' });
    fake.opts.scopes = undefined;
    const { authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK, scopes: jiraProfile.oauthScopes! });
    expect(new URL(authorizeUrl).searchParams.get('scope')).toBe(jiraProfile.oauthScopes!.join(' '));
  });

  it('a PM sign-in is not taken by an entry that names no scopes, nor the other way round', async () => {
    const { id, authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK, scopes: jiraProfile.oauthScopes! });
    await oauth.callback(Object.fromEntries(new URL(fake.approve(authorizeUrl)).searchParams));
    expect(() => oauth.take(id, 'jira', fake.mcpUrl, undefined)).toThrow(/other access/);
  });

  it('refuses a registration that makes crew a client with a secret, and keeps no secret from a public one', async () => {
    fake.opts.registerAuth = 'client_secret_basic';
    await expect(oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK })).rejects.toMatchObject({ code: 'oauth_registration_failed', message: expect.stringContaining('public client') });
    fake.opts.registerAuth = null;
    const { stored } = await signIn();
    // Atlassian hands back a client_secret even for `none`: it is in no stored form.
    for (const t of fake.minted.filter((x) => x.startsWith('secret-'))) expect(stored).not.toContain(t);
  });

  it('a sign-in page over plain http on a loopback host is used only from an authorization server on that same host', async () => {
    fake.opts.authorizeEndpoint = 'http://localhost:9/authorize';
    await expect(oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK })).rejects.toMatchObject({ code: 'oauth_insecure_endpoint' });
    expect(fake.seen.register).toBe(0);
  });

  it('refuses a server whose authorization server offers no registration, by name', async () => {
    fake.opts.dcr = false;
    await expect(oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK })).rejects.toMatchObject({ code: 'oauth_no_registration' });
  });

  it('refuses an authorization server without S256', async () => {
    fake.opts.s256 = false;
    await expect(oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK })).rejects.toMatchObject({ code: 'oauth_no_pkce' });
  });

  it('refuses metadata that names another server as its resource', async () => {
    fake.opts.resource = 'https://elsewhere.example/mcp';
    await expect(oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK })).rejects.toMatchObject({ code: 'oauth_resource_mismatch' });
  });

  it('goes through the dialer: with nothing confirmed, a loopback server is not reached', async () => {
    await expect(oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: { allow: [], plaintext: false } })).rejects.toMatchObject({ code: 'oauth_unreachable' });
    expect(fake.seen.register).toBe(0);
  });
});

describe('McpOAuth.callback: the browser comes back', () => {
  it('exchanges the code once with its verifier; the stored form holds the refresh token, never the access token', async () => {
    const { id, stored } = await signIn();
    expect(fake.seen.token).toBe(1);
    expect(fake.seen.lastToken?.['resource']).toBe(fake.mcpUrl);
    const s = parseOAuthStored(stored);
    expect(s?.refreshToken).toBe(fake.minted.find((t) => t.startsWith('refresh-')));
    for (const t of fake.minted.filter((x) => x.startsWith('access-'))) expect(stored).not.toContain(t);
    expect(stored.length).toBeLessThan(4000);
    // Used once: a second take of the same sign-in is refused.
    expect(() => oauth.take(id, 'jira', fake.mcpUrl, undefined)).toThrow(McpOAuthError);
  });

  it('a state used once, or never issued, is refused with words and no exchange', async () => {
    const { authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    const back = Object.fromEntries(new URL(fake.approve(authorizeUrl)).searchParams);
    expect((await oauth.callback(back)).ok).toBe(true);
    const again = await oauth.callback(back);
    expect(again.ok).toBe(false);
    expect(again.words).toMatch(/not known here, was already used/);
    expect((await oauth.callback({ state: 'forged', code: 'x' })).ok).toBe(false);
    expect(fake.seen.token).toBe(1);
  });

  it('passes the authorization server\'s own refusal through, and the sign-in reads failed', async () => {
    const { id, authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    const r = await oauth.callback(Object.fromEntries(new URL(fake.approve(authorizeUrl, true)).searchParams));
    expect(r.ok).toBe(false);
    expect(r.words).toContain('access_denied: The user <b>declined</b> the request');
    expect(oauth.status(id).status).toBe('failed');
    expect(fake.seen.token).toBe(0);
  });

  it('a sign-in left open past 10 minutes expires', async () => {
    const { id, authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    clock += 10 * 60_000 + 1;
    expect(oauth.status(id).status).toBe('expired');
    expect((await oauth.callback(Object.fromEntries(new URL(fake.approve(authorizeUrl)).searchParams))).ok).toBe(false);
  });

  it('an answer naming another issuer is refused before any code exchange (RFC 9207)', async () => {
    const { id, authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    const back = Object.fromEntries(new URL(fake.approve(authorizeUrl)).searchParams);
    const r = await oauth.callback({ ...back, iss: 'https://elsewhere.example' });
    expect(r.ok).toBe(false);
    expect(oauth.status(id).status).toBe('failed');
    expect(fake.seen.token).toBe(0);
  });

  it('a server that says it names its issuer in the answer must name it', async () => {
    fake.opts.issSupported = true;
    const { authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    const back = Object.fromEntries(new URL(fake.approve(authorizeUrl)).searchParams);
    expect((await oauth.callback(back)).ok).toBe(false);
    expect(fake.seen.token).toBe(0);
  });

  it('a PM sign-in granted less than its tools need fails, in words naming what is missing, and the grant is revoked', async () => {
    fake.opts.grantScope = 'read:jira:agent-interface read:me';
    const { id, authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK, scopes: jiraProfile.oauthScopes! });
    const r = await oauth.callback(Object.fromEntries(new URL(fake.approve(authorizeUrl)).searchParams));
    expect(r.ok).toBe(false);
    expect(r.words).toContain('search:jira:agent-interface, write:jira:agent-interface, read:account');
    expect(r.words).not.toContain('offline_access');
    expect(() => oauth.take(id, 'jira', fake.mcpUrl, jiraProfile.oauthScopes)).toThrow(/did not finish/);
    expect(fake.seen.lastRevoke?.['token']).toBe(fake.minted.find((t) => t.startsWith('refresh-')));
  });

  it('the server\'s words are scrubbed of the code as sent and as a form or a URL encodes it', async () => {
    const { authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
    const code = 'c0de+with/slash=and space';
    const r = await oauth.callback({ state, code, error: 'invalid_request', error_description: `echo ${code} ${encodeURIComponent(code)} ${new URLSearchParams({ code }).toString()}` });
    expect(r.ok).toBe(false);
    expect(r.words).not.toContain(code);
    expect(r.words).not.toContain(encodeURIComponent(code));
    expect(r.words).not.toContain(new URLSearchParams({ x: code }).toString().slice(2));
  });

  it('a finished sign-in nobody takes is dropped with its tokens', async () => {
    const { id, authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    await oauth.callback(Object.fromEntries(new URL(fake.approve(authorizeUrl)).searchParams));
    const stored = oauth.current((oauth as unknown as { pending: Map<string, { stored: string }> }).pending.get(id)!.stored);
    clock += 2 * 10 * 60_000 + 1;
    expect(() => oauth.status(id)).toThrow(/not known/);
    await expect(oauth.accessToken('jira', stored, LOOPBACK, false, use())).rejects.toMatchObject({ code: 'oauth_signin_expired' });
  });

  it('a sign-in is taken only for the entry and server it was started for', async () => {
    const { id, authorizeUrl } = await oauth.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    await oauth.callback(Object.fromEntries(new URL(fake.approve(authorizeUrl)).searchParams));
    expect(() => oauth.take(id, 'other', fake.mcpUrl, undefined)).toThrow(/started for jira/);
    expect(() => oauth.take(id, 'jira', 'https://elsewhere.example/mcp', undefined)).toThrow(/started for jira/);
  });
});

describe('McpOAuth.accessToken: refresh', () => {
  it('sends the fresh token, then refreshes once it is within a minute of expiry and writes the rotated refresh token back', async () => {
    const { stored } = await signIn();
    secrets.values.set('jira', stored);
    const first = await oauth.accessToken('jira', stored, LOOPBACK, true, use());
    expect(first).toMatch(/^access-/);
    expect(fake.seen.refresh).toBe(0);
    clock += 3600_000 - 30_000;
    const second = await oauth.accessToken('jira', stored, LOOPBACK, true, use());
    expect(second).not.toBe(first);
    expect(fake.seen.refresh).toBe(1);
    const rewritten = parseOAuthStored(secrets.values.get('jira') ?? '');
    expect(rewritten?.refreshToken).not.toBe(parseOAuthStored(stored)?.refreshToken);
    // The identity the gate pins by does not move with a refresh.
    expect(oauthIdentity(secrets.values.get('jira') ?? '')).toBe(oauthIdentity(stored));
  });

  it('five calls at expiry make one refresh', async () => {
    const { stored } = await signIn();
    secrets.values.set('jira', stored);
    clock += 3600_000;
    fake.opts.refreshDelayMs = 50;
    const tokens = await Promise.all(Array.from({ length: 5 }, () => oauth.accessToken('jira', stored, LOOPBACK, true, use())));
    expect(new Set(tokens).size).toBe(1);
    expect(fake.seen.refresh).toBe(1);
  });

  it('after a restart (no token in memory) the first call refreshes', async () => {
    const { stored } = await signIn();
    const fresh = new McpOAuth({ secrets, now: () => clock });
    expect(await fresh.accessToken('jira', stored, LOOPBACK, true, use())).toMatch(/^access-/);
    expect(fake.seen.refresh).toBe(1);
  });

  it('a revoked or expired grant reads oauth_signin_expired, a network failure oauth_refresh_failed', async () => {
    const { stored } = await signIn();
    clock += 3600_000;
    fake.opts.refreshError = 'invalid_grant';
    await expect(oauth.accessToken('jira', stored, LOOPBACK, true, use())).rejects.toMatchObject({ code: 'oauth_signin_expired', status: 409 });
    fake.opts.refreshError = null;
    await expect(oauth.accessToken('jira', stored, { allow: [], plaintext: false }, true, use())).rejects.toMatchObject({ code: 'oauth_refresh_failed' });
  });

  it('a token is sent only to the server the sign-in is for, and for a PM source only from a sign-in that asked its scopes', async () => {
    const { stored } = await signIn();
    await expect(oauth.accessToken('jira', stored, LOOPBACK, false, { url: 'https://elsewhere.example/mcp', scopes: undefined })).rejects.toMatchObject({ code: 'oauth_resource_mismatch' });
    await expect(oauth.accessToken('jira', stored, LOOPBACK, false, { url: fake.mcpUrl, scopes: jiraProfile.oauthScopes })).rejects.toMatchObject({ code: 'oauth_signin_other' });
    expect(fake.seen.refresh).toBe(0);
  });

  it('a refresh that finishes after a sign-out answers nothing, and the token it rotated in is revoked', async () => {
    const { stored } = await signIn();
    secrets.values.set('jira', stored);
    clock += 3600_000;
    fake.opts.refreshDelayMs = 150;
    const using = oauth.accessToken('jira', stored, LOOPBACK, true, use());
    await new Promise((r) => setTimeout(r, 30));
    await oauth.signOut('jira', LOOPBACK);
    await expect(using).rejects.toMatchObject({ code: 'oauth_signin_expired' });
    // Revoked twice: the kept refresh token at sign-out, and the one the late refresh rotated in.
    expect(fake.seen.revoke).toBe(2);
    expect(fake.seen.lastRevoke?.['token']).toBe(fake.minted.filter((t) => t.startsWith('refresh-')).at(-1));
    expect(secrets.values.has('jira')).toBe(false);
  });

  it('a refresh that finishes behind the entry\'s lock, after a sign-out there, answers nothing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const locked = new McpOAuth({ secrets, now: () => clock, serial: async (_account, fn) => { await gate; await fn(); } });
    const { authorizeUrl } = await locked.start({ name: 'jira', url: fake.mcpUrl, redirectUri: REDIRECT, policy: LOOPBACK });
    const back = Object.fromEntries(new URL(fake.approve(authorizeUrl)).searchParams);
    expect((await locked.callback(back)).ok).toBe(true);
    const stored = (locked as unknown as { latest: Map<string, string> }).latest.values().next().value as string;
    secrets.values.set('jira', stored);
    clock += 3600_000;
    const using = locked.accessToken('jira', stored, LOOPBACK, true, use());
    // The refresh is back and waits at the write-back's lock; the sign-out lands first.
    await new Promise((r) => setTimeout(r, 80));
    locked.end(parseOAuthStored(stored)!.grant);
    release();
    await expect(using).rejects.toMatchObject({ code: 'oauth_signin_expired' });
  });

  it('a refresh refusal is scrubbed of the cached access token and the refresh token, as sent and encoded', async () => {
    const { stored } = await signIn();
    clock += 3600_000 - 30_000;
    fake.opts.refreshError = 'invalid_request';
    fake.opts.echoSecrets = true;
    const err = await oauth.accessToken('jira', stored, LOOPBACK, false, use()).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(McpOAuthError);
    for (const t of fake.minted) {
      expect((err as Error).message).not.toContain(t);
      expect((err as Error).message).not.toContain(encodeURIComponent(t));
    }
  });

  it('an answer over the size cap is cut off before anything buffers it', async () => {
    const { stored } = await signIn();
    clock += 3600_000;
    fake.opts.hugeRefreshBytes = 2 * 1024 * 1024;
    await expect(oauth.accessToken('jira', stored, LOOPBACK, false, use())).rejects.toMatchObject({ code: 'oauth_refresh_failed' });
  });

  it('a token server that never answers is cut off at the deadline', async () => {
    const { stored } = await signIn();
    const quick = new McpOAuth({ secrets, now: () => clock, deadlineMs: 100 });
    fake.opts.refreshDelayMs = 2000;
    const t0 = Date.now();
    await expect(quick.accessToken('jira', stored, LOOPBACK, false, use())).rejects.toMatchObject({ code: 'oauth_refresh_failed' });
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('a server that grants no refresh token: its access token is kept and used to its last second', async () => {
    fake.opts.noRefresh = true;
    const { stored } = await signIn();
    expect(parseOAuthStored(stored)?.accessToken).toMatch(/^access-/);
    const fresh = new McpOAuth({ secrets, now: () => clock });
    clock += 3600_000 - 30_000;
    expect(await fresh.accessToken('jira', stored, LOOPBACK, false, use())).toBe(parseOAuthStored(stored)?.accessToken);
    clock += 30_000;
    await expect(fresh.accessToken('jira', stored, LOOPBACK, false, use())).rejects.toMatchObject({ code: 'oauth_signin_expired' });
    expect(fake.seen.refresh).toBe(0);
  });

  it('a staged sign-in is never written to the keychain', async () => {
    const { stored } = await signIn();
    clock += 3600_000;
    await oauth.accessToken('jira', stored, LOOPBACK, false, use());
    expect(secrets.writes).toBe(0);
  });
});

describe('McpOAuth.signOut', () => {
  it('revokes the refresh token at the server and deletes the keychain item', async () => {
    const { stored } = await signIn();
    secrets.values.set('jira', stored);
    const r = await oauth.signOut('jira', LOOPBACK);
    expect(r.revoked).toBe(true);
    expect(fake.seen.lastRevoke?.['token']).toBe(parseOAuthStored(stored)?.refreshToken);
    expect(fake.seen.lastRevoke?.['token_type_hint']).toBe('refresh_token');
    expect(secrets.values.has('jira')).toBe(false);
    // The cached access token went with it: the next use must refresh, and the revoked grant cannot.
    await expect(oauth.accessToken('jira', stored, LOOPBACK, true, use())).rejects.toMatchObject({ code: 'oauth_signin_expired' });
  });

  it('a keychain that keeps the item after a delete is reported, not called signed out', async () => {
    const { stored } = await signIn();
    secrets.values.set('jira', stored);
    secrets.delete = async () => undefined;
    await expect(oauth.signOut('jira', LOOPBACK)).rejects.toMatchObject({ code: 'oauth_signout_failed' });
  });
});

describe('the PM gate pins a signed-in entry by its grant, not its tokens', () => {
  it('an approval taken before a refresh still sends after it (the refresh token rotated); a new sign-in does not', async () => {
    const { PmGate } = await import('../src/knowledge/trackers/gate-pm.js');
    const { stored } = await signIn();
    // The keychain item after a refresh rotated its refresh token: the same grant, other bytes.
    const rotated = JSON.stringify({ ...parseOAuthStored(stored), refreshToken: 'refresh-rotated' });
    const other = (await signIn()).stored;
    let kept = stored;
    const sent: Array<string | null> = [];
    const gate = new PmGate({
      store: { read: async () => ({ version: 1, servers: [] }) as never },
      secret: async () => kept,
      signedIn: async (_config, s) => `access-for-${parseOAuthStored(s)?.grant ?? ''}`,
      record: { append: async () => undefined },
      audit: { record: () => undefined },
      schedulers: { for: () => ({ admit: async () => ({ done: () => undefined }) }) } as never,
      invoke: (async (_c: unknown, secret: string | null) => {
        sent.push(secret);
        return { content: [{ type: 'text', text: '{}' }] };
      }) as never,
    });
    const e = {
      id: 'e1', name: 'jira', system: 'jira', enabled: true, access: { see: true, query: true, projects: [], everyProject: true }, trackers: [],
      record: { name: 'jira', kind: 'mcp-http', url: fake.mcpUrl, command: null, args: [], auth: { ref: 'keychain:wicked-mcp/jira', header: 'Authorization', prefix: 'Bearer ', oauth: true }, tools: [{ name: 'createJiraIssue', present: true }] },
    } as never;
    const first = await gate.vendorRead(e, 'createJiraIssue', {}, 'person');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    kept = rotated;
    const after = await gate.vendorRead(e, 'createJiraIssue', {}, 'person', undefined, first.credential ?? undefined);
    expect(after.ok, JSON.stringify(after)).toBe(true);
    // The value sent is the access token, never the stored form.
    expect(sent.every((x) => x?.startsWith('access-for-'))).toBe(true);
    kept = other;
    const otherGrant = await gate.vendorRead(e, 'createJiraIssue', {}, 'person', undefined, first.credential ?? undefined);
    expect(otherGrant).toMatchObject({ ok: false, code: 'credential_changed' });
  });
});
