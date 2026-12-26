import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { execCapped } from '../src/core/exec.js';
import { ClusterSetup, MacCheckDeclined, inspectBody, reviewReference, setupBody, setupEnvironment } from '../src/api/cluster-setup.js';
import type { ClusterSetupMode } from 'wicked-crew-api-types';

function mockSource(run: ConstructorParameters<typeof ClusterSetup>[0], now?: () => number, path?: () => string): ClusterSetup {
  return new ClusterSetup(run, now, path, () => '1'.repeat(64));
}

const runtime = { exe: '/test/core', home: '/profile', config: '/local/admin' };
const target = 'sha256:' + '0'.repeat(64);
const context = 'desktop';
const check = (mode: ClusterSetupMode) => ({
  schema: 'wicked.cluster.inspect/1', ok: true, context, host: 'https://127.0.0.1:6443', target,
  namespace: { name: 'wicked-sys-abc', state: 'absent' }, singleNode: true,
  scopedCredential: { present: false, sameCluster: null }, admission: { policy: 'absent' },
  controller: { state: mode === 'new' ? 'absent' : 'ready', pinned: 'v1.0.10', found: null },
  allowedModes: [mode], reasons: [], token: 'must not be returned',
});
const result = (mode: ClusterSetupMode) => ({ schema: 'wicked.cluster.setup/1', ok: true, target, mode, controller: mode === 'new' ? 'installed' : 'untouched', created: ['namespace/wicked-sys-abc', 'scoped credential'], skipped: [] });
const returnJson = (object: unknown) => ({ stdout: JSON.stringify(object), stderr: 'secret detail' });
const ok = async () => {};
const ignore = () => {};
const actor = 'human';
const approve = (review: string, mode: ClusterSetupMode = 'existing') => ({ review, context, target, mode });

