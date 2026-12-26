// A terminal is a shell on the daemon host as the daemon's user, so with sign-in required it is a human ADMIN's:
// open, attach, resize and close. A helper's sign-in and sign-out open one fixed command, not a shell, so the operator
// who started one may drive that terminal and no other. `GET /health` says whether this person may open a terminal.

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { registerAuthHooks, resolveAuth } from '../src/api/auth.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { GateCache } from '../src/api/gate-cache.js';
import type { RosterWithStanding } from '../src/api/roster-standing.js';
import { registerRoutes } from '../src/api/routes.js';
import { SeatContainerStatus, type ExecLike } from '../src/api/seat-container-login.js';
import { SeatHealthTracker } from '../src/api/seat-health.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { Actor, RosterSeat } from '../src/core/types.js';

const ACTORS: Record<string, Actor> = {
  admin: { id: 'ada', kind: 'human', trust: 'admin' },
  maria: { id: 'maria', kind: 'human', trust: 'operator' },
  omar: { id: 'omar', kind: 'human', trust: 'operator' },
  watcher: { id: 'wes', kind: 'human', trust: 'observer' },
  agent: { id: 'maria', kind: 'agent', trust: 'operator' },
};
const ROSTER = [
  { key: 'codex', display_name: 'Codex', logout_invocation: 'codex logout' },
  { key: 'pi', display_name: 'Pi' },
] as RosterSeat[];
const SHELL = { cwd: '/tmp', cols: 80, rows: 24 };

const apps: FastifyInstance[] = [];
beforeEach(() => {
  vi.stubEnv('WICKED_SEAT_FLOOR', 'container');
  vi.stubEnv('WICKED_CORE_EXE', '/fixture/wicked-core');
  vi.stubEnv('WICKED_CREW_TERMINAL_TRUST', '');
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.unstubAllEnvs();
});

async function daemon(mode: 'required' | 'off' = 'required') {
  const auth = resolveAuth(
    { mode, verifiers: [{ name: 'test', verify: async (t: string) => ACTORS[t] ?? null }] },
    () => undefined,
  );
  const app = Fastify();
  apps.push(app);
  registerAuthHooks(app, auth);
  app.get('/ws/terminals/:id', async () => 'attached');
  let n = 0;
  const openTerminal = vi.fn(async () => `term-${++n}`);
  const exec = vi.fn<ExecLike>(async (_f, args) => ({ stdout: args[1] === 'argv' ? '["/fixture/login"]' : '{}', stderr: '' }));
  const roster = Object.assign(() => ROSTER, {
    reprobe: vi.fn(), containerStatus: new SeatContainerStatus({ exec, gatewayDir: '/fixture/gateway' }),
  }) as unknown as RosterWithStanding;
  const adapter = {
    dbPath: '/fixture/state/core.db', openTerminal,
    resizeTerminal: async () => 'ok', closeTerminal: async () => 'ok', onEvent: () => () => undefined, ping: async () => 'ok',
  } as unknown as CoreAdapter;
  registerRoutes(app, adapter, new GateCache(), new ElicitationCache(),
    undefined, { audit: AuditLog.noop(), authMode: auth.mode, tokens: null, terminals: auth.terminals! },
    { seatHealth: new SeatHealthTracker(), signedIn: () => null, rosterWithStanding: roster, seatLoginExec: exec });
  await app.ready();
  const call = async (as: string | null, method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await app.inject({ method, url, ...(payload !== undefined ? { payload } : {}), headers: as === null ? {} : { authorization: `Bearer ${as}` } });
    return { status: r.statusCode, body: r.headers['content-type']?.toString().includes('json') === true ? r.json() : r.body };
  };
  /** Attach, resize and close, as `as`. */
  const drive = async (as: string | null, id: string) => [
    (await call(as, 'GET', `/ws/terminals/${id}`)).status,
    (await call(as, 'POST', `/api/v1/terminals/${id}/resize`, { cols: 90, rows: 20 })).status,
    (await call(as, 'POST', `/api/v1/terminals/${id}/close`)).status,
  ];
  return { call, drive, openTerminal };
}

