// Changing the helper in a chat and asking another helper for an opinion are on by default; `0` turns each one off alone.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { ChatHistoryStore } from '../src/api/chat-history.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { GateCache } from '../src/api/gate-cache.js';
import { registerRoutes } from '../src/api/routes.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import { setCrewStateHome } from '../src/projects/state-home.js';
import { MembershipIndex } from '../src/projects/membership-index.js';

const SWITCH = { method: 'GET', url: '/api/v1/rigor' } as const;
const OPINION = { method: 'POST', url: '/api/v1/conversations/:id/advisories' } as const;

let home: string;
const servers: FastifyInstance[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'chat-previews-'));
  setCrewStateHome(home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const s of servers.splice(0)) await s.close();
  rmSync(home, { recursive: true, force: true });
});

function routes(): { change: boolean; opinion: boolean } {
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
    { chatHistory: new ChatHistoryStore({ pathOf: (id) => join(home, `${id}.jsonl`) }, null, { dir: join(home, 'history') }) },
  );
  return { change: app.hasRoute(SWITCH), opinion: app.hasRoute(OPINION) };
}

describe('changing the helper and asking for an opinion', () => {
  it('are both served without any setting', () => {
    expect(routes()).toEqual({ change: true, opinion: true });
  });

  it('can be turned off one at a time with 0', () => {
    vi.stubEnv('WICKED_CHAT_SWITCH_PREVIEW', '0');
    expect(routes()).toEqual({ change: false, opinion: true });
    vi.unstubAllEnvs();
    vi.stubEnv('WICKED_CHAT_ADVISORY_PREVIEW', '0');
    expect(routes()).toEqual({ change: true, opinion: false });
  });
});
