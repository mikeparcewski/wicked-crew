import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  clearNamespaceMissing,
  NAMESPACE_NOTE_TTL_MS,
  noteNamespaceMissing,
  CLUSTER_TIMEOUT_MS,
  ClusterStatusReader,
  publicText,
  clusterDiagnostics,
  clusterInspectCommand,
  clusterRows,
  engineCommand,
  gatewayNamespace,
  kubectlWord,
  rustCanonicalSpelling,
  parseClusterStatus,
  shellPath,
  readClusterStatus,
  type ClusterStatus,
} from '../src/api/cluster-status.js';
import type { Settled } from '../src/api/system-snapshot.js';

/** `wicked-core cluster status --json` (k8s runner B-5, `k8s/cli.rs status_doc`). */
const READY = { configured: true, reachable: true, context: 'rancher-desktop', controller: { ready: true }, gateway: 'serving', controllerVersion: 'v0.1.0', runNamespaces: 2, pendingPods: 1 };
const ok = (doc: object): Settled<ClusterStatus> => ({ kind: 'ok', value: parseClusterStatus(JSON.stringify(doc))!, ms: 1 });

describe('parseClusterStatus', () => {
  it('picks the fields it reads and nothing else, home paths spelled ~', () => {
    const doc = parseClusterStatus(JSON.stringify({ ...READY, secret: 'x', detail: `cannot read ${homedir()}/.wicked-k8s/k8s\nmore` }))!;
    expect(doc).toEqual({
      configured: true, reachable: true, kind: null, context: 'rancher-desktop', controller: { ready: true, detail: null },
      controllerVersion: 'v0.1.0', gateway: 'serving', runNamespaces: 2, pendingPods: 1, daemonNamespace: null, detail: 'cannot read ~/.wicked-k8s/k8s',
    });
    expect(JSON.stringify(doc)).not.toContain('secret');
  });
  it('refuses what is not a status document', () => {
    for (const out of ['', 'not json', '[]', 'null', '{"configured":"yes","reachable":true}']) expect(parseClusterStatus(out)).toBeNull();
    expect(parseClusterStatus(JSON.stringify({ ...READY, gateway: 'weird', runNamespaces: -1, kind: 'Not A Kind!' }))).toMatchObject({ gateway: null, runNamespaces: null, kind: null });
  });
});

describe('readClusterStatus', () => {
  it('runs the engine CLI with the state home, and reads the document a failed exit prints', async () => {
    const exec = vi.fn(async () => ({ stdout: JSON.stringify(READY), stderr: '' }));
    await expect(readClusterStatus({ exe: '/core', home: '/h', exec })).resolves.toMatchObject({ reachable: true });
    expect(exec).toHaveBeenCalledWith('/core', ['cluster', 'status', '--json', '--home', '/h'], { timeout: 6_000 });
    const down = vi.fn(async () => { throw Object.assign(new Error('Command failed'), { stdout: JSON.stringify({ configured: true, reachable: false, kind: 'cluster_unreachable', context: 'rd' }) }); });
    await expect(readClusterStatus({ exe: '/core', home: '/h', exec: down })).resolves.toMatchObject({ reachable: false, kind: 'cluster_unreachable' });
    const broken = vi.fn(async () => { throw new Error('spawn ENOENT'); });
    await expect(readClusterStatus({ exe: '/core', home: '/h', exec: broken })).rejects.toThrow('ENOENT');
    await expect(readClusterStatus({ exe: null, home: '/h', exec })).rejects.toThrow('WICKED_CORE_EXE');
    await expect(readClusterStatus({ exe: '/core', home: null, exec })).rejects.toThrow('state home');
  });
});

