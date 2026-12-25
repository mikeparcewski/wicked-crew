// Settings' system actions (settings design C4): POST /system/restart and POST /system/cluster/install.
// Both are a human admin's, audited and optional; the default local start is unchanged by them.

import { EventEmitter } from 'node:events';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { humanOnlyReason, registerAuthHooks, requiredTrust } from '../src/api/auth.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { GateCache } from '../src/api/gate-cache.js';
import { clusterInstallFixes } from '../src/api/needs.js';
import { clusterRows, RANCHER_CONTEXT } from '../src/api/cluster-status.js';
import { registerRoutes } from '../src/api/routes.js';
import type { SpawnLines } from '../src/api/seat-images.js';
import { generateKeyPairSync } from 'node:crypto';
import { registerScratchMode } from '../src/api/scratch-daemon.js';
import { ClusterInstaller, detectSupervisor, manualRestartHelp, RESTART_EXIT_CODE } from '../src/api/system-actions.js';
import type { Actor } from '../src/core/types.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import { installDaemonShutdown } from '../src/core/shutdown.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import { withRunViews } from './support/run-views.js';

function heldRunner() {
  const calls: string[][] = [];
  const envs: Array<Record<string, string> | undefined> = [];
  let release: (rc: number) => void = () => {};
  let line: (l: string) => void = () => {};
  const run: SpawnLines = (file, args, opts) => {
    calls.push([file, ...args]);
    envs.push(opts.env);
    line = opts.onLine;
    return { started: Promise.resolve(), done: new Promise<number>((res) => { release = res; }) };
  };
  return { run, calls, envs, release: (rc: number) => release(rc), line: (l: string) => line(l) };
}

describe('detectSupervisor', () => {
  it('a plain terminal start has no supervisor (the default local start needs none)', () => {
    for (const platform of ['darwin', 'linux', 'other'] as const) expect(detectSupervisor(7701, {}, platform, () => true)).toBeNull();
    // A terminal on macOS: XPC_SERVICE_NAME is 0, not the job label.
    expect(detectSupervisor(7701, { XPC_SERVICE_NAME: '0' }, 'darwin')).toBeNull();
    // INVOCATION_ID without crew's unit installed is some other service.
    expect(detectSupervisor(7701, { INVOCATION_ID: 'abc' }, 'linux', () => false)).toBeNull();
  });
  it('reads launchd by its label for this port, systemd by invocation + the installed unit, and a declared supervisor', () => {
    expect(detectSupervisor(7701, { XPC_SERVICE_NAME: 'com.wickedagile.wicked-crew' }, 'darwin')).toBe('launchd');
    // Another port's job is not this daemon's.
    expect(detectSupervisor(7702, { XPC_SERVICE_NAME: 'com.wickedagile.wicked-crew' }, 'darwin')).toBeNull();
    const cg = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/wicked-crew.service';
    expect(detectSupervisor(7701, { INVOCATION_ID: 'abc' }, 'linux', () => true, () => cg)).toBe('systemd');
    // Crew's unit file exists but this process runs in some other service (an unrelated systemd-run): no supervisor.
    expect(detectSupervisor(7701, { INVOCATION_ID: 'abc' }, 'linux', () => true, () => '0::/user.slice/run-r1234.service')).toBeNull();
    expect(detectSupervisor(7702, { INVOCATION_ID: 'abc' }, 'linux', () => true, () => cg)).toBeNull();
    expect(detectSupervisor(7701, { WICKED_CREW_SUPERVISED: '1' }, 'other')).toBe('declared');
  });
});

describe('a requested restart leaves with a non-zero code; a signal still leaves with 0', () => {
  function rig() {
    const proc = new EventEmitter();
    const codes: number[] = [];
    const h = installDaemonShutdown({
      on: (event, fn) => { proc.on(event, fn); },
      core: {},
      reap: async () => undefined,
      sweepSync: () => undefined,
      close: () => undefined,
      exit: (code) => { codes.push(code); },
    });
    return { proc, codes, h };
  }
  it('SIGTERM exits 0 (unchanged)', async () => {
    const r = rig();
    r.proc.emit('SIGTERM');
    await new Promise((res) => setTimeout(res, 20));
    expect(r.codes).toEqual([0]);
  });
  it('restart() exits with the restart code, which launchd and systemd restart on', async () => {
    const r = rig();
    r.h.restart();
    await new Promise((res) => setTimeout(res, 20));
    expect(r.codes).toEqual([RESTART_EXIT_CODE]);
    expect(RESTART_EXIT_CODE).not.toBe(0);
  });
});