describe('checked local runtime setup', () => {
  it('requires a deliberate source choice and resolves the account path only for that check or its approved setup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-setup-'));
    try {
      const desktop = setupEnvironment('/core', root, true, false, { WICKED_SETUP_DESKTOP: '1' });
      expect(setupEnvironment('/core', root, true, false, {}).access).toBe('configuration');
      if (desktop.access !== 'ready') throw new Error('desktop option missing');
      expect(desktop.runtime.config).toBeNull();
      const accounts = vi.fn(() => '/example/private/config');
      const calls: string[][] = [];
      const api = mockSource(async (_exe, args) => {
        calls.push([...args]);
        return returnJson(args[1] === 'inspect' ? check('existing') : result('existing'));
      }, Date.now, accounts);
      expect(await api.inspect(desktop.runtime, actor, context)).toBeNull();
      expect(await api.inspect(runtime, actor, context, true)).toBeNull();
      expect(await api.inspect(desktop.runtime, actor, '--help', true)).toBeNull();
      expect(accounts).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
      const seen = (await api.inspect(desktop.runtime, actor, context, true))!;
      expect(calls[0]).toContain('/example/private/config');
      expect(JSON.stringify(seen)).not.toMatch(/private|config|token/);
      expect(api.start(desktop.runtime, 'someone-else', approve(seen.review), ok, ignore)).toBeNull();
      expect(accounts).toHaveBeenCalledTimes(1);
      const end = vi.fn();
      expect(api.start(desktop.runtime, actor, approve(seen.review), ok, end)?.state).toBe('running');
      await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
      expect(accounts).toHaveBeenCalledTimes(2);
      expect(calls[1]).toContain('/example/private/config');
      expect(api.start(desktop.runtime, actor, approve(seen.review), ok, end)).toBeNull();
      expect(JSON.stringify(api.current())).not.toMatch(/private/);
      expect(api.current()?.state).toBe('succeeded');
      expect(accounts).toHaveBeenCalledTimes(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('accepts only the boolean opt-in, never a desktop file name or a new source at approval', async () => {
    expect(inspectBody.safeParse({ context, useDesktopConfig: true }).success).toBe(true);
    for (const useDesktopConfig of [false, 'yes', '../file', null]) {
      expect(inspectBody.safeParse({ context, useDesktopConfig }).success).toBe(false);
    }
    expect(setupBody.safeParse({ ...approve('3f8f865f-6238-4069-85b3-b9d38984ab56'), useDesktopConfig: true }).success).toBe(false);
    const fail = vi.fn(() => { throw new Error('/example/private/config'); });
    const run = vi.fn(async () => returnJson(null));
    const api = mockSource(run, Date.now, fail);
    expect(await api.inspect({ ...runtime, config: null }, actor, context, true)).toBeNull();
    expect(fail).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it('recognizes a saved local connection across restarts and ignores uncommitted staging files', () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-setup-'));
    try {
      const admin = join(root, 'test-config');
      const env = { WICKED_SETUP_KUBECONFIG: admin };
      writeFileSync(admin, 'fixture');
      mkdirSync(join(root, 'k8s'));
      writeFileSync(join(root, 'k8s', '.kubeconfig-verify-test'), 'staged');
      expect(setupEnvironment('/core', root, true, false, env).access).toBe('ready');
      writeFileSync(join(root, 'k8s', 'kubeconfig'), 'saved');
      expect(setupEnvironment('/core', root, true, false, env).access).toBe('profile');
      expect(setupEnvironment('/core', root, true, false, {}).access).toBe('profile');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  for (const mode of ['existing', 'new'] as const) {
    it('requires a one-use approval for ' + mode + ' and honors the explicit profile', async () => {
      const calls: string[][] = [];
      const api = mockSource(async (exe, args) => {
        calls.push([exe, ...args]);
        return returnJson(args[1] === 'inspect' ? check(mode) : result(mode));
      });
      const review = (await api.inspect(runtime, actor, context))!;
      expect(JSON.stringify(review)).not.toMatch(/secret|token|local\/admin/);
      expect(calls).toHaveLength(1);
      const done = vi.fn();
      expect(calls[0]?.slice(-3)).toEqual(['--desktop', '--desktop-revision', '1'.repeat(64)]);
      const request = { ...approve(review.review, mode), prepareImage: true as const };
      expect(api.start(runtime, 'other', request, ok, done)).toBeNull();
      expect(api.start(runtime, actor, request, ok, done)?.state).toBe('running');
      expect(api.start(runtime, actor, request, ok, done)).toBeNull();
      await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
      expect(api.current()).toMatchObject({ state: 'succeeded', mode, created: result(mode).created });
      expect(calls[1]).toEqual(['/test/core', 'cluster', 'setup', '--admin-context', 'desktop', '--admin-kubeconfig', '/local/admin', '--home', '/profile', '--json', '--mode', mode, '--target', target, '--desktop-namespace', 'absent', '--desktop-revision', '1'.repeat(64), '--prepare-image']);
      expect(api.start(runtime, actor, request, ok, done)).toBeNull();
      expect(calls).toHaveLength(2);
    });
  }
  it('rejects changed, expired, blocked and malformed approvals before dispatch', async () => {
    let now = 2000;
    const run = vi.fn(async () => returnJson(check('existing')));
    const api = mockSource(run, () => now);
    const ask = async () => approve((await api.inspect(runtime, actor, context))!.review);
    for (const change of [{ mode: 'new' as const }, { context: 'different' }, { target: target.replace('0', '1') }]) {
      expect(api.start(runtime, actor, { ...await ask(), ...change }, ok, ignore)).toBeNull();
    }
    expect(api.start({ ...runtime, config: '/elsewhere' }, actor, await ask(), ok, ignore)).toBeNull();
    const expired = await ask();
    now += 300_001;
    expect(api.start(runtime, actor, expired, ok, ignore)).toBeNull();
    expect(run).toHaveBeenCalledTimes(5);
    expect(inspectBody.safeParse({ context, admin: '/outside' }).success).toBe(false);
    expect(inspectBody.safeParse({ context: '--help' }).success).toBe(false);
    expect(setupBody.safeParse({ ...expired, command: 'arbitrary' }).success).toBe(false);
    for (const mods of [{ singleNode: false }, { scopedCredential: { present: true, sameCluster: true } }, { namespace: { name: 'wicked-sys-abc', state: 'foreign' } }]) {
      const unsafe = mockSource(async () => returnJson({ ...check('existing'), ...mods }));
      expect((await unsafe.inspect(runtime, actor, context))!.allowedModes).toEqual([]);
    }
  });
  it('keeps credentials out of errors and refuses a failed durable audit', async () => {
    const run = vi.fn(async (_exe: string, args: string[]) => {
      if (args[1] === 'inspect') return returnJson(check('existing'));
      throw { stdout: JSON.stringify({ schema: 'wicked.cluster.setup/1', ok: false, reason: 'target_changed', detail: 'secret' }) };
    });
    const api = mockSource(run);
    const ask = async () => approve((await api.inspect(runtime, actor, context))!.review);
    api.start(runtime, actor, await ask(), async () => { throw new Error('cannot audit'); }, ignore);
    await vi.waitFor(() => expect(api.current()?.reason).toBe('audit_unavailable'));
    expect(run).toHaveBeenCalledTimes(1);
    api.start(runtime, actor, await ask(), ok, ignore);
    await vi.waitFor(() => expect(api.current()).toMatchObject({ state: 'refused', reason: 'target_changed' }));
    expect(JSON.stringify(api.current())).not.toContain('secret');
  });
  it('keeps hosted or insecure endpoints available for planning only', async () => {
    for (const host of ['https://cluster.example.com', 'https://localhost.company.net', 'http://127.0.0.1:1234']) {
      const run = vi.fn(async () => returnJson({ ...check('new'), host }));
      const api = mockSource(run);
      const seen = (await api.inspect(runtime, actor, context))!;
      expect(seen.allowedModes).toEqual([]);
      expect(seen.reasons).toContain('not_local');
      expect(api.start(runtime, actor, approve(seen.review, 'new'), ok, ignore)).toBeNull();
      expect(run).toHaveBeenCalledTimes(1);
    }
  });
  it('keeps the setup record from a failing Core process without exposing stderr or untrusted fields', async () => {
    const left = ['networkpolicy/default-deny', 'namespace/wicked-sys-abc'];
    const record = { schema: 'wicked.cluster.setup/1', ok: false, reason: 'setup_failed_profile', left, detail: 'private message' };
    const api = mockSource(async (_exe, args, options) => {
      if (args[1] === 'inspect') return returnJson(check('existing'));
      return execCapped(process.execPath, ['-e', 'console.log(process.argv[1]); console.error("private diagnostic"); process.exitCode = 1', JSON.stringify(record)], options);
    });
    const seen = (await api.inspect(runtime, actor, context))!;
    api.start(runtime, actor, approve(seen.review), ok, ignore);
    await vi.waitFor(() => expect(api.current()).toMatchObject({ state: 'failed', reason: record.reason, left }), { timeout: 5000 });
    expect(JSON.stringify(api.current())).not.toContain('private');
  });

  it.each(['setup_failed_verification', 'setup_failed_credential', 'setup_failed_controller', 'setup_failed'])('reports %s as a failed setup even after complete cleanup', async (reason) => {
    const api = mockSource(async (_exe, args) => {
      if (args[1] === 'inspect') return returnJson(check('existing'));
      throw { stdout: JSON.stringify({ schema: 'wicked.cluster.setup/1', ok: false, reason }) };
    });
    const seen = (await api.inspect(runtime, actor, context))!;
    api.start(runtime, actor, approve(seen.review), ok, ignore);
    await vi.waitFor(() => expect(api.current()).toMatchObject({ state: 'failed', reason, left: [] }));
  });

  it('reports remaining resources as a partial failure even if the target changed', async () => {
    const api = mockSource(async (_exe, args) => {
      if (args[1] === 'inspect') return returnJson(check('new'));
      throw { stdout: JSON.stringify({ schema: 'wicked.cluster.setup/1', ok: false, reason: 'target_changed', left: ['agent-sandbox controller'] }) };
    });
    const seen = (await api.inspect(runtime, actor, context))!;
    api.start(runtime, actor, approve(seen.review, 'new'), ok, ignore);
    await vi.waitFor(() => expect(api.current()).toMatchObject({ state: 'failed', reason: 'target_changed', left: ['agent-sandbox controller'] }));
  });
  it('does not replace external worker settings, a scratch daemon, or a host installation', () => {
    expect(setupEnvironment('/core', '/base', true, false, { WICKED_K8S_CONTEXT: 'pinned' }).access).toBe('profile');
    expect(setupEnvironment('/core', '/base', true, true, {}).access).toBe('scratch');
    expect(setupEnvironment('/core', '/base', false, false, {}).access).toBe('host');
  });
});

describe('independent Mac checks and source binding', () => {
  const local = { ...runtime, config: null, macConfirmation: true as const };
  it('refuses missing or malformed display codes before a prompt or account lookup', async () => {
    const run = vi.fn(async () => returnJson(null));
    const accounts = vi.fn(() => '/example/config');
    const setup = mockSource(run, Date.now, accounts);
    for (const display of [undefined, '01234', 'A00BBG', 'a b c d e f', '0123456']) {
      await expect(setup.inspect(local, actor, context, true, display)).rejects.toBeInstanceOf(MacCheckDeclined);
    }
    expect(run).not.toHaveBeenCalled();
    expect(accounts).not.toHaveBeenCalled();
    expect(inspectBody.safeParse({ context, confirmationCode: '042318' }).success).toBe(true);
    expect(inspectBody.safeParse({ context, confirmationCode: 'a1ad00' }).success).toBe(false);
    expect(setupBody.safeParse({ ...approve('3f8f865f-6238-4069-85b3-b9d38984ab56'), confirmationCode: 'AA8F26' }).success).toBe(false);
  });

  it('requires a live code tied to context, source, account and caller before opening any native dialog', async () => {
    let tick = 1;
    const runner = vi.fn(async () => returnJson(null));
    const resolve = vi.fn(() => '/example/config');
    const api = mockSource(runner, () => tick, resolve);
    const issue = () => api.challenge(local, actor, context, true)!;
    await expect(api.inspect(local, actor, context, true, '093173')).rejects.toBeInstanceOf(MacCheckDeclined);
    const trial = issue();
    expect(trial).toMatch(/^[0-9]{6}$/u);
    await expect(api.inspect(local, 'guest', context, true, trial)).rejects.toBeInstanceOf(MacCheckDeclined);
    await expect(api.inspect(local, actor, context, true, trial)).rejects.toBeInstanceOf(MacCheckDeclined);
    await expect(api.inspect(local, actor, 'other', true, issue())).rejects.toBeInstanceOf(MacCheckDeclined);
    await expect(api.inspect({ ...local, home: '/alt' }, actor, context, true, issue())).rejects.toBeInstanceOf(MacCheckDeclined);
    await expect(api.inspect({ ...local, config: '/other' }, actor, context, false, issue())).rejects.toBeInstanceOf(MacCheckDeclined);
    const expired = issue();
    tick += 60_000;
    await expect(api.inspect(local, actor, context, true, expired)).rejects.toBeInstanceOf(MacCheckDeclined);
    expect(api.challenge(local, actor, context, false)).toBeNull();
    expect(api.challenge(runtime, actor, context, false)).toBeNull();
    expect(runner).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    for (let i = 0; i < 16; i += 1) expect(issue()).not.toBeNull();
    expect(issue()).toBeNull();
    tick += 60_000;
    expect(issue()).not.toBeNull();
  });

  it.runIf(process.platform === 'darwin')('limits cancelled prompts and expires the cooldown without a file lookup', async () => {
    let tick = 10;
    const resolve = vi.fn(() => '/example/config');
    const runner = vi.fn(async () => ({ stdout: 'denied', stderr: '' }));
    const api = mockSource(runner, () => tick, resolve);
    const issue = () => api.challenge(local, actor, context, true)!;
    for (let n = 0; n < 3; n += 1) {
      const trial = issue();
      await expect(api.inspect(local, actor, context, true, trial)).rejects.toBeInstanceOf(MacCheckDeclined);
      await expect(api.inspect(local, actor, context, true, trial)).rejects.toBeInstanceOf(MacCheckDeclined);
    }
    expect(issue()).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
    expect(runner).toHaveBeenCalledTimes(3);
    tick += 120_000;
    expect(issue()).not.toBeNull();
  });

  it.runIf(process.platform === 'darwin')('requires Mac consent before access and records setup approval only after target confirmation', async () => {
    for (const mode of ['new', 'existing'] as const) {
      for (const allow of [false, true]) {
        const accounts = vi.fn(() => '/example/config');
        const commands: string[][] = [];
        let answer = 'wrong';
        const api = mockSource(async (exe, args) => {
          commands.push([exe, ...args]);
          if (exe === '/usr/bin/osascript') {
            return { stdout: args.length === 4 ? answer : (allow ? 'allowed' : 'denied'), stderr: '' };
          }
          return returnJson(args[1] === 'inspect' ? check(mode) : result(mode));
        }, Date.now, accounts);
        const desktop = mode === 'new';
        const env = { ...local, config: desktop ? null : '/configured' };
        const ask = () => api.challenge(env, actor, context, desktop)!;
        await expect(api.inspect(env, actor, context, desktop, ask())).rejects.toBeInstanceOf(MacCheckDeclined);
        expect(accounts).not.toHaveBeenCalled();
        expect(commands).toHaveLength(1);
        answer = ask();
        const seen = (await api.inspect(env, actor, context, desktop, answer))!;
        expect(accounts).toHaveBeenCalledTimes(desktop ? 1 : 0);
        expect(commands[1]?.slice(3)).toEqual([context, desktop ? 'your Mac account configuration' : 'the configured administrator file']);
        expect(commands[1]).not.toContain(answer);
        expect(commands[1]?.[2]).toContain('default button "Cancel"');
        expect(reviewReference(seen.review)).not.toBe(seen.review);
        const request = approve(seen.review, mode);
        const approvals: number[] = [];
        expect(api.start(env, actor, request, async () => { approvals.push(commands.length); }, ignore)?.reason)
          .toBe('mac_confirmation_pending');
        await vi.waitFor(() => expect(api.current()?.state).toBe(allow ? 'succeeded' : 'refused'));
        expect(commands[3]?.slice(3, 6)).toEqual([context, seen.host, seen.namespace.name]);
        expect(commands[3]?.[2]).toContain('default button "Cancel"');
        expect(commands[3]?.[6]).toContain(mode === 'new' ? 'cluster-wide controller' : 'keeping its installed controller');
        expect(commands[3]?.[7]).toContain('existing worker image only');
        expect(commands[3]?.[6]).toContain(target.slice(7, 19));
        expect(commands[3]?.[6]).toContain(reviewReference(seen.review).slice(0, 8));
        expect(commands[3]?.join(' ')).not.toContain(seen.review);
        expect(approvals).toEqual(allow ? [4] : []);
        expect(api.start(env, actor, request, ok, ignore)).toBeNull();
        if (!allow) {
          expect(api.current()?.reason).toBe('mac_setup_declined');
          expect(commands).toHaveLength(4);
        } else {
          expect(commands[4]?.[2]).toBe('setup');
          expect(commands[4]).not.toContain('--prepare-image');
        }
      }
    }
  });

  it('reports a final audit failure without claiming successful changes were undone', async () => {
    const api = mockSource(async (_, args) => returnJson(args[1] === 'inspect' ? check('existing') : result('existing')));
    const seen = (await api.inspect(runtime, actor, context))!;
    api.start(runtime, actor, approve(seen.review), ok, async () => { throw new Error('disk full'); });
    await vi.waitFor(() => expect(api.current()).toMatchObject({ state: 'succeeded', reason: 'outcome_audit_unavailable' }));
  });

  it('discards a result if the source changed during the read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-review-'));
    try {
      const config = join(root, 'config');
      writeFileSync(config, 'old');
      const setup = new ClusterSetup(async () => {
        writeFileSync(config, 'replacement');
        return returnJson(check('existing'));
      });
      expect(await setup.inspect({ ...runtime, config }, actor, context)).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a replacement file or an approval that expired while the audit was committing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-review-'));
    try {
      for (const change of ['configuration_changed', 'review_expired']) {
        const config = join(root, 'config');
        writeFileSync(config, 'old');
        const run = vi.fn(async () => returnJson(check('existing')));
        let tick = 1000;
        const setup = new ClusterSetup(run, () => tick);
        const env = { ...runtime, config };
        const seen = (await setup.inspect(env, actor, context))!;
        const done = vi.fn();
        expect(setup.start(env, actor, approve(seen.review), async (ns) => {
          expect(ns).toEqual(seen.namespace);
          if (change === 'configuration_changed') {
            rmSync(config);
            writeFileSync(config, 'new');
          } else tick += 300_000;
        }, done)?.state).toBe('running');
        await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
        expect(run).toHaveBeenCalledOnce();
        expect(setup.current()).toMatchObject({ state: 'refused', reason: change });
        expect(setup.start(env, actor, approve(seen.review), ok, done)).toBeNull();
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
