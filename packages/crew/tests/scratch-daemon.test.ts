// The governed write path's daemon half (DESIGN-WRITEPATH.md): the scratch daemon's marker route, write deny list,
// boot refusals, parent watcher and the environment allowlist it is started with.
import Fastify, { type FastifyInstance } from 'fastify';
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADVANCED_ENV_KEYS } from '../src/core/env-settings.js';
import { afterEach, describe, expect, it } from 'vitest';
import { SCRATCH_ALLOW, SCRATCH_DENY, assertScratchBoot, scratchPortRange, startScratchDaemon, registerScratchMode, scratchEnv, scratchIdentityFromEnv, verifyAttest } from '../src/api/scratch-daemon.js';

const kp = generateKeyPairSync('ed25519');
const jwk = kp.privateKey.export({ format: 'jwk' });
const pub = jwk.x as string;
const ID = 'launch-0001-abcd';
const envFor = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ WICKED_SCRATCH_KEY: JSON.stringify(jwk), WICKED_SCRATCH_ID: ID, ...extra });

const apps: FastifyInstance[] = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); });

async function serve(env: NodeJS.ProcessEnv, exit = () => {}): Promise<{ app: FastifyInstance; origin: string }> {
  const app = Fastify({ logger: false });
  registerScratchMode(app, env, exit);
  for (const [m, p] of [['POST', '/api/v1/repos'], ['POST', '/api/v1/chats'], ['POST', '/api/v1/terminals'], ['POST', '/api/v1/auth/tokens'], ['POST', '/api/v1/open'], ['POST', '/api/v1/scripts'], ['PUT', '/api/v1/presets/x'], ['POST', '/api/v1/skills'], ['POST', '/api/v1/runs/r1/deliver'], ['POST', '/api/v1/brand-new-thing'], ['POST', '/api/v1/runs'], ['PUT', '/api/v1/settings']] as const) app.route({ method: m, url: p, handler: async () => ({ ok: true }) });
  await app.listen({ port: 0, host: '127.0.0.1' });
  apps.push(app);
  return { app, origin: `http://127.0.0.1:${(app.server.address() as { port: number }).port}` };
}

