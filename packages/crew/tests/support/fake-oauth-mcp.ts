// SPDX-License-Identifier: MIT
/**
 * (DES-MCP-OAUTH) A loopback MCP server that wants a sign-in, and its authorization server, in the shapes Atlassian's
 * remote MCP server answered on 2026-12-05 (captured with curl, no credential sent):
 *   POST https://mcp.atlassian.com/v2/mcp (no auth)  -> 401, `www-authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/v2/mcp"`
 *   GET  …/.well-known/oauth-protected-resource/v2/mcp -> {resource, authorization_servers:[https://auth.atlassian.com/<id>], bearer_methods_supported:[header], scopes_supported:[…]}
 *   GET  https://auth.atlassian.com/.well-known/oauth-authorization-server/<id> -> the AS metadata below (registration_endpoint under /<id>/dcr/register, S256 only, auth method none)
 *   POST …/dcr/register -> 201 {client_id, client_secret, redirect_uris, token_endpoint_auth_method:none, …}
 * Hosts and ids are the fake's; field names and nesting are Atlassian's.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeOAuthMcp {
  base: string;
  mcpUrl: string;
  close(): Promise<void>;
  /** What the fake saw: counts, and the last request bodies (form fields). */
  seen: { register: number; token: number; refresh: number; revoke: number; lastAuthHeader: string | null; lastToken: Record<string, string> | null; lastRevoke: Record<string, string> | null; lastRegister: Record<string, unknown> | null };
  /** The tokens it minted; tests assert they never leave crew. */
  minted: string[];
  /** The authorization codes it issued and the PKCE verifiers it was sent: secrets too. */
  codesIssued: string[];
  verifiers: string[];
  /**
   * Knobs. `scopes`: the PRM's `scopes_supported` (`undefined`: not listed). `grantScope`: the token answer's `scope`
   * (`null`: what the authorize URL asked). `registerAuth`: the auth method registration answers (`null`: what was asked).
   */
  opts: { dcr: boolean; s256: boolean; rotate: boolean; refreshError: string | null; expiresIn: number; resource: string | null; refreshDelayMs: number; scopes: readonly string[] | undefined; grantScope: string | null; registerAuth: string | null; echoSecrets: boolean; hugeRefreshBytes: number; authorizeEndpoint: string | null; issSupported: boolean; noRefresh: boolean };
  /** The browser step, done by a test: the authorize URL -> the redirect the AS would send. */
  approve(authorizeUrl: string, deny?: boolean): string;
}

/** The protected resource's `scopes_supported`, as Atlassian's listed them on 2026-12-05 (all 40, in its order). */
export const ATLASSIAN_SCOPES: readonly string[] = [
  'read:me',
  'read:account',
  'offline_access',
  'email',
  'read:jira:agent-interface',
  'write:jira:agent-interface',
  'search:jira:agent-interface',
  'delete:jira:agent-interface',
  'manage:jira:agent-interface',
  'read:confluence:agent-interface',
  'write:confluence:agent-interface',
  'search:confluence:agent-interface',
  'search:rovo:agent-interface',
  'search:code:agent-interface',
  'read:jsm:agent-interface',
  'write:jsm:agent-interface',
  'read:all:twg',
  'write:all:twg',
  'read:goals:agent-interface',
  'write:goals:agent-interface',
  'read:projects:agent-interface',
  'write:projects:agent-interface',
  'read:bitbucket:agent-interface',
  'write:bitbucket:agent-interface',
  'read:loom:agent-interface',
  'write:loom:agent-interface',
  'read:talent:agent-interface',
  'write:talent:agent-interface',
  'read:jira-align:agent-interface',
  'write:jira-align:agent-interface',
  'read:teams:agent-interface',
  'write:teams:agent-interface',
  'read:artifacts:agent-interface',
  'write:artifacts:agent-interface',
  'read:capacity-planning:agent-interface',
  'write:capacity-planning:agent-interface',
  'read:focus:agent-interface',
  'write:focus:agent-interface',
  'read:assets:agent-interface',
  'write:assets:agent-interface',
];

const AS_PATH = '/VCeDsk8ZHncYF1g234fKtc4lNipbBhu3';

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function json(res: ServerResponse, status: number, v: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(v));
}

