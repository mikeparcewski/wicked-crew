// SPDX-License-Identifier: MIT
// (DES-MCP-OAUTH) The sign-in through the daemon's own routes: start, the browser's return, the staged preview, the
// save, sign out. The MCP server and its authorization server are the loopback fake in Atlassian's captured shapes.
// No token, code or state is in any answer, log line or audit entry.
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { API_PREFIX } from '../src/api/api-prefix.js';
import { AuditLog } from '../src/api/audit.js';
import { LOCAL_ACTOR } from '../src/api/auth.js';
import { registerMcpRoutes } from '../src/api/mcp.js';
import type { Actor, McpPreviewResponse, McpServer } from '../src/core/types.js';
import { jiraProfile } from '../src/knowledge/trackers/profiles/jira.js';
import { parseOAuthStored } from '../src/mcp/oauth.js';
import { probeMcpServer } from '../src/mcp/probe.js';
import { McpRegistry } from '../src/mcp/registry.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import type { SecretStore } from '../src/mcp/secrets.js';
import { removeScratch } from './setup/scratch.js';
import { ATLASSIAN_SCOPES, type FakeOAuthMcp, startFakeOAuthMcp } from './support/fake-oauth-mcp.js';

class MemorySecretStore implements SecretStore {
  readonly available = true;
  readonly values = new Map<string, string>();
  async get(account: string): Promise<string | null> {
    return this.values.get(account) ?? null;
  }
  async has(account: string): Promise<boolean> {
    return this.values.has(account);
  }
  async set(account: string, value: string): Promise<void> {
    this.values.set(account, value);
  }
  async delete(account: string): Promise<void> {
    this.values.delete(account);
  }
}

const V = API_PREFIX;
const HOST = '127.0.0.1:7742';
const ADDRESS = { allow: ['127.0.0.1/32'] };

let base: string;
let fake: FakeOAuthMcp;
let secrets: MemorySecretStore;
let logs: string[];
let answers: string[];
let app: FastifyInstance;
let actor: Actor;
let registry: McpRegistry;

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, host = HOST) {
  const r = await app.inject({ method, url, headers: { host }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  answers.push(r.body);
  return r;
}

function jiraConfig(extra: Record<string, unknown> = {}) {
  return { name: 'jira', kind: 'mcp-http', url: fake.mcpUrl, address: ADDRESS, auth: { ref: 'keychain:wicked-mcp/jira', header: 'Authorization', prefix: 'Bearer ', oauth: true }, ...extra };
}

/** The person's browser: open the page, consent, come back to the daemon. */
async function browser(authorizeUrl: string, deny = false) {
  const back = new URL(fake.approve(authorizeUrl, deny));
  return call('GET', back.pathname + back.search);
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'crew-mcp-oauth-'));
  fake = await startFakeOAuthMcp();
  secrets = new MemorySecretStore();
  logs = [];
  answers = [];
  registry = new McpRegistry({ store: new McpRegistryStore(join(base, 'state', 'mcp')), secrets, probe: probeMcpServer, discover: () => [] });
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      logs.push(chunk.toString('utf8'));
      done();
    },
  });
  app = Fastify({ logger: { level: 'trace', stream } });
  actor = LOCAL_ACTOR;
  registerMcpRoutes(app, { registry, audit: new AuditLog(join(base, 'audit.log'), (m) => logs.push(m)), actorOf: () => actor });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await fake.close();
  removeScratch(base);
});

