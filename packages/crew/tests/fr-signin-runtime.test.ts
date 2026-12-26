import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeState, type ContainerRuntimeState, type RuntimeStateReader } from '../src/api/runtime-state.js';
import { rosterWithStandingFactory } from '../src/api/roster-standing.js';
import { CONTAINER_LOGIN_CLIS, gatewayDirOf, registerLoginCleanup, SeatContainerStatus, type ExecLike } from '../src/api/seat-container-login.js';
import { SeatHealthTracker } from '../src/api/seat-health.js';

let home: string;
const close: Array<() => void> = [];
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'fr-signin-')); vi.stubEnv('HOME', home); vi.stubEnv('WICKED_CORE_EXE', '/fixture/core'); });
afterEach(() => { for (const fn of close.splice(0)) fn(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
class FakeRuntime implements RuntimeStateReader {
  value: ContainerRuntimeState = 'up';
  listeners = new Set<(next: ContainerRuntimeState, previous: ContainerRuntimeState) => void>();
  state() { return this.value; }
  onChange(cb: (next: ContainerRuntimeState, previous: ContainerRuntimeState) => void) { this.listeners.add(cb); return () => { this.listeners.delete(cb); }; }
  set(next: ContainerRuntimeState) {
    const previous = this.value; if (previous === next) return;
    this.value = next; for (const cb of this.listeners) cb(next, previous);
  }
}
function rosterFixture(floor = 'container') {
  const runtime = new FakeRuntime();
  const exec = vi.fn<ExecLike>(async () => ({ stdout: '{"status":"signed_in","detail":{"expires_at":null}}', stderr: '' }));
  const containerStatus = new SeatContainerStatus({ exec, gatewayDir: join(home, 'gateway') });
  const refresh = vi.spyOn(containerStatus, 'refresh');
  const tracker = new SeatHealthTracker();
  tracker.ingest({ type: 'unitDistributed', session: 'fixture', ord: 1, cli: 'codex', ts: Date.now() } as never);
  tracker.ingest({ type: 'unitOutputCaptured', session: 'fixture', ord: 1, stepStatus: 'ok', ts: Date.now() } as never);
  const roster = rosterWithStandingFactory({
    registry: () => [{ key: 'codex' }, { key: 'claude' }, { key: 'agy' }], signedIn: () => true, seatHealth: tracker,
    env: { HOME: home, WICKED_SEAT_FLOOR: floor }, home, hostBoundary: () => null, containerStatus, runtimeState: runtime,
    worktreeBench: () => new Map(), qeAdmitted: () => true,
  });
  close.push(() => roster.close?.());
  return { roster, runtime, containerStatus, refresh };
}
describe('runtime-aware roster', () => {
  it('hides stale active/live standing and answer times during an outage', async () => {
    const { roster, runtime, containerStatus } = rosterFixture();
    await containerStatus.refresh('codex');
    expect(roster()[0]).toMatchObject({ auth: 'signed_in', login_check: 'live', health: { status: 'active' } });
    runtime.set('down');
    const seat = roster()[0]!;
    expect(seat).toMatchObject({
      health: { status: 'inactive', message: "Kubernetes isn't running" },
      council_eligible: false, council_ineligible_reason: "Kubernetes isn't running",
      work_eligible: false, work_ineligible_reason: "Kubernetes isn't running",
      signed_in: null, auth: 'unknown', auth_evidence: "Kubernetes isn't running", login_check: 'unverified', login_note: "Kubernetes isn't running",
      chat_admission: { unscoped: { ok: false, reason: "Kubernetes isn't running" } },
    });
    expect(roster().every((row) => row.health?.status === 'inactive' && row.auth === 'unknown' && row.signed_in === null)).toBe(true);
    for (const row of roster()) {
      expect(row.work_admission).toMatchObject({ unscoped: { ok: false, reason: "Kubernetes isn't running" }, scoped: { ok: false }, scoped_bound: { ok: false } });
      expect(row.qe_reviewer).toMatchObject({ ok: false, reason: "Kubernetes isn't running" });
    }
    expect(seat.probed_at).toBeUndefined(); expect(JSON.stringify(seat)).not.toContain('last step answered');
  });
  it('refreshes each container seat once per transition without a roster read', () => {
    const { runtime, refresh } = rosterFixture();
    runtime.set('down'); expect(refresh.mock.calls.map(([key]) => key)).toEqual(['codex', 'claude', 'agy']);
    refresh.mockClear(); runtime.set('up'); expect(refresh.mock.calls.map(([key]) => key)).toEqual(['codex', 'claude', 'agy']);
    runtime.set('up'); expect(refresh).toHaveBeenCalledTimes(3);
  });
  it('leaves host-floor standing and probes unaffected', () => {
    const { roster, runtime, refresh } = rosterFixture('host'); runtime.set('down');
    expect(roster()[0]).toMatchObject({ signed_in: true, auth: 'signed_in', council_eligible: true, health: { status: 'active' } });
    expect(refresh).not.toHaveBeenCalled();
  });
});
/** `wicked-core cluster status --json` of a ready cluster (k8s runner B-5). */
const UP = JSON.stringify({ configured: true, reachable: true, context: 'rancher-desktop', controller: { ready: true }, gateway: 'serving', controllerVersion: 'v0.1.0', runNamespaces: 0, pendingPods: 0 });
describe('background runtime reader', () => {
  it('reads the cluster through the engine: a status document that says not configured or not answering is down (k8s runner)', async () => {
    for (const doc of [{ configured: false, reachable: false, kind: 'no_cluster' }, { configured: true, reachable: false, kind: 'cluster_unreachable', context: 'rancher-desktop' }]) {
      // The engine exits 1 with the document on stdout when the cluster is not usable.
      const exec = vi.fn<ExecLike>(async () => { throw Object.assign(new Error('Command failed'), { code: 1, stdout: JSON.stringify(doc), stderr: '' }); });
      const reader = new RuntimeState({ exec, exe: () => '/fixture/core', home: () => '/fixture/home', intervalMs: 60_000 }); close.push(() => reader.close());
      for (let i = 0; i < 3; i++) await reader.refresh();
      expect(reader.state()).toBe('down');
    }
    // A reachable cluster whose sandbox controller is not ready cannot create a seat: down, with its own reason.
    const noCtl = vi.fn<ExecLike>(async () => ({ stdout: JSON.stringify({ configured: true, reachable: true, context: 'rd', controller: { ready: false, detail: 'evicted' }, gateway: 'serving' }), stderr: '' }));
    const ctl = new RuntimeState({ exec: noCtl, exe: () => '/fixture/core', home: () => '/fixture/home', intervalMs: 60_000 }); close.push(() => ctl.close());
    for (let i = 0; i < 3; i++) await ctl.refresh();
    expect(ctl.state()).toBe('down'); expect(ctl.reason()).toBe("The cluster's sandbox controller isn't ready");
    // An unread controller (the engine's partial document) never clears a known controller outage.
    let doc: object = { configured: true, reachable: true, context: 'rd', controller: { ready: false } };
    const seq = vi.fn<ExecLike>(async () => ({ stdout: JSON.stringify(doc), stderr: '' }));
    const r = new RuntimeState({ exec: seq, exe: () => '/fixture/core', home: () => '/fixture/home', intervalMs: 60_000 }); close.push(() => r.close());
    for (let i = 0; i < 3; i++) await r.refresh();
    expect(r.state()).toBe('down');
    doc = { configured: true, reachable: true, context: 'rd', detail: 'inventory forbidden' };
    for (let i = 0; i < 3; i++) await r.refresh();
    expect(r.state()).toBe('down');
    doc = { configured: true, reachable: true, context: 'rd', controller: { ready: true }, gateway: 'serving' };
    await r.refresh();
    expect(r.state()).toBe('up');
    const none = vi.fn<ExecLike>();
    const noExe = new RuntimeState({ exec: none, exe: () => null, home: () => '/fixture/home', intervalMs: 60_000 }); close.push(() => noExe.close());
    for (let i = 0; i < 3; i++) await noExe.refresh();
    expect(noExe.state()).toBe('down'); expect(none).not.toHaveBeenCalled();
  });
  it('crew#1844: a state home with no cluster reads its own reason with the filled-in install command, never "Kubernetes isn\'t running"', async () => {
    // wicked-core `cluster status --json` for a state home never installed (k8s/cli.rs status, resolve_settings).
    const doc = { configured: false, reachable: false, kind: 'no_cluster', detail: 'no cluster is configured for this daemon: run `wicked-core cluster install` or set WICKED_K8S_CONTEXT (the current kubectl context is never used implicitly)' };
    const exec = vi.fn<ExecLike>(async () => { throw Object.assign(new Error('Command failed'), { code: 1, stdout: JSON.stringify(doc), stderr: '' }); });
    const reader = new RuntimeState({ exec, exe: () => '/opt/wicked/bin/wicked-core', home: () => '/var/wicked crew', intervalMs: 60_000 }); close.push(() => reader.close());
    for (let i = 0; i < 3; i++) await reader.refresh();
    expect(reader.state()).toBe('down');
    expect(reader.reason()).toContain('No Kubernetes cluster is set up for these helpers yet. Open Seats → Runtime');
    expect(reader.reason()).toContain("wicked-core cluster inspect --admin-context rancher-desktop --home '/var/wicked crew'");
    expect(reader.reason()).not.toContain('cluster install');
    // No kubectl at all is Rancher Desktop missing or stopped: starting it is the fix.
    const noKubectl = { configured: false, reachable: false, kind: 'no_cluster', detail: 'no kubectl was found (set WICKED_KUBECTL to its path)' };
    const exec2 = vi.fn<ExecLike>(async () => { throw Object.assign(new Error('Command failed'), { code: 1, stdout: JSON.stringify(noKubectl), stderr: '' }); });
    const r2 = new RuntimeState({ exec: exec2, exe: () => '/opt/wc', home: () => '/var/crew', intervalMs: 60_000 }); close.push(() => r2.close());
    for (let i = 0; i < 3; i++) await r2.refresh();
    expect(r2.reason()).toBe("Kubernetes isn't running");
  });
  it('requires this daemon’s namespace even when the shared cluster answers', async () => {
    let doc: object = { configured: true, reachable: true, context: 'rancher-desktop', daemonNamespace: 'missing' };
    const exec = vi.fn<ExecLike>(async () => ({ stdout: JSON.stringify(doc), stderr: '' }));
    const reader = new RuntimeState({ exec, exe: () => '/opt/wc', home: () => '/var/crew', intervalMs: 60_000 });
    close.push(() => reader.close());
    await reader.refresh();
    expect(reader.state()).toBe('down');
    expect(reader.reason()).toContain('Kubernetes is reachable');
    expect(reader.reason()).toContain('Connect an existing runtime');
    expect(reader.reason()).not.toContain('cluster install');
    doc = { ...JSON.parse(UP), daemonNamespace: 'present' };
    await reader.refresh();
    expect(reader.state()).toBe('up');
  });
  it('caches immediate reads, bounds the check and probes again in the background', async () => {
    vi.useFakeTimers(); let up = false;
    const exec = vi.fn<ExecLike>(async () => { if (!up) throw new Error('runtime down'); return { stdout: UP, stderr: '' }; });
    const reader = new RuntimeState({ exec, env: { HOME: home }, exe: () => '/fixture/core', home: () => '/fixture/home' }); close.push(() => reader.close());
    const change = vi.fn(); reader.onChange(change); expect(reader.state()).toBe('unknown');
    // A cold daemon reads down only after three misses in a row (e2e-1105 09:02Z), never on the first.
    await vi.advanceTimersByTimeAsync(1); expect(reader.state()).toBe('unknown');
    expect(exec).toHaveBeenCalledWith('/fixture/core', ['cluster', 'status', '--json', '--home', '/fixture/home'], { timeout: 45_000, env: { HOME: home } });
    for (let i = 0; i < 100; i++) reader.state(); expect(exec).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000); expect(reader.state()).toBe('unknown');
    await vi.advanceTimersByTimeAsync(10_000); expect(reader.state()).toBe('down');
    up = true; await vi.advanceTimersByTimeAsync(10_000); expect(reader.state()).toBe('up');
    expect(change.mock.calls).toEqual([['down', 'unknown'], ['up', 'down']]);
    await vi.advanceTimersByTimeAsync(10_000); expect(change).toHaveBeenCalledTimes(2);
    reader.close(); await vi.advanceTimersByTimeAsync(10_000); expect(exec).toHaveBeenCalledTimes(5);
  });
  it('an up runtime reads down only after three misses in a row (slow checks on a busy host are not an outage)', async () => {
    vi.useFakeTimers(); let up = true;
    const exec = vi.fn<ExecLike>(async () => { if (!up) throw new Error('timed out'); return { stdout: UP, stderr: '' }; });
    const reader = new RuntimeState({ exec, exe: () => '/fixture/core', home: () => '/fixture/home' }); close.push(() => reader.close());
    await vi.advanceTimersByTimeAsync(1); expect(reader.state()).toBe('up');
    up = false; await vi.advanceTimersByTimeAsync(10_000); expect(reader.state()).toBe('up');
    up = true; await vi.advanceTimersByTimeAsync(10_000); expect(reader.state()).toBe('up');
    up = false; await vi.advanceTimersByTimeAsync(10_000); expect(reader.state()).toBe('up');
    await vi.advanceTimersByTimeAsync(10_000); expect(reader.state()).toBe('up');
    await vi.advanceTimersByTimeAsync(10_000); expect(reader.state()).toBe('down');
  });
  it('a SLOW runtime (each check answers after 12 s) stays up: the bound is patient (e2e-1105 09:02Z)', async () => {
    vi.useFakeTimers();
    const exec = vi.fn<ExecLike>(async (_f, _a, opts) => {
      // A fake that honours its bound like execCapped: answers after 12 s, or fails at the bound.
      const answerMs = 12_000;
      await new Promise((r) => setTimeout(r, Math.min(answerMs, opts.timeout)));
      if (answerMs > opts.timeout) throw new Error('timed out');
      return { stdout: UP, stderr: '' };
    });
    const reader = new RuntimeState({ exec, exe: () => '/fixture/core', home: () => '/fixture/home' }); close.push(() => reader.close());
    await vi.advanceTimersByTimeAsync(12_001); expect(reader.state()).toBe('up');
    await vi.advanceTimersByTimeAsync(60_000); expect(reader.state()).toBe('up');
    // One check at a time: a 12 s check on a 10 s interval never overlaps the next.
    expect(exec.mock.calls.length).toBeLessThanOrEqual(Math.ceil(72_001 / 12_000));
  });
  it('a HUNG runtime (no answer within the bound) reads down after three misses, never before', async () => {
    vi.useFakeTimers();
    const exec = vi.fn<ExecLike>(async (_f, _a, opts) => {
      await new Promise((r) => setTimeout(r, opts.timeout));
      throw new Error('timed out');
    });
    const reader = new RuntimeState({ exec, exe: () => '/fixture/core', home: () => '/fixture/home' }); close.push(() => reader.close());
    // Each hung check takes the whole bound (45 s, above the engine's own 20 s reachability probe).
    // One check at a time: the next starts on the first 10 s tick after one ends (45, 95, 145 s).
    await vi.advanceTimersByTimeAsync(45_001); expect(reader.state()).toBe('unknown');
    await vi.advanceTimersByTimeAsync(50_000); expect(reader.state()).toBe('unknown');
    await vi.advanceTimersByTimeAsync(50_000); expect(reader.state()).toBe('down');
    expect(exec.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
  it('coalesces pending probes and publishes nothing after close', async () => {
    let finish!: (out: { stdout: string; stderr: string }) => void;
    const exec = vi.fn<ExecLike>(() => new Promise((r) => { finish = r; }));
    const reader = new RuntimeState({ exec, exe: () => '/fixture/core', home: () => '/fixture/home' }); close.push(() => reader.close());
    const change = vi.fn(); reader.onChange(change); const pending = reader.refresh(); expect(reader.refresh()).toBe(pending);
    await Promise.resolve(); reader.close(); finish({ stdout: UP, stderr: '' }); await pending;
    expect(exec).toHaveBeenCalledTimes(1); expect(change).not.toHaveBeenCalled(); expect(reader.state()).toBe('unknown');
  });
});
describe('daemon start ends orphaned sign-ins (crew#1523)', () => {
  it('asks the engine to abandon each seat\'s sign-in before listening, on the container floor only, never a runtime rm', async () => {
    vi.stubEnv('WICKED_SEAT_FLOOR', 'container');
    // Each engine call is held open: the daemon is not ready (so takes no sign-in) until every one has finished.
    const pending: Array<() => void> = [];
    const exec = vi.fn<ExecLike>(() => new Promise((resolve) => { pending.push(() => resolve({ stdout: '{"abandoned":false}', stderr: '' })); }));
    const app = Fastify();
    registerLoginCleanup(app, { gatewayDir: join(home, 'gateway'), exec });
    let ready = false; const readying = app.ready().then(() => { ready = true; });
    await vi.waitFor(() => expect(pending).toHaveLength(CONTAINER_LOGIN_CLIS.length));
    for (const finish of pending.slice(0, -1)) finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ready).toBe(false);
    pending.at(-1)!(); await readying; expect(ready).toBe(true);
    expect(exec.mock.calls.map(([file, args]) => [file, args])).toEqual(CONTAINER_LOGIN_CLIS.map((cli) => ['/fixture/core', ['seat-login', 'abandon', cli]]));
    expect(exec.mock.calls.every(([, , opts]) => opts.env['WICKED_SEAT_GATEWAY_DIR'] === gatewayDirOf(join(home, 'gateway')))).toBe(true);
    await app.close(); expect(exec).toHaveBeenCalledTimes(CONTAINER_LOGIN_CLIS.length);
    vi.stubEnv('WICKED_SEAT_FLOOR', 'host'); const host = Fastify(); registerLoginCleanup(host, { gatewayDir: join(home, 'gateway'), exec });
    await host.ready(); await host.close(); expect(exec).toHaveBeenCalledTimes(CONTAINER_LOGIN_CLIS.length);
  });
  it('logs one scrubbed line per seat when the engine cannot end a sign-in, and still starts', async () => {
    vi.stubEnv('WICKED_SEAT_FLOOR', 'container');
    const exec = vi.fn<ExecLike>().mockRejectedValue(Object.assign(new Error('x'), { code: 1, stderr: 'wicked-core seat-login: cannot reach /home/fixture/cluster\nsecond line' }));
    const app = Fastify(); const info = vi.fn(); vi.spyOn(app.log, 'info').mockImplementation(info);
    registerLoginCleanup(app, { gatewayDir: join(home, 'gateway'), exec }, ['claude']);
    await app.ready(); await app.close();
    expect(info.mock.calls).toEqual([['Sign-in cleanup for claude did not finish: wicked-core seat-login: cannot reach ~/cluster']]);
  });
});

