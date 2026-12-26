import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { LOCAL_ACTOR } from '../src/api/auth.js';
import { chatModelInvocation } from '../src/api/chat-model.js';
import { ManagedSeats, registerManagedSeatRoutes } from '../src/api/managed-seats.js';
import { launchRosterNaming } from '../src/api/routes.js';
import type { RosterSeat, SeatDefaults } from '../src/core/types.js';
import { surveyStateHome } from '../src/projects/state-home-preflight.js';

it('persists five configurations for one CLI and carries a named seat into a launch', async () => {
  const path = mkdtempSync(join(tmpdir(), 'crew-seat-defaults-'));
  const app = Fastify();
  try {
    const base: RosterSeat = {
      key: 'codex', display_name: 'Codex', binary: 'codex', enabled_for_council: true,
      auth: 'signed_in', work_eligible: true, headless_invocation: 'codex exec "{PROMPT}"',
    };
    const store = new ManagedSeats(path);
    registerManagedSeatRoutes(app, '/seats', store, () => store.addToRoster([base]), () => LOCAL_ACTOR);
    const settings: SeatDefaults = { name: 'Author', provider: { kind: 'cli', key: 'codex' }, model: 'gpt-5.4', effort: 'low' };
    const keys: string[] = [];
    for (const [index, effort] of (['low', 'medium', 'high', 'xhigh', null] as const).entries()) {
      const response = await app.inject({ method: 'POST', url: '/seats', payload: { ...settings, name: 'Codex ' + index, effort } });
      expect(response.statusCode).toBe(201);
      keys.push(response.json().key);
    }
    expect(new Set(keys).size).toBe(5);
    const edited = await app.inject({ method: 'PUT', url: '/seats/' + encodeURIComponent(keys[2]!), payload: { ...settings, name: 'Reviewer', model: 'gpt-5.3-codex', effort: 'high' } });
    expect(edited.statusCode).toBe(200);
    expect(surveyStateHome(path)).toEqual([]);
    const reloaded = new ManagedSeats(path).addToRoster([base]);
    const reviewer = reloaded.find((seat) => seat.key === keys[2])!;
    expect(reviewer).toMatchObject({ display_name: 'Reviewer', auth: 'signed_in', headless_invocation: 'codex exec --model=gpt-5.3-codex -c model_reasoning_effort=high "{PROMPT}"' });
    expect(launchRosterNaming(reloaded, undefined).map((seat) => seat.key)).toEqual(['codex']);
    expect(launchRosterNaming(reloaded, keys[2]).map((seat) => seat.key)).toEqual(['codex', keys[2]]);
    expect(chatModelInvocation(reviewer.key, reviewer.headless_invocation, 'gpt-5.4', reviewer.seat_defaults?.model))
      .toBe('codex exec --model=gpt-5.4 -c model_reasoning_effort=high "{PROMPT}"');
    const invalid = await app.inject({ method: 'POST', url: '/seats', payload: { ...settings, model: 'gpt --config unsafe' } });
    expect(invalid.statusCode).toBe(400);
  } finally {
    await app.close();
    rmSync(path, { recursive: true, force: true });
  }
});
