import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { CHECKED_WORKERS, SeatCompatibilityChecks, workerConfigured, workerReport } from '../src/api/seat-compatibility.js';
import { seatGovernanceDiagnostics } from '../src/api/seat-governance.js';

const at = 1797894000;
const now = at * 1000;
const check = (cli: string) => ({
  cli, version: '2.6.6', checked_at: at, image_id: 'sha256:' + '1'.repeat(64), contract: '2'.repeat(64),
  checks: [
    'binary identity', 'headless options',
    ...(cli === 'opencode' ? ['run_completed', 'session_continuity', 'permission_deny_blocks_tool', 'mcp_governance_exact_admit']
      : ['local response', 'stdin follow-up', 'conversation context']),
    ...(cli === 'claude' ? ['permission hook', 'gate failure blocks writes', 'permitted write'] : []),
  ],
});
function wire(cli: string, fields: object = {}) {
  return JSON.stringify({ seats: [{ cli, checked_at: at, managed: true, status: 'supported', worker: check(cli), ...fields }] });
}

describe('container checks', () => {
  it('keeps automatic downloads off until the final worker profile is available', async () => {
    const root = mkdtempSync(join(tmpdir(), 'worker-checks-'));
    const env = { WICKED_SETUP_KUBECONFIG: '/unused/admin', KUBECONFIG: '/unused/placeholder' };
    const run = vi.fn(async (cli: string, action: string) => wire(cli, action === 'update' ? { update: 'current', latest: '2.6.6' } : {}));
    const checks = new SeatCompatibilityChecks(run, false, () => now, () => workerConfigured(env, root));
    try {
      mkdirSync(join(root, 'k8s'));
      writeFileSync(join(root, 'k8s', '.kubeconfig-verify-test'), 'staged');
      await checks.poll();
      expect(run).not.toHaveBeenCalled();
      expect(checks.read('codex')).toMatchObject({ status: 'unchecked', busy: false });
      expect(workerConfigured({ WICKED_K8S_CONTEXT: 'explicit' }, root)).toBe(true);
      expect(workerConfigured({ WICKED_K8S_KUBECONFIG: '/profile' }, root)).toBe(true);
      writeFileSync(join(root, 'k8s', 'kubeconfig'), 'ready');
      checks.onRuntimeReady();
      await checks.poll();
      expect(run.mock.calls.filter(([, action]) => action === 'update').map(([cli]) => cli).sort()).toEqual([...CHECKED_WORKERS].sort());
      expect(checks.read('codex')?.status).toBe('supported');
      rmSync(join(root, 'k8s', 'kubeconfig'));
      run.mockClear();
      await checks.poll();
      expect(run).not.toHaveBeenCalled();
      expect(checks.read('codex')?.status).toBe('unchecked');
    } finally {
      checks.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a pin alone, stale or malformed proofs, cross-worker responses and incomplete checks', () => {
    const proof = check('opencode');
    for (const worker of [{ version: '2.6.6' }, { ...proof, checked_at: at + 500 }, { ...proof, image_id: ':latest' },
      { ...proof, contract: '' }, { ...proof, checks: ['binary identity', 'headless options'] },
      { ...proof, checked_at: at - 86400 }, { ...proof, version: '2.6.6-beta.1' }, { ...proof, cli: 'copilot' }]) {
      expect(workerReport(wire('opencode', { worker }), 'opencode', now)).toBeNull();
    }
    expect(workerReport(wire('codex'), 'opencode', now)).toBeNull();
    expect(workerReport('exit 0', 'opencode', now)).toBeNull();
    expect(workerReport(wire('opencode', { update: 'current', latest: '2.8.0' }), 'opencode', now)).toBeNull();
  });

  it('refreshes each enabled worker once, limits concurrency and manually exercises a reused version', async () => {
    let t = now, active = 0, peak = 0;
    const runner = vi.fn(async (cli: string, action: string) => {
      active++; peak = Math.max(active, peak);
      await Promise.resolve();
      active--;
      return wire(cli, action === 'update' ? { update: 'current', latest: '2.6.6' } : {});
    });
    const checks = new SeatCompatibilityChecks(runner, false, () => t);
    expect(checks.read('agy')).toBeUndefined();
    expect(checks.read('arbitrary')).toBeUndefined();
    const first = checks.poll();
    expect(checks.refresh()).toBe(false);
    await Promise.all([first, checks.poll()]);
    expect(peak).toBe(2);
    const calls = (action: string) => runner.mock.calls.filter(([, mode]) => mode === action).map(([cli]) => cli);
    expect(calls('update').sort()).toEqual([...CHECKED_WORKERS].sort());
    expect(calls('check')).toEqual([]);
    expect(checks.read('opencode')).toMatchObject({ busy: false, status: 'supported', version: '2.6.6', update: 'current' });
    t += 60_000;
    await checks.poll();
    expect(calls('update')).toHaveLength(5);
    expect(checks.read('claude')?.latest).toBe('2.6.6');
    expect(checks.refresh()).toBe(true);
    expect(checks.refresh()).toBe(false);
    await checks.poll();
    expect(calls('update')).toHaveLength(10);
    expect(calls('check').sort()).toEqual([...CHECKED_WORKERS].sort());
    t += 3600000;
    await checks.poll();
    expect(calls('update')).toHaveLength(15);
    t += 86400000;
    expect(checks.read('pi')).toMatchObject({ status: 'unchecked', version: null });
    checks.close();
    expect(checks.refresh()).toBe(false);
  });

  it('keeps an active proof when a new build fails, and retries without a stream of network requests', async () => {
    let t = now;
    const runner = vi.fn(async (key: string, mode: string) => wire(key, mode === 'update'
      ? { update: 'failed', latest: '2.7.0', update_error: 'Candidate failed.' } : {}));
    const checks = new SeatCompatibilityChecks(runner, false, () => t);
    await checks.poll();
    await checks.poll();
    expect(checks.read('pi')).toMatchObject({
      status: 'supported', version: '2.6.6', update: 'failed', latest: '2.7.0', update_error: 'Candidate failed.',
    });
    expect(runner.mock.calls.filter(([, mode]) => mode === 'update')).toHaveLength(5);
    t += 15 * 60_000;
    await checks.poll();
    expect(runner.mock.calls.filter(([, mode]) => mode === 'update')).toHaveLength(10);
  });

  it('only checks locally when offline, and only reports an override as operator-managed', async () => {
    const runner = vi.fn(async (key: string, mode: string) => wire(key, mode === 'inspect'
      ? { status: 'unchecked', worker: undefined } : { managed: false, update: 'operator' }));
    const checks = new SeatCompatibilityChecks(runner, true, () => now);
    await checks.poll();
    expect(runner.mock.calls.every(([, mode]) => mode === 'inspect' || mode === 'check')).toBe(true);
    expect(checks.read('codex')).toMatchObject({ status: 'supported', update: 'offline' });
    const custom = new SeatCompatibilityChecks(runner, false, () => now);
    await custom.poll();
    expect(custom.read('codex')).toMatchObject({ status: 'supported', update: 'operator', latest: null });
  });

  it('invalidates support if the active image changes and a real check fails', async () => {
    let changed = false;
    const checks = new SeatCompatibilityChecks(async (cli, action) => wire(cli, !changed
      ? (action === 'update' ? { update: 'current', latest: '2.6.6' } : {})
      : { status: action === 'inspect' ? 'unchecked' : 'failed', worker: undefined, reason: 'The tool check failed.' }), false, () => now);
    await checks.poll();
    changed = true;
    await checks.poll();
    await checks.poll();
    expect(checks.read('claude')).toMatchObject({ status: 'failed', version: null, reason: 'The tool check failed.' });
  });

  it('does not confuse an unsupported engine or a malformed answer with a tested worker', async () => {
    const runner = vi.fn(async (key: string) => { if (key === 'pi') throw Error('private stderr'); return '{}'; });
    const checks = new SeatCompatibilityChecks(runner, false, () => now);
    await checks.poll();
    expect(runner).toHaveBeenCalledTimes(5);
    expect(checks.read('pi')).toMatchObject({ status: 'unchecked', busy: false, reason: 'The worker check did not answer.' });
    expect(checks.read('opencode')?.checks).toEqual([]);
  });

  it('does not confuse passing the worker contract with per-tool approval', () => {
    vi.stubEnv('WICKED_SEAT_FLOOR', 'container');
    try {
      const list = ['claude', 'opencode', 'codex'].map((key) => ({
        key, acp: { verified_version: '0.0.1' }, compatibility: { status: 'supported', checks: check(key).checks },
      }));
      const modes = seatGovernanceDiagnostics(list);
      expect(modes.map((m) => m.input_governance)).toEqual(['enforced', 'unenforced', 'unenforced']);
      expect(seatGovernanceDiagnostics([{ key: 'claude', compatibility: { status: 'failed', checks: [] } }])[0]?.input_governance).toBe('claimed');
    } finally { vi.unstubAllEnvs(); }
  });
});
