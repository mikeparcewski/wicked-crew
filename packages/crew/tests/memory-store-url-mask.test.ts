// crew#2153: a Postgres memory-store URL carries its password. /diagnostics (memoryStore.path), GET /memory
// (store.path) and the isolation notice must never return it; memoryStoreInfo() itself masks, so every caller is covered.

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { AuditLog } from '../src/api/audit.js';
import { memoryStoreInfo, resolveMemoryDbPath } from '../src/core/estate-mcp-client.js';
import type { CoreAdapter } from '../src/core/adapter.js';

// A made-up value for this test only.
const PASSWORD = 'sentinel-pw-2153-fake'; // ggignore
const URLS = [`postgres://crew:${PASSWORD}@db.internal:5432/memory`, `postgresql://crew:${PASSWORD}@db.internal/memory?sslmode=require`];

describe('crew#2153: memory store URL is masked on the wire', () => {
  let app: FastifyInstance;
  let saved: string | undefined;

  beforeEach(async () => {
    saved = process.env['WICKED_MEMORY_DB'];
    const adapter = { sessionsDetail: vi.fn().mockResolvedValue([]), listRepos: vi.fn().mockResolvedValue([]) };
    app = Fastify({ logger: false });
    registerRoutes(app, adapter as unknown as CoreAdapter, new GateCache(), new ElicitationCache(), undefined,
      { audit: AuditLog.noop(), authMode: 'off' },
      { callEstateTool: (async () => ({ items: [] })) as (t: string, a: Record<string, unknown>) => Promise<unknown> });
    await app.ready();
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env['WICKED_MEMORY_DB']; else process.env['WICKED_MEMORY_DB'] = saved;
    await app.close();
  });

  for (const url of URLS) {
    it(`memoryStoreInfo masks ${url.split(':')[0]}:// but the spawn path keeps the real spec`, () => {
      const info = memoryStoreInfo({ WICKED_MEMORY_DB: url });
      expect(info).toEqual({ path: 'Postgres (WICKED_MEMORY_DB)', source: 'explicit', notice: null });
      expect(JSON.stringify(info)).not.toContain(PASSWORD);
      expect(resolveMemoryDbPath({ WICKED_MEMORY_DB: url })).toBe(url);
    });

    it(`/diagnostics, /memory and the notice never carry the password (${url.split(':')[0]})`, async () => {
      process.env['WICKED_MEMORY_DB'] = url;
      const diag = await app.inject({ method: 'GET', url: '/api/v1/diagnostics' });
      expect(diag.statusCode).toBe(200);
      expect(diag.body).not.toContain(PASSWORD);
      expect(diag.json().memoryStore).toEqual({ path: 'Postgres (WICKED_MEMORY_DB)', source: 'explicit', notice: null });

      const mem = await app.inject({ method: 'GET', url: '/api/v1/memory' });
      expect(mem.statusCode).toBe(200);
      expect(mem.body).not.toContain(PASSWORD);
      expect(mem.json().store).toEqual({ path: 'Postgres (WICKED_MEMORY_DB)', source: 'explicit', notice: null });
    });
  }
});
