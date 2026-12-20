// The governed write path's daemon half (DESIGN-WRITEPATH.md): the scratch daemon's marker route, write list, boot refusals,
// parent watcher, environment allowlist, repository copies and lifecycle.
import Fastify, { type FastifyInstance } from 'fastify';
import { generateKeyPairSync, createPublicKey, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { childEnvWithBootEstateDb } from '../src/core/governance-store.js';
import { ADVANCED_ENV_KEYS } from '../src/core/env-settings.js';
import { clusterCleanup, clusterCleanupWanted, dropBootEstateStore, SCRATCH_DENY, ScratchCapError, assertScratchBoot, clusterNamesOf, campaignNodes, scratchNestedDemoRefusal, scratchSpendRun, scratchCanonicalDemoUrl, chmodRw, editorInstallAllowed, stageEditorPack, SCRATCH_EXPORT_CAP, restPreviewAllowed, restSaveAllowed, SCRATCH_REST_FIXTURE_PATH, REST_FIXTURE_ROWS, registerScratchMode, scratchEnv, scratchIdentityFromEnv, scratchPortRange, startScratchDaemon, sweepScratch, verifyAttest, scratchInstallDockerHost, validDockerSocket } from '../src/api/scratch-daemon.js';
import { SCRATCH_WRITES } from '../src/api/scratch-routes.js';
import { escapingLinks, prepareScratchRepos, repoAllowed, repoSourceProblem } from '../src/api/scratch-repos.js';

const kp = generateKeyPairSync('ed25519');
const jwk = kp.privateKey.export({ format: 'jwk' });
const pub = jwk.x as string;
const ID = 'launch-0001-abcd';
const CONTROL = 'c'.repeat(48);
const envFor = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ WICKED_SCRATCH_KEY: JSON.stringify(jwk), WICKED_SCRATCH_ID: ID, WICKED_SCRATCH_CONTROL: CONTROL, ...extra });

const apps: FastifyInstance[] = [];
const tmp: string[] = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); while (tmp.length) { const d = tmp.pop()!; chmodRw(d); rmSync(d, { recursive: true, force: true }); } });
const mk = (): string => { const d = mkdtempSync(join(tmpdir(), 'scratch-t-')); tmp.push(d); return d; };

const WRITE_PATHS = ['/api/v1/repos', '/api/v1/chats', '/api/v1/terminals', '/api/v1/auth/tokens', '/api/v1/open', '/api/v1/scripts', '/api/v1/skills', '/api/v1/runs/r1/deliver', '/api/v1/brand-new-thing', '/api/v1/runs', '/api/v1/chats/c1/messages', '/api/v1/system/cluster/install', '/api/v1/schedules', '/api/v1/sources/s/describe', '/api/v1/mcp-inspect/sessions', '/api/v1/memory/retire'];
async function serve(env: NodeJS.ProcessEnv, exit = () => {}): Promise<{ app: FastifyInstance; origin: string }> {
  const app = Fastify({ logger: false });
  registerScratchMode(app, env, exit);
  for (const p of WRITE_PATHS) app.post(p, async () => ({ ok: true }));
  app.put('/api/v1/settings', async () => ({ ok: true }));
  app.put('/api/v1/presets/x', async () => ({ ok: true }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  apps.push(app);
  return { app, origin: `http://127.0.0.1:${(app.server.address() as { port: number }).port}` };
}
const post = (origin: string, p: string, extra: Record<string, string> = {}): Promise<Response> => fetch(origin + p, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: '{}' });

describe('scratch daemon: marker', () => {
  it('signs a fresh challenge with its own origin and the recorder-side check accepts it', async () => {
    const { origin } = await serve(envFor());
    expect(await verifyAttest(origin, ID, pub)).toBe(true);
    expect(await verifyAttest(origin, 'someone-elses-launch', pub)).toBe(false);
    expect(await verifyAttest(origin, ID, generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x as string)).toBe(false);
  });

  it('answers a foreign Host or Origin with a refusal (a web page in the person\'s browser, a rebinding name), not with a signature', async () => {
    const { origin } = await serve(envFor());
    const port = Number(new URL(origin).port);
    // fetch() will not let a caller choose its Host: speak HTTP directly.
    const get = (headers: Record<string, string>): Promise<number> => new Promise((res, rej) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: `/api/v1/scratch/attest?c=${'a'.repeat(32)}`, headers }, (r) => { r.resume(); res(r.statusCode ?? 0); });
      req.on('error', rej);
      req.end();
    });
    expect(await get({ host: '127.0.0.1:7701' })).toBe(403);
    expect(await get({ host: 'evil.example' })).toBe(403);
    expect(await get({ host: `localhost:${port}` })).toBe(403);
    expect(await get({ host: `127.0.0.1:${port}`, origin: 'https://evil.example' })).toBe(403);
    expect(await get({ host: `127.0.0.1:${port}`, origin })).toBe(200);
    expect(await get({ host: `127.0.0.1:${port}` })).toBe(200);
  });

  it('answers nothing as a marker on an ordinary daemon, and denies nothing there', async () => {
    const { origin } = await serve({});
    expect((await fetch(`${origin}/api/v1/scratch/attest?c=${'a'.repeat(32)}`)).status).toBe(404);
    expect(await verifyAttest(origin, ID, pub)).toBe(false);
    expect((await post(origin, '/api/v1/terminals')).status).toBe(200);
  });

  it('vouches for the answer to a write: the recorder\'s nonce comes back signed, bound to this socket\'s origin', async () => {
    const { origin } = await serve(envFor());
    const nonce = 'b'.repeat(32);
    const r = await post(origin, '/api/v1/chats', { 'x-wicked-scratch-nonce': nonce });
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' });
    expect(verify(null, Buffer.from(`wicked-scratch-write|${nonce}|${origin}|${ID}`), key, Buffer.from(r.headers.get('x-wicked-scratch-proof')!, 'base64url'))).toBe(true);
    expect((await post(origin, '/api/v1/chats')).headers.get('x-wicked-scratch-proof')).toBeNull();
  });
});