describe('scratch daemon', () => {
  it('signs a fresh challenge with its own origin and the recorder-side check accepts it', async () => {
    const { origin } = await serve(envFor());
    expect(await verifyAttest(origin, ID, pub)).toBe(true);
    // Another launch id, another key: never accepted.
    expect(await verifyAttest(origin, 'someone-elses-launch', pub)).toBe(false);
    expect(await verifyAttest(origin, ID, generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x as string)).toBe(false);
  });

  it('vouches for the answer to a write: the recorder\'s nonce comes back signed, bound to this socket\'s origin', async () => {
    const { origin } = await serve(envFor());
    const nonce = 'b'.repeat(32);
    const r = await fetch(`${origin}/api/v1/chats`, { method: 'POST', headers: { 'x-wicked-scratch-nonce': nonce } });
    const proof = r.headers.get('x-wicked-scratch-proof')!;
    const { verify, createPublicKey } = await import('node:crypto');
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' });
    expect(verify(null, Buffer.from(`wicked-scratch-write|${nonce}|${origin}|${ID}`), key, Buffer.from(proof, 'base64url'))).toBe(true);
    // No nonce, no proof; a refused write carries none of the daemon's other answers' worth either way.
    expect((await fetch(`${origin}/api/v1/chats`, { method: 'POST' })).headers.get('x-wicked-scratch-proof')).toBeNull();
  });

  it('signs the socket origin, not a Host header the caller chose', async () => {
    const { origin } = await serve(envFor());
    const r = await fetch(`${origin}/api/v1/scratch/attest?c=${'a'.repeat(32)}`, { headers: { host: '127.0.0.1:7701' } });
    expect(((await r.json()) as { origin: string }).origin).toBe(origin);
  });

  it('answers nothing as a marker on an ordinary daemon, and denies nothing there', async () => {
    const { origin } = await serve({});
    expect((await fetch(`${origin}/api/v1/scratch/attest?c=${'a'.repeat(32)}`)).status).toBe(404);
    expect(await verifyAttest(origin, ID, pub)).toBe(false);
    expect((await fetch(`${origin}/api/v1/terminals`, { method: 'POST' })).status).toBe(200);
  });

  it('refuses credentials, terminals and code installs even from a caller on the scratch origin, allows ordinary writes', async () => {
    const { origin } = await serve(envFor());
    const post = async (p: string): Promise<number> => (await fetch(origin + p, { method: 'POST' })).status;
    expect(await post('/api/v1/chats')).toBe(200);
    expect(await post('/api/v1/terminals')).toBe(403);
    expect(await post('/api/v1/auth/tokens')).toBe(403);
    expect(await post('/%61pi/v1/auth/tokens')).toBe(403);
    expect(await post('/api/v1/chats/../auth/tokens')).toBe(403);
    expect(await post('/api/v1/seats/claude/container-login')).toBe(403);
    expect(await post('/api/v1/mcp/servers')).toBe(403);
    expect(await post('/api/v1/system/cluster/install')).toBe(403);
    expect(await post('/api/v1/projects/p/demo')).toBe(403);
    // Host effects and outside writes: a daemon route outside Studio's own flows is refused until both lists name it.
    for (const p of ['/api/v1/open', '/api/v1/scripts', '/api/v1/skills', '/api/v1/runs/r1/deliver', '/api/v1/brand-new-thing']) expect(await post(p), p).toBe(403);
    expect((await fetch(`${origin}/api/v1/presets/x`, { method: 'PUT' })).status).toBe(403);
    expect(await post('/api/v1/runs')).toBe(200);
  });

  it('registers only the repositories the person consented to: real paths, no destination beside a URL, no symlink out', async () => {
    const base = mkdtempSync(join(tmpdir(), 'scratch-repos-'));
    const fixture = join(base, 'fixture');
    const secret = join(base, 'private-repo');
    mkdirSync(join(fixture, 'sub'), { recursive: true });
    mkdirSync(secret);
    symlinkSync(secret, join(fixture, 'link'));
    writeFileSync(join(fixture, 'file.txt'), 'x');
    try {
      const { origin } = await serve(envFor({ WICKED_SCRATCH_REPOS: JSON.stringify(['https://example.test/fixture.git', fixture]) }));
      const add = async (body: unknown): Promise<number> => (await fetch(`${origin}/api/v1/repos`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
      expect(await add({ name: 'f', gitUrl: 'https://example.test/fixture.git' })).toBe(200);
      expect(await add({ name: 'f', rootPath: fixture })).toBe(200);
      expect(await add({ name: 'f', rootPath: join(fixture, 'sub') })).toBe(200);
      expect(await add({ name: 'a', create: true })).toBe(200);
      expect(await add({ name: 'f', gitUrl: 'https://example.test/other.git' })).toBe(403);
      // A consented URL carries no destination of its own (it could be an existing private checkout).
      expect(await add({ name: 'f', gitUrl: 'https://example.test/fixture.git', rootPath: secret })).toBe(403);
      expect(await add({ name: 'a', create: true, rootPath: secret })).toBe(403);
      // Lexical tricks and a symlink inside the consented directory that points out of it.
      expect(await add({ name: 'f', rootPath: join(fixture, 'link') })).toBe(403);
      expect(await add({ name: 'f', rootPath: `${fixture}/../private-repo` })).toBe(403);
      expect(await add({ name: 'f', rootPath: `${fixture}-evil` })).toBe(403);
      expect(await add({ name: 'f', rootPath: join(fixture, 'file.txt') })).toBe(403);
      expect(await add({ name: 'f', rootPath: join(fixture, 'missing') })).toBe(403);
      expect(await add({ name: 'f', rootPath: '/' })).toBe(403);
      expect(await add({ name: 'f', rootPath: 'relative/path' })).toBe(403);
      expect(await add({})).toBe(403);
      // Nothing consented: nothing registers.
      const none = await serve(envFor());
      expect((await fetch(`${none.origin}/api/v1/repos`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'f', gitUrl: 'https://example.test/fixture.git' }) })).status).toBe(403);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('keeps the credential roots it was started with: settings that move them, widen inheritance or run things are refused', async () => {
    const { origin } = await serve(envFor());
    const put = async (body: unknown): Promise<number> => (await fetch(`${origin}/api/v1/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    expect(await put({ worker_config_root: '/Users/alice/.wicked-worker' })).toBe(403);
    expect(await put({ councilSize: 3, worker_config_root: '/x' })).toBe(403);
    for (const k of ADVANCED_ENV_KEYS) expect(await put({ [k]: 'x' }), k).toBe(403);
    expect(await put({ some_home_dir: '/x' })).toBe(403);
    expect(await put([])).toBe(403);
    expect(await put({ 'studio.setup.completedAt': '2026-12-18T00:00:00Z' })).toBe(200);
    expect(await put({ councilSize: 3 })).toBe(200);
  });

  it('refuses to boot as a team daemon or off loopback, and arms nothing without a key', () => {
    expect(() => assertScratchBoot('127.0.0.1', envFor())).not.toThrow();
    expect(() => assertScratchBoot('0.0.0.0', envFor())).toThrow(/127\.0\.0\.1 only/);
    expect(() => assertScratchBoot('127.0.0.1', envFor({ WICKED_RUNTIME: 'team' }))).toThrow(/auth-off/);
    expect(() => assertScratchBoot('127.0.0.1', envFor({ WICKED_CREW_AUTH: 'required' }))).toThrow(/auth-off/);
    expect(() => assertScratchBoot('0.0.0.0', { WICKED_RUNTIME: 'team' })).not.toThrow();
    expect(scratchIdentityFromEnv({})).toBeNull();
    expect(() => scratchIdentityFromEnv({ WICKED_SCRATCH_KEY: '{"kty":"OKP"}', WICKED_SCRATCH_ID: 'x' })).toThrow();
  });

  it('exits when the daemon that started it is gone', async () => {
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!; // a pid that has already exited
    let exited = 0;
    const real = global.setInterval;
    // Run the watcher's 5 s tick at once.
    global.setInterval = ((fn: () => void) => real(fn, 20)) as typeof setInterval;
    try {
      await serve(envFor({ WICKED_SCRATCH_PARENT_PID: String(dead) }), () => { exited += 1; });
      await new Promise((r) => setTimeout(r, 120));
    } finally { global.setInterval = real; }
    expect(exited).toBeGreaterThan(0);
    // A live parent (this process) keeps it up.
    let stayed = 0;
    global.setInterval = ((fn: () => void) => real(fn, 20)) as typeof setInterval;
    try {
      await serve(envFor({ WICKED_SCRATCH_PARENT_PID: String(process.pid) }), () => { stayed += 1; });
      await new Promise((r) => setTimeout(r, 120));
    } finally { global.setInterval = real; }
    expect(stayed).toBe(0);
  });

  it('reads the port fence, and ignores a malformed one', () => {
    expect(scratchPortRange({ WICKED_SCRATCH_PORT_RANGE: '9300-9329' })).toEqual([9300, 9329]);
    for (const v of ['', '9329-9300', '80-90', '9300', 'a-b', '9300-70000']) expect(scratchPortRange({ WICKED_SCRATCH_PORT_RANGE: v }), v).toBeNull();
    expect(scratchPortRange({})).toBeNull();
  });

  it('retries a child that exits before it proves itself, then gives up; it never signals a pid after the child exited', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scratch-start-'));
    const count = join(dir, 'count');
    const cli = join(dir, 'dies.mjs');
    writeFileSync(cli, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(count)}, 'x'); process.exit(3);`);
    try {
      await expect(startScratchDaemon({ dir: join(dir, 's'), cli, waitMs: 5000, env: { PATH: process.env.PATH } })).rejects.toThrow(/exited/);
      expect(readFileSync(count, 'utf8')).toBe('xxx');
      // A scratch directory's state is removed with the failed start; its log stays.
      expect(await import('node:fs').then((f) => f.existsSync(join(dir, 's', 'state')))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  it('exits at its TTL', async () => {
    let exited = 0;
    await serve(envFor({ WICKED_SCRATCH_TTL_MS: '30' }), () => { exited += 1; });
    await new Promise((r) => setTimeout(r, 150));
    expect(exited).toBe(1);
  });

  it('is started with an allowlisted environment: no token, key, sign-in directory or crew URL crosses', () => {
    const base: NodeJS.ProcessEnv = {
      PATH: '/usr/bin', WICKED_ESTATE_BIN: '/x/estate', HOME: '/real/home',
      WICKED_MCP_TOKEN: 'tok', WICKED_CREW_URL: 'http://127.0.0.1:7701', WICKED_CREW_AUTH: 'required', WICKED_RUNTIME: 'team', WICKED_STORE_URL: 'postgres://x',
      CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/d', GH_TOKEN: 'g', ANTHROPIC_API_KEY: 'k', WICKED_DEMO_DIR: '/real/demos', AWS_SECRET_ACCESS_KEY: 's',
    };
    const env = scratchEnv(base, '/scratch/run1', { id: ID, jwk }, 4242, 1000);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.WICKED_ESTATE_BIN).toBe('/x/estate');
    expect(env.HOME).toBe('/scratch/run1/home');
    expect(env.WICKED_DEMO_DIR).toBe('/scratch/run1/demos');
    for (const k of ['WICKED_MCP_TOKEN', 'WICKED_CREW_URL', 'WICKED_CREW_AUTH', 'WICKED_RUNTIME', 'WICKED_STORE_URL', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GH_TOKEN', 'ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY']) expect(env[k], k).toBeUndefined();
    expect(Object.values(env).some((v) => v === '/real/home' || v === '/real/demos')).toBe(false);
    expect(env.WICKED_SCRATCH_PARENT_PID).toBe('4242');
  });
});

// Real-shape check: the daemon's own route manifest (the writer of the routes), not a hand-made list.
describe('scratch write list against the real route manifest', () => {
  const manifest = JSON.parse(readFileSync(new URL('../endpoint-manifest.json', import.meta.url), 'utf8')) as { endpoints: Array<{ method: string; path: string }> };
  const writes = manifest.endpoints.filter((e) => e.method !== 'GET' && e.method !== 'HEAD' && e.method !== 'OPTIONS').map((e) => ({ m: e.method, p: e.path.replace(/:[A-Za-z]+/g, 'x').replace(/\*/g, 'x') }));
  const refused = (path: string): boolean => SCRATCH_DENY.some((re) => re.test(path)) || !SCRATCH_ALLOW.test(path);
  // Routes that open a file, run code, install code, sign in, move credentials, control the daemon or write outside it.
  const MUST_REFUSE: Array<[string, string]> = [
    ['POST', '/api/v1/open'], ['POST', '/api/v1/scripts'], ['PUT', '/api/v1/presets/x'], ['POST', '/api/v1/skills'], ['POST', '/api/v1/skills/publish'], ['PUT', '/api/v1/skills/x/files/x'],
    ['POST', '/api/v1/editors'], ['POST', '/api/v1/editors/x/enabled'], ['POST', '/api/v1/editors/x/grants'], ['POST', '/api/v1/terminals'], ['POST', '/api/v1/auth/tokens'],
    ['POST', '/api/v1/seats/x/container-login'], ['POST', '/api/v1/seats/x/login-callback'], ['POST', '/api/v1/seats/x/logout'], ['PUT', '/api/v1/local-models/x/secret'], ['PUT', '/api/v1/local-models'],
    ['POST', '/api/v1/mcp/servers'], ['POST', '/api/v1/mcp/call'], ['POST', '/api/v1/mcp/oauth/signins'], ['POST', '/api/v1/mcp-inspect/sessions'], ['PUT', '/api/v1/mcp/servers/x/secret'],
    ['POST', '/api/v1/system/restart'], ['POST', '/api/v1/system/cluster/install'], ['POST', '/api/v1/system/seat-images/rebuild'], ['POST', '/api/v1/sources/web/install'],
    ['POST', '/api/v1/runs/x/deliver'], ['POST', '/api/v1/runs/x/redeliver'], ['POST', '/api/v1/runs/x/tracker-actions'], ['POST', '/api/v1/projects/x/product/publish'], ['POST', '/api/v1/projects/x/demo'],
    ['POST', '/api/v1/voice/model'], ['POST', '/api/v1/voice/tts'], ['POST', '/api/v1/maintenance'], ['POST', '/api/v1/team/outbox/replay'], ['POST', '/api/v1/scratch/attest'],
  ];
  it('names every route it must refuse as a route the daemon really has, and refuses it', () => {
    for (const [m, p] of MUST_REFUSE) {
      if (m === 'POST' && p === '/api/v1/scratch/attest') continue; // only exists on a scratch daemon
      expect(writes.some((w) => w.m === m && w.p === p), `${m} ${p} is in the route manifest`).toBe(true);
      expect(refused(p), `${m} ${p} is refused`).toBe(true);
    }
  });
  it('allows the writes Studio\'s own flows make (chat, repository, document, app, memory, steering, job)', () => {
    for (const p of ['/api/v1/chats', '/api/v1/chats/x/messages', '/api/v1/repos', '/api/v1/repos/x/onboard', '/api/v1/projects', '/api/v1/projects/x/interactive/api/docs', '/api/v1/apps', '/api/v1/apps/x/publish', '/api/v1/apps/x/query', '/api/v1/memory/retire', '/api/v1/governance/steering/author', '/api/v1/runs', '/api/v1/runs/x/gate', '/api/v1/settings', '/api/v1/mcp/policies/preview', '/api/v1/testing/author']) {
      expect(writes.some((w) => w.p === p), `${p} is in the route manifest`).toBe(true);
      expect(refused(p), `${p} is allowed`).toBe(false);
    }
  });
});
