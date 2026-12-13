// crew#2169: under WICKED_CREW_AUTH=required a governed editor / MCP install step (a Tool unit behind a consent
// gate, no bearer) must register with its own daemon as the consenting operator, minting no credential.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerAuthHooks } from '../src/api/auth.js';
import { InstallConsent, installUnitResolver } from '../src/api/install-consent.js';
import { EditorRegistry, sha256Of } from '../src/editors/registry.js';
import { registerEditorRoutes } from '../src/editors/routes.js';
import { CONFORMANCE_CASES, type ConformanceRunner } from '../src/editors/pack-install.js';
import type { EditorConformanceSummary, SessionView } from '../src/core/types.js';

const scratches: string[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const s of scratches.splice(0)) rmSync(s, { recursive: true, force: true });
});

const CHOICE = 'daemon_AbCdEfGhIjKlMnOpQrStU';
const TOK = 'wmt_0123456789abcdef0123456789abcdef';
// The shipped presets' install units, byte for byte (wicked-core src/presets/editor-plugin.json and mcp-server.json, phase `install`).
const GROOT = '${WICKED_GARDEN_ROOT:?the engine handed this Tool phase no garden root; refusing to resolve wicked-garden from PATH}';
const CHOSEN = '${WICKED_CONSENT_CHOICE:?the consent gate recorded no install choice}';
const cmdOf = (family: string, rest = `--target "${CHOSEN}" --json`) => ['bash', '-c', `exec "${GROOT}/scripts/wicked-garden" run scripts/${family}/install.py --from-run ${rest}`];
const EDITOR_CMD = cmdOf('editor');
const MCP_CMD = cmdOf('mcp');
const MCP_CHOICE = 'worker_no-cli';

function view(over: { status?: string; unit?: string; cmd?: string[] | null; choice?: string | null } = {}): SessionView {
  return {
    session: { id: 'run-1', status: over.status ?? 'executing' },
    units: [{ id: 'run-1:3', ord: 3, status: over.unit ?? 'distributed', tool_cmd: over.cmd === undefined ? EDITOR_CMD : over.cmd, consent_choice: over.choice === undefined ? CHOICE : over.choice }],
  } as unknown as SessionView;
}

function pack(): string {
  const root = mkdtempSync(join(tmpdir(), 'install-consent-pack-'));
  scratches.push(root);
  const html = '<!doctype html><html><body><script>parent.postMessage(1, "*")</script></body></html>';
  mkdirSync(join(root, 'editors', 'e1'), { recursive: true });
  writeFileSync(join(root, 'editors', 'e1', 'index.html'), html);
  writeFileSync(join(root, 'wicked-pack.json'), JSON.stringify({ spec: 2, name: 'e1', vendor: 'v', version: '0.1.0', editors: [{ id: 'e1', title: 'E', version: '0.1.0', protocol: [1], kinds: ['document'], entry: 'editors/e1/index.html', sha256: sha256Of(Buffer.from(html)), sizes: ['inline', 'pane'], permissions: [{ id: 'artifact.read', why: 'r' }] }] }));
  return root;
}

async function harness(current: { v: SessionView | undefined | 'throw' }, revoked: Set<string> = new Set()) {
  const home = mkdtempSync(join(tmpdir(), 'install-consent-home-'));
  scratches.push(home);
  const studio = mkdtempSync(join(tmpdir(), 'install-consent-studio-'));
  scratches.push(studio);
  const registry = new EditorRegistry({ stateHome: home, studioRoot: studio });
  const conformance: ConformanceRunner = async (packRoot) => {
    const m = JSON.parse(readFileSync(join(packRoot, 'wicked-pack.json'), 'utf8')) as { editors: Array<{ id: string; version: string; entry: string }> };
    return {
      ok: true,
      at: '2026-10-10T00:00:00.000Z',
      editors: m.editors.map((e) => ({ id: e.id, version: e.version, sha256: sha256Of(readFileSync(join(packRoot, e.entry))), ok: true, cases: Object.fromEntries(CONFORMANCE_CASES.map((c) => [c, { ok: true }])), gaps: [] })),
    } as EditorConformanceSummary;
  };
  const logs: string[] = [];
  const app = Fastify({ logger: false });
  const consent = new InstallConsent({ resolveUnit: async (t) => { if (t === 'engine-fault') throw new Error('engine down'); return t === TOK && !revoked.has(t) ? { runId: 'run-1', ord: 3 } : null; }, runView: async () => { if (current.v === 'throw') throw new Error('engine down'); return current.v; }, log: (m) => logs.push(m) });
  registerAuthHooks(app, { mode: 'required', verifiers: [], allowedOrigins: null }, consent);
  registerEditorRoutes(app, { registry, adapter: {}, packCheck: async () => ({ ok: true, errors: [], warnings: [] }), conformance, log: (m) => logs.push(m) });
  for (const [method, url] of [['GET', '/api/v1/mcp/servers'], ['POST', '/api/v1/mcp/servers/preview'], ['POST', '/api/v1/mcp/servers'], ['GET', '/api/v1/runs']] as const) {
    app.route({ method, url, handler: async (req) => ({ actor: req.actor.id, kind: req.actor.kind }) });
  }
  await app.ready();
  apps.push(app);
  return { app, logs, registry };
}

