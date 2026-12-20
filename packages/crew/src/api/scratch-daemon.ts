// The governed write path for demo recordings (DESIGN-WRITEPATH.md): a SCRATCH daemon crew starts for one recording.
//
// Two halves in one file, so they cannot drift:
//   - the PARENT half (`startScratchDaemon`): mints the launch's Ed25519 key, spawns a second crew daemon with an
//     environment ALLOWLIST (no token, no sign-in dir, no crew URL), under a state home inside the demo root, on an
//     ephemeral loopback port, and waits for it to prove it is that daemon;
//   - the CHILD half (`registerScratchMode`, `assertScratchBoot`): the scratch daemon's own marker route
//     (`GET /api/v1/scratch/attest`), its refusal to boot as anything but a local loopback daemon, and a deny list
//     (the same classes the recorder's guard refuses) for writes, so a guard bug still cannot reach a terminal or a token.
// The recorder (wicked-garden `scripts/demo/readonly.mjs`) verifies the signature before it lets a write through.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, timingSafeEqual, verify, type JsonWebKey } from 'node:crypto';
import { createServer as netServer } from 'node:net';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { resolveAuthMode } from './auth.js';
import { SCRATCH_WRITES } from './scratch-routes.js';
import { repoAllowed } from './scratch-repos.js';
import { armScratchSources } from '../sources/scratch-guard.js';
import { ADVANCED_ENV_KEYS } from '../core/env-settings.js';
import { ESTATE_DB_ENGINE_ENV, childEnvWithBootEstateDb } from '../core/governance-store.js';
import { gatewayNamespace } from './cluster-status.js';

/** The message the scratch daemon signs: bound to the recorder's nonce, the daemon's own origin and the launch id. */
export function attestMessage(nonce: string, origin: string, id: string): string {
  return `wicked-scratch|${nonce}|${origin}|${id}`;
}

export const SCRATCH_ENV_KEY = 'WICKED_SCRATCH_KEY';
export const SCRATCH_ENV_ID = 'WICKED_SCRATCH_ID';
export const SCRATCH_ENV_PARENT = 'WICKED_SCRATCH_PARENT_PID';
export const SCRATCH_ENV_TTL = 'WICKED_SCRATCH_TTL_MS';
/** The directory of repositories crew copied for this recording: the only place a scratch `POST /repos` may register from. */
export const SCRATCH_ENV_REPO_DIR = 'WICKED_SCRATCH_REPO_DIR';
/** A per-launch secret only crew holds: the page's own requests never carry it, so crew's control calls are told apart. */
export const SCRATCH_ENV_CONTROL = 'WICKED_SCRATCH_CONTROL';
/** JSON `{messages, runs}`: how many chat turns and runs one recording may start (a typed loop must not spend the person's seat quota). */
export const SCRATCH_ENV_CAPS = 'WICKED_SCRATCH_CAPS';
/** Demo exports (an ffmpeg encode each) one recording may start. */
export const SCRATCH_EXPORT_CAP = 4;
export const SCRATCH_DEFAULT_CAPS = { messages: 30, runs: 5 };
export const SCRATCH_DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
/** Routes only crew may call on a scratch daemon (with the control header): seeding a seat's cluster. */
export const SCRATCH_CONTROL_ROUTES: ReadonlyArray<RegExp> = [/^\/api\/v1\/system\/cluster\/install$/];

/** Refused on a scratch daemon even for a write (kept in step with the recorder guard's SCRATCH_DENY). */
export const SCRATCH_DENY: ReadonlyArray<RegExp> = [
  /^\/api\/v1\/auth(\/|$)/,
  /^\/api\/v1\/seats\/[^/]+\/(login|logout|login-callback|container-login|container-logout)$/,
  /^\/api\/v1\/local-models\/[^/]+\/secret$/,
  // The connector registry stays refused except the two calls a recording's REST fixture source makes (guarded below):
  // `POST /mcp/servers/preview` and `POST /mcp/servers`; every other path under servers/ (secret, oauth, rename, test, patch, delete) is denied.
  /^\/api\/v1\/mcp\/(servers\/(?!preview$).+|oauth|call|registry|ask)(\/|$)/,
  /^\/api\/v1\/terminals(\/|$)/,
  /^\/api\/v1\/system\/(restart|cluster|seat-images)(\/|$)/,
  // Editors: install (guarded to the daemon's own editor-packs directory), enable and remove are taken; per-editor grants and
  // entry grants stay denied (an install is consent to nothing a recording could grant itself).
  /^\/api\/v1\/editors\/[^/]+\/(grants|[^/]+\/entry-grant)$/,
  /^\/api\/v1\/sources\/web\/install$/,
  /^\/api\/v1\/skills\/(publish|[^/]+\/(files|replace)|support)(\/|$)/,
  // `POST projects/:id/demo` itself is taken (a bounded, read-only demo of this daemon's OWN origin, see demoLaunch's scratch check);
  // its subpaths, a run's demo files/document and the walkthrough routes stay denied.
  /^\/api\/v1\/(projects\/[^/]+\/demo\/|runs\/[^/]+\/(demo(?!\/(export|script)$)|walkthrough))/,
  /^\/oauth(\/|$)/,
  /^\/api\/v1\/runs\/[^/]+\/(deliver|redeliver|tracker-actions)$/,
  /^\/api\/v1\/projects\/[^/]+\/product\/publish$/,
];
function normalised(url: string): string | null {
  let p: string;
  try { p = decodeURIComponent(new URL(url, 'http://x').pathname); } catch { return null; }
  if (/%[0-9a-f]{2}/i.test(p) || /[\\\u0000]/.test(p)) return null;
  const stack: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') stack.pop(); else stack.push(seg);
  }
  return '/' + stack.join('/');
}

/** The settings a recording may change: Studio's own preferences (`studio.*`, flat dotted names) and the three council/graph knobs the journeys use. Nothing else, however innocently named. */
const SETTINGS_PLAIN = new Set(['councilSize', 'councilSpawnStaggerMs', 'graphNodeLimit']);
export function settingsAllowed(body: unknown): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  return Object.keys(body as Record<string, unknown>).every((k) => SETTINGS_PLAIN.has(k) || (/^studio\.[A-Za-z]+(\.[A-Za-z]+)*$/.test(k) && !ADVANCED_ENV_KEYS.includes(k as never)));
}

/**
 * A recording's schedule runs only on demand (a saved, enabled schedule would fire after the take, outside the TTL's
 * reach of the person's attention): `enabled` must be the literal `false`.
 */
