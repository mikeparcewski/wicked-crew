// DES-DEMO-WRITEPATH extension (R-B F1-F3): the four source routes a recording takes, and only for a SQLite upload.
// Real routes: a CSV upload, test/check/query/ask through the scratch daemon's own hooks, the chat-turn cap on /ask.
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/api/audit.js';
import { LOCAL_ACTOR } from '../src/api/auth.js';
import { registerMcpRoutes } from '../src/api/mcp.js';
import { registerScratchMode } from '../src/api/scratch-daemon.js';
import { SCRATCH_WRITES } from '../src/api/scratch-routes.js';
import { McpRegistry } from '../src/mcp/registry.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import { probeMcpServer } from '../src/mcp/probe.js';
import type { SecretStore } from '../src/mcp/secrets.js';
import { disarmScratchSourcesForTest, scratchSourceGuard } from '../src/sources/scratch-guard.js';
import { registerSourceRoutes } from '../src/sources/routes.js';
import type { SeatTurnOutcome } from '../src/standing-orders/parse.js';
import { startGraphqlServer } from './fixtures/apps-sources/servers.mjs';
import { removeScratch } from './setup/scratch.js';

const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
const secrets: SecretStore = { available: true, get: async () => null, has: async () => false, set: async () => undefined, delete: async () => undefined } as unknown as SecretStore;
const apps: FastifyInstance[] = [];
let base: string;
let gql: { origin: string; close: () => Promise<void> };
beforeAll(async () => { gql = (await startGraphqlServer()) as typeof gql; });
afterAll(async () => { await gql.close(); });
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'scratch-src-')); });
afterEach(async () => { while (apps.length) await apps.pop()!.close(); disarmScratchSourcesForTest(); removeScratch(base); });

