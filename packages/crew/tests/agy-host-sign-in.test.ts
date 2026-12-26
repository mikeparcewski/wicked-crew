// Antigravity on the host floor: the roster offers Studio's built-in sign-in exactly when the terminal-login route serves
// it. Offered with no route behind it, Studio's button gets a 404 and hides the command the person could copy instead.
import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { rosterWithStandingFactory } from '../src/api/roster-standing.js';
import { SeatSessionSchema } from '../src/api/routes.js';
import { SeatContainerStatus, registerSeatContainerLoginRoutes, type ExecLike } from '../src/api/seat-container-login.js';
import { SeatHealthTracker } from '../src/api/seat-health.js';

afterEach(() => { vi.unstubAllEnvs(); });

it.each(['host', 'container'])('on the %s floor the built-in sign-in is offered exactly when the login route accepts the seat', async (floor) => {
  const root = mkdtempSync(join(tmpdir(), 'crew-agy-sign-in-'));
  vi.stubEnv('WICKED_CORE_EXE', '/fixture/wicked-core');
  vi.stubEnv('WICKED_SEAT_FLOOR', floor);
  vi.stubEnv('WICKED_WORKER_HOME', root);
  vi.stubEnv('WICKED_WORKER_INHERIT_OPERATOR_CONFIG', undefined);
  vi.stubEnv('WICKED_AGY_PAUSED', undefined);
  const exec = vi.fn<ExecLike>(async () => ({ stdout: JSON.stringify(['/fixture/kubectl', 'exec', '-it', 'login-agy']), stderr: '' }));
  const seatHealth = new SeatHealthTracker();
  const containerStatus = new SeatContainerStatus({ exec, gatewayDir: join(root, 'gateway') });
  const roster = rosterWithStandingFactory({
    seatHealth, containerStatus, signedIn: () => false, probe: null, runtimeState: null,
    registry: () => [{ key: 'agy', display_name: 'Antigravity', seat_eligible_for_work: true }],
  });
  const app = Fastify();
  registerSeatContainerLoginRoutes(app, {
    adapter: { openTerminal: vi.fn(async () => 'agy-term'), closeTerminal: vi.fn(async () => 'ok'), onEvent: () => () => {} },
    rosterWithStanding: roster, seatHealth, containerStatus, seatLoginDeps: { exec, gatewayDir: join(root, 'gateway') },
    parseSession: (body) => SeatSessionSchema.safeParse(body),
  });
  const url = '/api/v1/seats/agy/container-login';
  try {
    const seat = roster()[0] as Record<string, unknown>;
    const opened = await app.inject({ method: 'POST', url });
    expect([201, 404], opened.body).toContain(opened.statusCode);
    expect(seat['sign_in'] === 'container', opened.body).toBe(opened.statusCode === 201);
    if (floor === 'container') expect(seat['sign_in']).toBe('container');
    await app.inject({ method: 'DELETE', url });
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