describe('ClusterInstaller', () => {
  it('runs fixed argv with no shell, one at a time, redacting home paths; a failed run keeps its error', async () => {
    const h = heldRunner();
    const i = new ClusterInstaller(h.run);
    const first = await i.start('/opt/wicked-core', '/data/home', 'rancher-desktop');
    expect(first.started).toBe(true);
    expect(h.calls).toEqual([['/opt/wicked-core', 'cluster', 'install', '--admin-context', 'rancher-desktop', '--home', '/data/home']]);
    expect(await i.start('/opt/wicked-core', '/data/home', 'rancher-desktop')).toMatchObject({ started: false, busy: true });
    expect(h.calls).toHaveLength(1);
    h.line(`wicked-core cluster install: the cluster could not be read in ${process.env['HOME'] ?? '/home/x'}/k`);
    h.release(1);
    await new Promise((res) => setTimeout(res, 0));
    expect(i.current()).toMatchObject({ running: false, rc: 1 });
    expect(i.current()!.error).toMatch(/could not be read in ~\/k/);
    expect((await i.start('/opt/wicked-core', '/data/home', 'rancher-desktop')).started).toBe(true);
  });
  it('hands an extra environment to the install child only when one is given (crew#2276)', async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const run = ((file: string, args: string[], opts: { env?: Record<string, string>; onLine: (l: string) => void }) => { seen.push(opts.env); return { started: Promise.resolve(), done: new Promise<number>(() => {}) }; }) as never;
    await new ClusterInstaller(run).start('/x', '/h', 'ctx');
    await new ClusterInstaller(run).start('/x', '/h', 'ctx', { DOCKER_HOST: 'unix:///run/d.sock' });
    expect(seen).toEqual([undefined, { DOCKER_HOST: 'unix:///run/d.sock' }]);
    // the socket path never reaches the row everyone reads
    const h = heldRunner();
    const inst = new ClusterInstaller(h.run);
    await inst.start('/x', '/h', 'ctx', { DOCKER_HOST: 'unix:///run/d.sock' });
    h.line('cannot connect to unix:///run/d.sock: refused; tried /run/d.sock');
    expect(JSON.stringify(inst.current())).not.toContain('d.sock');
    expect(JSON.stringify(inst.current())).toContain('<container runtime socket>');
  });
  it('scrubs a credential an engine or kubectl message carries before it is kept (every observer reads the row)', async () => {
    const h = heldRunner();
    const i = new ClusterInstaller(h.run);
    await i.start('/x', '/h', 'ctx');
    h.line('error: Authorization: Bearer abcdef0123456789abcdef0123456789 rejected');
    h.line('error: pulling https://user:hunter2secret@registry.example/x failed');
    const kept = JSON.stringify(i.current());
    expect(kept).not.toContain('abcdef0123456789abcdef0123456789');
    expect(kept).not.toContain('hunter2secret');
    h.release(1);
  });
  it('refuses a context that could be a flag or carry shell words, no engine, no home; an unstartable engine is not left running', async () => {
    const h = heldRunner();
    const i = new ClusterInstaller(h.run);
    for (const bad of ['--home', '-x', 'a b', 'a;rm', '$(id)', '', 'a'.repeat(200)]) {
      expect(await i.start('/x', '/h', bad)).toMatchObject({ started: false, busy: false });
    }
    expect(await i.start(null, '/h', 'ctx')).toMatchObject({ started: false });
    expect(await i.start('/x', null, 'ctx')).toMatchObject({ started: false });
    expect(h.calls).toHaveLength(0);
    const broken: SpawnLines = () => ({ started: Promise.reject(new Error('spawn /nope ENOENT')), done: new Promise(() => {}) });
    const b = new ClusterInstaller(broken);
    expect(await b.start('/nope', '/h', 'ctx')).toMatchObject({ started: false });
    expect(b.current()!.running).toBe(false);
  });
});

describe('who may press', () => {
  it('both routes are an admin human\'s', () => {
    for (const p of ['/api/v1/system/restart', '/api/v1/system/cluster/install', '/api/v1/system/cluster/inspect', '/api/v1/system/cluster/setup']) {
      expect(requiredTrust('POST', p, {})).toBe('admin');
      expect(humanOnlyReason(p, p)).not.toBeNull();
    }
    expect(requiredTrust('POST', '/api/v1/system/seat-images/rebuild', {})).toBe('operator');
  });
});