describe('with sign-in required a terminal is a human admin\'s', () => {
  it('refuses a human operator every verb, by name, before anything opens; an admin has them all', async () => {
    const d = await daemon();
    const r = await d.call('maria', 'POST', '/api/v1/terminals', SHELL);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'terminal_admin_only' });
    expect(d.openTerminal).not.toHaveBeenCalled();
    expect((await d.call('admin', 'POST', '/api/v1/terminals', SHELL)).body).toEqual({ id: 'term-1' });
    expect(await d.drive('maria', 'term-1')).toEqual([403, 403, 403]);
    expect(await d.drive('admin', 'term-1')).toEqual([200, 200, 200]);
    expect((await d.call('agent', 'POST', '/api/v1/terminals', SHELL)).body).toMatchObject({ code: 'human_only' });
  });

  it('WICKED_CREW_TERMINAL_TRUST=operator allows human operators, never an observer or an agent', async () => {
    vi.stubEnv('WICKED_CREW_TERMINAL_TRUST', ' Operator ');
    const d = await daemon();
    expect((await d.call('maria', 'POST', '/api/v1/terminals', SHELL)).status).toBe(201);
    expect(await d.drive('maria', 'term-1')).toEqual([200, 200, 200]);
    expect((await d.call('watcher', 'POST', '/api/v1/terminals', SHELL)).status).toBe(403);
    expect((await d.call('agent', 'POST', '/api/v1/terminals', SHELL)).status).toBe(403);
    expect((await d.call('maria', 'GET', '/api/v1/health')).body.terminal).toEqual({ allowed: true });
  });

  it('a misspelled setting stops the daemon instead of choosing for the operator', () => {
    vi.stubEnv('WICKED_CREW_TERMINAL_TRUST', 'operators');
    expect(() => resolveAuth({ mode: 'required', verifiers: [] }, () => undefined)).toThrow(/WICKED_CREW_TERMINAL_TRUST must be 'admin' or 'operator'/);
  });

  it('local mode without sign-in is unchanged', async () => {
    const d = await daemon('off');
    expect((await d.call(null, 'POST', '/api/v1/terminals', SHELL)).status).toBe(201);
    expect(await d.drive(null, 'term-1')).toEqual([200, 200, 200]);
    expect((await d.call(null, 'GET', '/api/v1/health')).body.terminal).toEqual({ allowed: true });
  });

  it('health tells each person whether they may open one, and why not', async () => {
    const d = await daemon();
    expect((await d.call('admin', 'GET', '/api/v1/health')).body.terminal).toEqual({ allowed: true });
    for (const as of ['maria', 'watcher', 'agent']) {
      const { terminal } = (await d.call(as, 'GET', '/api/v1/health')).body;
      expect(terminal, as).toEqual({ allowed: false, reason: expect.stringMatching(/admin/) });
    }
  });
});

describe('a helper\'s sign-in and sign-out keep working for an operator, without a shell', () => {
  it.each(['/api/v1/seats/codex/container-login', '/api/v1/seats/codex/logout'])('%s: its starter drives that terminal, nobody else below admin does', async (url) => {
    const d = await daemon();
    const r = await d.call('maria', 'POST', url, {});
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const id = r.body.terminalId as string;
    expect(await d.drive('omar', id)).toEqual([403, 403, 403]);
    // Same id, but an agent: never a person's terminal.
    expect(await d.drive('agent', id)).toEqual([403, 403, 403]);
    expect(await d.drive('maria', id)).toEqual([200, 200, 200]);
    expect(await d.drive('maria', 'term-other')).toEqual([403, 403, 403]);
  });

  it('pi signs in inside its own interactive program, which runs shell commands on this host: an admin\'s', async () => {
    const d = await daemon();
    const r = await d.call('maria', 'POST', '/api/v1/seats/pi/container-login', {});
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'terminal_admin_only', cli: 'pi', error: expect.stringMatching(/admin/) });
    expect(d.openTerminal).not.toHaveBeenCalled();
    expect((await d.call('admin', 'POST', '/api/v1/seats/pi/container-login', {})).status).toBe(201);
  });
});
