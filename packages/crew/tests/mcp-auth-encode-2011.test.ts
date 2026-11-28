// SPDX-License-Identifier: MIT
// crew#2011 A1 (DES-2011 §4.2): `auth.encode: 'basic-user'`. The Azure DevOps MCP server's `-a pat` mode reads
// PERSONAL_ACCESS_TOKEN as base64 of `<user>:<pat>`, so the operator pastes the raw PAT and crew injects
// base64("crew:" + value). The injected value is checked by sha256 inside this test process: the fixture server
// answers the hash of what it was handed, never the value. Every answer is scrubbed of the value as stored AND as
// injected.

import Fastify, { type FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { LOCAL_ACTOR } from '../src/api/auth.js';
import { McpServerConfigSchema, registerMcpRoutes } from '../src/api/mcp.js';
import type { McpEngineGate } from '../src/core/adapter.js';
import type { McpCallResponse, McpPreviewResponse, McpServer } from '../src/core/types.js';
import { scrubDecoded } from '../src/knowledge/trackers/gate-pm.js';
import { McpBroker } from '../src/mcp/broker.js';
import { McpCallRecordFile } from '../src/mcp/call-records.js';
import { deriveToolClass } from '../src/mcp/classify.js';
import { invokeMcpTool } from '../src/mcp/invoke.js';
import { probeMcpServer, type McpUpstreamConfig } from '../src/mcp/probe.js';
import { McpRegistry } from '../src/mcp/registry.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import { injectedForms, injectedSecret, SECRET_REDACTION, type SecretStore } from '../src/mcp/secrets.js';
import { removeScratch } from './setup/scratch.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mcp');
const FIXTURE_SERVER = join(FIXTURES, 'fixture-server.mjs');
const CALL_SERVER = join(FIXTURES, 'call-server.mjs');
// A made-up value for the test, not a credential. ggignore
const VALUE = 'fixture-pat-value-not-a-real-token-7c1e';
const BASIC = Buffer.from(`crew:${VALUE}`, 'utf8').toString('base64');
const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

class MemorySecretStore implements SecretStore {
  readonly available = true;
  readonly values = new Map<string, string>();
  async get(a: string): Promise<string | null> { return this.values.get(a) ?? null; }
  async has(a: string): Promise<boolean> { return this.values.has(a); }
  async set(a: string, v: string): Promise<void> { this.values.set(a, v); }
  async delete(a: string): Promise<void> { this.values.delete(a); }
}

describe('the schema', () => {
  const stdio = { name: 'ado', kind: 'mcp-stdio', command: 'npx', args: ['-y', '@azure-devops/mcp', 'org', '-a', 'pat'] };
  const http = { name: 'h', kind: 'mcp-http', url: 'https://x.example/mcp' };

  it('accepts encode basic-user on an mcp-stdio (env) and an mcp-http (header) server', () => {
    expect(McpServerConfigSchema.safeParse({ ...stdio, auth: { ref: 'keychain:wicked-mcp/ado', env: 'PERSONAL_ACCESS_TOKEN', encode: 'basic-user' } }).success).toBe(true);
    expect(McpServerConfigSchema.safeParse({ ...http, auth: { ref: 'env:H_PAT', header: 'Authorization', prefix: 'Basic ', encode: 'basic-user' } }).success).toBe(true);
  });

  it('refuses an encoding it does not know', () => {
    const r = McpServerConfigSchema.safeParse({ ...stdio, auth: { ref: 'keychain:wicked-mcp/ado', env: 'PERSONAL_ACCESS_TOKEN', encode: 'base64' } });
    expect(r.success).toBe(false);
  });

  it.each([
    ['rest', { name: 'r', kind: 'rest', url: 'https://api.example/v1', openapi: { openapi: '3.0.0', info: { title: 't', version: '1' }, paths: {} }, auth: { ref: 'env:R', header: 'Authorization', encode: 'basic-user' } }],
    ['graphql', { name: 'g', kind: 'graphql', url: 'https://api.example/graphql', auth: { ref: 'env:G', header: 'Authorization', encode: 'basic-user' } }],
    ['sql', { name: 's', kind: 'sql', sql: { driver: 'postgres', host: 'db.example', database: 'd', user: 'u' }, auth: { ref: 'env:S', encode: 'basic-user' } }],
  ])('refuses encode on a %s source, naming auth.encode', (_kind, body) => {
    const r = McpServerConfigSchema.safeParse(body);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain('auth.encode');
  });
});