export function scheduleAllowed(body: unknown): boolean {
  return body !== null && typeof body === 'object' && !Array.isArray(body) && (body as { enabled?: unknown }).enabled === false;
}
/** The most nodes one recorded campaign may start (scenarios x repos), counted against the run cap. */
export const SCRATCH_CAMPAIGN_NODES = 4;
/**
 * A recorded campaign: agent scenarios only (a `tool.cmd` scenario is a host command), the default roster (no `clisJson`),
 * and explicit repository copies (no project fan-out whose width is not known here). Returns how many runs it would start,
 * or null when it is not a campaign a recording may make.
 */
export function campaignNodes(body: unknown): number | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as { scenarios?: unknown; clisJson?: unknown; projectId?: unknown; repoRefs?: unknown };
  if (b.clisJson !== undefined || b.projectId !== undefined) return null;
  if (!Array.isArray(b.scenarios) || b.scenarios.length === 0 || !Array.isArray(b.repoRefs) || b.repoRefs.length === 0) return null;
  for (const sc of b.scenarios) {
    if (sc === null || typeof sc !== 'object' || Array.isArray(sc)) return null;
    const o = sc as { tool?: unknown; agent?: unknown };
    if (o.tool !== undefined || o.agent === undefined) return null;
  }
  const n = b.scenarios.length * b.repoRefs.length;
  return n <= SCRATCH_CAMPAIGN_NODES ? n : null;
}

/** Where a recording's REST fixture lives: the daemon's own origin, under this path (read-only, static, served by registerScratchMode). */
export const SCRATCH_REST_FIXTURE_PATH = '/api/v1/scratch/fixtures/rest';
const REST_PREVIEW_KEYS = new Set(['name', 'kind', 'url', 'openapiUrl', 'address']);
const REST_SAVE_KEYS = new Set(['previewHash', 'allowOrigin', 'acceptedReads']);
function onFixture(u: unknown, origin: string): boolean {
  if (typeof u !== 'string') return false;
  let url: URL;
  try { url = new URL(u); } catch { return false; }
  return url.origin === origin && url.username === '' && url.password === '' && (url.pathname === SCRATCH_REST_FIXTURE_PATH || url.pathname.startsWith(SCRATCH_REST_FIXTURE_PATH + '/'));
}
/**
 * The one connector a recording may preview: a `rest` source whose URL and OpenAPI document are this daemon's own read-only
 * fixture (no credential, no inline spec, no other kind: an MCP server would be a process or a foreign host), the loopback
 * confirmation limited to 127.0.0.1.
 */
