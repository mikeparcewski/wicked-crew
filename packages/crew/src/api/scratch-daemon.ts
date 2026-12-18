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

import { spawn, type ChildProcess } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type JsonWebKey } from 'node:crypto';
import { createServer as netServer } from 'node:net';
import { mkdirSync, openSync, realpathSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { resolveAuthMode } from './auth.js';
import { ADVANCED_ENV_KEYS } from '../core/env-settings.js';

/** The message the scratch daemon signs: bound to the recorder's nonce, the daemon's own origin and the launch id. */
export function attestMessage(nonce: string, origin: string, id: string): string {
  return `wicked-scratch|${nonce}|${origin}|${id}`;
}

export const SCRATCH_ENV_KEY = 'WICKED_SCRATCH_KEY';
export const SCRATCH_ENV_ID = 'WICKED_SCRATCH_ID';
export const SCRATCH_ENV_PARENT = 'WICKED_SCRATCH_PARENT_PID';
export const SCRATCH_ENV_TTL = 'WICKED_SCRATCH_TTL_MS';
/** JSON array of the repositories the person consented to on the plan: the only sources a scratch `POST /repos` may register. */
export const SCRATCH_ENV_REPOS = 'WICKED_SCRATCH_REPOS';
export const SCRATCH_DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;

/** Refused on a scratch daemon even for a write (kept in step with the recorder guard's SCRATCH_DENY). */
export const SCRATCH_DENY: ReadonlyArray<RegExp> = [
  /^\/api\/v1\/auth(\/|$)/,
  /^\/api\/v1\/seats\/[^/]+\/(login|logout|login-callback|container-login|container-logout)$/,
  /^\/api\/v1\/local-models\/[^/]+\/secret$/,
  /^\/api\/v1\/mcp\/(servers|oauth|call|registry|ask)(\/|$)/,
  /^\/api\/v1\/terminals(\/|$)/,
  /^\/api\/v1\/system\/(restart|cluster|seat-images)(\/|$)/,
  /^\/api\/v1\/editors(\/|$)/,
  /^\/api\/v1\/sources\/web\/install$/,
  /^\/api\/v1\/skills\/(publish|[^/]+\/(files|replace)|support)(\/|$)/,
  /^\/api\/v1\/(projects\/[^/]+\/demo|runs\/[^/]+\/(demo|walkthrough))(\/|$)/,
  /^\/oauth(\/|$)/,
  /^\/api\/v1\/runs\/[^/]+\/(deliver|redeliver|tracker-actions)$/,
  /^\/api\/v1\/projects\/[^/]+\/product\/publish$/,
];
/** The route families a scratch daemon takes writes on (the recorder guard's SCRATCH_ALLOW, kept in step): Studio's own flows. */
export const SCRATCH_ALLOW = /^\/api\/v1\/(apps|campaigns|chats|decisions|desk|governance|insights|knowledge|learn|linked-issues|memory|persona|plans|projects|proposals|repos|runs|schedules|settings|sources|standing-orders|testing|watch|deliveries|voice\/dashboard|workflows\/catalog|mcp\/(policies\/preview|approvals|tools))(\/|$)/;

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

/** Whether a `PUT /settings` body touches nothing about credentials, roots, inheritance or execution (an unknown shape is refused). */
export function settingsAllowed(body: unknown): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  return Object.keys(body as Record<string, unknown>).every((k) => !ADVANCED_ENV_KEYS.includes(k as never) && k !== 'worker_config_root' && !/(root|home|path|dir|exec|inherit|env|token|secret|key|command|bin|cli|seat|credential)/i.test(k));
}

/**
 * Whether a `POST /repos` body registers only what the person consented to. A git URL must be one named exactly and may
 * carry no destination (crew picks it inside the scratch daemon); a directory must resolve, symlinks followed, to a
 * directory inside a consented directory (compared as real paths, not strings); `create` makes an empty repository in the
 * daemon's own apps root and takes neither.
 */
