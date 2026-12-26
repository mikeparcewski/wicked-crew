// `GET /health.capabilities.chatHelperGates`: a client offers "Helpers as gates" only where this is true, so it must be
// the engine's own answer (`Core.supportsHelperGates`), never a guess: an engine without it refuses such a launch.
import { createRequire } from 'node:module';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HealthResponse } from 'wicked-crew-api-types';

import { AuditLog } from '../src/api/audit.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { GateCache } from '../src/api/gate-cache.js';
import { registerRoutes } from '../src/api/routes.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import { MembershipIndex } from '../src/projects/membership-index.js';

/** What the engine answers. `undefined`: ask the installed one. (The addon's own statics cannot be redefined.) */
const engine = vi.hoisted(() => ({ helperGates: undefined as boolean | undefined }));
vi.mock('../src/core/adapter.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/adapter.js')>();
  return { ...real, addonSupportsHelperGates: () => engine.helperGates ?? real.addonSupportsHelperGates() };
});

const servers: FastifyInstance[] = [];
afterEach(async () => {
  engine.helperGates = undefined;
  for (const s of servers.splice(0)) await s.close();
});

async function capabilities(): Promise<HealthResponse['capabilities']> {
  const adapter = {
    sessionsDetail: vi.fn(async () => []),
    sessions: vi.fn(async () => []),
    listRepos: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({})),
    engineCapabilities: vi.fn(() => ({ deliverGate: false, revisesPr: false })),
    ping: vi.fn(async () => 'ok'),
    listPresets: vi.fn(async () => []),
  } as unknown as CoreAdapter;
  const app = Fastify({ logger: false });
  servers.push(app);
  registerRoutes(
    app,
    adapter,
    new GateCache(),
    new ElicitationCache(),
    { bus: null, index: new MembershipIndex(), log: () => undefined },
    { audit: AuditLog.noop(), authMode: 'off' },
    {},
  );
  const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as HealthResponse).capabilities;
}

describe('GET /health capabilities.chatHelperGates', () => {
  it('is true with job proposals on and an engine that supports helper gates', async () => {
    engine.helperGates = true;
    expect(await capabilities()).toMatchObject({ chatJobProposals: true, chatHelperGates: true });
  });

  it('is false on an engine without helper gates, though job proposals are on', async () => {
    engine.helperGates = false;
    expect(await capabilities()).toMatchObject({ chatJobProposals: true, chatHelperGates: false });
  });

  it('says what the installed engine says: false when it has no such read (published 0.19.2)', async () => {
    const { Core } = createRequire(import.meta.url)('wicked-core-ts') as { Core: { supportsHelperGates?: () => boolean } };
    const says = typeof Core.supportsHelperGates === 'function' && Core.supportsHelperGates() === true;
    expect((await capabilities())?.chatHelperGates).toBe(says);
  });
});