describe('ClusterStatusReader', () => {
  it('is single-flight and never serves an old answer', async () => {
    const exec = vi.fn(async () => ({ stdout: JSON.stringify(READY), stderr: '' }));
    const reader = new ClusterStatusReader(() => ({ exe: '/core', home: '/h', exec }));
    const [a, b] = await Promise.all([reader.read(), reader.read()]);
    expect(a.kind === "ok" && b.kind === "ok" && a.value === b.value).toBe(true); expect(exec).toHaveBeenCalledTimes(1);
    await reader.read(); expect(exec).toHaveBeenCalledTimes(2);
  });
  it('a caller that gives up leaves the one engine process running, and the next caller joins it', async () => {
    let finish!: (out: { stdout: string; stderr: string }) => void;
    const exec = vi.fn(() => new Promise<{ stdout: string; stderr: string }>((r) => { finish = r; }));
    const reader = new ClusterStatusReader(() => ({ exe: '/core', home: '/h', exec }));
    expect((await reader.read(10)).kind).toBe('timeout');
    const second = reader.read();
    expect(exec).toHaveBeenCalledTimes(1);
    finish({ stdout: JSON.stringify(READY), stderr: '' });
    expect((await second).kind).toBe('ok');
    await reader.read(); expect(exec).toHaveBeenCalledTimes(2);
  });
  it('keeps a bounded timeout for each caller when the process and caller timers coincide', async () => {
    vi.useFakeTimers();
    try {
      const exec = vi.fn((_exe: string, _args: string[], opts: { timeout: number }) =>
        new Promise<{ stdout: string; stderr: string }>((_, reject) => {
          setTimeout(() => reject(Object.assign(new Error('child timed out'), { killed: true, signal: 'SIGTERM' })), opts.timeout);
        }));
      const reader = new ClusterStatusReader(() => ({ exe: '/core', home: '/h', exec }));
      const start = Date.now();
      const first = reader.read();
      await vi.advanceTimersByTimeAsync(500);
      const other = reader.read();
      await vi.advanceTimersByTimeAsync(CLUSTER_TIMEOUT_MS - 500);
      const a = await first;
      const b = await other;
      const rows = clusterRows(a, true, start, reader.engine());
      expect(exec).toHaveBeenCalledTimes(1);
      expect([a, b]).toEqual([{kind: 'timeout', ms: CLUSTER_TIMEOUT_MS}, {kind: 'timeout', ms: CLUSTER_TIMEOUT_MS - 500}]);
      await vi.advanceTimersByTimeAsync(0);
      const next = reader.read();
      await vi.advanceTimersByTimeAsync(CLUSTER_TIMEOUT_MS);
      expect((await next).kind).toBe('timeout');
      expect(exec).toHaveBeenCalledTimes(2);
      expect(rows.gateway).toMatchObject({ state: 'unknown', timeoutMs: CLUSTER_TIMEOUT_MS });
    } finally { vi.useRealTimers(); }
  });
  it('does not start another probe while a timed out child is still shutting down', async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const exec = vi.fn(() => new Promise<{ stdout: string; stderr: string }>((resolve) => {
        release = () => resolve({ stdout: JSON.stringify(READY), stderr: '' });
      }));
      const reader = new ClusterStatusReader(() => ({ exe: '/core', home: '/h', exec }));
      const first = reader.read();
      await vi.advanceTimersByTimeAsync(CLUSTER_TIMEOUT_MS);
      expect((await first).kind).toBe('timeout');
      expect((await reader.read()).kind).toBe('timeout');
      expect(exec).toHaveBeenCalledTimes(1);
      release();
      await vi.advanceTimersByTimeAsync(0);
      const fresh = reader.read();
      await vi.advanceTimersByTimeAsync(1);
      release();
      expect((await fresh).kind).toBe('ok');
      expect(exec).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
  it('a caller never waits past the engine bound, whatever bound it asks for (crew#1780: proven on fake time)', async () => {
    vi.useFakeTimers();
    try {
      const exec = vi.fn(() => new Promise<{ stdout: string; stderr: string }>(() => undefined));
      const reader = new ClusterStatusReader(() => ({ exe: '/core', home: '/h', exec }));
      let settled: Settled<ClusterStatus> | null = null;
      void reader.read(60_000).then((r) => { settled = r; });
      await vi.advanceTimersByTimeAsync(CLUSTER_TIMEOUT_MS - 1);
      expect(settled).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toMatchObject({ kind: 'timeout', ms: CLUSTER_TIMEOUT_MS });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('clusterRows', () => {
  const at = Date.now();
  it('a ready cluster: both rows ok, the load in words', () => {
    const { cluster, gateway } = clusterRows(ok(READY), true, at);
    expect(cluster).toMatchObject({ key: 'cluster', label: 'Kubernetes cluster', state: 'ok', reason: 'ready (context rancher-desktop): 2 run namespaces, 1 pod waiting to start', remedy: null });
    expect(cluster.details).toMatchObject({ context: 'rancher-desktop', controllerReady: true, runNamespaces: 2, pendingPods: 1, gateway: 'serving' });
    expect(gateway).toMatchObject({ key: 'gateway', state: 'ok', reason: 'serving (in the cluster)' });
  });
  it('reports blocked scheduling without treating a normal pending pod or the gateway as a failure', () => {
    const { cluster, gateway } = clusterRows(ok({
      ...READY, pendingPods: 3, unschedulablePods: 2, insufficientMemoryPods: 1,
    }), true, at);
    expect(cluster).toMatchObject({
      state: 'degraded',
      reason: expect.stringContaining('1 pod cannot start because Kubernetes reports insufficient memory. 1 pod is unschedulable.'),
      details: expect.objectContaining({ pendingPods: 3, unschedulablePods: 2, insufficientMemoryPods: 1 }),
    });
    expect(gateway.state).toBe('ok');
    expect(clusterRows(ok({ ...READY, unschedulablePods: 0, insufficientMemoryPods: 0 }), true, at).cluster.state).toBe('ok');
  });
  it('each gateway state', () => {
    expect(clusterRows(ok({ ...READY, gateway: 'starting' }), true, at).gateway.state).toBe('degraded');
    expect(clusterRows(ok({ ...READY, gateway: 'stopped' }), true, at).gateway).toMatchObject({ state: 'down', reason: expect.stringContaining('quarantine') });
    // Idle only while nothing runs; with a run namespace live a missing gateway is a loss, so it stays degraded (xreview).
    expect(clusterRows(ok({ ...READY, gateway: 'absent', runNamespaces: 0 }), true, at).gateway).toMatchObject({ state: 'ok', reason: expect.stringContaining('idle: not started yet'), remedy: null });
    expect(clusterRows(ok({ ...READY, gateway: 'absent' }), true, at).gateway).toMatchObject({ state: 'degraded', reason: expect.stringContaining('not started yet'), remedy: expect.any(String) });
  });
  it('a fresh install reads honestly before its first seat run (no run namespace yet): the starting pod says it waits for the first run', () => {
    const fresh = clusterRows(ok({ ...READY, gateway: 'starting', runNamespaces: 0 }), true, at).gateway;
    expect(fresh.state).toBe('degraded'); // the needs rule (crew#1845) still raises it once past its bound
    expect(fresh.reason).toContain('waits for the first seat run');
    expect(clusterRows(ok({ ...READY, gateway: 'starting', runNamespaces: 2 }), true, at).gateway.reason).toBe('starting: its pod is not serving yet');
  });
  it('a fresh state home that boots "ok" but has no namespace of its own is down, with a read-only check (known first-run gap)', () => {
    const engine = { exe: '/opt/core/wicked-core', home: '/srv/state' };
    const { cluster, gateway } = clusterRows(ok({ ...READY, gateway: 'absent', runNamespaces: 0, daemonNamespace: 'missing' }), true, at, engine);
    expect(cluster).toMatchObject({ state: 'down', reason: expect.stringContaining("own namespace isn't installed"), remedy: expect.stringContaining('/opt/core/wicked-core cluster inspect --admin-context rancher-desktop --home /srv/state') });
    expect(gateway.state).toBe('unknown');
    // An engine that does not say (older) or says present keeps the old reading.
    expect(clusterRows(ok({ ...READY, daemonNamespace: 'present' }), true, at, engine).cluster.state).toBe('ok');
    expect(clusterRows(ok({ ...READY }), true, at, engine).cluster.state).toBe('ok');
  });
  it('an older engine (no field): a sign-in that proved the namespace missing keeps the row down until a read says present', () => {
    const engine = { exe: '/opt/core/wicked-core', home: '/srv/older-engine-home' };
    noteNamespaceMissing(engine.home);
    expect(clusterRows(ok({ ...READY, gateway: 'absent', runNamespaces: 0 }), true, at, engine).cluster).toMatchObject({ state: 'down', remedy: expect.stringContaining('cluster inspect --admin-context rancher-desktop --home /srv/older-engine-home') });
    expect(clusterRows(ok({ ...READY, daemonNamespace: 'present' }), true, at, engine).cluster.state).toBe('ok');
    // The read said present: the note is gone, so a later read with no field is ok again.
    expect(clusterRows(ok({ ...READY }), true, at, engine).cluster.state).toBe('ok');
    noteNamespaceMissing(engine.home);
    clearNamespaceMissing(engine.home);
    expect(clusterRows(ok({ ...READY }), true, at, engine).cluster.state).toBe('ok');
  });
  it('the note lapses on its own: after the person ran the install without signing in, the row is not stuck down (R-B r1)', () => {
    vi.useFakeTimers();
    try {
      const engine = { exe: '/opt/core/wicked-core', home: '/srv/ttl-home' };
      noteNamespaceMissing(engine.home);
      expect(clusterRows(ok({ ...READY }), true, at, engine).cluster.state).toBe('down');
      vi.advanceTimersByTime(NAMESPACE_NOTE_TTL_MS + 1);
      expect(clusterRows(ok({ ...READY }), true, at, engine).cluster.state).toBe('ok');
      // A fresh failure sets it again.
      noteNamespaceMissing(engine.home);
      expect(clusterRows(ok({ ...READY }), true, at, engine).cluster.state).toBe('down');
      clearNamespaceMissing(engine.home);
    } finally { vi.useRealTimers(); }
  });
  it('parses the engine field only as present or missing', () => {
    expect(parseClusterStatus(JSON.stringify({ ...READY, daemonNamespace: 'missing' }))?.daemonNamespace).toBe('missing');
    expect(parseClusterStatus(JSON.stringify({ ...READY, daemonNamespace: 'weird' }))?.daemonNamespace).toBeNull();
    expect(parseClusterStatus(JSON.stringify(READY))?.daemonNamespace).toBeNull();
  });
  it('not configured, not answering, no controller: down, with the one repair', () => {
    const none = clusterRows(ok({ configured: false, reachable: false, kind: 'no_cluster' }), true, at);
    expect(none.cluster).toMatchObject({ state: 'down', remedy: expect.stringContaining('Open Seats → Runtime') });
    expect(none.gateway.state).toBe('down');
    const off = clusterRows(ok({ configured: true, reachable: false, kind: 'cluster_unreachable', context: 'rancher-desktop' }), true, at);
    expect(off.cluster).toMatchObject({ state: 'down', reason: "Kubernetes isn't answering (context rancher-desktop), so no seat can start", remedy: expect.stringContaining('Rancher Desktop') });
    // The API not answering proves nothing about pods already running: the gateway is unobserved, not down.
    expect(off.gateway).toMatchObject({ state: 'unknown', reason: expect.stringContaining('could not be read') });
    for (const row of [off.cluster, off.gateway]) {
      expect(row.remedy).toBe('Start Rancher Desktop with Kubernetes on, then re-check.');
      expect(row.remedy).not.toContain('Docker Desktop');
    }
    const noCtl = clusterRows(ok({ ...READY, controller: { ready: false, detail: 'no sandboxes CRD' } }), true, at);
    expect(noCtl.cluster).toMatchObject({ state: 'down', reason: expect.stringContaining('no sandboxes CRD'), remedy: expect.stringContaining('Seats → Runtime') });
  });
  it('crew#1844: every command a row names is filled in for this daemon, so it pastes and runs', () => {
    const engine = { exe: join(homedir(), '.wicked', 'bin/wicked-core'), home: join(homedir(), '.wicked-crew') };
    // The engine's own document for a state home with no cluster (wicked-core k8s/mod.rs resolve_settings).
    const none = clusterRows(ok({ configured: false, reachable: false, kind: 'no_cluster', detail: 'no cluster is configured for this daemon: run `wicked-core cluster install` or set WICKED_K8S_CONTEXT (the current kubectl context is never used implicitly)' }), true, at, engine);
    expect(none.cluster.remedy).toContain('Open Seats → Runtime');
    expect(none.cluster.remedy).toContain('`~/.wicked/bin/wicked-core cluster inspect --admin-context rancher-desktop --home ~/.wicked-crew`');
    expect(none.cluster.remedy).not.toContain('cluster install');
    expect(none.gateway.remedy).toBe(none.cluster.remedy);
    const unread = clusterRows({ kind: 'error', error: 'boom', ms: 1 }, true, at, engine);
    expect(unread.cluster.remedy).toBe('Re-check; if it persists, run `~/.wicked/bin/wicked-core cluster status --home ~/.wicked-crew` by hand.');
    const noCtl = clusterRows(ok({ ...READY, controller: { ready: false } }), true, at, engine);
    expect(noCtl.cluster.remedy).toContain('`~/.wicked/bin/wicked-core cluster inspect --admin-context rancher-desktop --home ~/.wicked-crew`');
    for (const row of [none.cluster, none.gateway, unread.cluster, noCtl.cluster]) {
      expect(row.remedy).not.toMatch(/<[^>]+>/);
    }
    // No kubectl at all is Rancher Desktop missing or stopped, not a cluster to install.
    const noKubectl = clusterRows(ok({ configured: false, reachable: false, kind: 'no_cluster', detail: 'no kubectl was found (set WICKED_KUBECTL to its path)' }), true, at, engine);
    expect(noKubectl.cluster).toMatchObject({ state: 'down', remedy: 'Start Rancher Desktop with Kubernetes on, then re-check.' });
  });
  it('a symlinked home is ~ in either spelling, and the tilde stays outside the quotes (codex r1)', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'crew-1844-')));
    try {
      const real = join(base, 'homes', 'alice');
      mkdirSync(join(real, 'State Dir'), { recursive: true });
      const link = join(base, 'home-alice');
      symlinkSync(real, link);
      expect(shellPath(join(real, 'State Dir'), link)).toBe("~/'State Dir'");
      expect(shellPath(join(link, 'State Dir'), link)).toBe("~/'State Dir'");
      expect(shellPath(join(real, '.wicked-crew'), link)).toBe('~/.wicked-crew');
      expect(shellPath(join(real, '.wicked-crew'), link)).not.toContain('alice');
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
  it('a command names the engine path and state home as shell words', () => {
    expect(shellPath('/opt/homebrew/bin/wicked-core', '/home/a')).toBe('/opt/homebrew/bin/wicked-core');
    expect(shellPath('/home/a', '/home/a')).toBe('~');
    expect(shellPath('/home/a/My Tools/wicked-core', '/home/a')).toBe("~/'My Tools/wicked-core'");
    expect(shellPath("/srv/it's/core", '/home/a')).toBe("'/srv/it'\\''s/core'");
    expect(shellPath('/home/ab/core', '/home/a')).toBe('/home/ab/core');
    expect(engineCommand({ exe: null, home: null }, 'cluster status')).toBe('wicked-core cluster status');
    // A relative engine path is the daemon's, made absolute; a bare name stays for PATH.
    expect(engineCommand({ exe: 'bin/engine', home: null }, 'cluster status')).toBe(`${shellPath(join(process.cwd(), 'bin', 'engine'))} cluster status`);
    expect(engineCommand({ exe: 'bin/engine', home: null }, 'cluster status')).not.toMatch(/^bin\//);
    expect(engineCommand({ exe: 'engine', home: null }, 'cluster status')).toBe('engine cluster status');
    expect(clusterInspectCommand({ exe: '/opt/wc', home: '/var/crew' })).toBe('/opt/wc cluster inspect --admin-context rancher-desktop --home /var/crew');
  });
  it("names the gateway's namespace the way the engine derives it from the state home (crew#1851)", () => {
    // wicked-core src/k8s/mod.rs: owner_id = "w" + the first 12 hex of sha256(the canonical home, missing tail kept);
    // daemon_namespace_name = "wicked-sys-" + owner_id.
    const base = mkdtempSync(join(tmpdir(), 'crew-1851-ns-'));
    try {
      const real = realpathSync(base);
      const want = (p: string): string => `wicked-sys-w${createHash('sha256').update(rustCanonicalSpelling(p)).digest('hex').slice(0, 12)}`;
      mkdirSync(join(real, 'home'));
      symlinkSync(join(real, 'home'), join(real, 'link'));
      expect(gatewayNamespace(join(real, 'home'))).toBe(want(join(real, 'home')));
      // A symlinked spelling is the same daemon (canonicalized), and a home not made yet keeps its missing tail.
      expect(gatewayNamespace(join(real, 'link'))).toBe(want(join(real, 'home')));
      expect(gatewayNamespace(join(real, 'link', 'not-yet', 'x'))).toBe(want(join(real, 'home', 'not-yet', 'x')));
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
  it('follows a symlink before a `..` after it, as the OS realpath (and Rust) do (codex r1)', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'crew-1851-dotdot-')));
    try {
      // work/home -> work/alias/../state, work/alias -> srv/nested; both srv/state and work/state exist.
      for (const d of ['srv/nested', 'srv/state', 'work/state']) mkdirSync(join(base, d), { recursive: true });
      symlinkSync(join(base, 'srv', 'nested'), join(base, 'work', 'alias'));
      // The target spelled with its `..` (join would fold it away before the OS sees the link).
      symlinkSync(`${join(base, 'work', 'alias')}/../state`, join(base, 'work', 'home'));
      const want = (p: string): string => `wicked-sys-w${createHash('sha256').update(rustCanonicalSpelling(p)).digest('hex').slice(0, 12)}`;
      expect(gatewayNamespace(join(base, 'work', 'home'))).toBe(want(join(base, 'srv', 'state')));
      expect(gatewayNamespace(join(base, 'work', 'home', 'not-yet'))).toBe(want(join(base, 'srv', 'state', 'not-yet')));
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
  it("spells a Windows home as Rust's canonicalize does, verbatim prefix kept (codex r1)", () => {
    expect(rustCanonicalSpelling('C:\\Users\\Alice\\.wicked-crew', 'win32')).toBe('\\\\?\\C:\\Users\\Alice\\.wicked-crew');
    expect(rustCanonicalSpelling('\\\\server\\share\\crew', 'win32')).toBe('\\\\?\\UNC\\server\\share\\crew');
    expect(rustCanonicalSpelling('\\\\?\\C:\\crew', 'win32')).toBe('\\\\?\\C:\\crew');
    expect(rustCanonicalSpelling('/home/a/.wicked-crew', 'linux')).toBe('/home/a/.wicked-crew');
  });
  it('names the kubectl a terminal can run: WICKED_KUBECTL, else the PATH, else ~/.rd/bin, else the bare name (codex r1)', () => {
    if (process.platform === 'win32') return; // the executable lookup below is POSIX-shaped
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'crew-1851-kubectl-')));
    try {
      const home = join(base, 'home');
      const exe = (dir: string): string => { mkdirSync(dir, { recursive: true }); const p = join(dir, 'kubectl'); writeFileSync(p, '#!/bin/sh\n'); chmodSync(p, 0o755); return p; };
      // Nothing on PATH or in ~/.rd/bin: the desktops' install folders (as the engine), else the bare name.
      const desktop = ['/usr/local/bin/kubectl', '/opt/homebrew/bin/kubectl', '/Applications/Docker.app/Contents/Resources/bin/kubectl'].find((p) => existsSync(p));
      expect(kubectlWord({ PATH: join(base, 'none') }, home)).toBe(desktop ?? 'kubectl');
      exe(join(home, '.rd', 'bin'));
      expect(kubectlWord({ PATH: join(base, 'none') }, home)).toBe('~/.rd/bin/kubectl');
      const onPath = exe(join(base, 'tools bin'));
      expect(kubectlWord({ PATH: `${join(base, 'none')}:${join(base, 'tools bin')}` }, home)).toBe(shellPath(onPath, home));
      expect(kubectlWord({ PATH: join(base, 'tools bin'), WICKED_KUBECTL: '/opt/k/kubectl' }, home)).toBe('/opt/k/kubectl');
      expect(kubectlWord({ WICKED_KUBECTL: 'kubectl-1.31' }, home)).toBe('kubectl-1.31');
      // A configured bare name is looked up on the daemon's PATH, as the engine looks it up (codex r1 delta).
      expect(kubectlWord({ PATH: join(base, 'tools bin'), WICKED_KUBECTL: 'kubectl' }, home)).toBe(shellPath(onPath, home));
      // A relative PATH entry is the daemon's, resolved against its working directory.
      expect(kubectlWord({ PATH: relative(process.cwd(), join(base, 'tools bin')) }, join(base, 'nohome'))).toBe(shellPath(onPath, join(base, 'nohome')));
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
  it('each row from its own evidence: a known failure is never hidden by an unread neighbour', () => {
    const noGw = clusterRows(ok({ configured: true, reachable: true, context: 'rd', controller: { ready: false, detail: 'rolling out' } }), true, at);
    expect(noGw.cluster).toMatchObject({ state: 'down', reason: expect.stringContaining('rolling out') });
    expect(noGw.gateway.state).toBe('unknown');
    const noCtl = clusterRows(ok({ configured: true, reachable: true, context: 'rd', gateway: 'serving' }), true, at);
    expect(noCtl.gateway.state).toBe('ok');
    expect(noCtl.cluster.state).toBe('degraded');
  });
  it('a counter the engine did not count is said so, never shown as zero', () => {
    const rows = clusterRows(ok({ ...READY, runNamespaces: null, pendingPods: 'x' }), true, at);
    expect(rows.cluster).toMatchObject({ state: 'ok', reason: 'ready (context rancher-desktop): run namespaces not counted, pending pods not counted' });
  });
  it('credential shapes in engine or kubectl words never cross the wire (redacted before the cut)', () => {
    const leak = 'Unauthorized: Authorization: Bearer abcdefghijklmnop0123456789 token=supersecretvalue';
    const doc = parseClusterStatus(JSON.stringify({ ...READY, controller: { ready: false, detail: leak }, detail: leak }))!;
    const rows = clusterRows({ kind: 'ok', value: doc, ms: 1 }, true, at);
    const err = clusterRows({ kind: 'error', error: leak, ms: 1 }, true, at);
    for (const text of [JSON.stringify(doc), JSON.stringify(rows), JSON.stringify(err), JSON.stringify(clusterDiagnostics({ kind: 'error', error: leak, ms: 1 }))]) {
      expect(text).not.toContain('abcdefghijklmnop0123456789');
      expect(text).not.toContain('supersecretvalue');
    }
    expect(err.cluster.remedy).toContain('cluster status');
  });
  it('every credential spelling an upstream diagnostic can carry is redacted, and every home path is ~', () => {
    const user = ['C:', 'Users', 'other', '.kube', 'config'].join('\\\\');
    const raw = `webhook {"token":"opaque-cluster-secret","password": "p4ss"} password: opaque-password Authorization: Basic dXNlcjpwYXNz https://bob:hunter2@registry.local/v2 at ${user} and ${homedir()}/.kube`;
    const out = publicText(raw);
    for (const leak of ['opaque-cluster-secret', 'p4ss', 'opaque-password', 'dXNlcjpwYXNz', 'hunter2', 'other', homedir()]) expect(out).not.toContain(leak);
    expect(out).toContain('registry.local/v2');
  });
  it('an error is sanitized whole, then cut: a credential across the cut never leaves its prefix', async () => {
    const long = `${'x'.repeat(225)} ghp_abcdefghijklmnopqrstuvwxyz0123456789`;
    const reader = new ClusterStatusReader(() => ({ exe: '/core', home: '/h', exec: async () => { throw Object.assign(new Error('Command failed'), { stderr: long }); } }));
    const read = await reader.read();
    const rows = clusterRows(read, true, at);
    expect(JSON.stringify(rows)).not.toContain('ghp_abc');
    expect(JSON.stringify(clusterDiagnostics(read))).not.toContain('ghp_abc');
  });
  it('a timeout says the wait this caller gave it', () => {
    expect(clusterRows({ kind: 'timeout', ms: 2_400 }, true, at).cluster).toMatchObject({ reason: 'the cluster did not answer within 2 s', timeoutMs: 2_400 });
  });
  it('a read that failed part-way, timed out or errored is never ok', () => {
    expect(clusterRows(ok({ configured: true, reachable: true, context: 'rd', detail: 'forbidden' }), true, at).cluster).toMatchObject({ state: 'degraded', reason: expect.stringContaining('forbidden') });
    expect(clusterRows({ kind: 'timeout', ms: 6_000 }, true, at).cluster).toMatchObject({ state: 'unknown', timeoutMs: 6_000 });
    expect(clusterRows({ kind: 'error', error: 'spawn ENOENT', ms: 1 }, true, at).gateway.state).toBe('unknown');
  });
  it('the host floor has neither', () => {
    const rows = clusterRows(null, false, at);
    expect(rows.cluster.state).toBe('off'); expect(rows.gateway.state).toBe('off');
  });
});

describe('clusterDiagnostics', () => {
  it('the document, or why there is none', () => {
    expect(clusterDiagnostics(ok(READY))).toMatchObject({ read: 'ok', reachable: true, gateway: 'serving' });
    expect(clusterDiagnostics({ kind: 'timeout', ms: 6_000 })).toEqual({ read: 'timeout', detail: 'no answer within 6 s' });
    expect(clusterDiagnostics({ kind: 'error', error: 'boom', ms: 1 })).toEqual({ read: 'error', detail: 'boom' });
  });
});