export function repoAllowed(body: unknown, consented: readonly string[]): boolean {
  if (body === null || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  const url = b['gitUrl'];
  const root = b['rootPath'];
  if (b['create'] === true) return url === undefined && root === undefined;
  if (typeof url === 'string') return root === undefined && consented.includes(url);
  if (typeof root !== 'string' || !root.startsWith('/')) return false;
  let real: string;
  try { real = realpathSync(root); if (!statSync(real).isDirectory()) return false; } catch { return false; }
  return consented.some((c) => {
    if (!c.startsWith('/')) return false;
    try { const rc = realpathSync(c); return real === rc || real.startsWith(rc.endsWith(sep) ? rc : rc + sep); } catch { return false; }
  });
}

export interface ScratchIdentity { id: string; privateJwk: JsonWebKey; pub: string }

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
  if (ident === null) return;
  const key = createPrivateKey({ key: ident.privateJwk, format: 'jwk' });
  app.addHook('onRequest', async (req, reply) => {
    const m = req.method.toUpperCase();
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return;
    const p = normalised(req.url);
    if (p === null || SCRATCH_DENY.some((re) => re.test(p)) || !SCRATCH_ALLOW.test(p)) {
      return reply.code(403).send({ error: 'refused on a scratch daemon (a recording\'s throwaway copy): credentials, terminals, code installs and daemon control stay with the real daemon', code: 'scratch_refused' });
    }
  });
  // A write's answer vouches for its origin: the recorder sends a nonce and checks this signature on the answer, so a write
  // that landed on some other daemon (a swapped port) is caught and fails the take.
  app.addHook('onSend', async (req, reply, payload) => {
    const n = req.headers['x-wicked-scratch-nonce'];
    if (typeof n === 'string' && /^[0-9a-f]{16,64}$/.test(n)) {
      reply.header('x-wicked-scratch-proof', sign(null, Buffer.from(`wicked-scratch-write|${n}|http://127.0.0.1:${req.socket.localPort}|${ident.id}`), key).toString('base64url'));
    }
    return payload;
  });
  // A recording must not read the person's disk or clone whatever a scenario names: `POST /repos` registers only a
  // repository the person consented to (exact git URL, or a path inside a consented directory).
  let consented: string[] = [];
  try { const j = JSON.parse(env[SCRATCH_ENV_REPOS] ?? '[]') as unknown; consented = Array.isArray(j) ? j.filter((x): x is string => typeof x === 'string') : []; } catch { consented = []; }
  app.addHook('preHandler', async (req, reply) => {
    const p = normalised(req.url);
    const m = req.method.toUpperCase();
    if (m === 'POST' && p === '/api/v1/repos' && !repoAllowed(req.body, consented)) {
      return reply.code(403).send({ error: 'this repository is not one the recording was set up with', code: 'scratch_repo_not_consented' });
    }
    // Settings that move where helpers find sign-ins or what they inherit would undo the isolation the daemon was started with.
    if (m === 'PUT' && p === '/api/v1/settings' && !settingsAllowed(req.body)) {
      return reply.code(403).send({ error: 'this setting is not changed in a recording\'s throwaway copy', code: 'scratch_setting_refused' });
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

/** Environment a scratch daemon may inherit: names only, never a token, key, sign-in directory or crew URL. */
const INHERIT = ['PATH', 'LANG', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'WICKED_ESTATE_BIN', 'WICKED_ESTATE_MCP_EXE', 'WICKED_CREW_SKILLS_SOURCE', 'WICKED_DEMO_DEPS', 'PLAYWRIGHT_BROWSERS_PATH', 'DOCKER_HOST', 'KUBECONFIG', 'WICKED_K8S_CONTEXT'];

export function scratchEnv(base: NodeJS.ProcessEnv, dir: string, ident: { id: string; jwk: JsonWebKey }, parentPid: number, ttlMs: number, repos: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of INHERIT) if (base[k] !== undefined) env[k] = base[k];
  Object.assign(env, {
    HOME: join(dir, 'home'), WICKED_HOME: join(dir, 'whome'), WICKED_WORKER_HOME: join(dir, 'worker'),
    WICKED_BUS_DATA_DIR: join(dir, 'bus'), WICKED_BUS_DB: join(dir, 'bus', 'bus.db'),
    WICKED_DEMO_DIR: join(dir, 'demos'), WICKED_RUN_DOCS_DIR: join(dir, 'run-documents'),
    [SCRATCH_ENV_KEY]: JSON.stringify(ident.jwk), [SCRATCH_ENV_ID]: ident.id, [SCRATCH_ENV_PARENT]: String(parentPid), [SCRATCH_ENV_TTL]: String(ttlMs), [SCRATCH_ENV_REPOS]: JSON.stringify(repos),
  });
  return env;
}

export interface ScratchHandle { id: string; pub: string; origin: string; port: number; pid: number; dir: string; stop: () => Promise<void> }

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

/** Directories a scratch daemon owns; removed (with everything in them) when it stops. `logs` stays: the request log is the receipt's companion. */
const SCRATCH_DIRS = ['home', 'whome', 'worker', 'bus', 'state', 'state-demos', 'demos', 'run-documents'];

/**
 * Start the scratch daemon under `dir` (all of its state lives there) and wait until it proves it is this launch's.
 * A child that exits before it proves itself (a port taken between the pick and the bind) is retried on a new port, up
 * to three times; anything else rejects and kills the child it spawned.
 */
export async function startScratchDaemon(opts: { dir: string; repos?: string[]; ttlMs?: number; waitMs?: number; cli?: string; env?: NodeJS.ProcessEnv }): Promise<ScratchHandle> {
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
}

async function startOnce(opts: { dir: string; repos?: string[]; ttlMs?: number; waitMs?: number; cli?: string; env?: NodeJS.ProcessEnv }): Promise<ScratchHandle> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' }).x as string;
  const id = randomBytes(12).toString('hex');
  for (const d of [...SCRATCH_DIRS, 'logs']) mkdirSync(join(opts.dir, d), { recursive: true });
  const port = await freePort(scratchPortRange(opts.env ?? process.env));
  const out = openSync(join(opts.dir, 'logs', 'scratch.log'), 'a', 0o600);
  const env = scratchEnv(opts.env ?? process.env, opts.dir, { id, jwk: privateKey.export({ format: 'jwk' }) }, process.pid, opts.ttlMs ?? SCRATCH_DEFAULT_TTL_MS, opts.repos ?? []);
  const cli = opts.cli ?? fileURLToPath(new URL('../cli/index.js', import.meta.url));
  const child: ChildProcess = spawn(process.execPath, [cli, 'serve', '--port', String(port), '--db', join(opts.dir, 'state', 'core.db')], { env, cwd: join(opts.dir, 'home'), stdio: ['ignore', out, out], detached: false });
  const pid = child.pid ?? 0;
  const origin = `http://127.0.0.1:${port}`;
  // The handle is bound to THIS child: once it has exited its pid is never signalled again (the number may be reused).
  let exited = false;
  child.once('exit', () => { exited = true; });
  const removeFiles = async (): Promise<void> => { for (const d of SCRATCH_DIRS) await rm(join(opts.dir, d), { recursive: true, force: true }).catch(() => {}); };
  const stop = async (): Promise<void> => {
    if (!exited && pid !== 0) {
      if (await verifyAttest(origin, id, pub)) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
      for (let i = 0; i < 50 && !exited; i++) await new Promise((r) => setTimeout(r, 100));
      if (!exited) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
    await removeFiles();
  };
  const deadline = Date.now() + (opts.waitMs ?? 90_000);
  while (Date.now() < deadline) {
    if (exited || child.exitCode !== null) { await removeFiles(); throw new Error(`the scratch daemon exited (${child.exitCode}); see ${join(opts.dir, 'logs', 'scratch.log')}`); }
    if (await verifyAttest(origin, id, pub)) return { id, pub, origin, port, pid, dir: opts.dir, stop };
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!exited) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  await removeFiles();
  throw new Error('the scratch daemon did not prove itself in time');
}

/** Stop `handle` once `isDone()` says the demo run is over (polled; never keeps the daemon alive). */
export function stopWhenDone(handle: ScratchHandle, isDone: () => Promise<boolean>, everyMs = 30_000): void {
  const t = setInterval(() => {
    void isDone().then((done) => { if (done) { clearInterval(t); void handle.stop(); } }, () => {});
  }, everyMs);
  t.unref();
}