let draftCalls = 0;
async function scratchApp(messages = 30): Promise<string> {
  const registry = new McpRegistry({ store: new McpRegistryStore(join(base, 'mcp')), secrets, probe: probeMcpServer, discover: () => [] });
  const audit = new AuditLog(join(base, 'audit.log'), () => undefined);
  const app = Fastify({ logger: false });
  registerScratchMode(app, { WICKED_SCRATCH_KEY: JSON.stringify(jwk), WICKED_SCRATCH_ID: 'launch-0001-abcd', WICKED_SCRATCH_CAPS: JSON.stringify({ messages, runs: 5 }) }, () => {});
  // The mcp routes exist on this app (they do on a daemon): the scratch hook must still refuse `/mcp/servers*`.
  registerMcpRoutes(app, { registry, audit, actorOf: () => LOCAL_ACTOR });
  registerSourceRoutes(app, {
    registry, audit, actorOf: () => LOCAL_ACTOR, snapshotDir: join(base, 'snapshots'),
    draft: async (): Promise<SeatTurnOutcome> => { draftCalls += 1; return { ok: true, answer: '{"sql": "SELECT COUNT(*) AS n FROM people", "explanation": "x"}', seat: 'stub' }; },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  apps.push(app);
  return `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
}
const send = (o: string, p: string, body?: unknown, ct = 'application/json'): Promise<Response> =>
  fetch(`${o}/api/v1${p}`, { method: 'POST', headers: { 'content-type': ct }, body: body === undefined ? '{}' : typeof body === 'string' ? body : JSON.stringify(body) });

describe('the four source routes on a scratch daemon', () => {
  it('are on the write list (and their siblings are not)', () => {
    const on = (m: string, p: string): boolean => SCRATCH_WRITES.some(([wm, re]) => wm === m && re.test(p));
    for (const r of ['test', 'check', 'ask', 'query']) expect(on('POST', `/api/v1/sources/x/${r}`), r).toBe(true);
    for (const r of ['describe', 'profile', 'privileges', 'safety', 'test-call']) expect(on('POST', `/api/v1/sources/x/${r}`), r).toBe(false);
    expect(on('PUT', '/api/v1/sources/x/allow-writes')).toBe(false);
    expect(on('POST', '/api/v1/sources/web/install')).toBe(false);
    // The connector registry's preview and save are taken (a REST fixture source only, behind a body guard: scratch-daemon.test.ts); the rest of it is not.
    expect(on('POST', '/api/v1/mcp/servers')).toBe(true);
    expect(on('PUT', '/api/v1/mcp/servers/x/secret')).toBe(false);
    expect(on('POST', '/api/v1/apps/produce')).toBe(false);
    expect(on('GET', '/api/v1/sources/x/test')).toBe(false);
  });

  it('take a CSV upload end to end: test stores the description, check, query, ask', async () => {
    const o = await scratchApp();
    const up = await send(o, '/apps/uploads?name=people&filename=people.csv&header=yes', 'name,age\nAna,16\nBo,9\n', 'application/octet-stream');
    expect(up.status).toBe(201);
    // The upload describes the source (R-B F3): /describe is not needed, so it stays off the list.
    expect((await send(o, '/sources/people/check', { text: 'SELECT COUNT(*) AS n FROM people' })).status).toBe(200);
    const t = await (await send(o, '/sources/people/test')).json() as { ok: boolean };
    expect(t.ok).toBe(true);
    const c = await send(o, '/sources/people/check', { text: 'SELECT COUNT(*) AS n FROM people' });
    expect(c.status).toBe(200);
    const q = await (await send(o, '/sources/people/query', { sql: 'SELECT COUNT(*) AS n FROM people' })).json() as { ran: boolean; confirm: string | null };
    expect(q).toMatchObject({ ran: false });
    expect(q.confirm).not.toBeNull();
    const a = await send(o, '/sources/people/ask', { question: 'how many people?' });
    expect(a.status).toBe(200);
  });

  it('refuse a source that is not a SQLite upload, on all four routes, from the row the handler is using', async () => {
    // A saved GraphQL source, made on an ORDINARY daemon over the same registry store (a recording cannot make one).
    const registry = new McpRegistry({ store: new McpRegistryStore(join(base, 'mcp')), secrets, probe: probeMcpServer, discover: () => [] });
    const plain = Fastify({ logger: false });
    registerMcpRoutes(plain, { registry, audit: new AuditLog(join(base, 'a0.log'), () => undefined), actorOf: () => LOCAL_ACTOR });
    await plain.ready();
    const pv = (await plain.inject({ method: 'POST', url: '/api/v1/mcp/servers/preview', payload: { name: 'tix', kind: 'graphql', url: `${gql.origin}/graphql`, address: { allow: ['127.0.0.0/8'] } } })).json() as { previewHash: string };
    expect((await plain.inject({ method: 'POST', url: '/api/v1/mcp/servers', payload: { previewHash: pv.previewHash } })).statusCode).toBe(201);
    await plain.close();
    const o = await scratchApp();
    // The scratch hook takes only a REST source on the daemon's own fixture: a graphql source by URL is refused by its body guard.
    const mcp = await send(o, '/mcp/servers/preview', { name: 'x', kind: 'graphql', url: `${gql.origin}/graphql` });
    expect(((await mcp.json()) as { code: string }).code).toBe('scratch_source_refused');
    const bodies: Record<string, unknown> = { test: undefined, check: { text: 'SELECT 1' }, ask: { question: 'q' }, query: { sql: 'SELECT 1' } };
    for (const r of ['test', 'check', 'ask', 'query']) {
      const res = await send(o, `/sources/tix/${r}`, bodies[r]);
      expect(res.status, r).toBe(403);
      expect(((await res.json()) as { code: string }).code, r).toBe('scratch_source_refused');
      expect((await send(o, `/sources/nothere/${r}`, bodies[r])).status, r).toBe(404);
    }
  });

  it('the guard keys on kind and driver of the stored row, never on a name', () => {
    disarmScratchSourcesForTest();
    expect(() => scratchSourceGuard({ kind: 'sql', sql: { driver: 'postgres' } })).not.toThrow(); // an ordinary daemon: nothing is armed
    return import('../src/sources/scratch-guard.js').then(({ armScratchSources }) => {
      armScratchSources();
      expect(() => scratchSourceGuard({ kind: 'sql', sql: { driver: 'sqlite', snapshot: 'abc' } })).not.toThrow();
      for (const cfg of [{ kind: 'sql', sql: { driver: 'postgres' } }, { kind: 'sql', sql: { driver: 'mysql' } }, { kind: 'graphql' }, { kind: 'rest' }, { kind: 'sql', sql: { driver: 'sqlite' } }, { kind: 'sql', sql: { driver: 'sqlite', snapshot: '' } }, { kind: 'sql' }, {}]) {
        expect(() => scratchSourceGuard(cfg as never), JSON.stringify(cfg)).toThrow(/uploaded file/);
      }
    });
  });

  it('count /ask against the chat-turn cap: the third turn of a cap of two is refused', async () => {
    draftCalls = 0;
    const o = await scratchApp(2);
    await send(o, '/apps/uploads?name=people&filename=people.csv&header=yes', 'name,age\nAna,16\n', 'application/octet-stream');
    await send(o, '/sources/people/test');
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) codes.push((await send(o, '/sources/people/ask', { question: 'how many?' })).status);
    expect(codes.slice(0, 2)).not.toContain(403);
    expect(codes[2]).toBe(403);
    expect(draftCalls).toBe(2);
  });
});
