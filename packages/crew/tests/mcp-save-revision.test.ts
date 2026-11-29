// crew#2047: a save by previewHash commits exactly the preview the person saw.
//
//   1. The hash binds the staged secret: two previews of one config with different secrets are two previews, and each
//      save commits its own secret (a keyed digest, so the public hash carries no guessable digest of the value).
//   2. The preview binds the saved entry it was taken against ({id, updatedAt}, or none): a save after that entry was
//      saved again, created or removed is a 409 `server_changed`, refused before any approval is withdrawn, any secret
//      is written or any row lands. A replayed config (studio's rotate form) can no longer overwrite a newer save.

process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { LOCAL_ACTOR } from '../src/api/auth.js';
import { registerMcpRoutes } from '../src/api/mcp.js';
import type { McpPreviewResponse, McpServer, McpServersResponse } from '../src/core/types.js';
import type { McpPolicies } from '../src/mcp/policies.js';
import { probeMcpServer } from '../src/mcp/probe.js';
import { McpRegistry } from '../src/mcp/registry.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import type { SecretStore } from '../src/mcp/secrets.js';
import { removeScratch } from './setup/scratch.js';

const FIXTURE_SERVER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mcp', 'fixture-server.mjs');
const TOOLS = [
  { name: 'wt_echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'wt_note', description: 'write a note', inputSchema: { type: 'object', properties: { note: { type: 'string' } } }, annotations: { destructiveHint: true } },
];
const AUTH = { ref: 'keychain:wicked-mcp/fx', env: 'FIXTURE_TOKEN' };
// Made-up test values, not credentials.
const SECRET_A = 'fixture-value-a-0001'; // ggignore: a made-up test value
const SECRET_B = 'fixture-value-b-0002'; // ggignore: a made-up test value

/** The OS keychain's stand-in: a test never touches a real one. */
class MemorySecretStore implements SecretStore {
  readonly available = true;
  readonly values = new Map<string, string>();
  readonly writes: string[] = [];
  async get(account: string): Promise<string | null> {
    return this.values.get(account) ?? null;
  }
  async has(account: string): Promise<boolean> {
    return this.values.has(account);
  }
  async set(account: string, value: string): Promise<void> {
    this.writes.push(account);
    this.values.set(account, value);
  }
  async delete(account: string): Promise<void> {
    this.values.delete(account);
  }
}

let base: string;
let app: FastifyInstance;
let secrets: MemorySecretStore;
let clock: number;
/** Every approval withdrawal the save route asked for, by server name. */
let withdrawn: string[];

const config = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ name: 'fx', kind: 'mcp-stdio', command: process.execPath, args: [FIXTURE_SERVER, join(base, 'spec.json')], ...extra });

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) {
  return app.inject({ method, url: `/api/v1${url}`, ...(payload !== undefined ? { payload: payload as object } : {}) });
}

async function preview(body: Record<string, unknown>): Promise<string> {
  const res = await call('POST', '/mcp/servers/preview', body);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as McpPreviewResponse).previewHash;
}

async function save(previewHash: string) {
  clock += 1000; // each save lands at its own instant, as two people's saves do
  return call('POST', '/mcp/servers', { previewHash });
}

const listed = async (): Promise<McpServer[]> => ((await call('GET', '/mcp/servers')).json() as McpServersResponse).servers;
const saved = async (): Promise<McpServer> => {
  const s = (await listed()).find((x) => x.name === 'fx');
  if (s === undefined) throw new Error('fx is not saved');
  return s;
};

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'crew-2047-'));
  writeFileSync(join(base, 'spec.json'), JSON.stringify({ tools: TOOLS }));
  secrets = new MemorySecretStore();
  clock = Date.parse('2026-11-29T12:00:00Z');
  withdrawn = [];
  const registry = new McpRegistry({ store: new McpRegistryStore(join(base, 'state', 'mcp')), secrets, probe: probeMcpServer, discover: () => [], now: () => clock });
  // The approvals' stand-in (the save route's and the remove route's calls): every save of a server withdraws one approval of it, so a refused save that withdrew shows.
  const policies = {
    exclusive: <T>(_name: string, fn: () => Promise<T>): Promise<T> => fn(),
    previewUnsaved: async () => null,
    withdrawnBySave: async (held: { name: string }) => [`approval:${held.name}`],
    tokensOf: async () => [],
    withdraw: async (tokens: string[]) => {
      withdrawn.push(...tokens);
      return [];
    },
  } as unknown as McpPolicies;
  app = Fastify();
  registerMcpRoutes(app, { registry, audit: new AuditLog(join(base, 'audit.log'), () => undefined), actorOf: () => LOCAL_ACTOR, policies });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  removeScratch(base);
});

