// crew#2165: a seat whose ONLY route is a declared local model backend (opencode, pi) is ready, not signed out: it can
// lead and take work, a launch naming it is accepted, and the roster says it plainly. A signed-in seat is unchanged.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOCAL_ONLY_NOTE, rosterWithStandingFactory } from '../src/api/roster-standing.js';
import { primaryRefusal } from '../src/api/routes.js';
import { SeatContainerStatus, type ExecLike } from '../src/api/seat-container-login.js';
import { SeatHealthTracker } from '../src/api/seat-health.js';
import { forgetLocalModels, LocalModelsStore, parseDeclaration } from '../src/local-models/store.js';
import type { SecretStore } from '../src/mcp/secrets.js';
import { toEngineSeat } from '../src/core/engine-roster.js';

const noSecrets: SecretStore = { available: false, get: async () => null, has: async () => false, set: async () => undefined, delete: async () => undefined };

let home: string;
const close: Array<() => void> = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'local-only-seat-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('WICKED_CORE_EXE', '/fixture/core');
  forgetLocalModels();
});
afterEach(() => {
  for (const fn of close.splice(0)) fn();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  forgetLocalModels();
  rmSync(home, { recursive: true, force: true });
});

/** claude is signed in at the broker; opencode and pi are signed out (the fresh-home case of the issue). */
async function roster(registry: Array<Record<string, unknown>> = [{ key: 'claude' }, { key: 'opencode' }, { key: 'pi' }], otherStdout = '{"status":"signed_out","detail":{}}') {
  const exec = vi.fn<ExecLike>(async (_file, args) => ({
    stdout: args.some((a) => a === 'claude' || a.startsWith('claude')) ? '{"status":"signed_in","detail":{"expires_at":null}}' : otherStdout,
    stderr: '',
  }));
  const containerStatus = new SeatContainerStatus({ exec, gatewayDir: join(home, 'gateway') });
  const r = rosterWithStandingFactory({
    registry: () => registry,
    signedIn: () => false,
    seatHealth: new SeatHealthTracker(),
    env: { HOME: home, WICKED_SEAT_FLOOR: 'container' }, home, hostBoundary: () => null, containerStatus,
    worktreeBench: () => new Map(), qeAdmitted: () => true,
    seatImages: { unbuildable: () => null },
  });
  close.push(() => r.close?.());
  for (const k of ['claude', 'opencode', 'pi', 'codex', 'copilot']) await containerStatus.refresh(k);
  return r;
}

