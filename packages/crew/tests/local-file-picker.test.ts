import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { LOCAL_ACTOR } from '../src/api/auth.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { Actor } from '../src/core/types.js';
import {
  bridgeEnvFor, bridgeEnvMatches, BridgeUnavailableError, CREW_SIDECAR_NAME, forBridge, readCrewSidecar,
  type InteractiveBridgePool,
} from '../src/interactive/bridge-pool.js';
import { registerInteractiveProxy } from '../src/interactive/proxy-routes.js';
import type { ProjectSettingsStore } from '../src/projects/settings.js';

// All requests stay in memory. The bridge is never started in this test.
async function request(allow: boolean | undefined, actor: Actor | undefined, url: string, method: 'GET' | 'HEAD' = 'GET') {
  const app = Fastify();
  const ensure = vi.fn(async () => { throw new BridgeUnavailableError('test boundary', 'no service in this test'); });
  registerInteractiveProxy(app, {} as CoreAdapter, {
    settings: { get: () => ({}) } as unknown as ProjectSettingsStore,
    pool: { ensure } as unknown as InteractiveBridgePool,
    stateHome: '/unit-only',
    ...(actor === undefined ? {} : { callerOf: () => actor }),
    ...(allow === undefined ? {} : { allowLocalFilePicker: allow }),
  });
  try {
    const response = await app.inject({ method, url: '/api/v1/projects/default/interactive' + url });
    return { response, calls: ensure.mock.calls.length };
  } finally {
    await app.close();
  }
}

const picker = '/d/sample/api/fs';

describe('managed folder picker', () => {
  it.each(['observer', 'operator', 'admin'] as const)('restricts the shared %s before opening a bridge', async (trust) => {
    for (const method of ['GET', 'HEAD'] as const) {
      const { response, calls } = await request(false, { id: 'team-user', kind: 'human', trust }, picker, method);
      expect(response.statusCode).toBe(403);
      if (method === 'GET') expect(response.json()).toEqual({ code: 'local_only', error: expect.any(String) });
      expect(calls).toBe(0);
    }
  });

  it('requires both an explicit local daemon and the local person', async () => {
    for (const [mode, actor] of [[false, LOCAL_ACTOR], [undefined, LOCAL_ACTOR], [true, undefined], [true, { ...LOCAL_ACTOR }]] as const) {
      const { response, calls } = await request(mode, actor, picker);
      expect(response.statusCode).toBe(403);
      expect(calls).toBe(0);
    }
  });

  it('uses the same local policy for equivalent resource names', async () => {
    const forms = [picker.toUpperCase(), picker + '/', picker + '?path=sample', picker.replace('api/', 'api//'),
      picker.replace('fs', '%66s'), '/api/fs'];
    for (const target of forms) {
      const { response, calls } = await request(false, LOCAL_ACTOR, target);
      expect(response.statusCode).toBe(403);
      expect(calls).toBe(0);
    }
  });

  it('preserves the regular bridge path for local people and ordinary document reads', async () => {
    for (const [mode, target] of [[true, picker], [false, '/d/sample/api/versions'], [false, '/api/docs?value=/api/fs']] as const) {
      const { response, calls } = await request(mode, LOCAL_ACTOR, target);
      expect(calls).toBe(1);
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe('bridge_unavailable');
    }
  });

  it('binds picker permission to the service environment across restarts', () => {
    const local = bridgeEnvFor({ allowLocalFilePicker: true });
    const shared = bridgeEnvFor({ allowLocalFilePicker: false });
    expect(forBridge({ ...local }).WICKED_BRIDGE_LOCAL_PICKER).toBe('1');
    expect(forBridge({ ...shared }).WICKED_BRIDGE_LOCAL_PICKER).toBeUndefined();
    expect(bridgeEnvFor({}).WICKED_BRIDGE_LOCAL_PICKER).toBeUndefined();
    expect(bridgeEnvMatches(local, shared)).toBe(false);
    expect(bridgeEnvMatches(shared, local)).toBe(false);
    expect(bridgeEnvMatches(local, { ...local })).toBe(true);
  });

  it('checks the saved permission when choosing whether to reuse a bridge', () => {
    const root = mkdtempSync(join(tmpdir(), 'picker-sidecar-'));
    try {
      const local = bridgeEnvFor({ allowLocalFilePicker: true });
      const shared = bridgeEnvFor({ allowLocalFilePicker: false });
      for (const env of [local, shared]) {
        writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify({ pid: 4242, env }));
        const saved = readCrewSidecar(root);
        expect(saved?.env).toEqual(env);
        expect(bridgeEnvMatches(saved!.env, shared)).toBe(env === shared);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