describe('crew#2047 the previewHash binds the staged secret', () => {
  it('two previews of one config with different secrets are two previews: a save commits the secret ITS preview staged', async () => {
    const a = await preview(config({ auth: AUTH, secret: SECRET_A }));
    const b = await preview(config({ auth: AUTH, secret: SECRET_B }));
    expect(a).not.toBe(b);
    const res = await save(a);
    expect(res.statusCode, res.body).toBe(201);
    expect(secrets.values.get('fx')).toBe(SECRET_A);
  });

  it('the same config with the same secret, previewed twice, is one preview (the hash is stable)', async () => {
    expect(await preview(config({ auth: AUTH, secret: SECRET_A }))).toBe(await preview(config({ auth: AUTH, secret: SECRET_A })));
  });

  it('the hash is no plain digest of the secret: one daemon\'s hash for a secret is not another\'s', async () => {
    const here = await preview(config({ auth: AUTH, secret: SECRET_A }));
    const other = new McpRegistry({ store: new McpRegistryStore(join(base, 'state', 'other')), secrets: new MemorySecretStore(), probe: probeMcpServer, discover: () => [], now: () => clock });
    const there = (await other.preview(config({ auth: AUTH }) as never, SECRET_A)).previewHash;
    expect(there).not.toBe(here);
  });
});

describe('crew#2047 a save refuses when the saved server moved since its preview', () => {
  it('rotate replay: a preview taken before another save lands is a 409 server_changed, and the newer save, its secret and its approvals stand', async () => {
    expect((await save(await preview(config({ auth: AUTH, secret: SECRET_A })))).statusCode).toBe(201);
    // Studio's rotate form replays the saved fields with a new secret...
    const rotate = await preview(config({ auth: AUTH, secret: SECRET_B }));
    // ...while another operator saves the same server with a change.
    const other = await save(await preview(config({ auth: AUTH, args: [FIXTURE_SERVER, join(base, 'spec.json'), '--mode=newer'] })));
    expect(other.statusCode, other.body).toBe(201);
    const before = await saved();
    const withdrawnBefore = withdrawn.length;
    const writesBefore = secrets.writes.length;

    const res = await save(rotate);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'server_changed' });
    expect(await saved()).toEqual(before);
    expect(secrets.values.get('fx')).toBe(SECRET_A);
    expect(secrets.writes.length, 'no secret was written, not even one rolled back').toBe(writesBefore);
    expect(withdrawn.length, 'no approval was withdrawn for a save that did not land').toBe(withdrawnBefore);
    // Previewed again against the newer save, the rotate lands.
    const again = await save(await preview(config({ auth: AUTH, args: [FIXTURE_SERVER, join(base, 'spec.json'), '--mode=newer'], secret: SECRET_B })));
    expect(again.statusCode, again.body).toBe(201);
    expect(secrets.values.get('fx')).toBe(SECRET_B);
  });

  it('a preview of a new name is a 409 once someone else saved that name', async () => {
    const mine = await preview(config());
    expect((await save(await preview(config({ args: [FIXTURE_SERVER, join(base, 'spec.json'), '--mode=theirs'] })))).statusCode).toBe(201);
    const res = await save(mine);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'server_changed' });
    expect((await saved()).args?.at(-1)).toBe('--mode=theirs');
  });

  it('a preview of a saved server is a 409 once that server was removed', async () => {
    expect((await save(await preview(config()))).statusCode).toBe(201);
    const mine = await preview(config({ args: [FIXTURE_SERVER, join(base, 'spec.json'), '--mode=mine'] }));
    expect((await call('DELETE', '/mcp/servers/fx')).statusCode).toBeLessThan(300);
    const res = await save(mine);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'server_changed' });
    expect((await listed()).map((x) => x.name)).toEqual([]);
  });

  it('a save with nothing in between still lands, and a health test in between does not move the revision', async () => {
    expect((await save(await preview(config()))).statusCode).toBe(201);
    const mine = await preview(config({ args: [FIXTURE_SERVER, join(base, 'spec.json'), '--mode=mine'] }));
    expect((await call('POST', '/mcp/servers/fx/test')).statusCode).toBeLessThan(300);
    const res = await save(mine);
    expect(res.statusCode, res.body).toBe(201);
    expect((await saved()).args?.at(-1)).toBe('--mode=mine');
  });
});