describe('sign in to a remote MCP server through the routes', () => {
  it('start -> browser -> staged preview -> save keeps the sign-in in the keychain, and no secret leaves crew', async () => {
    const started = await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS, pm: { system: 'jira' } });
    expect(started.statusCode, started.body).toBe(201);
    const { id, authorizeUrl } = started.json() as { id: string; authorizeUrl: string };
    // A Jira source asks for what crew's Jira tools need, not all 40 scopes the server lists.
    expect(new URL(authorizeUrl).searchParams.get('scope')).toBe(jiraProfile.oauthScopes!.join(' '));
    const redirect = new URL(new URL(authorizeUrl).searchParams.get('redirect_uri') ?? '');
    expect(redirect.hostname).toBe('127.0.0.1');
    expect(redirect.pathname).toBe('/oauth/mcp/callback');
    expect((await call('GET', `${V}/mcp/oauth/signins/${id}`)).json()).toMatchObject({ status: 'pending' });

    const page = await browser(authorizeUrl);
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('Signed in to');
    expect(page.body).not.toContain('<script');
    expect((await call('GET', `${V}/mcp/oauth/signins/${id}`)).json()).toMatchObject({ status: 'signed-in' });

    const preview = await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: id, pm: { system: 'jira' } }));
    expect(preview.statusCode, preview.body).toBe(200);
    const p = preview.json() as McpPreviewResponse;
    expect(p.tools.map((t) => t.name)).toContain('createJiraIssue');
    expect(fake.seen.lastAuthHeader).toMatch(/^Bearer access-/);
    expect(secrets.values.has('jira'), 'a preview writes nothing').toBe(false);

    const saved = await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash });
    expect(saved.statusCode, saved.body).toBe(201);
    const s = saved.json() as McpServer;
    expect(s.auth).toMatchObject({ oauth: true, ref: 'keychain:wicked-mcp/jira' });
    expect(s.authState).toBe('set');
    expect(parseOAuthStored(secrets.values.get('jira') ?? '')?.refreshToken).toMatch(/^refresh-/);
    // A typed secret cannot replace a sign-in.
    const typed = await app.inject({ method: 'PUT', url: `${V}/mcp/servers/jira/secret`, headers: { host: HOST }, payload: { value: 'typed-value-not-a-secret' } });
    expect(typed.statusCode).toBe(409);
    expect(typed.json()).toMatchObject({ code: 'oauth_signed_in' });

    // The leak scan: every token the fake minted, the code it issued and the verifier it was sent, and the state, against
    // every answer, log line and audit entry.
    const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
    const audit = readFileSync(join(base, 'audit.log'), 'utf8');
    expect(fake.codesIssued).toHaveLength(1);
    expect(fake.verifiers).toHaveLength(1);
    for (const secret of [...fake.minted, ...fake.codesIssued, ...fake.verifiers]) {
      for (const text of [...answers, ...logs, audit]) expect(text).not.toContain(secret);
    }
    // The state rides only the page the person opens (crew's start answer): no other answer, no log, no audit entry.
    for (const text of [...answers.filter((a) => a !== started.body), ...logs, audit]) expect(text).not.toContain(state);
    expect(logs.join('\n')).not.toContain('/oauth/mcp/callback');
  });

  it('a sign-in started without the PM system is not staged on a Jira source; a saved Jira source signs in again with its own scopes', async () => {
    const plain = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    expect(new URL(plain.authorizeUrl).searchParams.get('scope')).toBe(ATLASSIAN_SCOPES.join(' '));
    await browser(plain.authorizeUrl);
    const refused = await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: plain.id, pm: { system: 'jira' } }));
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'oauth_signin_other' });

    const first = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS, pm: { system: 'jira' } })).json() as { id: string; authorizeUrl: string };
    await browser(first.authorizeUrl);
    const p = (await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: first.id, pm: { system: 'jira' } }))).json() as McpPreviewResponse;
    expect((await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash })).statusCode).toBe(201);
    // Sign in again names no system: the saved entry's own pm decides.
    const again = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl })).json() as { id: string; authorizeUrl: string };
    expect(new URL(again.authorizeUrl).searchParams.get('scope')).toBe(jiraProfile.oauthScopes!.join(' '));
    await browser(again.authorizeUrl);
    const r = await call('POST', `${V}/mcp/servers/jira/oauth`, { signin: again.id });
    expect(r.statusCode, r.body).toBe(200);
  });

  it('a repeated parameter in the answer fails the sign-in (a repeated iss is not read as absent)', async () => {
    const { id, authorizeUrl } = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    const back = new URL(fake.approve(authorizeUrl));
    const page = await call('GET', `${back.pathname}${back.search}&iss=https%3A%2F%2Felsewhere.example&iss=https%3A%2F%2Fother.example`);
    expect(page.statusCode).toBe(400);
    expect(page.body).toContain('repeated iss');
    expect((await call('GET', `${V}/mcp/oauth/signins/${id}`)).json()).toMatchObject({ status: 'failed' });
    expect(fake.seen.token).toBe(0);
  });

  it('the browser coming back with a refusal shows the server\'s words, escaped', async () => {
    const { id, authorizeUrl } = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    const page = await browser(authorizeUrl, true);
    expect(page.statusCode).toBe(400);
    expect(page.body).toContain('access_denied: The user &lt;b&gt;declined&lt;/b&gt; the request');
    expect((await call('GET', `${V}/mcp/oauth/signins/${id}`)).json()).toMatchObject({ status: 'failed' });
  });

  it('only a person starts a sign-in, reads one, stages one, signs in again or out', async () => {
    const { id, authorizeUrl } = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'x', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    await browser(authorizeUrl);
    actor = { id: 'w', kind: 'agent', trust: 'operator' } as Actor;
    const r = await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ code: 'oauth_human_only' });
    expect((await call('GET', `${V}/mcp/oauth/signins/${id}`)).statusCode).toBe(403);
    // A finished sign-in on a server that is not a PM source: still a person's to stage.
    const staged = await call('POST', `${V}/mcp/servers/preview`, { name: 'x', kind: 'mcp-http', url: fake.mcpUrl, auth: { ref: 'keychain:wicked-mcp/x', header: 'Authorization', prefix: 'Bearer ', oauth: true }, signin: id });
    expect(staged.statusCode).toBe(403);
    expect(staged.json()).toMatchObject({ code: 'oauth_human_only' });
    expect((await call('POST', `${V}/mcp/servers/jira/oauth`, { signin: id })).statusCode).toBe(403);
    expect((await call('DELETE', `${V}/mcp/servers/jira/oauth`)).statusCode).toBe(403);
    // Removing a signed-in server signs it out: a person's too.
    actor = LOCAL_ACTOR;
    const p = (await call('POST', `${V}/mcp/servers/preview`, { name: 'x', kind: 'mcp-http', url: fake.mcpUrl, address: ADDRESS, auth: { ref: 'keychain:wicked-mcp/x', header: 'Authorization', prefix: 'Bearer ', oauth: true }, signin: id })).json() as McpPreviewResponse;
    expect((await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash })).statusCode).toBe(201);
    actor = { id: 'w', kind: 'agent', trust: 'operator' } as Actor;
    const removed = await call('DELETE', `${V}/mcp/servers/x`);
    expect(removed.statusCode).toBe(403);
    expect(removed.json()).toMatchObject({ code: 'oauth_human_only' });
    expect(fake.seen.revoke).toBe(0);
  });

  it('a kept sign-in goes only to its own server, from its own entry, and never as a typed token', async () => {
    const { id, authorizeUrl } = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    await browser(authorizeUrl);
    const p = (await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: id }))).json() as McpPreviewResponse;
    expect((await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash })).statusCode).toBe(201);
    const kept = secrets.values.get('jira') ?? '';
    const other = await startFakeOAuthMcp();
    try {
      // The same entry edited to another server: the sign-in is for the first one.
      const moved = await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ url: other.mcpUrl }));
      expect(moved.statusCode).toBe(409);
      expect(moved.json()).toMatchObject({ code: 'oauth_resource_mismatch' });
      // Another entry naming this one's keychain item.
      const borrowed = await call('POST', `${V}/mcp/servers/preview`, { ...jiraConfig({ url: other.mcpUrl }), name: 'borrower' });
      expect(borrowed.statusCode).toBe(400);
      expect(borrowed.json()).toMatchObject({ code: 'oauth_not_allowed' });
      // The same item named without auth.oauth: the kept form (with its refresh token) is not sent as a token.
      const typed = await call('POST', `${V}/mcp/servers/preview`, { ...jiraConfig(), auth: { ref: 'keychain:wicked-mcp/jira', header: 'Authorization', prefix: 'Bearer ' } });
      expect(typed.statusCode).toBe(409);
      expect(typed.json()).toMatchObject({ code: 'oauth_signed_in' });
      expect(other.seen.lastAuthHeader).toBeNull();
      expect(fake.seen.lastAuthHeader ?? '').not.toContain(parseOAuthStored(kept)?.refreshToken ?? 'none');
      // A sign-in's kept form is never typed in: it comes from a finished sign-in only.
      const forged = await call('POST', `${V}/mcp/servers/preview`, { ...jiraConfig(), secret: JSON.stringify({ v: 1, grant: 'g', issuer: 'i', tokenEndpoint: 't', clientId: 'c', resource: fake.mcpUrl, accessToken: 'forged-not-a-secret', accessExpiresAt: 9e15 }) });
      expect(forged.statusCode).toBe(400);
      expect(forged.json()).toMatchObject({ code: 'oauth_not_allowed' });
      // A save over a signed-in server by an agent: refused.
      actor = { id: 'w', kind: 'agent', trust: 'operator' } as Actor;
      // (No address in the body: confirming one is a person's on its own.)
      const over = await call('POST', `${V}/mcp/servers/preview`, { ...jiraConfig(), address: undefined, auth: null });
      expect(over.statusCode).toBe(403);
      expect(over.json()).toMatchObject({ code: 'oauth_human_only' });
      actor = LOCAL_ACTOR;
      // A saved sign-in that asked the server's own scopes is not made a Jira source's: that needs a Jira sign-in.
      const promoted = await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ pm: { system: 'jira' } }));
      expect(promoted.statusCode).toBe(409);
      expect(promoted.json()).toMatchObject({ code: 'oauth_signin_other' });
    } finally {
      await other.close();
    }
  });

  it('a daemon reached other than at a loopback name cannot be come back to', async () => {
    const r = await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS }, 'crew.example.internal:7742');
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'oauth_loopback_only' });
  });

  it('a sign-in staged on a server whose auth is not a sign-in is refused, as is oauth on another kind', async () => {
    const bad = await call('POST', `${V}/mcp/servers/preview`, { ...jiraConfig({ signin: '00000000-0000-4000-8000-000000000000' }), auth: { ref: 'keychain:wicked-mcp/jira', header: 'Authorization', prefix: 'Bearer ' } });
    expect(bad.statusCode).toBe(400);
    const rest = await call('POST', `${V}/mcp/servers/preview`, { name: 'x', kind: 'mcp-stdio', command: 'true', auth: { ref: 'keychain:wicked-mcp/x', env: 'T', oauth: true } });
    expect(rest.statusCode).toBe(400);
  });

  it('sign out revokes at the server and deletes the kept sign-in; the entry stays and reads missing', async () => {
    const { id, authorizeUrl } = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    await browser(authorizeUrl);
    const p = (await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: id }))).json() as McpPreviewResponse;
    expect((await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash })).statusCode).toBe(201);
    const out = await call('DELETE', `${V}/mcp/servers/jira/oauth`);
    expect(out.statusCode, out.body).toBe(200);
    expect(out.json()).toEqual({ signedOut: true, revoked: true });
    expect(fake.seen.revoke).toBe(1);
    expect(secrets.values.has('jira')).toBe(false);
    const list = (await call('GET', `${V}/mcp/servers`)).json() as { servers: McpServer[] };
    expect(list.servers.find((x) => x.name === 'jira')?.authState).toBe('missing');
  });

  it('a keychain that keeps the item after a delete: sign-out says so (502), and removal reports the orphan', async () => {
    const { id, authorizeUrl } = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    await browser(authorizeUrl);
    const p = (await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: id }))).json() as McpPreviewResponse;
    expect((await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash })).statusCode).toBe(201);
    secrets.delete = async () => undefined;
    const out = await call('DELETE', `${V}/mcp/servers/jira/oauth`);
    expect(out.statusCode).toBe(502);
    expect(out.json()).toMatchObject({ code: 'oauth_signout_failed', error: expect.stringContaining('still kept') });
    const removed = await call('DELETE', `${V}/mcp/servers/jira`);
    expect(removed.statusCode).toBe(500);
    expect(removed.json()).toMatchObject({ code: 'secret_orphaned' });
  });

  it('sign in again replaces the kept sign-in with a new grant', async () => {
    const first = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    await browser(first.authorizeUrl);
    const p = (await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: first.id }))).json() as McpPreviewResponse;
    await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash });
    const grant = parseOAuthStored(secrets.values.get('jira') ?? '')?.grant;
    const again = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl })).json() as { id: string; authorizeUrl: string };
    await browser(again.authorizeUrl);
    const r = await call('POST', `${V}/mcp/servers/jira/oauth`, { signin: again.id });
    expect(r.statusCode, r.body).toBe(200);
    expect(parseOAuthStored(secrets.values.get('jira') ?? '')?.grant).not.toBe(grant);
  });

  it('a refresh racing a sign-out never puts the sign-in back', async () => {
    const { id, authorizeUrl } = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    await browser(authorizeUrl);
    const p = (await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: id }))).json() as McpPreviewResponse;
    expect((await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash })).statusCode).toBe(201);
    const config = await registry.inspectTarget('jira');
    if (config === null) throw new Error('jira was not saved');
    // Expire the cached token so the next use refreshes, slowly; sign out while it is in flight.
    (registry.oauth as unknown as { access: Map<string, { expiresAt: number }> }).access.forEach((a) => (a.expiresAt = 0));
    fake.opts.refreshDelayMs = 150;
    const using = registry.callSecret(config);
    await new Promise((r) => setTimeout(r, 30));
    expect((await call('DELETE', `${V}/mcp/servers/jira/oauth`)).statusCode).toBe(200);
    // The caller gets no token from a refresh that finished after the sign-out.
    await expect(using).rejects.toMatchObject({ code: 'oauth_signin_expired' });
    await new Promise((r) => setTimeout(r, 50));
    expect(secrets.values.has('jira')).toBe(false);
  });

  it('a renamed entry signed in again while a refresh writes back keeps the new sign-in (the lock follows the keychain account)', async () => {
    const first = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    await browser(first.authorizeUrl);
    const p = (await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: first.id }))).json() as McpPreviewResponse;
    expect((await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash })).statusCode).toBe(201);
    const original = parseOAuthStored(secrets.values.get('jira') ?? '')?.grant;
    const config = await registry.inspectTarget('jira');
    if (config === null) throw new Error('jira was not saved');
    (registry.oauth as unknown as { access: Map<string, { expiresAt: number }> }).access.forEach((a) => (a.expiresAt = 0));
    // The refresh's write-back stops inside its keychain write (after its same-grant check).
    let entered!: () => void;
    const inWrite = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const set = secrets.set.bind(secrets);
    let once = true;
    secrets.set = async (a: string, v: string) => {
      if (once) {
        once = false;
        entered();
        await held;
      }
      await set(a, v);
    };
    const using = registry.callSecret(config).then(() => 'answered', (e: { code?: string }) => e.code);
    await inWrite;
    expect((await call('POST', `${V}/mcp/servers/jira/rename`, { to: 'renamed' })).statusCode).toBe(200);
    const again = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'renamed', url: fake.mcpUrl })).json() as { id: string; authorizeUrl: string };
    await browser(again.authorizeUrl);
    const signingIn = call('POST', `${V}/mcp/servers/renamed/oauth`, { signin: again.id });
    await Promise.race([signingIn, new Promise((r) => setTimeout(r, 100))]);
    release();
    expect((await signingIn).statusCode).toBe(200);
    expect(['answered', 'oauth_signin_expired']).toContain(await using);
    // The renamed entry still owns the account it was saved under: it holds the new sign-in, not the renewed old one.
    const kept = parseOAuthStored(secrets.values.get('jira') ?? '');
    expect(kept).not.toBeNull();
    expect(kept?.grant).not.toBe(original);
    // After a restart the entry signs in with the new grant.
    const renamed = await registry.inspectTarget('renamed');
    if (renamed === null) throw new Error('renamed is gone');
    const fresh = new McpRegistry({ store: new McpRegistryStore(join(base, 'state', 'mcp')), secrets, probe: probeMcpServer, discover: () => [] });
    expect((await fresh.callSecret(renamed)).secret).toBeTruthy();
    expect(parseOAuthStored(secrets.values.get('jira') ?? '')?.grant).toBe(kept?.grant);
  });

  it('a rotated refresh token whose keychain write failed is written by the next refresh, even one that keeps it', async () => {
    const { id, authorizeUrl } = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
    await browser(authorizeUrl);
    const p = (await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: id }))).json() as McpPreviewResponse;
    expect((await call('POST', `${V}/mcp/servers`, { previewHash: p.previewHash })).statusCode).toBe(201);
    const config = await registry.inspectTarget('jira');
    if (config === null) throw new Error('jira was not saved');
    const expire = () => (registry.oauth as unknown as { access: Map<string, { expiresAt: number }> }).access.forEach((a) => (a.expiresAt = 0));
    expire();
    const set = secrets.set.bind(secrets);
    let fail = true;
    secrets.set = async (a: string, v: string) => {
      if (fail) {
        fail = false;
        throw new Error('the keychain is locked');
      }
      await set(a, v);
    };
    await expect(registry.callSecret(config)).rejects.toThrow(/keychain is locked/);
    const rotated = fake.minted.filter((t) => t.startsWith('refresh-')).at(-1);
    expect(parseOAuthStored(secrets.values.get('jira') ?? '')?.refreshToken).not.toBe(rotated);
    // The server keeps the refresh token this time: the write that failed is made now.
    fake.opts.rotate = false;
    expire();
    expect((await registry.callSecret(config)).secret).toBeTruthy();
    expect(parseOAuthStored(secrets.values.get('jira') ?? '')?.refreshToken).toBe(rotated);
    // A restart renews with it.
    const fresh = new McpRegistry({ store: new McpRegistryStore(join(base, 'state', 'mcp')), secrets, probe: probeMcpServer, discover: () => [] });
    expect((await fresh.callSecret(config)).secret).toBeTruthy();
  });

  it('a save that fails after a renewal of the kept sign-in puts back the renewed refresh token, not the one it read', async () => {
    const signedIn = async () => {
      const { id, authorizeUrl } = (await call('POST', `${V}/mcp/oauth/signins`, { name: 'jira', url: fake.mcpUrl, address: ADDRESS })).json() as { id: string; authorizeUrl: string };
      await browser(authorizeUrl);
      return (await call('POST', `${V}/mcp/servers/preview`, jiraConfig({ signin: id }))).json() as McpPreviewResponse;
    };
    expect((await call('POST', `${V}/mcp/servers`, { previewHash: (await signedIn()).previewHash })).statusCode).toBe(201);
    const original = secrets.values.get('jira');
    const config = await registry.inspectTarget('jira');
    if (config === null) throw new Error('jira was not saved');
    const second = await signedIn();
    (registry.oauth as unknown as { access: Map<string, { expiresAt: number }> }).access.forEach((a) => (a.expiresAt = 0));
    // The save reads the kept sign-in, then waits; a call renews that sign-in (rotating its refresh token) meanwhile.
    let entered!: () => void;
    const read = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const get = secrets.get.bind(secrets);
    let hold = true;
    secrets.get = async (a: string) => {
      const v = await get(a);
      if (hold) {
        hold = false;
        entered();
        await held;
      }
      return v;
    };
    // The save's registry write fails, so it rolls the keychain item back.
    const store = (registry as unknown as { deps: { store: McpRegistryStore } }).deps.store;
    const mutate = store.mutate.bind(store);
    let fail = true;
    store.mutate = (async (...args: Parameters<McpRegistryStore['mutate']>) => {
      if (fail) {
        fail = false;
        throw new Error('the registry write failed');
      }
      return mutate(...args);
    }) as McpRegistryStore['mutate'];
    const saving = call('POST', `${V}/mcp/servers`, { previewHash: second.previewHash });
    await read;
    const renewing = registry.callSecret(config);
    await Promise.race([renewing, new Promise((r) => setTimeout(r, 100))]);
    const rotated = fake.minted.filter((t) => t.startsWith('refresh-')).at(-1);
    expect(rotated).not.toBe(parseOAuthStored(original ?? '')?.refreshToken);
    release();
    expect((await saving).statusCode).toBe(500);
    expect((await renewing).secret).toBeTruthy();
    // The kept sign-in is the renewed one: a restart renews with it, even from a server that keeps the token.
    expect(parseOAuthStored(secrets.values.get('jira') ?? '')?.refreshToken).toBe(rotated);
    fake.opts.rotate = false;
    const fresh = new McpRegistry({ store: new McpRegistryStore(join(base, 'state', 'mcp')), secrets, probe: probeMcpServer, discover: () => [] });
    expect((await fresh.callSecret(config)).secret).toBeTruthy();
  });
});
