// The governed write path's daemon half (DESIGN-WRITEPATH.md): the scratch daemon's marker route, write deny list,
// boot refusals, parent watcher and the environment allowlist it is started with.
import Fastify, { type FastifyInstance } from 'fastify';
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { assertScratchBoot, scratchPortRange, registerScratchMode, scratchEnv, scratchIdentityFromEnv, verifyAttest } from '../src/api/scratch-daemon.js';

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
  for (const [m, p] of [['POST', '/api/v1/repos'], ['POST', '/api/v1/chats'], ['POST', '/api/v1/terminals'], ['POST', '/api/v1/auth/tokens']] as const) app.route({ method: m, url: p, handler: async () => ({ ok: true }) });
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
  });

  it('registers only the repositories the person consented to: not a path outside, not a URL nobody named', async () => {
    const { origin } = await serve(envFor({ WICKED_SCRATCH_REPOS: JSON.stringify(['https://example.test/fixture.git', '/tmp/fixture']) }));
    const add = async (body: unknown): Promise<number> => (await fetch(`${origin}/api/v1/repos`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })).status;
    expect(await add({ gitUrl: 'https://example.test/fixture.git' })).toBe(200);
    expect(await add({ name: 'f', rootPath: '/tmp/fixture' })).toBe(200);
    expect(await add({ name: 'f', rootPath: '/tmp/fixture/sub' })).toBe(200);
    expect(await add({ gitUrl: 'https://example.test/other.git' })).toBe(403);
    expect(await add({ name: 'f', rootPath: '/tmp/fixture/../etc' })).toBe(403);
    expect(await add({ name: 'f', rootPath: '/tmp/fixture-evil' })).toBe(403);
    expect(await add({ name: 'f', rootPath: '/' })).toBe(403);
    expect(await add({ name: 'f', rootPath: 'tmp/fixture' })).toBe(403);
    expect(await add({})).toBe(403);
    // Nothing consented: nothing registers.
    const none = await serve(envFor());
    expect((await fetch(`${none.origin}/api/v1/repos`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gitUrl: 'https://example.test/fixture.git' }) })).status).toBe(403);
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
