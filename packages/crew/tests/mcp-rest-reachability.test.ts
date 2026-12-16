// (crew#2238) A `rest` source's Test connection and its health badge tell the truth about the base URL:
// a pasted OpenAPI document never touches the host, so the probe asks it.
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeMcpServer } from '../src/mcp/probe.js';
import { McpRegistry } from '../src/mcp/registry.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import { checkRestReachable, probeRestServer } from '../src/mcp/rest.js';
import type { SecretStore } from '../src/mcp/secrets.js';
import { removeScratch } from './setup/scratch.js';

const DOC = { openapi: '3.0.3', info: { title: 'T', version: '1' }, paths: { '/items': { get: { operationId: 'listItems', summary: 'List' } } } };
const noSecrets: SecretStore = { available: true, get: async () => null, has: async () => false, set: async () => undefined, delete: async () => undefined };
const cfg = (url: string) => ({ name: 'items', kind: 'rest' as const, command: null, args: [], url, auth: null, openapi: DOC, address: { allow: ['127.0.0.0/8'], plaintext: true } });

const servers: Server[] = [];
const scratch: string[] = [];
async function listen(status: number): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => res.writeHead(status).end('x'));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));
afterEach(async () => {
  for (const s of servers.splice(0)) if (s.listening) await close(s);
  for (const d of scratch.splice(0)) removeScratch(d);
});

describe('checkRestReachable asks the base URL even when the document is pasted', () => {
  it('a preview with a pasted document stays offline: a dead host still previews', async () => {
    const { server, url } = await listen(200);
    await close(server);
    expect(await probeRestServer(cfg(url), null)).toMatchObject({ ok: true });
  });

  it('a refused connection fails with the reason', async () => {
    const { server, url } = await listen(200);
    await close(server);
    expect(await checkRestReachable(cfg(url), null)).toMatchObject({ ok: false, error: expect.stringContaining('ECONNREFUSED') });
  });

  it('a name that does not resolve fails', async () => {
    const c = { ...cfg('https://api.nowhere.test'), address: null };
    expect(await checkRestReachable(c, null, { resolver: async () => [] })).toMatchObject({ ok: false, error: expect.stringContaining('did not resolve') });
    const dns = Object.assign(new Error('getaddrinfo ENOTFOUND api.nowhere.test'), { code: 'ENOTFOUND' });
    expect(await checkRestReachable(c, null, { resolver: async () => ['93.184.216.34'], fetch: async () => { throw dns; } })).toMatchObject({ ok: false, error: expect.stringContaining('ENOTFOUND') });
  });

  it('a timeout fails and says so', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const c = { ...cfg('https://api.example.com'), address: null };
    expect(await checkRestReachable(c, null, { resolver: async () => ['93.184.216.34'], fetch: async () => { throw timeout; } })).toMatchObject({ ok: false, error: expect.stringContaining('did not answer within') });
  });

  it('a reachable host that answers 200 is ok with no note', async () => {
    const { url } = await listen(200);
    expect(await checkRestReachable(cfg(url), null)).toEqual({ ok: true });
  });

  it.each([404, 503])('a reachable host that answers HTTP %i is reachable-but-error, not unreachable', async (status) => {
    const { url } = await listen(status);
    expect(await checkRestReachable(cfg(url), null)).toMatchObject({ ok: true, note: expect.stringContaining(`answered HTTP ${status}`) });
  });
});

describe('registry Test connection and the health badge', () => {
  async function registered(url: string): Promise<McpRegistry> {
    const dir = mkdtempSync(join(tmpdir(), 'rest-reach-'));
    scratch.push(dir);
    const reg = new McpRegistry({ store: new McpRegistryStore(join(dir, 'mcp')), secrets: noSecrets, probe: probeMcpServer, discover: () => [] });
    const held = await reg.preview(cfg(url), null);
    await reg.save(held.previewHash, [], url);
    return reg;
  }

  it('a base URL that goes away fails the test with the reason, and reads failing after the registry\'s 3 failures', async () => {
    const { server, url } = await listen(200);
    const reg = await registered(url);
    expect((await reg.test('items')).ok).toBe(true);
    await close(server);
    const t = await reg.test('items');
    expect(t.ok).toBe(false);
    expect(t.error).toContain('ECONNREFUSED');
    expect(t.server.health).toMatchObject({ consecutiveFailures: 1, lastError: expect.stringContaining('ECONNREFUSED') });
    await reg.test('items');
    expect((await reg.test('items')).server.health).toMatchObject({ state: 'failing', consecutiveFailures: 3 });
  });

  it('a host that answers 503 stays reachable: ok, with what it answered', async () => {
    const { url } = await listen(503);
    const reg = await registered(url);
    const t = await reg.test('items');
    expect(t.ok).toBe(true);
    expect(t.server.health).toMatchObject({ state: 'ok', lastError: expect.stringContaining('HTTP 503') });
  });
});