describe('the cluster row offers the install only when it is what is missing', () => {
  it('a down cluster with no namespace offers install_cluster; not while one runs; a down kubectl does not', () => {
    const rows = clusterRows({ kind: 'ok', value: { configured: true, reachable: true, context: 'c', daemonNamespace: 'missing', detail: null } as never, ms: 1 } as never, true, Date.now());
    expect(clusterInstallFixes(rows.cluster)).toBe(true);
    expect(clusterInstallFixes({ ...rows.cluster, details: { ...rows.cluster.details, install: { running: true } } })).toBe(false);
    const nokube = clusterRows({ kind: 'ok', value: { configured: false, reachable: false, context: null, detail: 'no kubectl' } as never, ms: 1 } as never, true, Date.now());
    expect(clusterInstallFixes(nokube.cluster)).toBe(false);
  });
});

describe('routes', () => {
  const apps: FastifyInstance[] = [];
  const saved = process.env['WICKED_SEAT_FLOOR'];
  const savedExe = process.env['WICKED_CORE_EXE'];
  afterEach(async () => {
    for (const a of apps.splice(0)) await a.close();
    for (const [k, v] of [['WICKED_SEAT_FLOOR', saved], ['WICKED_CORE_EXE', savedExe]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function harness(opts: { loadingGuides?: boolean; settle?: () => Promise<void>; supervisor?: 'launchd' | null; auditDelayMs?: number; rebuilder?: unknown; tokenProbe?: () => Promise<'unit' | 'unknown'> } = {}) {
    process.env['WICKED_SEAT_FLOOR'] = 'container';
    process.env['WICKED_CORE_EXE'] = '/opt/wicked-core';
    const h = heldRunner();
    const restarts: number[] = [];
    const recorded: Array<{ action: string; detail: unknown }> = [];
    const app = Fastify({ logger: false });
    app.decorateRequest('actor', null as unknown as never);
    app.addHook('onRequest', async (req) => {
      const a = req.headers['x-actor'];
      if (typeof a === 'string') {
        const [kind, trust] = a.split(':');
        (req as unknown as { actor: unknown }).actor = { id: `${kind}-1`, kind, trust };
      }
    });
    const adapter = { sessionsDetail: async () => [], sessions: async () => [], listRepos: async () => [], getSettings: async () => ({}), dbPath: '/data/home/core.db' };
    const audit = AuditLog.noop();
    if (opts.auditDelayMs !== undefined) (audit as { recordDurable: unknown }).recordDurable = async () => { await new Promise((r) => setTimeout(r, opts.auditDelayMs)); return 0; };
    const real = audit.record.bind(audit);
    (audit as { record: unknown }).record = ((action: string, actor: unknown, extra?: { detail?: unknown }) => {
      recorded.push({ action, detail: extra?.detail });
      return (real as (...a: unknown[]) => unknown)(action, actor, extra);
    });
    registerRoutes(
      app,
      withRunViews(adapter as unknown as CoreAdapter),
      new GateCache(),
      new ElicitationCache(),
      { bus: null, index: new MembershipIndex(), log: () => undefined },
      { audit, authMode: opts.tokenProbe ? 'off' : 'required' },
      {
        clusterInstaller: new ClusterInstaller(h.run),
        ...(opts.tokenProbe ? { editorUnitTokenProbe: opts.tokenProbe } : {}),
        ...(opts.settle ? { skills: { bootSettled: opts.settle, health: () => ({ state: 'unavailable' }) } as never } : {}),
        ...(opts.loadingGuides ? { skills: { preparingGuides: true, bootSettled: () => new Promise(() => {}) } as never } : {}),
        ...(opts.rebuilder !== undefined ? { seatImageRebuilder: opts.rebuilder as never } : {}),
        supervisor: () => (opts.supervisor === undefined ? 'launchd' : opts.supervisor),
        requestRestart: () => { restarts.push(1); },
      },
    );
    await app.ready();
    apps.push(app);
    return { app, h, restarts, recorded, audit };
  }
  const HUMAN = { 'x-actor': 'human:admin' };
  const AGENT = { 'x-actor': 'agent:admin' };
  const post = (app: FastifyInstance, url: string, headers: Record<string, string>, payload?: unknown) => app.inject({ method: 'POST', url: `/api/v1${url}`, headers, payload: payload as never });

  it.each([true, false])('cannot skip the review through a legacy desktop installation route with local access %s', async (local) => {
    vi.stubEnv('WICKED_SETUP_DESKTOP', '1');
    try {
      const { app, h, audit } = await harness(local ? { tokenProbe: async () => 'unknown' } : {});
      const record = vi.spyOn(audit, 'recordDurable').mockResolvedValue(1);
      const reply = await post(app, '/system/cluster/install', HUMAN);
      expect(reply.statusCode).toBe(409);
      expect(reply.json()).toMatchObject({ started: false, install: null });
      expect(h.calls).toHaveLength(0);
      expect(record).toHaveBeenCalledExactlyOnceWith('system.cluster.setup.rejected',
        expect.objectContaining({ kind: 'human' }), { detail: { reason: 'legacy_desktop_install' } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rechecks the worker profile after guides resolve before reporting the current status', async () => {
    vi.stubEnv('WICKED_K8S_KUBECONFIG', '');
    vi.stubEnv('WICKED_K8S_CONTEXT', '');
    try {
      // Another setup finishes during the skills read and publishes a connection.
      const settle = vi.fn(async () => { await Promise.resolve(); vi.stubEnv('WICKED_K8S_CONTEXT', 'connected'); });
      const { app } = await harness({ settle });
      const reply = await app.inject({ method: 'GET', url: '/api/v1/system/cluster/options', headers: HUMAN });
      expect(settle).toHaveBeenCalledOnce();
      expect(reply.statusCode).toBe(200);
      expect(reply.json()).toMatchObject({ access: 'profile', status: null });
      expect(reply.json()).not.toHaveProperty('macConfirmation');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns local setup status while the published skills are still booting', async () => {
    const { app, h } = await harness({ loadingGuides: true });
    const reply = await app.inject({ method: 'GET', url: '/api/v1/system/cluster/options', headers: HUMAN });
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toMatchObject({ guidance: 'loading', guides: [], status: null });
    expect(h.calls).toHaveLength(0);
  });

  it.each(['unit', 'unknown'] as const)('fails closed for a local %s bearer on options, preview and setup', async (verdict) => {
    const { app, h } = await harness({ tokenProbe: async () => verdict });
    const headers = { authorization: 'Bearer synthetic-seat-key' };
    const expected = verdict === 'unit' ? 403 : 503;
    expect((await app.inject({ method: 'GET', url: '/api/v1/system/cluster/options', headers })).statusCode).toBe(expected);
    for (const url of ['/system/cluster/inspect', '/system/cluster/setup']) {
      expect((await post(app, url, headers, { context: 'test' })).statusCode).toBe(expected);
    }
    expect(h.calls).toHaveLength(0);
  });

  it('flushes a refused setup before replying and never logs a malformed request body', async () => {
    const { app, h, audit } = await harness();
    const record = vi.spyOn(audit, 'recordDurable').mockResolvedValue(1);
    const response = await post(app, '/system/cluster/setup', HUMAN, { review: 'private-input' });
    expect(response.statusCode).toBe(400);
    expect(record).toHaveBeenCalledExactlyOnceWith('system.cluster.setup.rejected',
      expect.objectContaining({ kind: 'human' }), { detail: { reason: 'invalid_request' } });
    expect(h.calls).toHaveLength(0);
  });

  it('keeps the refusal private when the audit device is unavailable', async () => {
    const { app, h, audit } = await harness();
    vi.spyOn(audit, 'recordDurable').mockRejectedValue(new Error('private path'));
    const response = await post(app, '/system/cluster/setup', HUMAN, { review: 'private-input' });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('private');
    expect(h.calls).toHaveLength(0);
  });

  it('requires an admin person for both runtime actions, rejects extra fields and agent tokens', async () => {
    const { app, h } = await harness();
    for (const url of ['/system/cluster/inspect', '/system/cluster/setup']) {
      for (const actor of [AGENT, { 'x-actor': 'human:operator' }]) {
        expect((await post(app, url, actor, { context: 'test' })).statusCode).toBe(403);
      }
      expect((await post(app, url, HUMAN, { context: 'test', kubeconfig: '/outside' })).statusCode).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
  });

  it('restart: an agent is refused; unsupervised is 409 with the exact command and nothing exits', async () => {
    const { app, restarts } = await harness({ supervisor: null });
    expect((await post(app, '/system/restart', AGENT)).statusCode).toBe(403);
    const res = await post(app, '/system/restart', HUMAN);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ restarting: false, supervisor: null });
    expect((res.json() as { reason: string }).reason).toContain('wicked-crew serve --port');
    expect((res.json() as { reason: string }).reason).toBe(manualRestartHelp(7701, '/data/home/core.db'));
    // The command names the daemon's own database, never the default one.
    expect((res.json() as { reason: string }).reason).toContain('--db /data/home/core.db');
    await new Promise((r) => setTimeout(r, 400));
    expect(restarts).toHaveLength(0);
  });

  it('restart: supervised answers 202 first, audits, then requests the graceful exit', async () => {
    const { app, restarts, recorded } = await harness();
    const res = await post(app, '/system/restart', HUMAN);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ restarting: true, supervisor: 'launchd' });
    expect(recorded.some((r) => r.action === 'system.restart')).toBe(true);
    await new Promise((r) => setTimeout(r, 450));
    expect(restarts).toHaveLength(1);
  });

  it('install: an agent is refused and nothing runs; a person starts one run with the default context and the daemon\'s home; a second press is 409', async () => {
    const { app, h, recorded } = await harness();
    expect((await post(app, '/system/cluster/install', AGENT)).statusCode).toBe(403);
    expect(h.calls).toHaveLength(0);
    const first = await post(app, '/system/cluster/install', HUMAN);
    expect(first.statusCode).toBe(202);
    expect(h.calls).toEqual([['/opt/wicked-core', 'cluster', 'install', '--admin-context', RANCHER_CONTEXT, '--home', '/data/home']]);
    expect(recorded.some((r) => r.action === 'system.cluster.install')).toBe(true);
    expect((await post(app, '/system/cluster/install', HUMAN)).statusCode).toBe(409);
    expect(h.calls).toHaveLength(1);
    h.release(0);
  });

  it('install on a throwaway (scratch) daemon hands the held runtime socket to the install child only, redacts it from the row, and an ordinary daemon hands nothing (crew#2276)', async () => {
    const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    const sock = 'unix:///home/someone/.rd/docker.sock';
    const scratchEnvOf = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ WICKED_SCRATCH_KEY: JSON.stringify(key), WICKED_SCRATCH_ID: 'launch-x', WICKED_SCRATCH_CONTROL: 'c'.repeat(48), ...extra });
    try {
      // ordinary daemon: the holder is empty, the child gets no extra environment
      registerScratchMode(Fastify({ logger: false }), {});
      const plain = await harness();
      expect((await post(plain.app, '/system/cluster/install', HUMAN)).statusCode).toBe(202);
      expect(plain.h.envs).toEqual([undefined]);
      plain.h.release(0);
      // throwaway daemon: only the install child gets DOCKER_HOST
      registerScratchMode(Fastify({ logger: false }), scratchEnvOf({ WICKED_SCRATCH_INSTALL_DOCKER_HOST: sock }), () => {});
      const scratch = await harness();
      expect((await post(scratch.app, '/system/cluster/install', HUMAN)).statusCode).toBe(202);
      expect(scratch.h.envs).toEqual([{ DOCKER_HOST: sock }]);
      scratch.h.line(`wicked-core: cannot connect to ${sock} (is it running?) /home/someone/.rd/docker.sock`);
      scratch.h.release(1);
      await new Promise((r) => setTimeout(r, 0));
      const row = JSON.stringify((await scratch.app.inject({ method: 'GET', url: '/api/v1/system' })).json());
      expect(row).not.toContain('.rd/docker.sock');
    } finally {
      registerScratchMode(Fastify({ logger: false }), {});
    }
  });

  it('restart is refused while a cluster install runs (its child would outlive the daemon)', async () => {
    const { app, restarts } = await harness();
    expect((await post(app, '/system/cluster/install', HUMAN)).statusCode).toBe(202);
    const res = await post(app, '/system/restart', HUMAN);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { reason: string }).reason).toMatch(/install or seat image rebuild is running/);
    await new Promise((r) => setTimeout(r, 400));
    expect(restarts).toHaveLength(0);
  });

  it('restart is a LATCH: an install or rebuild pressed during the audit await or the exit timer is 409 and runs nothing; a second restart is 409', async () => {
    const { app, h, restarts } = await harness({ auditDelayMs: 120 });
    const first = post(app, '/system/restart', HUMAN);
    await new Promise((r) => setTimeout(r, 30)); // inside the audit await
    const install = await post(app, '/system/cluster/install', HUMAN);
    expect(install.statusCode).toBe(409);
    expect((install.json() as { reason: string }).reason).toMatch(/restarting/);
    expect((await post(app, '/system/seat-images/rebuild', HUMAN)).statusCode).toBe(409);
    expect((await post(app, '/system/restart', HUMAN)).statusCode).toBe(409);
    expect((await first).statusCode).toBe(202);
    // After the answer, inside the 250 ms exit timer.
    expect((await post(app, '/system/cluster/install', HUMAN)).statusCode).toBe(409);
    expect(h.calls).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 400));
    expect(restarts).toHaveLength(1);
    expect(h.calls).toHaveLength(0);
  });

  it('install and a seat image rebuild exclude each other', async () => {
    const busy = { current: () => ({ running: true }), start: async () => ({ started: false, reason: 'x', state: null }) };
    const { app, h } = await harness({ rebuilder: busy });
    const res = await post(app, '/system/cluster/install', HUMAN);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { reason: string }).reason).toMatch(/rebuild is running/);
    expect(h.calls).toHaveLength(0);
  });

  it('install: a bad body or context is 400 and runs nothing; the host floor is 503', async () => {
    const { app, h } = await harness();
    expect((await post(app, '/system/cluster/install', HUMAN, { context: '--home' })).statusCode).toBe(400);
    expect((await post(app, '/system/cluster/install', HUMAN, { context: 'a', extra: 1 })).statusCode).toBe(400);
    expect((await post(app, '/system/cluster/install', HUMAN, [])).statusCode).toBe(400);
    process.env['WICKED_SEAT_FLOOR'] = 'host';
    expect((await post(app, '/system/cluster/install', HUMAN)).statusCode).toBe(503);
    expect(h.calls).toHaveLength(0);
  });
});

