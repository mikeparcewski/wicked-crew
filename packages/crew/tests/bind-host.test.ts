// `wicked-crew serve --host <addr>`: opt-in, default unchanged, a non-loopback bind refused without auth + a token.

process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveAuthMode } from '../src/api/auth.js';
import { startServer, type StartedServer } from '../src/api/server.js';
import { hostOption, isLoopbackBind, resolveBindHost, type BindDeps } from '../src/cli/bind-host.js';
import { CoreAdapter } from '../src/core/adapter.js';
import { DEFAULT_SETTINGS } from '../src/core/types.js';
import { crewStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { noVenv } from '../src/skills/venv.js';
import { pluginSourceAt } from '../src/skills/plugin-source.js';
import { FIXTURE_PLUGIN } from './support/skills-fixture.js';
import { removeScratch } from './setup/scratch.js';

/** Deps that throw if read: the default start must never touch the auth mode or the token file. */
const UNREAD: BindDeps = {
  authMode: () => { throw new Error('auth mode read'); },
  tokenCount: () => { throw new Error('token file read'); },
};
const deps = (authMode: 'off' | 'required', tokens: number): BindDeps => ({ authMode: () => authMode, tokenCount: () => tokens });

describe('resolveBindHost', () => {
  it('no --host: the default bind, and neither the auth mode nor the token file is read', () => {
    expect(resolveBindHost(undefined, UNREAD)).toEqual({ host: undefined });
  });
  it('loopback names bind with no auth and no token', () => {
    expect(resolveBindHost('127.0.0.1', deps('off', 0))).toEqual({ host: '127.0.0.1' });
  });
  it('refuses a non-loopback bind while auth is off, naming the fix', () => {
    for (const h of ['0.0.0.0', '::']) {
      const r = resolveBindHost(h, deps('off', 3));
      expect(r).toHaveProperty('refusal');
      expect((r as { refusal: string }).refusal).toMatch(/WICKED_CREW_AUTH=required/);
      expect((r as { refusal: string }).refusal).toMatch(/127\.0\.0\.1/);
    }
  });
  it('refuses a non-loopback bind with auth required but no token, naming the fix', () => {
    const r = resolveBindHost('0.0.0.0', deps('required', 0));
    expect((r as { refusal: string }).refusal).toMatch(/no token registered/);
    expect((r as { refusal: string }).refusal).toMatch(/Workload tokens/);
  });
  it('binds a non-loopback address with auth required and a token', () => {
    expect(resolveBindHost('0.0.0.0', deps('required', 1))).toEqual({ host: '0.0.0.0' });
    expect(resolveBindHost('::', deps('required', 2))).toEqual({ host: '::' });
  });
  it('refuses `--host` given with no value (last on the line), never the default bind', () => {
    expect(resolveBindHost(undefined, deps('required', 1), true)).toHaveProperty('refusal');
  });
  it('refuses a specific interface address or a name, whatever the auth state, naming why and the wildcard + firewall/TLS recipe', () => {
    for (const h of ['192.168.1.20', '10.1.2.3', 'crew.internal', 'fe80::1', '::ffff:10.0.0.1', '::1', '[::1]', '0:0:0:0:0:0:0:1', 'localhost']) {
      for (const d of [deps('off', 0), deps('required', 3)]) {
        const r = resolveBindHost(h, d) as { refusal: string };
        expect(r.refusal).toMatch(/only 127\.0\.0\.1 .* or a wildcard/);
        expect(r.refusal).toMatch(/status`, `gate` and `mcp`/);
        expect(r.refusal).toMatch(/0\.0\.0\.0 and restrict .* firewall, or put a TLS reverse proxy/);
      }
    }
  });
  it('the no-token refusal points at token creation', () => {
    expect((resolveBindHost('0.0.0.0', deps('required', 0)) as { refusal: string }).refusal).toMatch(/wicked-crew token create/);
  });
  it('refuses a missing value, a flag in its place, and a malformed name', () => {
    for (const h of ['', ' ', '--port']) expect(resolveBindHost(h, deps('required', 1))).toHaveProperty('refusal');
  });
  it('isLoopbackBind does not take look-alikes for loopback', () => {
    expect(isLoopbackBind('127.0.0.1')).toBe(true);
    expect(isLoopbackBind('::1')).toBe(false);
    expect(isLoopbackBind('localhost')).toBe(false);
    expect(isLoopbackBind('127.0.0.1.evil.example')).toBe(false);
    expect(isLoopbackBind('localhost.evil.example')).toBe(false);
    expect(isLoopbackBind('::ffff:10.0.0.1')).toBe(false);
    // An expanded mapped address is 7.240.0.1, not loopback; other 127/8 names are not known to the Host guard.
    expect(isLoopbackBind('0:0:0:0:0:ffff:7f0:1')).toBe(false);
    expect(isLoopbackBind('127.0.0.5')).toBe(false);
    expect(isLoopbackBind('0.0.0.0')).toBe(false);
  });
});

describe('the default local start is unchanged', () => {
  let dir: string | undefined;
  let server: StartedServer | undefined;
  let adapter: CoreAdapter | undefined;
  const armedHome = crewStateHome();
  const savedAuth = process.env['WICKED_CREW_AUTH'];
  const savedRuntime = process.env['WICKED_RUNTIME'];
  afterEach(async () => {
    await server?.app.close();
    server = undefined;
    adapter?.close();
    setCrewStateHome(armedHome);
    if (dir !== undefined) removeScratch(dir);
    dir = undefined;
    if (savedAuth === undefined) delete process.env['WICKED_CREW_AUTH']; else process.env['WICKED_CREW_AUTH'] = savedAuth;
    if (savedRuntime === undefined) delete process.env['WICKED_RUNTIME']; else process.env['WICKED_RUNTIME'] = savedRuntime;
  });

  it('with no --host and no env, the daemon binds 127.0.0.1 and the auth mode is off', async () => {
    delete process.env['WICKED_CREW_AUTH'];
    delete process.env['WICKED_RUNTIME'];
    expect(resolveAuthMode()).toBe('off');
    // What `serve` hands startServer with no flag: `undefined`, so its own default applies.
    const decision = resolveBindHost(undefined, UNREAD);
    expect(decision).toEqual({ host: undefined });
    dir = mkdtempSync(join(tmpdir(), 'crew-bind-'));
    adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
    adapter.listWorkflows = () => [];
    adapter.getSettings = async () => ({ ...DEFAULT_SETTINGS });
    setCrewStateHome(dir);
    server = await startServer(adapter, 0, (decision as { host: undefined }).host, {
      projectEvents: { disabled: true },
      interactiveWsRelay: { disabled: true },
      stallWatchdog: { enabled: false },
      auditPath: join(dir, 'audit.log'),
      studioRoot: join(dir, 'no-studio'),
      skills: { source: () => pluginSourceAt(FIXTURE_PLUGIN), provisionVenv: noVenv },
    });
    expect(server.host).toBe('127.0.0.1');
    // Auth off: a plain read answers without a token.
    expect((await server.app.inject({ method: 'GET', url: '/api/v1/maintenance' })).statusCode).toBe(200);
  });
});

describe('hostOption: --host read as an option', () => {
  const VALUE_FLAGS: ReadonlySet<string> = new Set(['--problem', '--db', '--port', '--host', '--bus-db']);
  it('a literal --host given as the VALUE of --problem is a problem text, not a bind option', () => {
    expect(hostOption(['start', '--problem', '--host', '--stub'], VALUE_FLAGS)).toEqual({ present: false, value: undefined, equalsForm: false });
    expect(hostOption(['start', '--problem', '--host', '0.0.0.0'], VALUE_FLAGS).present).toBe(false);
  });
  it('reads the flag and its value, a missing value, and the = spelling (named, never silently ignored)', () => {
    expect(hostOption(['serve', '--host', '0.0.0.0'], VALUE_FLAGS)).toMatchObject({ present: true, value: '0.0.0.0' });
    expect(hostOption(['serve', '--host'], VALUE_FLAGS)).toMatchObject({ present: true, value: undefined });
    expect(hostOption(['serve', '--host', '--stub'], VALUE_FLAGS)).toMatchObject({ present: true, value: undefined });
    expect(hostOption(['serve', '--host=0.0.0.0'], VALUE_FLAGS)).toMatchObject({ present: true, equalsForm: true });
    expect(hostOption(['serve', '--bus-db', '--host=x'], VALUE_FLAGS).present).toBe(false);
  });
});

describe('wiring', () => {
  it('parseBootstrap judges --host (before the engine boots) and exits on a refusal; startServer gets the decision; no other bind site', () => {
    const src = readFileSync(new URL('../src/cli/index.ts', import.meta.url), 'utf8');
    const from = src.indexOf('function parseBootstrap');
    const body = src.slice(from, src.indexOf('\n}\n', from));
    const call = body.indexOf('resolveBindHost(hostOpt.value');
    expect(call).toBeGreaterThan(0);
    expect(body).toContain('hostOption(args, START_VALUE_FLAGS)');
    expect(body).toContain('hostOpt.equalsForm');
    expect(body.slice(call, call + 800)).toMatch(/'refusal' in bind[\s\S]*process\.exit\(1\)/);
    // parseBootstrap runs before the engine is started (bootstrap awaits startServer after it).
    expect(src).toMatch(/startServer\(\s*adapter,\s*opts\.port,\s*opts\.host,/);
    expect(src.match(/startServer\(/g)).toHaveLength(1);
    expect(src.indexOf('const opts = parseBootstrap(argv)')).toBeLessThan(src.indexOf('await bootstrap(opts, t0)'));
  });
});