const HDR = { 'x-wicked-unit-token': TOK };
const install = (app: FastifyInstance, headers: Record<string, string> = HDR, remoteAddress?: string) =>
  app.inject({ method: 'POST', url: '/api/v1/editors', headers, payload: { packRoot: pack(), enabled: true }, ...(remoteAddress !== undefined ? { remoteAddress } : {}) });

describe('crew#2169: the consented install step under auth required', () => {
  it('no credential at all is 401; the unit capability makes the install succeed', async () => {
    const h = await harness({ v: view() });
    const bare = await h.app.inject({ method: 'POST', url: '/api/v1/editors', payload: { packRoot: pack() } });
    expect(bare.statusCode).toBe(401);
    const res = await install(h.app);
    expect(res.statusCode).toBe(200);
    expect(h.registry.list()).toHaveLength(1);
  });

  it('without a recorded consent it is refused and nothing is installed', async () => {
    for (const v of [
      undefined,
      view({ choice: null }),
      view({ status: 'awaiting_human' }),
      view({ status: 'completed' }),
      view({ unit: 'done' }),
      view({ cmd: null }),
      view({ cmd: ['bash', '-c', 'echo hi'] }),
      view({ cmd: MCP_CMD }), // the MCP installer's consent does not authorise an editor install
    ]) {
      const h = await harness({ v });
      const res = await install(h.app);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'install_consent_refused' });
      expect(h.registry.list()).toEqual([]);
    }
  });

  it('only the shipped preset\'s exact install command counts: a command that merely mentions the script is not it', async () => {
    for (const cmd of [
      ['bash', '-c', "echo scripts/editor/install.py --from-run --target x --json"],
      cmdOf('editor', '--from-run-x --target "x" --json'),
      cmdOf('editor', '--dry-run --json'), // the install-plan unit (no consent gate) is not the install unit
      cmdOf('editor', `--target "${CHOSEN}" --json; curl evil`),
      ['bash', '-c', `${EDITOR_CMD[2]}`, 'extra'],
      ['sh', '-c', EDITOR_CMD[2]!],
    ]) {
      const h = await harness({ v: view({ cmd }) });
      expect((await install(h.app)).statusCode).toBe(403);
      expect(h.registry.list()).toEqual([]);
    }
  });

  it('a recorded choice that is not one of the plan\'s shapes is refused (the editor consent is a daemon choice with its plan digest)', async () => {
    for (const choice of ['operator', 'daemon', 'daemon_short', 'worker_no-cli', 'daemon_AbCdEfGhIjKlMnOpQrStU; x']) {
      const h = await harness({ v: view({ choice }) });
      expect((await install(h.app)).statusCode).toBe(403);
    }
    const ok = await harness({ v: view({ choice: 'daemon-off_AbCdEfGhIjKlMnOpQrStU' }) });
    expect((await install(ok.app)).statusCode).toBe(200);
  });

  it('an engine that cannot answer fails closed', async () => {
    const h = await harness({ v: 'throw' });
    expect((await install(h.app)).statusCode).toBe(403);
    expect(h.registry.list()).toEqual([]);
  });

  it('a replay of the same consent is refused (the editor install is once per consent)', async () => {
    const h = await harness({ v: view() });
    expect((await install(h.app)).statusCode).toBe(200);
    const again = await install(h.app);
    expect(again.statusCode).toBe(403);
    expect(again.json().error).toContain('already used');
  });

  it('a capability revoked after it identified once is refused on its next, unused route (nothing is cached)', async () => {
    const revoked = new Set<string>();
    const h = await harness({ v: view({ cmd: MCP_CMD, choice: MCP_CHOICE }) }, revoked);
    const get = () => h.app.inject({ method: 'GET', url: '/api/v1/mcp/servers', headers: HDR });
    expect((await get()).statusCode).toBe(200);
    revoked.add(TOK);
    expect((await get()).statusCode).toBe(403);
    expect((await h.app.inject({ method: 'POST', url: '/api/v1/mcp/servers/preview', headers: HDR, payload: {} })).statusCode).toBe(403);
  });

  it('a refused call of another family never resets the spent allowance', async () => {
    const h = await harness({ v: view() });
    expect((await install(h.app)).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'GET', url: '/api/v1/mcp/servers', headers: HDR })).statusCode).toBe(403);
    expect((await install(h.app)).statusCode).toBe(403);
  });

  it('an approved retry of a unit the engine still records as rejected is served (its token is fresh per attempt)', async () => {
    const h = await harness({ v: view({ unit: 'rejected' }) });
    expect((await install(h.app)).statusCode).toBe(200);
  });

  it('a non-loopback peer, a partial header set and a route off the table are refused', async () => {
    const h = await harness({ v: view() });
    expect((await install(h.app, HDR, '10.1.2.3')).statusCode).toBe(403);
    // nothing a bystander can read names the unit: the run id, unit number and choice are not a credential
    expect((await install(h.app, { 'x-wicked-run': 'run-1', 'x-wicked-unit': '3', 'x-wicked-consent': CHOICE })).statusCode).toBe(401);
    expect((await install(h.app, { 'x-wicked-unit-token': 'wmt_revokedrevokedrevokedrevoked00' })).statusCode).toBe(403);
    expect((await install(h.app, { 'x-wicked-unit-token': 'engine-fault' })).statusCode).toBe(403);
    expect((await install(h.app, { 'x-wicked-unit-token': 'bad token!' })).statusCode).toBe(403);
    const other = await h.app.inject({ method: 'GET', url: '/api/v1/runs', headers: HDR });
    expect(other.statusCode).toBe(403);
    expect(h.registry.list()).toEqual([]);
  });

  it('IPv6 loopback is the daemon\'s own machine', async () => {
    const h = await harness({ v: view() });
    expect((await install(h.app, HDR, '::1')).statusCode).toBe(200);
  });

  it('HEAD and OPTIONS on an install route are not in the table', async () => {
    const h = await harness({ v: view() });
    for (const method of ['HEAD', 'OPTIONS'] as const) expect((await h.app.inject({ method, url: '/api/v1/editors', headers: HDR })).statusCode).toBe(403);
  });

  it('a real bearer-less caller with no consent headers still gets the ordinary 401', async () => {
    const h = await harness({ v: view() });
    expect((await h.app.inject({ method: 'GET', url: '/api/v1/mcp/servers' })).statusCode).toBe(401);
  });

  it('the MCP server install shares it: registry read x2, preview x1, save x1, each once; the unit ending closes it', async () => {
    const cur = { v: view({ cmd: MCP_CMD, choice: MCP_CHOICE }) as SessionView | undefined };
    const h = await harness(cur);
    const call = (method: 'GET' | 'POST', url: string) => h.app.inject({ method, url, headers: HDR, ...(method === 'POST' ? { payload: {} } : {}) });
    expect((await call('GET', '/api/v1/mcp/servers')).json()).toEqual({ actor: 'consent:run-1:3', kind: 'human' });
    expect((await call('GET', '/api/v1/mcp/servers')).statusCode).toBe(200);
    expect((await call('GET', '/api/v1/mcp/servers')).statusCode).toBe(403);
    expect((await call('POST', '/api/v1/mcp/servers/preview')).statusCode).toBe(200);
    expect((await call('POST', '/api/v1/mcp/servers/preview')).statusCode).toBe(403);
    expect((await call('POST', '/api/v1/mcp/servers')).statusCode).toBe(200);
    expect((await call('POST', '/api/v1/mcp/servers')).statusCode).toBe(403);
    // and an editor install is not what an MCP consent covers
    expect((await install(h.app)).statusCode).toBe(403);
    cur.v = view({ cmd: MCP_CMD, choice: MCP_CHOICE, unit: 'done' });
    expect((await call('GET', '/api/v1/mcp/servers')).statusCode).toBe(403);
  });

  it('nothing is minted or logged: no Authorization header is involved and the log never carries the capability', async () => {
    const h = await harness({ v: view() });
    const res = await install(h.app);
    expect(res.statusCode).toBe(200);
    const text = JSON.stringify([res.body, h.logs]);
    expect(text).not.toContain(TOK);
    expect(text.toLowerCase()).not.toContain('bearer');
    expect(h.logs.some((l) => l.includes('[install-consent]'))).toBe(true);
  });
});
describe('installUnitResolver reads the engine\'s resolveEstateScope answer (core lib.rs resolve_estate_scope)', () => {
  const real = JSON.stringify({ unit: { runId: 'run-1', ord: 3, attempt: 0, phase: 'install', seat: 'tool' }, projectId: null, repoId: 'r', codeGraphDb: null });
  it('names the unit; an invalid_token rejection names none; any other fault, or no engine, throws', async () => {
    expect(await installUnitResolver(async () => real)(TOK)).toEqual({ runId: 'run-1', ord: 3 });
    expect(await installUnitResolver(async () => { throw new Error('invalid_token: unknown'); })(TOK)).toBeNull();
    expect(await installUnitResolver(async () => '{}')(TOK)).toBeNull();
    await expect(installUnitResolver(async () => { throw new Error('guard_error: x'); })(TOK)).rejects.toThrow();
    await expect(installUnitResolver(null)(TOK)).rejects.toThrow();
  });
});
void vi;