describe('through the real auth hooks (required mode)', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => { for (const a of apps.splice(0)) await a.close(); });

  it('only a human admin token reaches either action; operator, observer, agent and unauthenticated calls are refused and nothing runs', async () => {
    const calls: string[] = [];
    const h = heldRunner();
    const app = Fastify({ logger: false });
    apps.push(app);
    const tokens: Record<string, Actor> = {
      admin: { id: 'a', kind: 'human', trust: 'admin' },
      operator: { id: 'o', kind: 'human', trust: 'operator' },
      observer: { id: 'b', kind: 'human', trust: 'observer' },
      agent: { id: 'g', kind: 'agent', trust: 'admin' },
    };
    registerAuthHooks(app, { mode: 'required', verifiers: [{ name: 'test', verify: async (t) => tokens[t] ?? null }], allowedOrigins: null });
    const adapter = { sessionsDetail: async () => [], sessions: async () => [], listRepos: async () => [], getSettings: async () => ({}), dbPath: '/data/home/core.db' };
    process.env['WICKED_SEAT_FLOOR'] = 'container';
    process.env['WICKED_CORE_EXE'] = '/opt/wicked-core';
    registerRoutes(app, withRunViews(adapter as unknown as CoreAdapter), new GateCache(), new ElicitationCache(), { bus: null, index: new MembershipIndex(), log: () => undefined }, { audit: AuditLog.noop(), authMode: 'required' }, {
      clusterInstaller: new ClusterInstaller(h.run),
      supervisor: () => 'launchd',
      requestRestart: () => { calls.push('restart'); },
    });
    await app.ready();
    const hit = async (url: string, token?: string) => (await app.inject({ method: 'POST', url, ...(token !== undefined ? { headers: { authorization: `Bearer ${token}` } } : {}) })).statusCode;
    for (const url of ['/api/v1/system/restart', '/api/v1/system/cluster/install', '/api/v1/system/restart/', '/api/v1/system//cluster/install']) {
      for (const t of ['operator', 'observer', 'agent', undefined]) expect([401, 403, 404]).toContain(await hit(url, t));
    }
    expect(h.calls).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 400));
    expect(calls).toHaveLength(0);
    expect(await hit('/api/v1/system/cluster/install', 'admin')).toBe(202);
    expect(h.calls).toHaveLength(1);
    h.release(0);
    delete process.env['WICKED_SEAT_FLOOR'];
    delete process.env['WICKED_CORE_EXE'];
  });
});