export function restPreviewAllowed(body: unknown, origin: string): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (!Object.keys(b).every((k) => REST_PREVIEW_KEYS.has(k)) || b['kind'] !== 'rest') return false;
  if (b['url'] === undefined && b['openapiUrl'] === undefined) return false;
  for (const k of ['url', 'openapiUrl']) if (b[k] !== undefined && !onFixture(b[k], origin)) return false;
  const a = b['address'];
  if (a !== undefined) {
    if (a === null || typeof a !== 'object' || Array.isArray(a)) return false;
    const o = a as { allow?: unknown; plaintext?: unknown };
    if (!Object.keys(o).every((k) => k === 'allow' || k === 'plaintext')) return false;
    if (!Array.isArray(o.allow) || o.allow.length !== 1 || o.allow[0] !== '127.0.0.1/32') return false;
  }
  return true;
}
/** Saving the previewed fixture source: by its preview hash, no write tool granted, no disclosure review, egress only to the fixture's origin. */
export function restSaveAllowed(body: unknown, origin: string): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (!Object.keys(b).every((k) => REST_SAVE_KEYS.has(k)) || typeof b['previewHash'] !== 'string') return false;
  if (b['allowOrigin'] !== undefined && b['allowOrigin'] !== origin) return false;
  return true;
}
/** The OpenAPI document and the rows of the fixture (static, read-only). */
export function restFixtureSpec(origin: string): Record<string, unknown> {
  return {
    openapi: '3.0.3', info: { title: 'Recording fixture: tickets', version: '1.0.0' }, servers: [{ url: origin + SCRATCH_REST_FIXTURE_PATH }],
    paths: { '/tickets': { get: { operationId: 'listTickets', summary: 'List the demo tickets', responses: { '200': { description: 'The tickets', content: { 'application/json': { schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' }, title: { type: 'string' }, status: { type: 'string' } } } } } } } } } } },
  };
}
export const REST_FIXTURE_ROWS = [{ id: 1, title: 'Printer offline', status: 'open' }, { id: 2, title: 'Reset a password', status: 'closed' }, { id: 3, title: 'Slow VPN', status: 'open' }];

/** Where a recording's editor pack fixtures live: a directory inside the throwaway home that only crew fills (never a path the page names). */
export const SCRATCH_ENV_EDITOR_PACKS = 'WICKED_SCRATCH_EDITOR_PACKS';
/**
 * An editor install in a recording: only `{packRoot, enabled?}`, no `approve` (a recording approves no skill or block), and
 * `packRoot` a real directory strictly inside the editor-packs directory. This checks WHERE the pack is; {@link stageEditorPack}
 * checks WHAT it is and gives the handler a copy nothing else can change.
 */
export function editorInstallAllowed(body: unknown, packsDir: string): boolean {
  if (packsDir === '' || body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (!Object.keys(b).every((k) => k === 'packRoot' || k === 'enabled')) return false;
  if (typeof b['packRoot'] !== 'string' || !isAbsolute(b['packRoot'])) return false;
  if (b['enabled'] !== undefined && typeof b['enabled'] !== 'boolean') return false;
  try {
    const root = realpathSync(packsDir);
    const pack = realpathSync(b['packRoot']);
    return pack !== root && pack.startsWith(root + sep);
  } catch { return false; }
}

/**
 * The pack the recorder installs is a daemon-owned, read-only COPY of the fixture, validated as copied (crew#2314 review): a
 * check on the original would be a check of a directory the handler re-resolves later. Refuses any link, hardlink or special
 * file anywhere in the pack (`.git` included), and any pack that would make the install write a grant: an editor that declares a
 * permission (the install consent writes `mcp.session` for it), a run plugin (its observe topics are granted), blocks, or
 * skills. Returns the staged root and the sha256 over every path and byte of the copy (logged, not re-checked at install).
 * Known limits: `copyFileSync` follows a symlink swapped in after the `lstat`; the number and size of staged installs is not capped;
 * the skills check does not normalise `./skills`, `Skills` or `../x` (the install handler still refuses all of these with a 409).
 */
export function stageEditorPack(packRoot: string, stagingDir: string): { ok: true; root: string; sha256: string } | { ok: false; why: string } {
  const files: string[] = [];
  const walk = (dir: string, rel: string): string | null => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name); const r = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) return `${r} is a link`;
      if (st.isDirectory()) { const why = walk(p, r); if (why !== null) return why; continue; }
      if (!st.isFile()) return `${r} is not a plain file`;
      if (st.nlink > 1) return `${r} is a hardlink`;
      files.push(r);
    }
    return null;
  };
  let root: string;
  try { root = realpathSync(packRoot); } catch { return { ok: false, why: 'the pack is not readable' }; }
  const refused = walk(root, '');
  if (refused !== null) return { ok: false, why: refused };
  const staged = join(stagingDir, `pack-${randomBytes(8).toString('hex')}`);
  try {
    mkdirSync(staged, { recursive: true, mode: 0o700 });
    const hash = createHash('sha256');
    for (const r of files) {
      const to = join(staged, r);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      copyFileSync(join(root, r), to);
      const bytes = readFileSync(to); // hashed from the COPY
      hash.update(`${r}\0${bytes.length}\0`).update(bytes);
    }
    const sha256 = hash.digest('hex');
    // Policy on the copy's own manifest.
    let manifest: { spec?: unknown; editors?: unknown; plugins?: unknown; blocks?: unknown; skills_dir?: unknown };
    try { manifest = JSON.parse(readFileSync(join(staged, 'wicked-pack.json'), 'utf8')); } catch { throw new Error('the pack has no readable wicked-pack.json'); }
    const eds = Array.isArray(manifest.editors) ? manifest.editors as Array<{ permissions?: unknown }> : [];
    if (Array.isArray(manifest.plugins) && manifest.plugins.length > 0) throw new Error('a run plugin would be granted its observe topics');
    if (Array.isArray(manifest.blocks) && manifest.blocks.length > 0) throw new Error('blocks need an approval a recording does not give');
    if (eds.some((e) => Array.isArray(e.permissions) && e.permissions.length > 0)) throw new Error('an editor that declares a permission would be granted it by the install');
    const skillsDir = typeof manifest.skills_dir === 'string' ? manifest.skills_dir : 'skills';
    if (files.some((f) => f.startsWith(skillsDir.replace(/\/+$/, '') + '/'))) throw new Error('skills need an approval a recording does not give');
    // Read-only (0500/0400) makes an accidental or different-user write fail; it does NOT stop a process running as this same user
    // (it can chmod). The sha256 of the copy is logged at staging and is NOT re-checked when the handler reads the copy.
    for (const r of [...files].reverse()) chmodSync(join(staged, r), 0o400);
    const dirs = new Set<string>(); for (const r of files) { let d = dirname(r); while (d !== '.') { dirs.add(d); d = dirname(d); } }
    for (const d of [...dirs].sort((x, y) => y.length - x.length)) chmodSync(join(staged, d), 0o500);
    chmodSync(staged, 0o500);
    return { ok: true, root: staged, sha256 };
  } catch (e) {
    try { chmodRw(staged); rmSync(staged, { recursive: true, force: true }); } catch { /* best effort */ }
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
}
/** Make a staged (read-only) tree removable again. */
export function chmodRw(dir: string): void {
  try { chmodSync(dir, 0o700); for (const n of readdirSync(dir)) { const p = join(dir, n); const st = lstatSync(p); if (st.isDirectory()) chmodRw(p); else chmodSync(p, 0o600); } } catch { /* gone */ }
}

let scratchActive = false;
let ownPort: number | null = null;
/** Spends one run of the recording's cap; set by registerScratchMode (null on an ordinary daemon). Returns false when the cap is used up. */
let runSpender: (() => boolean) | null = null;
export function scratchSpendRun(): boolean { return runSpender === null ? true : runSpender(); }
/** The URL handed to the nested recorder: this daemon's own origin with the path and query only (no userinfo, no fragment, no odd spelling). */
export function scratchCanonicalDemoUrl(url: string, port: number): string { const u = new URL(url); return `http://127.0.0.1:${port}${u.pathname}${u.search}`; }
/** Whether this process is a throwaway recording daemon, and the port it listens on (read when it starts listening). */
export function scratchModeActive(): boolean { return scratchActive; }
export function scratchOwnPort(): number | null { return ownPort; }
/**
 * Why a demo launch is refused inside a throwaway recording daemon, or null when it is the one thing allowed: a plain (not
 * scratch) demo whose URL is THIS daemon's own origin, 127.0.0.1 and its own port. A scratch body would start a throwaway
 * Studio inside a throwaway Studio; another port could aim the nested (read-only) recorder at someone else's daemon.
 * An ordinary daemon is never refused here.
 */
export function scratchNestedDemoRefusal(body: unknown, port: number | null = ownPort): string | null {
  if (!scratchActive) return null;
  const b = (body ?? {}) as Record<string, unknown>;
  if (b['scratch'] !== undefined) return 'a throwaway Studio does not start another throwaway Studio';
  let u: URL;
  try { u = new URL(String(b['url'] ?? '')); } catch { return 'the demo url is not a URL'; }
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || port === null || u.port !== String(port) || u.username !== '' || u.password !== '') {
    return 'a demo inside a throwaway Studio records only that Studio itself (http://127.0.0.1:<its own port>/…)';
  }
  return null;
}

export interface ScratchIdentity { id: string; privateJwk: JsonWebKey; pub: string }

/** Secrets are read once and removed from this process's environment, so nothing B spawns (a seat, a tool executor, git) inherits them. */
function takeSecrets(env: NodeJS.ProcessEnv): string | undefined {
  const control = env[SCRATCH_ENV_CONTROL];
  if (env === process.env) { delete process.env[SCRATCH_ENV_KEY]; delete process.env[SCRATCH_ENV_CONTROL]; }
  return control;
}

/** The scratch identity this process was started with, or null (an ordinary daemon: none of this is armed). */
export function scratchIdentityFromEnv(env: NodeJS.ProcessEnv = process.env): ScratchIdentity | null {
  const raw = env[SCRATCH_ENV_KEY];
  const id = env[SCRATCH_ENV_ID];
  if (raw === undefined || raw === '' || id === undefined || id === '') return null;
  const jwk = JSON.parse(raw) as JsonWebKey;
  if (typeof jwk.x !== 'string' || typeof jwk.d !== 'string') throw new Error(`${SCRATCH_ENV_KEY} is not an Ed25519 key`);
  return { id, privateJwk: jwk, pub: jwk.x };
}

/**
 * A scratch daemon is local, loopback, auth-off, nothing else: it refuses to boot otherwise (the recorder carries no
 * credential, and a team daemon is someone else's). Throws with the reason.
 */
export function assertScratchBoot(host: string, env: NodeJS.ProcessEnv = process.env): void {
  if (scratchIdentityFromEnv(env) === null) return;
  if (host !== '127.0.0.1') throw new Error('a scratch daemon binds 127.0.0.1 only');
  if (resolveAuthMode(env) !== 'off') throw new Error('a scratch daemon is a local, auth-off daemon: refusing to boot with auth required or WICKED_RUNTIME=team');
}

/**
 * The scratch daemon's side: the attestation route and the deny list. Does nothing on an ordinary daemon. Also arms the
 * parent watcher (exit when the daemon that started it is gone) and the TTL.
 */
export function registerScratchMode(app: FastifyInstance, env: NodeJS.ProcessEnv = process.env, exit: () => void = () => process.kill(process.pid, 'SIGTERM')): void {
  const ident = scratchIdentityFromEnv(env);
  scratchActive = false;
  ownPort = null;
  runSpender = null;
  installDockerHost = null;
  if (ident === null) return;
  scratchActive = true;
  app.addHook('onListen', async () => { const a = app.server.address(); ownPort = a !== null && typeof a === 'object' ? a.port : null; });
  armScratchSources();
  const key = createPrivateKey({ key: ident.privateJwk, format: 'jwk' });
  const dockerHost = env[SCRATCH_INSTALL_DOCKER_HOST_ENV];
  if (env === process.env) delete process.env[SCRATCH_INSTALL_DOCKER_HOST_ENV];
  installDockerHost = validDockerSocket(dockerHost) ? dockerHost : null;
  const control = takeSecrets(env);
  const repoDir = env[SCRATCH_ENV_REPO_DIR] ?? '';
  let caps = SCRATCH_DEFAULT_CAPS;
  try { const c = JSON.parse(env[SCRATCH_ENV_CAPS] ?? 'null') as { messages?: unknown; runs?: unknown } | null; if (c && Number.isInteger(c.messages) && Number.isInteger(c.runs)) caps = { messages: c.messages as number, runs: c.runs as number }; } catch { /* the default caps */ }
  const used = { messages: 0, runs: 0, exports: 0 };
  runSpender = () => ++used.runs <= caps.runs;
  const hasControl = (h: unknown): boolean => {
    if (control === undefined || typeof h !== 'string' || h.length !== control.length) return false;
    return timingSafeEqual(Buffer.from(h), Buffer.from(control));
  };
  const refuse = (reply: import('fastify').FastifyReply, error: string, code: string) => reply.code(403).send({ error, code });
  app.addHook('onRequest', async (req, reply) => {
    // A browser page elsewhere (or a rebinding name) must not reach this daemon: exactly its own host:port, no foreign Origin.
    const port = req.socket.localPort;
    const origin = req.headers.origin;
    if (req.headers.host !== `127.0.0.1:${port}` || (origin !== undefined && origin !== `http://127.0.0.1:${port}`)) {
      return refuse(reply, 'a recording\'s throwaway copy answers only its own address', 'scratch_host_refused');
    }
    const m = req.method.toUpperCase();
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return;
    const p = normalised(req.url);
    if (p !== null && SCRATCH_CONTROL_ROUTES.some((re) => re.test(p)) && hasControl(req.headers['x-wicked-scratch-control'])) return;
    if (p === null || SCRATCH_DENY.some((re) => re.test(p)) || !SCRATCH_WRITES.some(([wm, re]) => wm === m && re.test(p))) {
      return refuse(reply, 'refused on a scratch daemon (a recording\'s throwaway copy): this route is not one a recording writes to', 'scratch_refused');
    }
  });
  // A write's answer vouches for its origin: the recorder sends a nonce and checks this signature on the answer, so a write
  // that landed on some other daemon (a swapped port) is caught and fails the take. The signature binds the nonce, origin and
  // daemon id, NOT the response status or body: the recorder must read the status itself.
  const PROOF_HEADER = 'x-wicked-scratch-proof';
  const proofFor = (req: import('fastify').FastifyRequest): string | null => {
    const n = req.headers['x-wicked-scratch-nonce'];
    if (typeof n !== 'string' || !/^[0-9a-f]{16,64}$/.test(n)) return null;
    return sign(null, Buffer.from(`wicked-scratch-write|${n}|http://127.0.0.1:${req.socket.localPort}|${ident.id}`), key).toString('base64url');
  };
  // A hijacked reply (the interactive proxy's fork/export answers) skips onSend and writes its own headers: sign at the raw
  // response instead, and drop any proof an upstream sent, so the proof is always this daemon's own.
  // Every request gets the wrapper (a reply with no nonce still must not pass an upstream's proof through as if it were ours).
  // Only the final writeHead is covered: a 1xx informational reply (writeContinue / writeEarlyHints / writeProcessing) is
  // never a write's answer, and the recorder reads the proof off the final response.
  app.addHook('onRequest', async (req, reply) => {
    const proof = proofFor(req);
    const raw = reply.raw;
    const writeHead = raw.writeHead.bind(raw) as (...a: unknown[]) => unknown;
    (raw as { writeHead: unknown }).writeHead = (...a: unknown[]): unknown => {
      // Copy, never edit, what the caller passed (it may be frozen): native writeHead accepts those.
      const last = a.length - 1;
      const h = a[last];
      if (h !== null && typeof h === 'object' && !Array.isArray(h)) {
        a[last] = Object.fromEntries(Object.entries(h as Record<string, unknown>).filter(([k]) => k.toLowerCase() !== PROOF_HEADER));
      } else if (Array.isArray(h)) {
        const kept: unknown[] = [];
        for (let i = 0; i < h.length; i += 2) if (!(typeof h[i] === 'string' && (h[i] as string).toLowerCase() === PROOF_HEADER)) kept.push(h[i], h[i + 1]);
        a[last] = kept;
      }
      if (proof !== null) raw.setHeader(PROOF_HEADER, proof);
      else raw.removeHeader(PROOF_HEADER);
      return writeHead(...a);
    };
  });
  app.addHook('onSend', async (req, reply, payload) => {
    const proof = proofFor(req);
    if (proof !== null) reply.header(PROOF_HEADER, proof);
    return payload;
  });
  app.addHook('preHandler', async (req, reply) => {
    const p = normalised(req.url);
    const m = req.method.toUpperCase();
    // A recording registers only the copies crew made for it, under this daemon's own repository directory (real paths).
    if (m === 'POST' && p === '/api/v1/repos' && !repoAllowed(req.body, repoDir)) {
      return refuse(reply, 'this repository is not one of the copies made for the recording', 'scratch_repo_not_consented');
    }
    // Settings that move where helpers find sign-ins or what they inherit would undo the isolation the daemon was started with.
    if (m === 'PUT' && p === '/api/v1/settings' && !settingsAllowed(req.body)) {
      return refuse(reply, 'this setting is not changed in a recording\'s throwaway copy', 'scratch_setting_refused');
    }
    // A typed loop must not spend the person's seat quota: a recording starts a bounded number of turns and runs.
    if (m === 'POST' && p !== null && (/^\/api\/v1\/chats\/[^/]+\/messages$/.test(p) || /^\/api\/v1\/sources\/[^/]+\/ask$/.test(p)) && ++used.messages > caps.messages) return refuse(reply, 'this recording has used its chat turns', 'scratch_cap');
    if (m === 'POST' && p === '/api/v1/runs' && ++used.runs > caps.runs) return refuse(reply, 'this recording has used its runs', 'scratch_cap');
    // The REST fixture source: preview then save, nothing else of the connector registry.
    if (m === 'POST' && p === '/api/v1/mcp/servers/preview' && !restPreviewAllowed(req.body, `http://127.0.0.1:${req.socket.localPort}`)) {
      return refuse(reply, 'a recording previews only a REST source on its own fixture (kind rest, the fixture url, no credential)', 'scratch_source_refused');
    }
    if (m === 'POST' && p === '/api/v1/mcp/servers' && !restSaveAllowed(req.body, `http://127.0.0.1:${req.socket.localPort}`)) {
      return refuse(reply, 'a recording saves only the previewed REST fixture source, with no write tool granted', 'scratch_source_refused');
    }
    // Review and export of a demo run the copy already holds (never a new demo run: POST projects/:id/demo stays denied, so
    // no recorder can be started inside a recording). An export spawns ffmpeg, so it spends its own small cap.
    if (m === 'POST' && p !== null && /^\/api\/v1\/runs\/[^/]+\/demo\/export$/.test(p) && ++used.exports > SCRATCH_EXPORT_CAP) return refuse(reply, 'this recording has used its demo exports', 'scratch_cap');
    // An editor pack install: only a fixture crew placed in this daemon's own editor-packs directory.
    if (m === 'POST' && p === '/api/v1/editors') {
      const packs = env[SCRATCH_ENV_EDITOR_PACKS] ?? '';
      if (!editorInstallAllowed(req.body, packs)) return refuse(reply, 'a recording installs only an editor pack crew placed for it', 'scratch_editor_refused');
      const staged = stageEditorPack((req.body as { packRoot: string }).packRoot, join(dirname(packs), 'editor-staging'));
      if (!staged.ok) return refuse(reply, `this editor pack is not one a recording installs (${staged.why})`, 'scratch_editor_refused');
      // The handler installs the validated, hashed copy, never the directory that was checked.
      (req.body as { packRoot: string }).packRoot = staged.root;
      req.log.info({ staged: staged.sha256 }, 'editor pack staged');
    }
    // A demo inside a recording: the daemon's own origin only, read-only, one run of the cap (the same check guards a chat job, in demoLaunch).
    if (m === 'POST' && p !== null && /^\/api\/v1\/projects\/[^/]+\/demo$/.test(p)) {
      const why = scratchNestedDemoRefusal(req.body, req.socket.localPort ?? null);
      if (why !== null) return refuse(reply, why, 'scratch_demo_refused');
      // The run cap is spent in demoLaunch (the one function the route and a chat job share), not here.
    }
    // Schedules, learn schedules, campaigns: on demand only, agent scenarios only, and every run they start spends the run cap.
    if (m === 'PUT' && p !== null && /^\/api\/v1\/(learn\/)?schedules\/[^/]+$/.test(p) && !scheduleAllowed(req.body)) {
      return refuse(reply, 'a recording\'s schedule runs on demand only: save it with "enabled": false', 'scratch_schedule_refused');
    }
    if (m === 'POST' && p !== null && (/^\/api\/v1\/schedules\/[^/]+\/run$/.test(p) || /^\/api\/v1\/learn\/schedules\/[^/]+\/run-now$/.test(p)) && ++used.runs > caps.runs) return refuse(reply, 'this recording has used its runs', 'scratch_cap');
    if (m === 'POST' && p === '/api/v1/campaigns') {
      const n = campaignNodes(req.body);
      if (n === null) return refuse(reply, 'a recording\'s campaign is agent scenarios on named repository copies, at most ' + SCRATCH_CAMPAIGN_NODES + ' runs, with the default helpers', 'scratch_campaign_refused');
      // Resuming a campaign starts nothing new: the engine re-derives the ready set from persisted statuses and never re-runs a
      // completed node (wicked-core lib.rs resume_campaign), so the node count spent here at launch is the whole bill.
      used.runs += n;
      if (used.runs > caps.runs) return refuse(reply, 'this recording has used its runs', 'scratch_cap');
    }
  });
  app.get('/api/v1/scratch/attest', { config: { manifest: { responseType: 'ScratchAttest', statusCodes: [200, 400] } } }, async (req, reply) => {
    const c = (req.query as { c?: unknown }).c;
    if (typeof c !== 'string' || !/^[0-9a-f]{16,64}$/.test(c)) return reply.code(400).send({ error: '`c` is a hex challenge' });
    // The origin is the socket's own, never the Host header the caller chose.
    const origin = `http://127.0.0.1:${req.socket.localPort}`;
    const sig = sign(null, Buffer.from(attestMessage(c, origin, ident.id)), key).toString('base64url');
    return { scratch: true, id: ident.id, origin, auth: 'off', sig };
  });
  // The REST source a recording may add reads these (the daemon's own origin, so no foreign host and no second process).
  app.get(SCRATCH_REST_FIXTURE_PATH + '/openapi.json', async (req) => restFixtureSpec(`http://127.0.0.1:${req.socket.localPort}`));
  app.get(SCRATCH_REST_FIXTURE_PATH + '/tickets', async () => REST_FIXTURE_ROWS);
  const parent = Number(env[SCRATCH_ENV_PARENT]);
  const ttl = Number(env[SCRATCH_ENV_TTL] ?? SCRATCH_DEFAULT_TTL_MS);
  const watcher = Number.isInteger(parent) && parent > 1
    ? setInterval(() => { try { process.kill(parent, 0); } catch { exit(); } }, 5000)
    : null;
  const ttlTimer = Number.isFinite(ttl) && ttl > 0 ? setTimeout(exit, ttl) : null;
  watcher?.unref();
  ttlTimer?.unref();
  app.addHook('onClose', async () => { if (watcher) clearInterval(watcher); if (ttlTimer) clearTimeout(ttlTimer); });
}

/** Whether `origin` answers a fresh challenge with this launch's signature: the recorder's check, run by crew too. */
export async function verifyAttest(origin: string, id: string, pub: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const nonce = randomBytes(16).toString('hex');
    const r = await fetchImpl(`${origin}/api/v1/scratch/attest?c=${nonce}`, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
    if (r.status !== 200) return false;
    const j = (await r.json()) as { id?: unknown; origin?: unknown; auth?: unknown; sig?: unknown };
    if (j.id !== id || j.origin !== origin || j.auth !== 'off' || typeof j.sig !== 'string') return false;
    return verify(null, Buffer.from(attestMessage(nonce, origin, id)), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' }), Buffer.from(j.sig, 'base64url'));
  } catch {
    return false;
  }
}

/**
 * Environment a scratch daemon may inherit: names only. Not a token, key, sign-in directory, crew URL, kubeconfig, Docker
 * socket or agent socket. A cluster context reaches it only when the operator names one made for scratch work
 * (`WICKED_SCRATCH_KUBECONFIG`); otherwise it has no cluster and its seats cannot start. OPERATOR NOTE: cleanup deletes
 * namespaces, cluster roles and bindings, so that context needs cluster-scope delete rights: the daemon (and any seat or script
 * it runs) is a cluster ADMIN on it. Off by default; use a dedicated throwaway cluster context for the seat journey only.
 */
const INHERIT = ['PATH', 'LANG', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'WICKED_ESTATE_BIN', 'WICKED_ESTATE_MCP_EXE', 'WICKED_CREW_SKILLS_SOURCE', 'WICKED_DEMO_DEPS', 'PLAYWRIGHT_BROWSERS_PATH'];

/** The boot estate store crew's child-env helper restores is the real daemon's, never the throwaway one's. */
export function dropBootEstateStore(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  delete env[ESTATE_DB_ENGINE_ENV];
  return env;
}

/**
 * (crew#2276) The container runtime socket a throwaway daemon's own cluster install may use. The operator names it in the
 * PARENT daemon's `WICKED_SCRATCH_DOCKER_HOST` (off by default, next to `WICKED_SCRATCH_KUBECONFIG`); only a local unix socket
 * path is taken (no tcp or ssh endpoint, no `..`). The scratch daemon receives it as `WICKED_SCRATCH_INSTALL_DOCKER_HOST`, which
 * only the install child reads: it is never `DOCKER_HOST` in the daemon's own environment, so no other child inherits it.
 * LIMIT, plainly: this stops INHERITANCE by children, not same-uid inspection. `ps eww` (macOS) and `/proc/<pid>/environ` (Linux) still
 * show the environment block the daemon started with, and seats run as the operator's own user on the host, so a seat with a shell can
 * find the socket today (it is also just the operator's own runtime socket). A seat with a shell is host-trusted at that level.
 */
export const SCRATCH_INSTALL_DOCKER_HOST_ENV = 'WICKED_SCRATCH_INSTALL_DOCKER_HOST';
const DOCKER_SOCKET_RE = /^unix:\/\/\/[A-Za-z0-9._\/@ +-]+$/;
export function validDockerSocket(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 512 && DOCKER_SOCKET_RE.test(v) && !v.split('/').includes('..');
}
// Read once at boot by registerScratchMode and removed from the process environment (as takeSecrets does for the key and the
// control secret), so no child this daemon starts inherits it. Null on an ordinary daemon: it never reaches that install route.
let installDockerHost: string | null = null;
export function scratchInstallDockerHost(): string | null { return installDockerHost; }
/** Cluster cleanup runs only for a daemon given its own cluster AND an explicit context: without a context kubectl would use the real daemon's current one. */
export function clusterCleanupWanted(base: NodeJS.ProcessEnv): boolean {
  return base['WICKED_SCRATCH_KUBECONFIG'] !== undefined && base['WICKED_SCRATCH_K8S_CONTEXT'] !== undefined && base['WICKED_SCRATCH_K8S_CONTEXT'] !== '';
}

export function scratchEnv(base: NodeJS.ProcessEnv, dir: string, ident: { id: string; jwk: JsonWebKey }, parentPid: number, ttlMs: number, control: string, caps = SCRATCH_DEFAULT_CAPS): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of INHERIT) if (base[k] !== undefined) env[k] = base[k];
  // A cluster reaches the daemon only when the operator named BOTH a scratch kubeconfig and its context.
  if (clusterCleanupWanted(base)) {
    env['KUBECONFIG'] = base['WICKED_SCRATCH_KUBECONFIG'];
    env['WICKED_K8S_CONTEXT'] = base['WICKED_SCRATCH_K8S_CONTEXT'];
    if (validDockerSocket(base['WICKED_SCRATCH_DOCKER_HOST'])) env[SCRATCH_INSTALL_DOCKER_HOST_ENV] = base['WICKED_SCRATCH_DOCKER_HOST'];
  }
  Object.assign(env, {
    // Temporary files (an export's ffmpeg staging copy, a clone's scratch space) stay inside the throwaway home, never the host's TMPDIR.
    TMPDIR: join(dir, 'tmp'),
    HOME: join(dir, 'home'), WICKED_HOME: join(dir, 'whome'), WICKED_WORKER_HOME: join(dir, 'worker'),
    WICKED_BUS_DATA_DIR: join(dir, 'bus'), WICKED_BUS_DB: join(dir, 'bus', 'bus.db'),
    WICKED_DEMO_DIR: join(dir, 'demos'), WICKED_RUN_DOCS_DIR: join(dir, 'run-documents'),
    // git and gh find no system or user configuration, no credential helper (the macOS keychain is not tied to HOME), no ssh agent.
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_TERMINAL_PROMPT: '0', GH_CONFIG_DIR: join(dir, 'home', 'gh'), GIT_SSH_COMMAND: '/bin/false',
    [SCRATCH_ENV_KEY]: JSON.stringify(ident.jwk), [SCRATCH_ENV_ID]: ident.id, [SCRATCH_ENV_PARENT]: String(parentPid), [SCRATCH_ENV_TTL]: String(ttlMs),
    [SCRATCH_ENV_REPO_DIR]: join(dir, 'repos'), [SCRATCH_ENV_EDITOR_PACKS]: join(dir, 'editor-packs'), [SCRATCH_ENV_CONTROL]: control, [SCRATCH_ENV_CAPS]: JSON.stringify(caps),
  });
  return env;
}

export interface ScratchHandle {
  id: string; pub: string; origin: string; port: number; pid: number; dir: string; stop: () => Promise<void>;
  /** crew's own call on the daemon, with the control header the page never has. */
  control: (method: string, path: string, body?: unknown) => Promise<Response>;
}

/** `WICKED_SCRATCH_PORT_RANGE=9300-9329` fences the ports a scratch daemon may take (default: any free loopback port). */
export function scratchPortRange(env: NodeJS.ProcessEnv = process.env): [number, number] | null {
  const m = /^(\d{2,5})-(\d{2,5})$/.exec(env['WICKED_SCRATCH_PORT_RANGE'] ?? '');
  if (m === null) return null;
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  return lo >= 1024 && hi >= lo && hi <= 65535 ? [lo, hi] : null;
}

async function freePort(range: [number, number] | null): Promise<number> {
  const tryPort = (port: number): Promise<number> => new Promise((res, rej) => {
    const s = netServer();
    s.once('error', rej);
    s.listen(port, '127.0.0.1', () => { const a = s.address(); const p = typeof a === 'object' && a ? a.port : 0; s.close(() => res(p)); });
  });
  if (range === null) return tryPort(0);
  for (let p = range[0]; p <= range[1]; p++) { try { return await tryPort(p); } catch { /* taken */ } }
  throw new Error(`no free port in WICKED_SCRATCH_PORT_RANGE ${range[0]}-${range[1]}`);
}

/** Directories a scratch daemon owns; removed (with everything in them) when it stops. `logs` and `scratch.json` stay: the receipt's companions. */
const SCRATCH_DIRS = ['editor-packs', 'editor-staging', 'tmp', 'home', 'whome', 'worker', 'bus', 'state', 'state-demos', 'demos', 'run-documents', 'repos'];
const KEEP = new Set(['logs', 'scratch.json']);
/** Remove everything a scratch daemon made, whatever it named it (the daemon adds siblings of its state home), except the receipt's companions. */
async function wipeScratchDir(dir: string): Promise<void> {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  chmodRw(join(dir, 'editor-staging')); // staged packs are read-only; make them removable first
  for (const n of names) if (!KEEP.has(n)) await rm(join(dir, n), { recursive: true, force: true }).catch(() => {});
}
const MAX_LIVE_SCRATCH = 2;
const live = new Set<string>();

export class ScratchCapError extends Error {
  readonly code = 'scratch_cap';
}

/**
 * Start the scratch daemon under `dir` (all of its state lives there) and wait until it proves it is this launch's.
 * At most two live per daemon (a third is refused). A child that exits before it proves itself (a port taken between the
 * pick and the bind) is retried on a new port, up to three times; anything else rejects and kills the child it spawned.
 */
export async function startScratchDaemon(opts: StartOpts): Promise<ScratchHandle> {
  if (live.size >= MAX_LIVE_SCRATCH) throw new ScratchCapError(`at most ${MAX_LIVE_SCRATCH} throwaway Studios run at once: wait for one to finish`);
  live.add(opts.dir);
  try {
    let last: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await startOnce(opts);
      } catch (e) {
        last = e;
        if (!(e instanceof Error) || !/exited/.test(e.message)) break;
      }
    }
    throw last instanceof Error ? last : new Error('the scratch daemon did not start');
  } catch (e) {
    live.delete(opts.dir);
    throw e;
  }
}

interface StartOpts { dir: string; ttlMs?: number; waitMs?: number; cli?: string; env?: NodeJS.ProcessEnv; caps?: { messages: number; runs: number } }

/** The cluster objects a scratch daemon's seats created, named by the hash of its state home: its gateway and run namespaces, its cluster roles and bindings. */
export function clusterNamesOf(listing: { namespaces: string[]; cluster: string[] }, hash: string): { namespaces: string[]; cluster: string[] } {
  return {
    namespaces: listing.namespaces.filter((n) => n === `wicked-sys-w${hash}` || n.startsWith(`wicked-run-w${hash}-`)),
    cluster: listing.cluster.filter((n) => n.includes(`w${hash}`)),
  };
}

/** Best-effort removal of those objects (only when the daemon was given a cluster at all); returns how many were deleted. */
export function clusterCleanup(stateHome: string, kubectl: string, context: string | undefined, kubeconfig: string | undefined, run: (args: string[]) => string | null = (args) => { const r = spawnSync(kubectl, args, { encoding: 'utf8', timeout: 60_000, env: childEnvWithBootEstateDb(process.env) }); return r.status === 0 ? r.stdout : null; }): number {
  const hash = gatewayNamespace(stateHome).slice('wicked-sys-w'.length);
  const ctx = [...(kubeconfig !== undefined ? ['--kubeconfig', kubeconfig] : []), ...(context !== undefined ? ['--context', context] : [])];
  const names = (kinds: string): string[] => (run([...ctx, 'get', kinds, '-o', 'name']) ?? '').split('\n').map((x) => x.trim().replace(/^[^/]+\//, '')).filter(Boolean);
  const found = clusterNamesOf({ namespaces: names('namespaces'), cluster: names('clusterroles,clusterrolebindings') }, hash);
  let n = 0;
  for (const ns of found.namespaces) if (run([...ctx, 'delete', 'namespace', ns, '--wait=false']) !== null) n += 1;
  for (const c of found.cluster) {
    const kind = (run([...ctx, 'get', 'clusterrole', c, '-o', 'name']) ?? '') !== '' ? 'clusterrole' : 'clusterrolebinding';
    if (run([...ctx, 'delete', kind, c]) !== null) n += 1;
  }
  return n;
}

async function startOnce(opts: StartOpts): Promise<ScratchHandle> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' }).x as string;
  const id = randomBytes(12).toString('hex');
  const control = randomBytes(24).toString('hex');
  for (const d of [...SCRATCH_DIRS, 'logs']) mkdirSync(join(opts.dir, d), { recursive: true });
  // git inside the daemon finds this file only: no credential helper, no includes.
  writeFileSync(join(opts.dir, 'gitconfig'), '[credential]\n\thelper =\n[user]\n\tname = Scratch\n\temail = scratch@example.invalid\n', { mode: 0o600 });
  const base = opts.env ?? process.env;
  const port = await freePort(scratchPortRange(base));
  const out = openSync(join(opts.dir, 'logs', 'scratch.log'), 'a', 0o600);
  const env = scratchEnv(base, opts.dir, { id, jwk: privateKey.export({ format: 'jwk' }) }, process.pid, opts.ttlMs ?? SCRATCH_DEFAULT_TTL_MS, control, opts.caps);
  const cli = opts.cli ?? fileURLToPath(new URL('../cli/index.js', import.meta.url));
  const stateHome = join(opts.dir, 'state');
  // The scrubbed environment above goes through crew's child-env helper like every child crew starts (it only removes: the governance
  // and Azure DevOps credentials); the boot estate store the helper restores is this daemon's, never the throwaway one's.
  const childEnv = childEnvWithBootEstateDb(env);
  dropBootEstateStore(childEnv);
  const child: ChildProcess = spawn(process.execPath, [cli, 'serve', '--port', String(port), '--db', join(stateHome, 'core.db')], { env: childEnv, cwd: join(opts.dir, 'home'), stdio: ['ignore', out, out], detached: false });
  const pid = child.pid ?? 0;
  const origin = `http://127.0.0.1:${port}`;
  // What a boot sweep needs to find this daemon again if its parent dies; no secret in it (the public key only).
  writeFileSync(join(opts.dir, 'scratch.json'), JSON.stringify({ pid, port, id, pub, origin, started: Date.now(), cluster: base['WICKED_SCRATCH_KUBECONFIG'] !== undefined }), { mode: 0o600 });
  // The handle is bound to THIS child: once it has exited its pid is never signalled again (the number may be reused).
  let exited = false;
  child.once('exit', () => { exited = true; live.delete(opts.dir); });
  const wipe = async (): Promise<void> => {
    if (clusterCleanupWanted(base)) {
      try { clusterCleanup(stateHome, base['WICKED_KUBECTL'] ?? 'kubectl', base['WICKED_SCRATCH_K8S_CONTEXT'], base['WICKED_SCRATCH_KUBECONFIG']); } catch { /* best effort: the boot sweep tries again */ }
    }
    await wipeScratchDir(opts.dir);
    live.delete(opts.dir);
  };
  const stop = async (): Promise<void> => {
    if (!exited && pid !== 0) {
      if (await verifyAttest(origin, id, pub)) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
      for (let i = 0; i < 50 && !exited; i++) await new Promise((r) => setTimeout(r, 100));
      if (!exited) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
    await wipe();
  };
  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(origin + path, { method, headers: { 'content-type': 'application/json', 'x-wicked-scratch-control': control }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const deadline = Date.now() + (opts.waitMs ?? 90_000);
  while (Date.now() < deadline) {
    if (exited || child.exitCode !== null) { await wipe(); throw new Error(`the scratch daemon exited (${child.exitCode}); see ${join(opts.dir, 'logs', 'scratch.log')}`); }
    if (await verifyAttest(origin, id, pub)) return { id, pub, origin, port, pid, dir: opts.dir, stop, control: call };
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!exited) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  await wipe();
  throw new Error('the scratch daemon did not prove itself in time');
}

/**
 * At daemon boot: every scratch daemon an earlier crew left (its `scratch.json` under `demosRoot/<run>/scratch`) is stopped
 * if, and only if, a process at the recorded pid is still a node daemon listening on the recorded port AND answers the
 * launch's signature check; its files and cluster objects are then removed. A reused pid is never signalled.
 */
export async function sweepScratch(demosRoot: string, env: NodeJS.ProcessEnv = process.env, procOf: (pid: number) => { cmd: string; ports: number[] } | null = processInfo): Promise<number> {
  let swept = 0;
  let runs: string[];
  try { runs = readdirSync(demosRoot); } catch { return 0; }
  for (const run of runs) {
    const dir = join(demosRoot, run, 'scratch');
    let rec: { pid: number; port: number; id: string; pub: string; origin: string; cluster?: boolean };
    try { rec = JSON.parse(readFileSync(join(dir, 'scratch.json'), 'utf8')); } catch { continue; }
    const p = procOf(rec.pid);
    if (p !== null && /node/.test(p.cmd) && /\bserve\b/.test(p.cmd) && p.ports.includes(rec.port) && (await verifyAttest(rec.origin, rec.id, rec.pub))) {
      try { process.kill(rec.pid, 'SIGTERM'); } catch { /* gone */ }
    }
    if (rec.cluster === true && clusterCleanupWanted(env)) {
      try { clusterCleanup(join(dir, 'state'), env['WICKED_KUBECTL'] ?? 'kubectl', env['WICKED_SCRATCH_K8S_CONTEXT'], env['WICKED_SCRATCH_KUBECONFIG']); } catch { /* next boot */ }
    }
    await wipeScratchDir(dir);
    await rm(join(dir, 'scratch.json'), { force: true }).catch(() => {});
    // The fixtures beside launch.json (repository content copied for this recording) go with it.
    await rm(join(demosRoot, run, 'fixtures'), { recursive: true, force: true }).catch(() => {});
    swept += 1;
  }
  return swept;
}

/** The command line and listening ports of a pid (`ps`, `lsof`): null when no such process. */
function processInfo(pid: number): { cmd: string; ports: number[] } | null {
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', env: childEnvWithBootEstateDb(process.env) });
  if (ps.status !== 0 || ps.stdout.trim() === '') return null;
  const ls = spawnSync('lsof', ['-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn', '-P'], { encoding: 'utf8', env: childEnvWithBootEstateDb(process.env) });
  const ports = [...ls.stdout.matchAll(/^n.*:(\d+)$/gm)].map((m) => Number(m[1]));
  return { cmd: ps.stdout.trim(), ports };
}

/** Stop `handle` once `isDone()` says the demo run is over (polled; never keeps the daemon alive). */
export function stopWhenDone(handle: ScratchHandle, isDone: () => Promise<boolean>, everyMs = 30_000): void {
  const t = setInterval(() => {
    void isDone().then((done) => { if (done) { clearInterval(t); void handle.stop(); } }, () => {});
  }, everyMs);
  t.unref();
}