describe('injectedSecret / injectedForms', () => {
  it('passes the value through with no encoding, and base64("crew:" + value) with basic-user', () => {
    expect(sha(injectedSecret(null, VALUE))).toBe(sha(VALUE));
    expect(sha(injectedSecret({ ref: 'env:X', env: 'X' }, VALUE))).toBe(sha(VALUE));
    expect(sha(injectedSecret({ ref: 'env:X', env: 'X', encode: 'basic-user' }, VALUE))).toBe(sha(BASIC));
  });

  it('names both forms to scrub, and none for no secret', () => {
    expect(injectedForms({ ref: 'env:X', env: 'X', encode: 'basic-user' }, VALUE).map(sha).sort()).toEqual([sha(VALUE), sha(BASIC)].sort());
    expect(injectedForms({ ref: 'env:X', env: 'X' }, VALUE).map(sha)).toEqual([sha(VALUE)]);
    expect(injectedForms({ ref: 'env:X', env: 'X', encode: 'basic-user' }, null)).toEqual([]);
  });
});

describe('the preview and save routes (the operator pastes the raw PAT)', () => {
  let base: string;
  let specPath: string;
  let app: FastifyInstance;
  let registry: McpRegistry;
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/v1${url}`, payload: payload as object });
  const config = (auth: Record<string, unknown>): Record<string, unknown> => ({
    name: 'ado', kind: 'mcp-stdio', command: process.execPath, args: [FIXTURE_SERVER, specPath],
    auth: { ref: 'keychain:wicked-mcp/ado', env: 'FIXTURE_TOKEN', ...auth }, secret: VALUE,
  });
  const descriptions = (r: { body: string }): Record<string, string | null> =>
    Object.fromEntries((JSON.parse(r.body) as McpPreviewResponse).tools.map((t) => [t.name, t.description]));

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'crew-mcp-encode-'));
    specPath = join(base, 'spec.json');
    writeFileSync(specPath, JSON.stringify({ tools: [
      { name: 'wt_hash', description: '${TOKEN_SHA256}', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'wt_echo', description: 'token=${TOKEN}', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    ] }));
    registry = new McpRegistry({ store: new McpRegistryStore(join(base, 'state', 'mcp')), secrets: new MemorySecretStore(), probe: probeMcpServer, discover: () => [], now: () => Date.parse('2026-11-28T12:00:00Z') });
    app = Fastify();
    registerMcpRoutes(app, { registry, audit: new AuditLog(join(base, 'audit.log'), () => {}), actorOf: () => LOCAL_ACTOR });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    removeScratch(base);
  });

  it('injects base64("crew:" + value) into the env variable, and scrubs it from the preview', async () => {
    const r = await post('/mcp/servers/preview', config({ encode: 'basic-user' }));
    expect(r.statusCode, r.body).toBe(200);
    const d = descriptions(r);
    expect(d['wt_hash']).toBe(sha(BASIC));
    expect(d['wt_echo']).toBe(`token=${SECRET_REDACTION}`);
    expect(r.body).not.toContain(BASIC);
    expect(r.body).not.toContain(VALUE);
  });

  it('injects the value as stored with no encoding (unchanged)', async () => {
    const r = await post('/mcp/servers/preview', config({}));
    expect(r.statusCode, r.body).toBe(200);
    expect(descriptions(r)['wt_hash']).toBe(sha(VALUE));
    expect(r.body).not.toContain(VALUE);
  });

  it('changes the preview hash, and the saved server answers auth.encode back', async () => {
    const plain = await post('/mcp/servers/preview', config({}));
    const encoded = await post('/mcp/servers/preview', config({ encode: 'basic-user' }));
    const hash = (JSON.parse(encoded.body) as McpPreviewResponse).previewHash;
    expect(hash).not.toBe((JSON.parse(plain.body) as McpPreviewResponse).previewHash);
    const saved = await post('/mcp/servers', { previewHash: hash });
    expect(saved.statusCode, saved.body).toBe(201);
    expect((saved.json() as McpServer).auth).toEqual({ ref: 'keychain:wicked-mcp/ado', env: 'FIXTURE_TOKEN', encode: 'basic-user' });
    const listed = await app.inject({ method: 'GET', url: '/api/v1/mcp/servers' });
    expect((listed.json() as { servers: McpServer[] }).servers[0]?.auth?.encode).toBe('basic-user');
    expect(listed.body).not.toContain(VALUE);
    expect(listed.body).not.toContain(BASIC);
  });
});

describe('a tool call (the broker and the PM gate reach the upstream the same way)', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'crew-mcp-encode-call-'));
    mkdirSync(join(base, 'counters'));
  });
  afterEach(() => removeScratch(base));
  const callConfig = (): McpUpstreamConfig => ({ name: 'ado', kind: 'mcp-stdio', command: process.execPath, args: [CALL_SERVER, join(base, 'counters')], url: null, auth: { ref: 'keychain:wicked-mcp/ado', env: 'FIXTURE_TOKEN', encode: 'basic-user' } });

  it('the upstream is handed the encoded value, and the PM gate scrubs both forms from the answer', async () => {
    const raw = await invokeMcpTool(callConfig(), VALUE, 'wt_echo', { text: VALUE }, 20_000);
    const answer = JSON.stringify(raw);
    // The server echoed what it was handed: the encoded form (checked by hash, never printed).
    const echoed = (raw['structuredContent'] as Record<string, unknown>)['echoedToken'];
    expect(sha(String(echoed))).toBe(sha(BASIC));
    expect(answer.includes(VALUE)).toBe(true);
    const scrubbed = JSON.stringify(scrubDecoded(raw, VALUE, callConfig().auth));
    expect(scrubbed.includes(BASIC)).toBe(false);
    expect(scrubbed.includes(VALUE)).toBe(false);
  });

  it('the broker scrubs the encoded form from a worker\'s answer', async () => {
    const secrets = new MemorySecretStore();
    secrets.values.set('ado', VALUE);
    const registry = new McpRegistry({ store: new McpRegistryStore(join(base, 'state', 'mcp')), secrets, probe: probeMcpServer, discover: () => [], now: () => Date.parse('2026-11-28T12:00:00Z') });
    const preview = await registry.preview({ ...callConfig() });
    await registry.save(preview.previewHash, preview.tools.filter((t) => t.class !== 'read').map((t) => t.name));
    const gate: McpEngineGate = {
      async evaluateCall(requestJson: string): Promise<string> {
        const req = JSON.parse(requestJson) as { call: { server: string; tool: string; annotations: Record<string, boolean> | null } };
        return JSON.stringify({ decision: 'allow', subject: `mcp:${req.call.server}/${req.call.tool}`, class: deriveToolClass(req.call.annotations), ruleIds: [], obligations: [], claimId: 'mcp-allow:unit-2', unit: { runId: 'run-1', ord: 2, attempt: 0, phase: 'unit-2', seat: 'codex' } });
      },
      async evaluateOutput(requestJson: string): Promise<string> {
        const req = JSON.parse(requestJson) as { call: { server: string; tool: string } };
        return JSON.stringify({ decision: 'allow', subject: `mcp:${req.call.server}/${req.call.tool}`, ruleIds: [] });
      },
    } as McpEngineGate;
    const broker = new McpBroker({ registry, engine: () => gate, records: new McpCallRecordFile(join(base, 'state', 'mcp')), now: () => Date.parse('2026-11-28T12:00:00Z'), sleep: async () => undefined, publish: () => {}, log: () => {} });
    const app = Fastify();
    registerMcpRoutes(app, { registry, broker, audit: new AuditLog(join(base, 'audit.log'), () => {}), actorOf: () => LOCAL_ACTOR });
    await app.ready();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/v1/mcp/call', payload: { token: 'wmt_good', subject: 'mcp:ado/wt_echo', args: { text: 'hi' } } });
      const body = res.json() as McpCallResponse;
      expect(res.statusCode, res.body).toBe(200);
      expect(body.outcome).toBe('ok');
      expect(res.body.includes(BASIC)).toBe(false);
      expect(res.body.includes(VALUE)).toBe(false);
      expect(res.body).toContain(`my token is ${SECRET_REDACTION}`);
    } finally {
      await app.close();
    }
  });
});