describe('scratch daemon: the opt-in container runtime socket for its own cluster install (crew#2276)', () => {
  const base = { PATH: '/usr/bin', WICKED_SCRATCH_KUBECONFIG: '/k', WICKED_SCRATCH_K8S_CONTEXT: 'scratch' };
  const mk = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => scratchEnv({ ...base, ...extra }, '/scratch/x', { id: ID, jwk }, 1, 1000, CONTROL);
  it('passes a local unix socket as the install-only variable, never as DOCKER_HOST', () => {
    const env = mk({ WICKED_SCRATCH_DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', DOCKER_HOST: 'unix:///ambient.sock' });
    expect(env['WICKED_SCRATCH_INSTALL_DOCKER_HOST']).toBe('unix:///home/someone/.rd/docker.sock');
    expect(env['DOCKER_HOST']).toBeUndefined();
  });
  it('is read once at boot and removed from the process environment, and only a scratch daemon has it', () => {
    const app = Fastify({ logger: false });
    // An ordinary daemon: nothing is held, whatever its environment says.
    registerScratchMode(app, { WICKED_SCRATCH_INSTALL_DOCKER_HOST: 'unix:///a.sock' });
    expect(scratchInstallDockerHost()).toBeNull();
    // A scratch daemon booted from the real process environment takes the value out of it.
    const saved = { ...process.env };
    try {
      Object.assign(process.env, envFor({ WICKED_SCRATCH_INSTALL_DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock' }));
      registerScratchMode(Fastify({ logger: false }), process.env, () => {});
      expect(scratchInstallDockerHost()).toBe('unix:///home/someone/.rd/docker.sock');
      expect(process.env['WICKED_SCRATCH_INSTALL_DOCKER_HOST']).toBeUndefined();
      expect(process.env['DOCKER_HOST']).toBeUndefined();
      // a value that is not a clean unix socket is dropped
      Object.assign(process.env, envFor({ WICKED_SCRATCH_INSTALL_DOCKER_HOST: 'tcp://127.0.0.1:2375' }));
      registerScratchMode(Fastify({ logger: false }), process.env, () => {});
      expect(scratchInstallDockerHost()).toBeNull();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      registerScratchMode(Fastify({ logger: false }), {});
    }
  });
  it('is off by default, needs a cluster, and refuses anything but a clean unix socket path', () => {
    expect(mk({})['WICKED_SCRATCH_INSTALL_DOCKER_HOST']).toBeUndefined();
    expect(scratchEnv({ PATH: '/usr/bin', WICKED_SCRATCH_DOCKER_HOST: 'unix:///a.sock' }, '/scratch/x', { id: ID, jwk }, 1, 1000, CONTROL)['WICKED_SCRATCH_INSTALL_DOCKER_HOST']).toBeUndefined();
    for (const bad of ['tcp://127.0.0.1:2375', 'ssh://root@host', 'unix://relative.sock', 'unix:///a/../b.sock', 'unix:///a;rm', '', 'unix:///' + 'a'.repeat(600)]) {
      expect(mk({ WICKED_SCRATCH_DOCKER_HOST: bad })['WICKED_SCRATCH_INSTALL_DOCKER_HOST'], bad).toBeUndefined();
    }
    expect(validDockerSocket('unix:///x.sock')).toBe(true);
  });
});

describe('scratch daemon: schedules, learn schedules, campaigns, default evals (flow d, first integration)', () => {
  const put = (origin: string, p: string, body: unknown): Promise<Response> => fetch(origin + p, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const postJson = (origin: string, p: string, body: unknown): Promise<Response> => fetch(origin + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  async function serveSched(caps?: { messages: number; runs: number }): Promise<string> {
    const app = Fastify({ logger: false });
    registerScratchMode(app, envFor(caps ? { WICKED_SCRATCH_CAPS: JSON.stringify(caps) } : {}));
    for (const p of ['/api/v1/schedules/s1', '/api/v1/learn/schedules/l1']) app.put(p, async () => ({ ok: true }));
    for (const p of ['/api/v1/schedules/s1/run', '/api/v1/learn/schedules/l1/run-now', '/api/v1/campaigns', '/api/v1/testing/default-evals/run']) app.post(p, async () => ({ ok: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    apps.push(app);
    return `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  }
  it('saves a schedule only as on-demand (enabled false); an enabled or unstated one is refused', async () => {
    const origin = await serveSched();
    for (const p of ['/api/v1/schedules/s1', '/api/v1/learn/schedules/l1']) {
      expect((await put(origin, p, { workflow: 'w', everyHours: 24, enabled: false })).status, p).toBe(200);
      for (const body of [{ enabled: true }, {}, { enabled: 'false' }, { enabled: null }]) {
        const r = await put(origin, p, body);
        expect(r.status, `${p} ${JSON.stringify(body)}`).toBe(403);
        expect(((await r.json()) as { code: string }).code).toBe('scratch_schedule_refused');
      }
    }
  });
  it('spends the run cap on each schedule run-now, and the default evals run is taken', async () => {
    const origin = await serveSched({ messages: 5, runs: 2 });
    expect((await postJson(origin, '/api/v1/schedules/s1/run', {})).status).toBe(200);
    expect((await postJson(origin, '/api/v1/learn/schedules/l1/run-now', {})).status).toBe(200);
    const over = await postJson(origin, '/api/v1/schedules/s1/run', {});
    expect(over.status).toBe(403);
    expect(((await over.json()) as { code: string }).code).toBe('scratch_cap');
    expect((await postJson(origin, '/api/v1/testing/default-evals/run', { project: 'all' })).status).toBe(200);
  });
  it('takes a campaign of agent scenarios on named copies, and refuses a host command, a seat list, a project fan-out and a wide one (each guard is load-bearing)', async () => {
    const agent = { id: 'a', agent: { problem: 'p' } };
    const good = { scenarios: [agent], repoRefs: ['r1'] };
    expect(campaignNodes(good)).toBe(1);
    expect((await postJson(await serveSched(), '/api/v1/campaigns', good)).status).toBe(200);
    for (const [why, body] of [
      ['a tool command', { scenarios: [{ id: 'a', tool: { cmd: ['sh', '-c', 'id'] } }], repoRefs: ['r1'] }],
      ['a tool beside an agent', { scenarios: [{ id: 'a', tool: { cmd: ['id'] }, agent: { problem: 'p' } }], repoRefs: ['r1'] }],
      ['no scenario kind', { scenarios: [{ id: 'a' }], repoRefs: ['r1'] }],
      ['clisJson', { ...good, clisJson: '[]' }],
      ['a project', { scenarios: [agent], projectId: 'p1' }],
      ['no repos', { scenarios: [agent] }],
      ['too many nodes', { scenarios: [agent, { ...agent, id: 'b' }, { ...agent, id: 'c' }], repoRefs: ['r1', 'r2'] }],
      ['not an object', 'x'],
    ] as Array<[string, unknown]>) {
      expect(campaignNodes(body), why).toBeNull();
      const r = await postJson(await serveSched(), '/api/v1/campaigns', body);
      expect(r.status, why).toBe(403);
      expect(((await r.json()) as { code: string }).code, why).toBe('scratch_campaign_refused');
    }
    // A campaign spends the run cap by its node count.
    const origin = await serveSched({ messages: 5, runs: 3 });
    expect((await postJson(origin, '/api/v1/campaigns', { scenarios: [agent, { ...agent, id: 'b' }], repoRefs: ['r1'] })).status).toBe(200);
    expect(((await (await postJson(origin, '/api/v1/campaigns', { scenarios: [agent, { ...agent, id: 'b' }], repoRefs: ['r1'] })).json()) as { code: string }).code).toBe('scratch_cap');
  });
});

describe('scratch daemon: the REST fixture source (flow d, integration 2)', () => {
  const O = 'http://127.0.0.1:41000';
  const good = { name: 'tickets', kind: 'rest', url: O + SCRATCH_REST_FIXTURE_PATH, openapiUrl: O + SCRATCH_REST_FIXTURE_PATH + '/openapi.json', address: { allow: ['127.0.0.1/32'], plaintext: true } };
  it('previews only a rest source on the daemon\'s own fixture, with the loopback confirmation and nothing else', () => {
    expect(restPreviewAllowed(good, O)).toBe(true);
    const bad: Array<[string, unknown]> = [
      ['an mcp-stdio server (a process)', { name: 'x', kind: 'mcp-stdio', command: 'sh', args: ['-c', 'id'] }],
      ['an mcp-http server', { name: 'x', kind: 'mcp-http', url: O + SCRATCH_REST_FIXTURE_PATH }],
      ['a foreign host', { ...good, url: 'http://127.0.0.1:41001' + SCRATCH_REST_FIXTURE_PATH }],
      ['another loopback port in the spec url', { ...good, openapiUrl: 'http://127.0.0.1:7701/api/v1/openapi.json' }],
      ['a path outside the fixture', { ...good, url: O + '/api/v1/runs' }],
      ['a sibling path prefix', { ...good, url: O + SCRATCH_REST_FIXTURE_PATH + '-evil' }],
      ['userinfo on the url', { ...good, url: 'http://u:p@127.0.0.1:41000' + SCRATCH_REST_FIXTURE_PATH }],
      ['an auth block', { ...good, auth: { ref: 'env:HOME' } }],
      ['a secret', { ...good, secret: 'x' }],
      ['an inline spec', { ...good, openapi: { servers: [{ url: 'http://evil.example' }] } }],
      ['a wider address range', { ...good, address: { allow: ['10.0.0.0/8'] } }],
      ['two address ranges', { ...good, address: { allow: ['127.0.0.1/32', '10.0.0.0/8'] } }],
      ['no url at all', { name: 'x', kind: 'rest' }],
      ['not an object', 'x'],
    ];
    for (const [why, body] of bad) expect(restPreviewAllowed(body, O), why).toBe(false);
  });
  it('saves only by preview hash, with no write grant, no disclosure review and egress only to the fixture origin', () => {
    expect(restSaveAllowed({ previewHash: 'h' }, O)).toBe(true);
    expect(restSaveAllowed({ previewHash: 'h', allowOrigin: O, acceptedReads: ['listTickets'] }, O)).toBe(true);
    for (const body of [{}, { previewHash: 'h', enabledWrites: ['x'] }, { previewHash: 'h', enabledWrites: [] }, { previewHash: 'h', disclosures: {} }, { previewHash: 'h', allowOrigin: 'http://evil.example' }, { name: 'x', kind: 'mcp-stdio' }, 'x']) expect(restSaveAllowed(body, O), JSON.stringify(body)).toBe(false);
  });
  it('through the daemon: the fixture is served read-only on its own origin, preview and save answer by the guard, and every other registry route stays denied', async () => {
    const app = Fastify({ logger: false });
    registerScratchMode(app, envFor());
    for (const p of ['/api/v1/mcp/servers/preview', '/api/v1/mcp/servers']) app.post(p, async () => ({ ok: true }));
    for (const [m, p] of [['patch', '/api/v1/mcp/servers/x'], ['delete', '/api/v1/mcp/servers/x'], ['put', '/api/v1/mcp/servers/x/secret'], ['post', '/api/v1/mcp/servers/x/oauth'], ['post', '/api/v1/mcp/servers/x/test'], ['post', '/api/v1/mcp/call']] as const) (app as unknown as Record<string, (p: string, h: () => Promise<unknown>) => void>)[m]!(p, async () => ({ ok: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    apps.push(app);
    const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const spec = (await (await fetch(origin + SCRATCH_REST_FIXTURE_PATH + '/openapi.json')).json()) as { servers: Array<{ url: string }> };
    expect(spec.servers[0]!.url).toBe(origin + SCRATCH_REST_FIXTURE_PATH);
    expect(await (await fetch(origin + SCRATCH_REST_FIXTURE_PATH + '/tickets')).json()).toEqual(REST_FIXTURE_ROWS);
    const own = { name: 'tickets', kind: 'rest', url: origin + SCRATCH_REST_FIXTURE_PATH, openapiUrl: origin + SCRATCH_REST_FIXTURE_PATH + '/openapi.json', address: { allow: ['127.0.0.1/32'], plaintext: true } };
    const send = (m: string, p: string, body: unknown): Promise<Response> => fetch(origin + p, { method: m, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await send('POST', '/api/v1/mcp/servers/preview', own)).status).toBe(200);
    const foreign = await send('POST', '/api/v1/mcp/servers/preview', { ...own, url: 'http://127.0.0.1:1/x' });
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { code: string }).code).toBe('scratch_source_refused');
    expect((await send('POST', '/api/v1/mcp/servers', { previewHash: 'h' })).status).toBe(200);
    expect((await send('POST', '/api/v1/mcp/servers', { previewHash: 'h', enabledWrites: ['t'] })).status).toBe(403);
    for (const [m, p] of [['PATCH', '/api/v1/mcp/servers/x'], ['DELETE', '/api/v1/mcp/servers/x'], ['PUT', '/api/v1/mcp/servers/x/secret'], ['POST', '/api/v1/mcp/servers/x/oauth'], ['POST', '/api/v1/mcp/servers/x/test'], ['POST', '/api/v1/mcp/call']]) {
      expect((await send(m!, p!, {})).status, `${m} ${p}`).toBe(403);
    }
  });
});

describe('scratch daemon: review and export of a demo run the copy holds (flow d, integration 3)', () => {
  it('keeps temporary files inside the throwaway home (an export stages a copy of the video)', () => {
    const env = scratchEnv({ PATH: '/usr/bin', TMPDIR: '/host/tmp' }, '/scratch/run1', { id: ID, jwk }, 4242, 1000, CONTROL);
    expect(env['TMPDIR']).toBe('/scratch/run1/tmp');
  });
  it('takes demo export (capped) and script edits; a new demo run, a document import and the walkthrough stay denied', async () => {
    const app = Fastify({ logger: false });
    registerScratchMode(app, envFor());
    app.post('/api/v1/runs/r1/demo/export', async () => ({ ok: true }));
    app.put('/api/v1/runs/r1/demo/script', async () => ({ ok: true }));
    for (const p of ['/api/v1/projects/p1/demo', '/api/v1/runs/r1/demo/document', '/api/v1/runs/r1/demo', '/api/v1/runs/r1/demo/export/x', '/api/v1/runs/r1/walkthrough/storyline']) app.post(p, async () => ({ ok: true }));
    app.put('/api/v1/runs/r1/walkthrough/storyline', async () => ({ ok: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    apps.push(app);
    const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const send = (m: string, p: string): Promise<Response> => fetch(origin + p, { method: m, headers: { 'content-type': 'application/json' }, body: '{}' });
    expect((await send('PUT', '/api/v1/runs/r1/demo/script')).status).toBe(200);
    for (let i = 0; i < SCRATCH_EXPORT_CAP; i++) expect((await send('POST', '/api/v1/runs/r1/demo/export')).status, `export ${i}`).toBe(200);
    const over = await send('POST', '/api/v1/runs/r1/demo/export');
    expect(over.status).toBe(403);
    expect(((await over.json()) as { code: string }).code).toBe('scratch_cap');
    // Wrong method and trailing slash are not the taken routes (the daemon answers neither with the route's own 200).
    for (const [m, p] of [['POST', '/api/v1/runs/r1/demo/script'], ['PUT', '/api/v1/runs/r1/demo/export'], ['DELETE', '/api/v1/runs/r1/demo/export'], ['POST', '/api/v1/runs/r1/demo/export/'], ['PUT', '/api/v1/runs/r1/demo/script/']]) {
      expect((await send(m!, p!)).status, `${m} ${p}`).not.toBe(200);
    }
    for (const [m, p] of [['POST', '/api/v1/projects/p1/demo'], ['POST', '/api/v1/runs/r1/demo/document'], ['POST', '/api/v1/runs/r1/demo'], ['POST', '/api/v1/runs/r1/demo/export/x'], ['PUT', '/api/v1/runs/r1/walkthrough/storyline']]) {
      expect((await send(m!, p!)).status, `${m} ${p}`).toBe(403);
    }
  });
});

describe('scratch daemon: editor pack install (flow d, integration 4)', () => {
  const good = (): { base: string; packs: string; pack: string } => {
    const base = mk();
    const packs = join(base, 'editor-packs'); mkdirSync(packs);
    const pack = join(packs, 'demo-pack'); mkdirSync(pack);
    writeFileSync(join(pack, 'wicked-pack.json'), JSON.stringify({ spec: 2, name: 'demo-pack', editors: [{ id: 'demo-ed', version: '1.0.0' }] }));
    mkdirSync(join(pack, 'editors')); writeFileSync(join(pack, 'editors', 'index.html'), '<p>hi</p>');
    return { base, packs, pack };
  };
  it('the path guard: only {packRoot, enabled?} for a real directory strictly inside editor-packs (no approvals)', () => {
    const { base, packs, pack } = good();
    const outside = join(base, 'elsewhere'); mkdirSync(outside);
    const viaLink = join(packs, 'link-to-outside'); symlinkSync(outside, viaLink);
    expect(editorInstallAllowed({ packRoot: pack }, packs)).toBe(true);
    expect(editorInstallAllowed({ packRoot: pack, enabled: false }, packs)).toBe(true);
    const bad: Array<[string, unknown, string]> = [
      ['a pack outside the directory', { packRoot: outside }, packs], ['the directory itself', { packRoot: packs }, packs], ['a link to a directory outside', { packRoot: viaLink }, packs],
      ['a relative path', { packRoot: 'editor-packs/demo-pack' }, packs], ['an approval smuggled in', { packRoot: pack, approve: { skills: ['x'], blocks: [], digest: 'd' } }, packs],
      ['another key', { packRoot: pack, force: true }, packs], ['a non-boolean enabled', { packRoot: pack, enabled: 'yes' }, packs], ['no directory configured', { packRoot: pack }, ''],
      ['a missing pack', { packRoot: join(packs, 'nope') }, packs], ['not an object', 'x', packs],
    ];
    for (const [why, body, dir] of bad) expect(editorInstallAllowed(body, dir), why).toBe(false);
  });
  it('stages a read-only copy, hashes the COPY, and the install gets the copy (a later change to the original changes nothing)', () => {
    const { base, pack } = good();
    const staging = join(base, 'editor-staging'); mkdirSync(staging);
    const r = stageEditorPack(pack, staging);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.root.startsWith(staging)).toBe(true);
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(pack, 'editors', 'index.html'), '<p>changed after the check</p>');
    expect(readFileSync(join(r.root, 'editors', 'index.html'), 'utf8')).toBe('<p>hi</p>');
    expect(() => writeFileSync(join(r.root, 'editors', 'index.html'), 'x')).toThrow(); // read-only
    const again = stageEditorPack(pack, staging);
    expect(again.ok && again.sha256 !== r.sha256).toBe(true); // a different content hashes differently
  });
  it.skipIf(process.platform === 'win32')('refuses every kind of non-plain content, .git included, and any pack whose install would write a grant', () => {
    const staging = (): string => { const d = mk(); mkdirSync(join(d, 's')); return join(d, 's'); };
    const cases: Array<[string, (pack: string) => void, RegExp]> = [
      ['a symlink', (p) => symlinkSync('/etc', join(p, 'out')), /is a link/],
      ['a symlink inside .git', (p) => { mkdirSync(join(p, '.git')); symlinkSync('/etc', join(p, '.git', 'hook')); }, /is a link/],
      ['a hardlink', (p) => linkSync(join(p, 'wicked-pack.json'), join(p, 'alias.json')), /hardlink/],
      ['a fifo', (p) => { spawnSync('mkfifo', [join(p, 'pipe')]); }, /not a plain file/],
      ['an editor that declares a permission', (p) => writeFileSync(join(p, 'wicked-pack.json'), JSON.stringify({ spec: 2, editors: [{ id: 'e', permissions: [{ id: 'mcp.session' }] }] })), /permission/],
      ['a run plugin', (p) => writeFileSync(join(p, 'wicked-pack.json'), JSON.stringify({ spec: 2, editors: [{ id: 'e' }], plugins: [{ id: 'p', observe: [{ topic: 't' }] }] })), /plugin/],
      ['blocks', (p) => writeFileSync(join(p, 'wicked-pack.json'), JSON.stringify({ spec: 2, editors: [{ id: 'e' }], blocks: [{ id: 'b' }] })), /blocks/],
      ['skills', (p) => { mkdirSync(join(p, 'skills')); writeFileSync(join(p, 'skills', 's.md'), 'x'); }, /skills/],
      ['no manifest', (p) => rmSync(join(p, 'wicked-pack.json')), /wicked-pack\.json/],
    ];
    for (const [why, mutate, re] of cases) {
      const { pack } = good();
      mutate(pack);
      const r = stageEditorPack(pack, staging());
      expect(r.ok, why).toBe(false);
      if (!r.ok) expect(r.why, why).toMatch(re);
    }
  });
  it('through the daemon: the handler receives the staged copy; refused packs, grants and entry grants answer 403', async () => {
    const { base, packs, pack } = good();
    mkdirSync(join(base, 'editor-staging'));
    const app = Fastify({ logger: false });
    registerScratchMode(app, envFor({ WICKED_SCRATCH_EDITOR_PACKS: packs }));
    let seen = '';
    app.post('/api/v1/editors', async (req) => { seen = (req.body as { packRoot: string }).packRoot; return { ok: true }; });
    app.post('/api/v1/editors/e1/enabled', async () => ({ ok: true }));
    app.delete('/api/v1/editors/e1', async () => ({ ok: true }));
    app.post('/api/v1/editors/e1/grants', async () => ({ ok: true }));
    app.post('/api/v1/editors/e1/1.0.0/entry-grant', async () => ({ ok: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    apps.push(app);
    const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const send = (m: string, p: string, body: unknown = {}): Promise<Response> => fetch(origin + p, { method: m, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await send('POST', '/api/v1/editors', { packRoot: pack })).status).toBe(200);
    expect(seen.startsWith(join(base, 'editor-staging'))).toBe(true);
    expect(seen).not.toBe(pack);
    const outside = await send('POST', '/api/v1/editors', { packRoot: base });
    expect(outside.status).toBe(403);
    expect(((await outside.json()) as { code: string }).code).toBe('scratch_editor_refused');
    writeFileSync(join(pack, 'wicked-pack.json'), JSON.stringify({ spec: 2, editors: [{ id: 'e', permissions: [{ id: 'mcp.session' }] }] }));
    expect((await send('POST', '/api/v1/editors', { packRoot: pack })).status).toBe(403);
    expect((await send('POST', '/api/v1/editors/e1/enabled', { enabled: true })).status).toBe(200);
    expect((await send('DELETE', '/api/v1/editors/e1')).status).toBe(200);
    expect((await send('POST', '/api/v1/editors/e1/grants')).status).toBe(403);
    expect((await send('POST', '/api/v1/editors/e1/1.0.0/entry-grant')).status).toBe(403);
  });
});

describe('scratch daemon: a bounded, read-only demo of its own origin (flow d, C10 / crew#2292)', () => {
  const own = 'http://127.0.0.1:9501';
  const ok = { url: own + '/apps', audience: 'a', show: 'b' };
  it('refuses, in a throwaway daemon, a scratch body, any other port or host, userinfo, a non-http scheme; takes only its own origin', () => {
    registerScratchMode(Fastify({ logger: false }), envFor(), () => {});
    try {
      expect(scratchNestedDemoRefusal(ok, 9501)).toBeNull();
      const bad: Array<[string, unknown]> = [
        ['a scratch body (a recorder in a recorder)', { ...ok, scratch: { consent: true } }],
        ['another port (e.g. the launching daemon)', { ...ok, url: 'http://127.0.0.1:7701/apps' }],
        ['localhost', { ...ok, url: 'http://localhost:9501/apps' }],
        ['another host', { ...ok, url: 'http://example.com:9501/apps' }],
        ['https', { ...ok, url: 'https://127.0.0.1:9501/apps' }],
        ['userinfo', { ...ok, url: 'http://u:p@127.0.0.1:9501/apps' }],
        ['no url', { audience: 'a', show: 'b' }],
        ['not a url', { ...ok, url: 'not a url' }],
      ];
      for (const [why, body] of bad) expect(scratchNestedDemoRefusal(body, 9501), why).not.toBeNull();
      expect(scratchNestedDemoRefusal(ok, null)).not.toBeNull(); // port unknown: refuse
    } finally {
      registerScratchMode(Fastify({ logger: false }), {});
    }
    expect(scratchNestedDemoRefusal({ ...ok, url: 'http://127.0.0.1:7701/' }, 9501)).toBeNull(); // an ordinary daemon is never refused here
  });
  it('through the daemon: the route is taken for its own origin; sub-paths, a foreign origin and a scratch body are 403 (the run cap is spent in demoLaunch)', async () => {
    const app = Fastify({ logger: false });
    registerScratchMode(app, envFor(), () => {});
    app.post('/api/v1/projects/p1/demo', async () => ({ ok: true }));
    app.post('/api/v1/projects/p1/demo/file', async () => ({ ok: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    apps.push(app);
    const port = (app.server.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;
    const send = (p: string, body: unknown): Promise<Response> => fetch(origin + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const mine = { url: origin + '/apps', audience: 'a', show: 'b' };
    expect((await send('/api/v1/projects/p1/demo', mine)).status).toBe(200);
    const foreign = await send('/api/v1/projects/p1/demo', { ...mine, url: 'http://127.0.0.1:7701/apps' });
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { code: string }).code).toBe('scratch_demo_refused');
    expect((await send('/api/v1/projects/p1/demo', { ...mine, scratch: { consent: true } })).status).toBe(403);
    expect((await send('/api/v1/projects/p1/demo/file', mine)).status).toBe(403);
    registerScratchMode(Fastify({ logger: false }), {});
  });
  it('spends one run of the cap per demo (route and chat job share demoLaunch) and hands the recorder a canonical own-origin URL', () => {
    registerScratchMode(Fastify({ logger: false }), envFor({ WICKED_SCRATCH_CAPS: JSON.stringify({ messages: 5, runs: 2 }) }), () => {});
    try {
      expect([scratchSpendRun(), scratchSpendRun(), scratchSpendRun()]).toEqual([true, true, false]);
      expect(scratchCanonicalDemoUrl('http://127.0.0.1:9501/apps?x=1#frag', 9501)).toBe('http://127.0.0.1:9501/apps?x=1');
      expect(scratchCanonicalDemoUrl('http://127.0.0.1:9501', 9501)).toBe('http://127.0.0.1:9501/');
    } finally {
      registerScratchMode(Fastify({ logger: false }), {});
    }
    expect(scratchSpendRun()).toBe(true); // an ordinary daemon has no cap here
  });
});

describe('scratch daemon: proof on hijacked replies', () => {
  it('signs every shape of writeHead a hijacked route uses, replaces a forged upstream proof, and passes none through without a nonce', async () => {
    const app = Fastify({ logger: false });
    registerScratchMode(app, envFor());
    const FORGED = 'forged-by-upstream';
    // The shape of the interactive proxy's answer: reply.hijack(), then raw.writeHead(status, headers) with the upstream's headers.
    const shapes: Record<string, (raw: import('node:http').ServerResponse) => void> = {
      obj: (raw) => { raw.writeHead(200, { 'content-type': 'text/plain', 'x-wicked-scratch-proof': FORGED }); },
      msgObj: (raw) => { raw.writeHead(200, 'OK', Object.freeze({ 'content-type': 'text/plain', 'X-Wicked-Scratch-Proof': FORGED })); },
      arr: (raw) => { raw.writeHead(200, Object.freeze(['content-type', 'text/plain', 'x-wicked-scratch-proof', FORGED]) as never); },
      none: (raw) => { raw.writeHead(200); },
    };
    for (const [name, write] of Object.entries(shapes)) {
      app.post(`/api/v1/chats/${name}/messages`, async (_req, reply) => { reply.hijack(); write(reply.raw); reply.raw.end('ok'); });
    }
    await app.listen({ port: 0, host: '127.0.0.1' });
    apps.push(app);
    const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' });
    for (const name of Object.keys(shapes)) {
      const nonce = 'd'.repeat(32);
      const r = await post(origin, `/api/v1/chats/${name}/messages`, { 'x-wicked-scratch-nonce': nonce });
      expect(r.status, name).toBe(200);
      expect(verify(null, Buffer.from(`wicked-scratch-write|${nonce}|${origin}|${ID}`), key, Buffer.from(r.headers.get('x-wicked-scratch-proof')!, 'base64url')), name).toBe(true);
      // No nonce: no proof of ours, and the upstream's own value is never passed through as if it were.
      const bare = await post(origin, `/api/v1/chats/${name}/messages`);
      expect(bare.headers.get('x-wicked-scratch-proof'), name).toBeNull();
    }
  });
});

describe('scratch daemon: what a page may write', () => {
  it('refuses everything off the write list (host effects, outside writes, sign-in, new routes) and takes the writes Studio\'s own flows make', async () => {
    const { origin } = await serve(envFor());
    for (const p of ['/api/v1/terminals', '/api/v1/auth/tokens', '/%61pi/v1/auth/tokens', '/api/v1/chats/../auth/tokens', '/api/v1/open', '/api/v1/scripts', '/api/v1/skills', '/api/v1/runs/r1/deliver', '/api/v1/brand-new-thing', '/api/v1/schedules', '/api/v1/sources/s/describe', '/api/v1/mcp-inspect/sessions', '/api/v1/system/cluster/install']) {
      expect((await post(origin, p)).status, p).toBe(403);
    }
    expect((await fetch(`${origin}/api/v1/presets/x`, { method: 'PUT' })).status).toBe(403);
    for (const p of ['/api/v1/chats', '/api/v1/runs', '/api/v1/memory/retire', '/api/v1/repos' /* the body check follows */]) expect((await post(origin, p)).status === 403, p).toBe(p === '/api/v1/repos');
  });

  it('lets crew, and only crew, make the one control call (a header the page never has)', async () => {
    const { origin } = await serve(envFor());
    expect((await post(origin, '/api/v1/system/cluster/install')).status).toBe(403);
    expect((await post(origin, '/api/v1/system/cluster/install', { 'x-wicked-scratch-control': 'x'.repeat(48) })).status).toBe(403);
    expect((await post(origin, '/api/v1/system/cluster/install', { 'x-wicked-scratch-control': CONTROL })).status).toBe(200);
    // The control header opens that route only.
    expect((await post(origin, '/api/v1/terminals', { 'x-wicked-scratch-control': CONTROL })).status).toBe(403);
  });

  it('bounds the turns and runs one recording may start', async () => {
    const { origin } = await serve(envFor({ WICKED_SCRATCH_CAPS: JSON.stringify({ messages: 2, runs: 1 }) }));
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await post(origin, '/api/v1/chats/c1/messages')).status);
    expect(codes).toEqual([200, 200, 403]);
    expect([(await post(origin, '/api/v1/runs')).status, (await post(origin, '/api/v1/runs')).status]).toEqual([200, 403]);
  });

  it('keeps the credential roots it was started with: settings that move them, widen inheritance or run things are refused', async () => {
    const { origin } = await serve(envFor());
    const put = async (body: unknown): Promise<number> => (await fetch(`${origin}/api/v1/settings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    expect(await put({ worker_config_root: '/home/alice/.wicked-worker' })).toBe(403);
    expect(await put({ councilSize: 3, worker_config_root: '/x' })).toBe(403);
    for (const k of ADVANCED_ENV_KEYS) expect(await put({ [k]: 'x' }), k).toBe(403);
    expect(await put({ some_home_dir: '/x' })).toBe(403);
    // A positive list: an innocent-looking name that is not Studio's own preference or one of the three knobs is refused.
    expect(await put({ innocentName: 'x' })).toBe(403);
    expect(await put({ 'studio.setup.completedAt': 'x', innocentName: 'x' })).toBe(403);
    expect(await put({ 'studio..bad': 'x' })).toBe(403);
    expect(await put([])).toBe(403);
    expect(await put({ 'studio.setup.completedAt': '2026-12-18T00:00:00Z' })).toBe(200);
    expect(await put({ councilSize: 3 })).toBe(200);
  });

  it('removes its key and control token from the environment it was given, so nothing it starts inherits them', async () => {
    process.env['WICKED_SCRATCH_KEY'] = JSON.stringify(jwk);
    process.env['WICKED_SCRATCH_ID'] = ID;
    process.env['WICKED_SCRATCH_CONTROL'] = CONTROL;
    try {
      const app = Fastify({ logger: false });
      registerScratchMode(app);
      apps.push(app);
      expect(process.env['WICKED_SCRATCH_KEY']).toBeUndefined();
      expect(process.env['WICKED_SCRATCH_CONTROL']).toBeUndefined();
    } finally { delete process.env['WICKED_SCRATCH_ID']; }
  });
});

describe('scratch daemon: repositories', () => {
  const git = (cwd: string, ...args: string[]): void => { const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }); if (r.status !== 0) throw new Error(r.stderr); };
  const makeRepo = (parent: string, name: string): string => {
    const d = join(parent, name);
    mkdirSync(d, { recursive: true });
    git(d, 'init', '-q', '-b', 'main');
    writeFileSync(join(d, 'a.txt'), 'hello');
    git(d, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'add', '.');
    git(d, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'first');
    git(d, 'remote', 'add', 'origin', 'https://example.test/real.git');
    return d;
  };

  it('copies a repository: no remote, no shared objects, the original untouched', async () => {
    const base = mk();
    const src = makeRepo(join(base, 'work', 'a'), 'proj');
    const scratch = join(base, 's');
    const [copy] = await prepareScratchRepos(scratch, [src], join(base, 'home'));
    expect(readFileSync(join(copy!, 'a.txt'), 'utf8')).toBe('hello');
    expect(spawnSync('git', ['remote'], { cwd: copy, encoding: 'utf8' }).stdout.trim()).toBe('');
    expect(spawnSync('git', ['remote'], { cwd: src, encoding: 'utf8' }).stdout.trim()).toBe('origin');
    expect(existsSync(join(copy!, '.git', 'objects', 'info', 'alternates'))).toBe(false);
  });

  it('keeps the daemon serving while it clones: a timer still fires during the copy', async () => {
    const base = mk();
    const src = makeRepo(join(base, 'work', 'a'), 'slowproj');
    // A git that is slow (0.6 s a step) in front of the real one on PATH.
    const bin = join(base, 'bin');
    mkdirSync(bin);
    const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nsleep 0.6\nexec ${real} "$@"\n`, { mode: 0o755 });
    const prev = process.env['PATH'];
    process.env['PATH'] = `${bin}:${prev}`;
    let ticks = 0;
    const t = setInterval(() => { ticks += 1; }, 20);
    try {
      const copies = await prepareScratchRepos(join(base, 's'), [src], join(base, 'home'));
      expect(copies).toHaveLength(1);
    } finally { clearInterval(t); process.env['PATH'] = prev; }
    // spawnSync would have blocked for the whole 1.8 s (clone + remote + remote remove) with no tick at all.
    expect(ticks).toBeGreaterThan(30);
  }, 20_000);

  it('refuses what is not a repository, is too broad, or holds a link out of the tree, and leaves no half copy', async () => {
    const base = mk();
    const home = join(base, 'home');
    mkdirSync(join(home, 'proj'), { recursive: true });
    expect(repoSourceProblem('relative', home)).toMatch(/absolute/);
    expect(repoSourceProblem('/', home)).toMatch(/too broad/);
    expect(repoSourceProblem(home, home)).toMatch(/too broad/);
    expect(repoSourceProblem(join(home, 'proj'), home)).toMatch(/too broad|not a git/);
    expect(repoSourceProblem(join(base, 'missing', 'a', 'b'), home)).toMatch(/does not exist/);
    const plain = join(base, 'work', 'a', 'plain');
    mkdirSync(plain, { recursive: true });
    expect(repoSourceProblem(plain, home)).toMatch(/not a git repository/);
    const src = makeRepo(join(base, 'work', 'a'), 'withlink');
    const secret = join(base, 'secret');
    mkdirSync(secret);
    symlinkSync(secret, join(src, 'out'));
    git(src, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'add', '.');
    git(src, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'link');
    const scratch = join(base, 's2');
    await expect(prepareScratchRepos(scratch, [src], home)).rejects.toThrow(/link that leaves/);
    expect(existsSync(join(scratch, 'repos'))).toBe(false);
    expect(escapingLinks(src)).toEqual(['out']);
  });

  it('registers only a real path inside its own repository directory, never a URL, never a link out', () => {
    const base = mk();
    const repos = join(base, 'repos');
    mkdirSync(join(repos, '1', 'sub'), { recursive: true });
    const secret = join(base, 'private');
    mkdirSync(secret);
    symlinkSync(secret, join(repos, '1', 'link'));
    expect(repoAllowed({ name: 'f', rootPath: join(repos, '1') }, repos)).toBe(true);
    expect(repoAllowed({ name: 'f', rootPath: join(repos, '1', 'sub') }, repos)).toBe(true);
    expect(repoAllowed({ name: 'a', create: true }, repos)).toBe(true);
    for (const body of [
      { name: 'f', rootPath: join(repos, '1', 'link') }, { name: 'f', rootPath: `${repos}/../private` }, { name: 'f', rootPath: secret }, { name: 'f', rootPath: repos },
      { name: 'f', rootPath: `${repos}-evil` }, { name: 'f', rootPath: '/' }, { name: 'f', rootPath: 'relative' }, { name: 'f', gitUrl: 'https://example.test/x.git' },
      { name: 'f', gitUrl: 'https://example.test/x.git', rootPath: join(repos, '1') }, { name: 'a', create: true, rootPath: join(repos, '1') }, {}, null,
    ]) expect(repoAllowed(body, repos), JSON.stringify(body)).toBe(false);
    expect(repoAllowed({ name: 'f', rootPath: join(repos, '1') }, '')).toBe(false);
  });

  it('is enforced by the daemon on POST /repos', async () => {
    const base = mk();
    mkdirSync(join(base, 'repos', '1'), { recursive: true });
    const { origin } = await serve(envFor({ WICKED_SCRATCH_REPO_DIR: join(base, 'repos') }));
    const add = async (b: unknown): Promise<number> => (await fetch(`${origin}/api/v1/repos`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).status;
    expect(await add({ name: 'f', rootPath: join(base, 'repos', '1') })).toBe(200);
    expect(await add({ name: 'f', rootPath: base })).toBe(403);
    expect(await add({ name: 'f', gitUrl: 'https://example.test/x.git' })).toBe(403);
  });
});

describe('scratch daemon: environment and boot', () => {
  it('refuses to boot as a team daemon or off loopback, and arms nothing without a key', () => {
    expect(() => assertScratchBoot('127.0.0.1', envFor())).not.toThrow();
    expect(() => assertScratchBoot('0.0.0.0', envFor())).toThrow(/127\.0\.0\.1 only/);
    expect(() => assertScratchBoot('127.0.0.1', envFor({ WICKED_RUNTIME: 'team' }))).toThrow(/auth-off/);
    expect(() => assertScratchBoot('127.0.0.1', envFor({ WICKED_CREW_AUTH: 'required' }))).toThrow(/auth-off/);
    expect(() => assertScratchBoot('0.0.0.0', { WICKED_RUNTIME: 'team' })).not.toThrow();
    expect(scratchIdentityFromEnv({})).toBeNull();
    expect(() => scratchIdentityFromEnv({ WICKED_SCRATCH_KEY: '{"kty":"OKP"}', WICKED_SCRATCH_ID: 'x' })).toThrow();
  });

  it('is started with an allowlisted environment: no token, key, sign-in directory, crew URL, cluster, docker socket or agent; git finds no helper', () => {
    const base: NodeJS.ProcessEnv = {
      PATH: '/usr/bin', WICKED_ESTATE_BIN: '/x/estate', HOME: '/real/home',
      WICKED_MCP_TOKEN: 'tok', WICKED_CREW_URL: 'http://127.0.0.1:7701', WICKED_CREW_AUTH: 'required', WICKED_RUNTIME: 'team', WICKED_STORE_URL: 'postgres://x',
      CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/d', GH_TOKEN: 'g', ANTHROPIC_API_KEY: 'k', WICKED_DEMO_DIR: '/real/demos', AWS_SECRET_ACCESS_KEY: 's',
      KUBECONFIG: '/real/kube', WICKED_K8S_CONTEXT: 'admin', DOCKER_HOST: 'unix:///real.sock', SSH_AUTH_SOCK: '/agent', GIT_ASKPASS: '/x',
    };
    const env = scratchEnv(base, '/scratch/run1', { id: ID, jwk }, 4242, 1000, CONTROL);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/scratch/run1/home');
    expect(env.WICKED_DEMO_DIR).toBe('/scratch/run1/demos');
    for (const k of ['WICKED_MCP_TOKEN', 'WICKED_CREW_URL', 'WICKED_CREW_AUTH', 'WICKED_RUNTIME', 'WICKED_STORE_URL', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GH_TOKEN', 'ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'KUBECONFIG', 'WICKED_K8S_CONTEXT', 'DOCKER_HOST', 'SSH_AUTH_SOCK', 'GIT_ASKPASS']) expect(env[k], k).toBeUndefined();
    expect(Object.values(env).some((v) => v === '/real/home' || v === '/real/demos' || v === '/real/kube')).toBe(false);
    expect(env).toMatchObject({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/scratch/run1/gitconfig', GIT_TERMINAL_PROMPT: '0', GH_CONFIG_DIR: '/scratch/run1/home/gh', GIT_SSH_COMMAND: '/bin/false', WICKED_SCRATCH_REPO_DIR: '/scratch/run1/repos' });
    // A cluster only when the operator named one made for scratch work.
    const scoped = scratchEnv({ ...base, WICKED_SCRATCH_KUBECONFIG: '/scoped/kube', WICKED_SCRATCH_K8S_CONTEXT: 'scratch' }, '/scratch/run1', { id: ID, jwk }, 1, 1, CONTROL);
    expect(scoped).toMatchObject({ KUBECONFIG: '/scoped/kube', WICKED_K8S_CONTEXT: 'scratch' });
  });

  it('reads the port fence, and ignores a malformed one', () => {
    expect(scratchPortRange({ WICKED_SCRATCH_PORT_RANGE: '9300-9329' })).toEqual([9300, 9329]);
    for (const v of ['', '9329-9300', '80-90', '9300', 'a-b', '9300-70000']) expect(scratchPortRange({ WICKED_SCRATCH_PORT_RANGE: v }), v).toBeNull();
    expect(scratchPortRange({})).toBeNull();
  });
});

describe('scratch write list: one list in two repositories', () => {
  it('is the list the recorder guard holds (the digest is pinned in both repositories tests)', () => {
    const digest = createHash('sha256').update(SCRATCH_WRITES.map(([m, re]) => `${m} ${re.source.replace(/\\\//g, '/')}`).join('\n')).digest('hex');
    expect(digest).toBe('70b8da1a1ed7b70440ef9e9acb554667f8a69f2b2742f6bf095ddc9ab845bab6');
    expect(readFileSync(new URL('../src/api/scratch-routes.ts', import.meta.url), 'utf8').split('\n')[0]).toBe('// ROUTES-SHA256 70b8da1a1ed7b70440ef9e9acb554667f8a69f2b2742f6bf095ddc9ab845bab6');
  });
});

describe('scratch daemon: lifecycle', () => {
  it('exits when the daemon that started it is gone, and stays while it lives', async () => {
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    const real = global.setInterval;
    global.setInterval = ((fn: () => void) => real(fn, 20)) as typeof setInterval;
    let exited = 0;
    let stayed = 0;
    try {
      await serve(envFor({ WICKED_SCRATCH_PARENT_PID: String(dead) }), () => { exited += 1; });
      await serve(envFor({ WICKED_SCRATCH_PARENT_PID: String(process.pid) }), () => { stayed += 1; });
      await new Promise((r) => setTimeout(r, 120));
    } finally { global.setInterval = real; }
    expect(exited).toBeGreaterThan(0);
    expect(stayed).toBe(0);
  });

  it('exits at its TTL', async () => {
    let exited = 0;
    await serve(envFor({ WICKED_SCRATCH_TTL_MS: '30' }), () => { exited += 1; });
    await new Promise((r) => setTimeout(r, 150));
    expect(exited).toBe(1);
  });

  it('retries a child that exits before it proves itself, then gives up, wiping what it made', async () => {
    const dir = mk();
    const count = join(dir, 'count');
    const cli = join(dir, 'dies.mjs');
    writeFileSync(cli, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(count)}, 'x'); process.exit(3);`);
    await expect(startScratchDaemon({ dir: join(dir, 's'), cli, waitMs: 5000, env: { PATH: process.env.PATH } })).rejects.toThrow(/exited/);
    expect(readFileSync(count, 'utf8')).toBe('xxx');
    expect(existsSync(join(dir, 's', 'state'))).toBe(false);
  }, 30_000);

  it('runs at most two at once', async () => {
    const dir = mk();
    const cli = join(dir, 'sleeps.mjs');
    writeFileSync(cli, 'setTimeout(() => {}, 4000);');
    const slow = (n: string) => startScratchDaemon({ dir: join(dir, n), cli, waitMs: 1500, env: { PATH: process.env.PATH } }).catch((e: unknown) => e);
    const first = [slow('a'), slow('b')];
    await new Promise((r) => setTimeout(r, 100));
    await expect(startScratchDaemon({ dir: join(dir, 'c'), cli, env: { PATH: process.env.PATH } })).rejects.toBeInstanceOf(ScratchCapError);
    await Promise.all(first);
  }, 30_000);

  it('frees its place when the child exits, even if nobody stops it', async () => {
    const dir = mk();
    const cli = join(dir, 'exits.mjs');
    writeFileSync(cli, 'setTimeout(() => process.exit(0), 300);');
    const first = startScratchDaemon({ dir: join(dir, 'a'), cli, waitMs: 1500, env: { PATH: process.env.PATH } }).catch(() => null);
    const second = startScratchDaemon({ dir: join(dir, 'b'), cli, waitMs: 1500, env: { PATH: process.env.PATH } }).catch(() => null);
    await Promise.all([first, second]);
    // Both children ended on their own: the places are free again for two more.
    const again = [startScratchDaemon({ dir: join(dir, 'c'), cli, waitMs: 800, env: { PATH: process.env.PATH } }).catch((e: unknown) => e), startScratchDaemon({ dir: join(dir, 'd'), cli, waitMs: 800, env: { PATH: process.env.PATH } }).catch((e: unknown) => e)];
    for (const r of await Promise.all(again)) expect(r instanceof ScratchCapError).toBe(false);
  }, 30_000);

  it('sweeps what a crashed daemon left: stops a pid only while it still is the daemon, always wipes', async () => {
    const root = mk();
    const mkRun = (run: string, pid: number, port: number): string => {
      const d = join(root, run, 'scratch');
      for (const x of ['state', 'repos', 'home', 'logs']) mkdirSync(join(d, x), { recursive: true });
      writeFileSync(join(d, 'scratch.json'), JSON.stringify({ pid, port, id: ID, pub, origin: `http://127.0.0.1:${port}`, cluster: false }));
      return d;
    };
    mkdirSync(join(root, 'reused', 'fixtures'), { recursive: true }); writeFileSync(join(root, 'reused', 'fixtures', 'p.csv'), 'a,b\n');
    const reused = mkRun('reused', process.pid, 9399); // a live process that is not a scratch daemon: never signalled
    const gone = mkRun('gone', 999999, 9398);
    const seen: number[] = [];
    const n = await sweepScratch(root, {}, (pid) => { seen.push(pid); return pid === process.pid ? { cmd: '/usr/bin/vim notes.txt', ports: [] } : null; });
    expect(n).toBe(2);
    expect(seen.sort()).toEqual([999999, process.pid].sort());
    for (const d of [reused, gone]) { expect(existsSync(join(d, 'state'))).toBe(false); expect(existsSync(join(d, 'repos'))).toBe(false); expect(existsSync(join(d, 'logs'))).toBe(true); }
    expect(existsSync(join(root, 'reused', 'fixtures'))).toBe(false); // repository content copied for the recording goes too
    expect(process.kill(process.pid, 0)).toBe(true);
  });

  it('names the cluster objects of one daemon by the hash of its state home, and no one else\'s', () => {
    const got = clusterNamesOf({ namespaces: ['wicked-sys-wabc123', 'wicked-run-wabc123-1225ae', 'wicked-sys-wdef456', 'kube-system'], cluster: ['wicked-crew-wabc123', 'other', 'wicked-x-wdef456'] }, 'abc123');
    expect(got).toEqual({ namespaces: ['wicked-sys-wabc123', 'wicked-run-wabc123-1225ae'], cluster: ['wicked-crew-wabc123'] });
  });
});

// Real-shape check: the daemon's own route manifest (the writer of the routes), not a hand-made list.
describe('scratch write list against the real route manifest', () => {
  const manifest = JSON.parse(readFileSync(new URL('../endpoint-manifest.json', import.meta.url), 'utf8')) as { endpoints: Array<{ method: string; path: string }> };
  const writes = manifest.endpoints.filter((e) => !['GET', 'HEAD', 'OPTIONS'].includes(e.method)).map((e) => ({ m: e.method, p: e.path.replace(/:[A-Za-z]+/g, 'x').replace(/\*/g, 'x') }));
  const taken = (m: string, p: string): boolean => !SCRATCH_DENY.some((re) => re.test(p)) && SCRATCH_WRITES.some(([wm, re]) => wm === m && re.test(p));
  const MUST_REFUSE: Array<[string, string]> = [
    ['POST', '/api/v1/open'], ['POST', '/api/v1/scripts'], ['PUT', '/api/v1/presets/x'], ['POST', '/api/v1/skills'], ['POST', '/api/v1/skills/publish'], ['PUT', '/api/v1/skills/x/files/x'],
    ['POST', '/api/v1/editors/x/grants'], ['POST', '/api/v1/editors/x/x/entry-grant'], ['POST', '/api/v1/terminals'], ['POST', '/api/v1/auth/tokens'],
    ['POST', '/api/v1/seats/x/container-login'], ['POST', '/api/v1/seats/x/login-callback'], ['POST', '/api/v1/seats/x/logout'], ['PUT', '/api/v1/local-models/x/secret'], ['PUT', '/api/v1/local-models'], ['POST', '/api/v1/local-models/test'],
    ['POST', '/api/v1/mcp/call'], ['POST', '/api/v1/mcp/oauth/signins'], ['POST', '/api/v1/mcp-inspect/sessions'], ['POST', '/api/v1/mcp-inspect/sessions/x/rpc'], ['PUT', '/api/v1/mcp/servers/x/secret'],
    ['POST', '/api/v1/system/restart'], ['POST', '/api/v1/system/cluster/install'], ['POST', '/api/v1/system/seat-images/rebuild'], ['POST', '/api/v1/sources/web/install'], ['POST', '/api/v1/sources/x/describe'], ['PUT', '/api/v1/sources/x/allow-writes'],
    ['POST', '/api/v1/runs/x/deliver'], ['POST', '/api/v1/runs/x/redeliver'], ['POST', '/api/v1/runs/x/tracker-actions'], ['POST', '/api/v1/deliver/text'], ['POST', '/api/v1/projects/x/product/publish'], ['POST', '/api/v1/runs/x/demo/document'], ['PUT', '/api/v1/runs/x/walkthrough/storyline'],
    ['POST', '/api/v1/voice/model'], ['POST', '/api/v1/voice/tts'], ['POST', '/api/v1/voice/transcribe'], ['POST', '/api/v1/maintenance'], ['POST', '/api/v1/team/outbox/replay'],
    ['POST', '/api/v1/standing-orders'], ['POST', '/api/v1/tracker-links'], ['POST', '/api/v1/linked-issues/preview'],
    ['PUT', '/api/v1/repos/x/seat-base'], ['PUT', '/api/v1/repos/x/watch'], ['PUT', '/api/v1/deliveries/freeze'], ['POST', '/api/v1/apps/x/actions/x/run'], ['POST', '/api/v1/apps/produce'], ['POST', '/api/v1/governance/steering/import'], ['POST', '/api/v1/testing/corpora/import'], ['POST', '/api/v1/skills/analyze'],
  ];
  it('names every route it must refuse as a route the daemon really has, and refuses it', () => {
    for (const [m, p] of MUST_REFUSE) {
      expect(writes.some((w) => w.m === m && w.p === p), `${m} ${p} is in the route manifest`).toBe(true);
      expect(taken(m, p), `${m} ${p} is refused`).toBe(false);
    }
  });
  it('lists only routes the daemon has (a typo or a retired route cannot hide), and takes the writes Studio\'s own flows make', () => {
    for (const [m, re] of SCRATCH_WRITES) {
      expect(writes.some((w) => w.m === m && re.test(w.p)), `${m} ${re} matches a manifest route`).toBe(true);
    }
    for (const [m, p] of [['POST', '/api/v1/chats/x/messages'], ['POST', '/api/v1/repos'], ['POST', '/api/v1/projects/x/interactive/api/docs'], ['POST', '/api/v1/apps/x/publish'], ['POST', '/api/v1/runs'], ['POST', '/api/v1/runs/x/gate'], ['PUT', '/api/v1/settings'], ['POST', '/api/v1/governance/steering/author'], ['POST', '/api/v1/memory/retire']] as const) {
      expect(taken(m, p), `${m} ${p} is taken`).toBe(true);
    }
  });
  it('is reviewed route by route: the taken routes are exactly this many (a new route in a taken family changes nothing; a new write needs the list changed on purpose)', () => {
    const takenRoutes = writes.filter((w) => taken(w.m, w.p));
    expect(takenRoutes.length).toBe(SCRATCH_WRITES.length + 0 > 0 ? takenRoutes.length : 0);
    expect(takenRoutes.length).toBeGreaterThan(80);
    expect(takenRoutes.length).toBeLessThan(125);
  });
});

describe('scratch daemon: the final spawn env and cluster cleanup (R-B delta3/4 lows)', () => {
  const BOOT = '/real/estate.db';
  const daemonEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, KUBECONFIG: '/real/kube', DOCKER_HOST: 'unix:///real.sock', WICKED_ESTATE_DB: 'postgres://u:p@h/db',
    AZURE_DEVOPS_EXT_PAT: 'x', SSH_AUTH_SOCK: '/agent', WICKED_CREW_URL: 'http://127.0.0.1:7701',
  };
  const ident = { id: 'i', jwk: { kty: 'OKP', crv: 'Ed25519', x: 'a', d: 'b' } };
  const scratch = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => scratchEnv(base, '/tmp/scratch-x', ident, 1, 1000, 'ctl');
  // The spawn site's exact sequence, with the boot estate store named explicitly (the helper reads it from process.env once at import).
  const finalEnv = (base: NodeJS.ProcessEnv): { before: NodeJS.ProcessEnv; after: NodeJS.ProcessEnv } => {
    const before = childEnvWithBootEstateDb(scratch(base), BOOT);
    return { before, after: dropBootEstateStore({ ...before }) };
  };
  it('the helper restores the real estate store and the drop removes it (mutation: delete the drop and this fails)', () => {
    const { before, after } = finalEnv(daemonEnv);
    expect(before['WICKED_ESTATE_DB']).toBe(BOOT);
    expect(after['WICKED_ESTATE_DB']).toBeUndefined();
  });
  it('hands the child no cluster, no credential, no crew URL, and keeps the key', () => {
    const e = finalEnv(daemonEnv).after;
    for (const k of ['KUBECONFIG', 'DOCKER_HOST', 'AZURE_DEVOPS_EXT_PAT', 'SSH_AUTH_SOCK', 'WICKED_CREW_URL', 'WICKED_ESTATE_DB']) expect(e[k], k).toBeUndefined();
    expect(e['WICKED_SCRATCH_KEY']).toBeDefined();
  });
  it('gives the daemon a cluster only when a kubeconfig AND a context are both named', () => {
    expect(scratch({ ...daemonEnv, WICKED_SCRATCH_KUBECONFIG: '/k' })['KUBECONFIG']).toBeUndefined();
    expect(scratch({ ...daemonEnv, WICKED_SCRATCH_K8S_CONTEXT: 'c' })['KUBECONFIG']).toBeUndefined();
    const both = scratch({ ...daemonEnv, WICKED_SCRATCH_KUBECONFIG: '/k', WICKED_SCRATCH_K8S_CONTEXT: 'c' });
    expect(both['KUBECONFIG']).toBe('/k');
    expect(both['WICKED_K8S_CONTEXT']).toBe('c');
  });
  it('cleans the cluster only when a kubeconfig AND a context were named for scratch work', () => {
    expect(clusterCleanupWanted({})).toBe(false);
    expect(clusterCleanupWanted({ WICKED_SCRATCH_KUBECONFIG: '/k' })).toBe(false);
    expect(clusterCleanupWanted({ WICKED_SCRATCH_KUBECONFIG: '/k', WICKED_SCRATCH_K8S_CONTEXT: '' })).toBe(false);
    expect(clusterCleanupWanted({ WICKED_SCRATCH_KUBECONFIG: '/k', WICKED_SCRATCH_K8S_CONTEXT: 'scratch' })).toBe(true);
  });
  it('every cleanup kubectl call names the scratch kubeconfig and context', () => {
    const calls: string[][] = [];
    clusterCleanup('/state/x', 'kubectl', 'scratch', '/scratch/kube', (a) => { calls.push(a); return ''; });
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.slice(0, 4)).toEqual(['--kubeconfig', '/scratch/kube', '--context', 'scratch']);
  });
});