async function declare(seats: string[]): Promise<void> {
  const d = parseDeclaration({ backends: [{ name: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen3-coder:30b'], seats }] });
  if (!('declaration' in d)) throw new Error('valid');
  const store = new LocalModelsStore(noSecrets, () => join(home, 'lm'), {});
  await store.save(d.declaration);
}

const seatOf = (rows: ReturnType<Awaited<ReturnType<typeof roster>>>, key: string) => rows.find((s) => s.key === key)!;
const launchJson = (rows: unknown): string => JSON.stringify(rows);

describe('a seat with only a local backend', () => {
  it('without a declaration: signed out, cannot take work, cannot lead (the old behaviour)', async () => {
    const rows = (await roster())();
    expect(seatOf(rows, 'opencode')).toMatchObject({ auth: 'signed_out', work_eligible: false });
    expect(primaryRefusal('opencode', launchJson(rows))).toContain('cannot take work');
    // Zero new setup: no local field appears anywhere on the roster, and a signed-in seat is exactly as before.
    for (const seat of rows) expect(seat, String(seat.key)).not.toHaveProperty('local_models');
    expect(JSON.stringify(rows)).not.toContain('local_only');
    expect(seatOf(rows, 'claude')).toMatchObject({ auth: 'signed_in', work_eligible: true });
  });

  it('with a declared backend that serves it: ready, work-eligible, and a launch naming it is accepted', async () => {
    await declare(['opencode', 'pi']);
    const rows = (await roster())();
    for (const key of ['opencode', 'pi']) {
      const seat = seatOf(rows, key);
      expect(seat).toMatchObject({ auth: 'signed_in', work_eligible: true, council_eligible: true, local_only: true, local_models: ['local-ollama/qwen3-coder:30b'], login_note: LOCAL_ONLY_NOTE });
      expect((toEngineSeat(seat) as { health?: { usable?: unknown } }).health?.usable).not.toBe(false);
    }
    // The launch-side rule: preview eligible, the primary is accepted.
    expect(primaryRefusal('opencode', launchJson(rows))).toBeNull();
    expect(primaryRefusal('pi', launchJson(rows))).toBeNull();
  });

  it('only the seats the backend serves: pi alone leaves opencode signed out', async () => {
    await declare(['pi']);
    const rows = (await roster())();
    expect(seatOf(rows, 'pi')).toMatchObject({ auth: 'signed_in', local_only: true });
    expect(seatOf(rows, 'opencode')).toMatchObject({ auth: 'signed_out', work_eligible: false });
    expect(seatOf(rows, 'opencode').local_models).toBeUndefined();
  });

  it('a signed-in seat keeps its own sign-in reading, with its local models listed beside it', async () => {
    await declare(['opencode']);
    const rows = (await roster([{ key: 'claude' }, { key: 'opencode' }]))();
    expect(seatOf(rows, 'claude')).toMatchObject({ auth: 'signed_in', work_eligible: true });
    expect(seatOf(rows, 'claude').local_only).toBeUndefined();
  });

  it("the engine's own roster naming local_models is enough, with no declaration of this daemon's", async () => {
    const rows = (await roster([{ key: 'claude' }, { key: 'opencode', local_models: ['local-ollama/qwen3-coder:30b'] }]))();
    expect(seatOf(rows, 'opencode')).toMatchObject({ auth: 'signed_in', work_eligible: true, local_only: true });
  });

  it('removing the declaration puts the seat back to signed out', async () => {
    await declare(['opencode']);
    const store = new LocalModelsStore(noSecrets, () => join(home, 'lm'), {});
    await store.save({ backends: [], defaults: {} });
    const rows = (await roster())();
    expect(seatOf(rows, 'opencode')).toMatchObject({ auth: 'signed_out', work_eligible: false });
  });

  it("a roster naming local_models for a CLI the engine does not admit gives that seat nothing (copilot stays signed out)", async () => {
    const rows = (await roster([{ key: 'claude' }, { key: 'copilot', local_models: ['local-ollama/qwen3-coder:30b'] }]))();
    expect(seatOf(rows, 'copilot')).toMatchObject({ auth: 'signed_out', work_eligible: false });
    expect(seatOf(rows, 'copilot').local_only).toBeUndefined();
  });

  it('an expired sign-in or a status the broker could not read is never overridden to ready', async () => {
    await declare(['opencode']);
    for (const stdout of ['{"status":"expired","detail":{}}', 'not json at all', '{"status":"error"}']) {
      forgetLocalModels();
      await declare(['opencode']);
      const rows = (await roster([{ key: 'claude' }, { key: 'opencode' }], stdout))();
      expect(seatOf(rows, 'opencode').auth, stdout).not.toBe('signed_in');
      expect(seatOf(rows, 'opencode').login_note, stdout).not.toBe(LOCAL_ONLY_NOTE);
      expect(seatOf(rows, 'opencode').local_only, stdout).toBeUndefined();
    }
  });

  it('codex and claude are ready on a backend that serves them (with the wire), and signed out on one that does not', async () => {
    const d = parseDeclaration({ backends: [{ name: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen3-coder:30b'], seats: ['codex', 'claude'], wires: ['responses', 'messages'] }] });
    if (!('declaration' in d)) throw new Error('valid');
    const store = new LocalModelsStore(noSecrets, () => join(home, 'lm'), {});
    await store.save(d.declaration);
    // claude is signed in at the broker in this fixture, so only codex is the local-only case.
    const rows = (await roster([{ key: 'claude' }, { key: 'codex' }, { key: 'pi' }]))();
    expect(seatOf(rows, 'codex')).toMatchObject({ auth: 'signed_in', work_eligible: true, local_only: true });
    expect(seatOf(rows, 'pi')).toMatchObject({ auth: 'signed_out', work_eligible: false });
    expect(seatOf(rows, 'claude').local_only).toBeUndefined(); // signed in: its own reading stands
  });

  describe('a keyed backend is a backend only while its key is usable', () => {
    const keyed = (seats: string[], wires: string[]) => ({ backends: [{ name: 'vllm', baseUrl: 'http://127.0.0.1:8000/v1', models: ['q'], seats, wires, key: { ref: 'env:MY_UPSTREAM_KEY' } }] });
    const save = async (env: NodeJS.ProcessEnv, body: unknown) => {
      const d = parseDeclaration(body);
      if (!('declaration' in d)) throw new Error('valid');
      await new LocalModelsStore(noSecrets, () => join(home, 'lm'), env).save(d.declaration);
    };

    it('its key does not resolve: the seat is NOT ready, and the roster says it needs the key', async () => {
      await save({}, keyed(['opencode', 'codex'], ['chat', 'responses']));
      const rows = (await roster([{ key: 'claude' }, { key: 'opencode' }, { key: 'codex' }]))();
      for (const key of ['opencode', 'codex']) {
        const seat = seatOf(rows, key);
        expect(seat, key).toMatchObject({ auth: 'signed_out', work_eligible: false, local_blocked: ['vllm'] });
        expect(seat.local_only, key).toBeUndefined();
        expect(String(seat.login_note)).toContain('needs its key');
      }
      expect(primaryRefusal('opencode', launchJson(rows))).toContain('cannot take work');
    });

    it('its key resolves: ready; and the engine roster naming the model of a backend whose key is missing does not make a seat ready', async () => {
      await save({ MY_UPSTREAM_KEY: 'made-up-local-backend-key' }, keyed(['opencode'], ['chat'])); // ggignore: a made-up test value
      expect(seatOf((await roster())(), 'opencode')).toMatchObject({ auth: 'signed_in', work_eligible: true, local_only: true });
      forgetLocalModels();
      await save({}, keyed(['opencode'], ['chat']));
      // The engine skips that backend's route for its missing key but still lists the model.
      const rows = (await roster([{ key: 'claude' }, { key: 'opencode', local_models: ['local-vllm/q'] }]))();
      expect(seatOf(rows, 'opencode')).toMatchObject({ auth: 'signed_out', work_eligible: false });
      expect(seatOf(rows, 'opencode').local_only).toBeUndefined();
    });

    it('an unkeyed backend needs nothing (zero new setup stays)', async () => {
      await declare(['opencode']);
      expect(seatOf((await roster())(), 'opencode')).toMatchObject({ auth: 'signed_in', local_only: true });
    });
  });
});