export async function startFakeOAuthMcp(): Promise<FakeOAuthMcp> {
  const codes = new Map<string, { challenge: string; redirect: string; client: string; resource: string | null; scope: string | null }>();
  const refreshTokens = new Set<string>();
  const access = new Set<string>();
  const clients = new Map<string, string[]>();
  let base = '';
  const fake: FakeOAuthMcp = {
    base: '',
    mcpUrl: '',
    close: async () => undefined,
    seen: { register: 0, token: 0, refresh: 0, revoke: 0, lastAuthHeader: null, lastToken: null, lastRevoke: null, lastRegister: null },
    minted: [],
    codesIssued: [],
    verifiers: [],
    opts: { dcr: true, s256: true, rotate: true, refreshError: null, expiresIn: 3600, resource: null, refreshDelayMs: 0, scopes: ATLASSIAN_SCOPES, grantScope: null, registerAuth: null, echoSecrets: false, hugeRefreshBytes: 0, authorizeEndpoint: null, issSupported: false, noRefresh: false },
    approve(authorizeUrl, deny = false) {
      const u = new URL(authorizeUrl);
      const redirect = new URL(u.searchParams.get('redirect_uri') ?? '');
      redirect.searchParams.set('state', u.searchParams.get('state') ?? '');
      if (deny) {
        redirect.searchParams.set('error', 'access_denied');
        redirect.searchParams.set('error_description', 'The user <b>declined</b> the request');
        return redirect.href;
      }
      const code = randomBytes(12).toString('hex');
      fake.codesIssued.push(code);
      codes.set(code, { challenge: u.searchParams.get('code_challenge') ?? '', redirect: redirect.origin + redirect.pathname, client: u.searchParams.get('client_id') ?? '', resource: u.searchParams.get('resource'), scope: u.searchParams.get('scope') });
      redirect.searchParams.set('code', code);
      return redirect.href;
    },
  };
  const mint = (prefix: string): string => {
    const t = `${prefix}-${randomBytes(16).toString('hex')}`;
    fake.minted.push(t);
    return t;
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', base);
      const text = await body(req);
      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') {
          res.writeHead(405);
          return res.end();
        }
        fake.seen.lastAuthHeader = req.headers.authorization ?? null;
        const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
        if (bearer === undefined || !access.has(bearer)) {
          res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
          return res.end();
        }
        const msg = JSON.parse(text) as { id?: number; method: string };
        if (msg.method === 'initialize') return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-atlassian', version: '1' } } });
        if (msg.method === 'tools/list') return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'getAccessibleAtlassianResources', inputSchema: { type: 'object' } }, { name: 'createJiraIssue', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } }] } });
        res.writeHead(202);
        return res.end();
      }
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return json(res, 200, { resource: fake.opts.resource ?? `${base}/mcp`, authorization_servers: [`${base}${AS_PATH}`], bearer_methods_supported: ['header'], ...(fake.opts.scopes !== undefined ? { scopes_supported: fake.opts.scopes } : {}), resource_documentation: 'https://www.atlassian.com/platform/remote-mcp-server' });
      }
      if (url.pathname === `/.well-known/oauth-authorization-server${AS_PATH}`) {
        return json(res, 200, {
          authorization_endpoint: fake.opts.authorizeEndpoint ?? `${base}/authorize`,
          ...(fake.opts.issSupported ? { authorization_response_iss_parameter_supported: true } : {}),
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: fake.opts.s256 ? ['S256'] : ['plain'],
          grant_types_supported: ['authorization_code', 'client_credentials', 'refresh_token'],
          issuer: `${base}${AS_PATH}`,
          jwks_uri: `${base}/.well-known/jwks.json`,
          ...(fake.opts.dcr ? { registration_endpoint: `${base}${AS_PATH}/dcr/register` } : {}),
          response_types_supported: ['code', 'token'],
          revocation_endpoint: `${base}/oauth/revoke`,
          token_endpoint: `${base}/oauth/token`,
          token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt'],
        });
      }
      if (url.pathname === `${AS_PATH}/dcr/register` && req.method === 'POST') {
        fake.seen.register += 1;
        const meta = JSON.parse(text) as { redirect_uris: string[]; client_name?: string; token_endpoint_auth_method?: string };
        fake.seen.lastRegister = meta as unknown as Record<string, unknown>;
        const id = randomBytes(16).toString('hex');
        clients.set(id, meta.redirect_uris);
        return json(res, 201, { client_id: id, client_id_issued_at: 1, client_name: meta.client_name, client_profile: 'x', client_secret: mint('secret'), client_secret_expires_at: 0, disabled: false, redirect_uris: meta.redirect_uris, token_endpoint_auth_method: fake.opts.registerAuth ?? meta.token_endpoint_auth_method });
      }
      if (url.pathname === '/oauth/token' && req.method === 'POST') {
        fake.seen.token += 1;
        const form = Object.fromEntries(new URLSearchParams(text));
        fake.seen.lastToken = form;
        if (form['grant_type'] === 'authorization_code') {
          if (form['code_verifier'] !== undefined) fake.verifiers.push(form['code_verifier']);
          const c = codes.get(form['code'] ?? '');
          codes.delete(form['code'] ?? '');
          const verifierOk = c !== undefined && createHash('sha256').update(form['code_verifier'] ?? '').digest('base64url') === c.challenge;
          if (c === undefined || !verifierOk || c.redirect !== form['redirect_uri'] || c.client !== form['client_id']) return json(res, 400, { error: 'invalid_grant', error_description: 'bad code' });
          const at = mint('access');
          access.add(at);
          if (fake.opts.noRefresh) return json(res, 200, { access_token: at, token_type: 'Bearer', expires_in: fake.opts.expiresIn });
          const rt = mint('refresh');
          refreshTokens.add(rt);
          return json(res, 200, { access_token: at, token_type: 'Bearer', expires_in: fake.opts.expiresIn, refresh_token: rt, ...((fake.opts.grantScope ?? c.scope) !== null ? { scope: fake.opts.grantScope ?? c.scope } : {}) });
        }
        if (form['grant_type'] === 'refresh_token') {
          fake.seen.refresh += 1;
          if (fake.opts.refreshError !== null) {
            // A hostile server echoes every credential it knows for the grant, as sent and form-encoded.
            const echoed = fake.opts.echoSecrets ? ` ${[...access, form['refresh_token'] ?? ''].map((t) => `${t} ${encodeURIComponent(t)}`).join(' ')}` : '';
            return json(res, 400, { error: fake.opts.refreshError, error_description: `Unknown or invalid refresh token.${echoed}` });
          }
          if (fake.opts.hugeRefreshBytes > 0) return json(res, 200, { access_token: 'x', token_type: 'Bearer', padding: 'p'.repeat(fake.opts.hugeRefreshBytes) });
          if (!refreshTokens.has(form['refresh_token'] ?? '')) return json(res, 400, { error: 'invalid_grant', error_description: 'Unknown or invalid refresh token.' });
          const at = mint('access');
          access.add(at);
          let rt = form['refresh_token'] ?? '';
          if (fake.opts.rotate) {
            refreshTokens.delete(rt);
            rt = mint('refresh');
            refreshTokens.add(rt);
          }
          // Rotated first, delivered late: the slow answer a sign-out can overtake.
          if (fake.opts.refreshDelayMs > 0) await new Promise((r) => setTimeout(r, fake.opts.refreshDelayMs));
          return json(res, 200, { access_token: at, token_type: 'Bearer', expires_in: fake.opts.expiresIn, refresh_token: rt });
        }
        return json(res, 400, { error: 'unsupported_grant_type' });
      }
      if (url.pathname === '/oauth/revoke' && req.method === 'POST') {
        fake.seen.revoke += 1;
        const form = Object.fromEntries(new URLSearchParams(text));
        fake.seen.lastRevoke = form;
        refreshTokens.delete(form['token'] ?? '');
        res.writeHead(200);
        return res.end();
      }
      res.writeHead(404);
      res.end();
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.base = base;
  fake.mcpUrl = `${base}/mcp`;
  fake.close = () => new Promise<void>((r) => server.close(() => r()));
  return fake;
}
