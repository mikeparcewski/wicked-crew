import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { VaultBinPosture } from '../src/core/vault-bin.js';
import { resolveShippedVaultBin } from '../src/core/vault-bin.js';
import { createServer } from '../src/api/server.js';
import { removeScratch } from './setup/scratch.js';

let app: FastifyInstance;
let scratch: string;
let bin: string;
let versionOnly: string;
let posture: VaultBinPosture;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'system-vault-'));
  bin = resolveShippedVaultBin();
  versionOnly = join(scratch, 'version-only');
  writeFileSync(versionOnly, '#!/bin/sh\necho 0.8.0\n');
  chmodSync(versionOnly, 0o755);
  posture = { bin, source: 'shipped' };
  mkdirSync(join(scratch, 'tmp'));
  mkdirSync(join(scratch, 'state-home'));
  vi.stubEnv('TMPDIR', join(scratch, 'tmp'));
  vi.stubEnv('TMP', join(scratch, 'tmp'));
  vi.stubEnv('TEMP', join(scratch, 'tmp'));
  vi.stubEnv('WICKED_MEMORY_DB', join(scratch, 'absent-memory.db'));
  vi.stubEnv('WICKED_ESTATE_MCP_EXE', process.execPath);
  vi.stubEnv('WICKED_SEAT_FLOOR', 'host');
  vi.stubEnv('LOG_LEVEL', 'error');
  const adapter = {
    stub: true,
    dbPath: join(scratch, 'state-home', 'core.db'),
    get vaultBin() { return posture; },
    ping: async () => 'ok',
    getSettings: async () => ({}),
    listRepos: async () => [],
    sessionsDetail: async () => [],
    projectsSupported: () => false,
    onLaunch: () => () => {},
    onEvent: () => () => {},
  } as unknown as CoreAdapter;
  app = await createServer(adapter, {
    auth: { mode: 'off' }, auditPath: join(scratch, 'state-home', 'audit.log'),
    projectEvents: { disabled: true }, interactiveWsRelay: { disabled: true },
    stallWatchdog: { enabled: false },
  });
  await app.ready();
});

afterEach(() => { posture = { bin, source: 'shipped' }; });
afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); removeScratch(scratch); });

async function vaultRow() {
  const response = await app.inject({ method: 'GET', url: '/api/v1/system' });
  expect(response.statusCode).toBe(200);
  return response.json().infra.find((row: { key: string }) => row.key === 'vault');
}

describe.skipIf(process.platform === 'win32')('real /system Vault record/verify', () => {
  it('reports down for the shipped Vault whose real evidence commands reject the team profile', async () => {
    // wicked-vault 0.8.0: bin/wicked-vault.mjs invokes its team guard after --version.
    // No injected refusal: both the route and the package CLI are real.
    vi.stubEnv('WICKED_RUNTIME', 'team');
    expect((await vaultRow()).state).toBe('down');
    expect(readdirSync(join(scratch, 'tmp'))).toEqual([]);
  });

  it('reports down when an executable answers version text for every command', async () => {
    vi.stubEnv('WICKED_RUNTIME', 'local');
    posture = { bin: versionOnly, source: 'operator' };
    expect((await vaultRow()).state).toBe('down');
    expect(readdirSync(join(scratch, 'tmp'))).toEqual([]);
  });

  it('records and verifies with the real shipped Vault in local mode, then removes the probe', async () => {
    vi.stubEnv('WICKED_RUNTIME', 'local');
    const row = await vaultRow();
    expect(row.state).toBe('ok');
    expect(row.reason).toMatch(/record.*verif/i);
    expect(readdirSync(join(scratch, 'tmp'))).toEqual([]);
  });

  it.each([false, true])('stops a non-exec wrapper and its hung descendant (ignores TERM: %s)', async (ignoresTerm) => {
    const wrapper = join(scratch, 'vault-wrapper');
    const childPidFile = join(scratch, 'descendant.pid');
    const wrapperPidFile = join(scratch, 'wrapper.pid');
    vi.stubEnv('PROBE_TEST_CHILD_PID', childPidFile);
    vi.stubEnv('PROBE_TEST_WRAPPER_PID', wrapperPidFile);
    writeFileSync(wrapper, '#!/bin/sh\n' + (ignoresTerm ? "trap '' TERM\n" : '') +
      'printf "%s" "$$" > "$PROBE_TEST_WRAPPER_PID"\nsleep 600 &\nchild=$!\nprintf "%s" "$child" > "$PROBE_TEST_CHILD_PID"\nwait "$child"\n');
    chmodSync(wrapper, 0o755);
    posture = { bin: wrapper, source: 'operator' };
    let pid: number | undefined;
    try {
      const row = await vaultRow();
      expect(existsSync(childPidFile)).toBe(true);
      pid = Number(readFileSync(childPidFile, 'utf8'));
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { /* the descendant exited */ }
      let wrapperAlive = false;
      try { process.kill(Number(readFileSync(wrapperPidFile, 'utf8')), 0); wrapperAlive = true; } catch { /* exited */ }
      expect({ state: row.state, wrapperAlive, descendantAlive: alive, temporaryVaults: readdirSync(join(scratch, 'tmp')) })
        .toEqual({ state: 'unknown', wrapperAlive: false, descendantAlive: false, temporaryVaults: [] });
    } finally {
      // The red implementation orphans this exact test child. Reap only our recorded sleep PID.
      if (pid === undefined && existsSync(childPidFile)) pid = Number(readFileSync(childPidFile, 'utf8'));
      if (pid !== undefined) {
        let command = '';
        try { command = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' }).trim(); } catch { /* gone */ }
        if (command.split('/').pop() === 'sleep') process.kill(pid, 'SIGKILL');
        await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(), { timeout: 2000 });
      }
      if (existsSync(wrapperPidFile)) {
        const wrapperPid = Number(readFileSync(wrapperPidFile, 'utf8'));
        let command = '';
        try { command = execFileSync('ps', ['-p', String(wrapperPid), '-o', 'args='], { encoding: 'utf8' }).trim(); } catch { /* gone */ }
        if (command.includes(wrapper)) process.kill(wrapperPid, 'SIGKILL');
      }
    }
  }, 12_000);
});
