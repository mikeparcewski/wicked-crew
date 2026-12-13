/**
 * The crew TOKEN API (settings slice C3): `POST|GET /api/v1/auth/tokens` and `DELETE /api/v1/auth/tokens/:id`.
 * An admin HUMAN mints a bearer (shown once), lists the tokens (label, actor, created, last used) and revokes one,
 * without editing `tokens.json` by hand. Only the sha256 is stored (`auth.ts` `tokenHash`); a bearer is never written,
 * logged or audited, and a list never carries a hash (the `id` is a 16-hex prefix of it, enough to name one entry).
 *
 * `TokenStore` owns the file and the verifier's view of it:
 *  - a mutation is serialised in this process, re-reads the file at the point of use (a hand edit is merged, never
 *    clobbered), writes a 0600 temp file and renames it over `tokens.json`, then updates the in-memory set;
 *  - the verifier asks the store, which re-reads the file when its stat changes (a CLI mint or a hand edit is live with
 *    no restart). A read that fails keeps the PREVIOUS set and refuses mutations; a missing file is an empty set (every
 *    request 401s: fail closed);
 *  - nothing is read or written until a person uses it: in local mode (auth off) the store is idle and `tokens.json` is
 *    not created.
 * Not covered: two daemons on one file, and a CLI mint racing a daemon mint (one writer at a time; the CLI is for the
 * first token). `lastUsed` is in memory (a write per request would be worse); it resets on a restart.
 */

import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Actor, TrustLevel } from '../core/types.js';
import { API_PREFIX } from './api-prefix.js';
import type { AuditLog } from './audit.js';
import { extractToken, parseTokenFile, tokenHash, trustAtLeast, type TokenFileEntry } from './auth.js';

export const MAX_TOKENS = 200;
export const MAX_LABEL = 64;
/** Mints per window: an admin script looping would otherwise fill the file. */
export const MINTS_PER_MINUTE = 10;
const ID_RE = /^[A-Za-z0-9._@:-]{1,128}$/;

export class TokenError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export interface TokenView {
  id: string;
  label: string;
  actor: { id: string; kind: string; trust: string };
  created: string | null;
  lastUsed: string | null;
  /** In the file without a `created` stamp: written by hand, not by this API. */
  managedOutside: boolean;
}

export interface MintInput {
  label: string;
  trust?: TrustLevel;
  kind?: 'human' | 'agent';
  actorId?: string;
}

type Raw = TokenFileEntry & { created?: string };

interface Fstat {
  mtimeMs: number;
  size: number;
  ino: number;
  mode: number;
}

const idOf = (sha: string): string => sha.slice(0, 16);
const isHumanAdmin = (r: Raw): boolean => r.actor.kind === 'human' && r.actor.trust === 'admin';

/** A live WebSocket authenticated with a token: closed (1008) the moment that token leaves the set. */
export interface BoundSocket {
  close(code?: number, reason?: string): void;
  /** Destroys the connection at once: a polite close still lets a client that never answers it keep sending for up to 30 s. */
  terminate(): void;
  once(event: 'close', cb: () => void): unknown;
}

export interface TokenStoreOptions {
  now?: () => number;
  /** Test seam: runs after the temp file is written, before the rename (a crash here must leave the old file). */
  beforeRename?: () => void;
}

export class TokenStore {
  private raw: Raw[] = [];
  private entries = new Map<string, Actor>();
  private sig: string | null = null;
  /** Why the file on disk could not be read; mutations refuse while set (never overwrite what we cannot parse). */
  private broken: string | null = null;
  private readonly lastUsed = new Map<string, number>();
  private chain: Promise<unknown> = Promise.resolve();
  private mints: number[] = [];
  /** Top-level keys of a hand-written file other than `version`/`tokens`, kept on rewrite. */
  private extra: Record<string, unknown> = {};
  private readonly sockets = new Map<string, Set<BoundSocket>>();
  private readonly now: () => number;

  constructor(readonly path: string, private readonly warn: (msg: string) => void, private readonly opts: TokenStoreOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  /** Required mode, at boot: a present-but-malformed file fails the boot; a missing one warns and is an empty set. */
  loadAtBoot(): void {
    const st = this.stat();
    if (st === 'absent') {
      this.warn(
        `[auth] required mode with NO token file at ${this.path} — every /api/v1 and /ws request will 401 ` +
          `until a token is minted (Settings, or \`wicked-crew token create\`; docs/auth.md § "Workload tokens")`,
      );
      return;
    }
    if (st === null) throw new Error(`[auth] cannot read token file ${this.path}`);
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      this.warn(`[auth] ${this.path} is group/world-accessible (mode ${(st.mode & 0o777).toString(8)}) — chmod 600 recommended`);
    }
    const json = readFileSync(this.path, 'utf8');
    this.apply(json, this.sigOf(st)); // throws on a malformed file: fail closed
  }

  private sigOf(st: { mtimeMs: number; size: number; ino: number }): string {
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  }

  private stat(): 'absent' | Fstat | null {
    try {
      return statSync(this.path) as Fstat;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : null;
    }
  }

  private apply(json: string, sig: string): void {
    const map = parseTokenFile(json, this.path);
    const { tokens, version: _v, ...extra } = JSON.parse(json) as { tokens: Raw[]; version?: unknown } & Record<string, unknown>;
    void _v;
    this.raw = tokens;
    this.extra = extra;
    this.entries = map;
    this.sig = sig;
    this.broken = null;
    this.closeRevoked();
  }

  /** Bind a socket to the token it authenticated with; it is closed when that token is revoked or removed by a reload. */
  bind(hash: string, socket: BoundSocket): void {
    this.refresh();
    if (!this.entries.has(hash)) {
      endSocket(socket);
      return;
    }
    let set = this.sockets.get(hash);
    if (set === undefined) this.sockets.set(hash, (set = new Set()));
    set.add(socket);
    socket.once('close', () => {
      set.delete(socket);
      if (set.size === 0 && this.sockets.get(hash) === set) this.sockets.delete(hash);
    });
  }

  private closeRevoked(): void {
    for (const [hash, set] of [...this.sockets]) {
      if (this.entries.has(hash)) continue;
      this.sockets.delete(hash);
      for (const sock of set) {
        endSocket(sock);
      }
    }
  }

  /** Why the last reload failed (the previous set is still in force), without a path or a secret; null when fine. */
  reloadError(): string | null {
    this.refresh();
    return this.broken === null ? null : this.broken.split(this.path).join('tokens.json');
  }

  /** Re-read when the file changed. Never throws: a failure keeps the previous set and marks the store broken. */
  refresh(): void {
    const st = this.stat();
    if (st === 'absent') {
      if (this.sig !== 'absent') {
        this.raw = [];
        this.entries = new Map();
        this.sig = 'absent';
        this.broken = null;
        this.closeRevoked();
      }
      return;
    }
    if (st === null) {
      this.fail('cannot stat the token file');
      return;
    }
    const sig = this.sigOf(st);
    if (sig === this.sig) return;
    try {
      this.apply(readFileSync(this.path, 'utf8'), sig);
    } catch (err) {
      this.sig = sig;
      this.fail(err instanceof Error ? err.message : String(err));
    }
  }

  private fail(why: string): void {
    if (this.broken !== why) this.warn(`[auth] token file reload failed, keeping the previous set: ${why}`);
    this.broken = why;
  }

  /** The verifier's lookup. */
  verify(token: string): Actor | null {
    this.refresh();
    const hash = tokenHash(token);
    const actor = this.entries.get(hash) ?? null;
    if (actor !== null) this.lastUsed.set(hash, this.now());
    return actor;
  }

  list(currentToken: string | null = null): { tokens: Array<TokenView & { current: boolean }>; max: number; reload_error: string | null } {
    this.refresh();
    const cur = currentToken === null ? null : tokenHash(currentToken);
    return {
      max: MAX_TOKENS,
      reload_error: this.reloadError(),
      tokens: this.raw.map((r) => ({ ...this.view(r), current: cur === r.sha256 })),
    };
  }

  private view(r: Raw): TokenView {
    const used = this.lastUsed.get(r.sha256);
    return {
      id: idOf(r.sha256),
      label: r.label ?? '',
      actor: { id: r.actor.id, kind: r.actor.kind, trust: r.actor.trust },
      created: r.created ?? null,
      lastUsed: used === undefined ? null : new Date(used).toISOString(),
      managedOutside: r.created === undefined,
    };
  }

  private serial<T>(fn: () => T): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Re-read at the point of use; refuse to build on a file we could not parse. */
  private fresh(): void {
    this.refresh();
    if (this.broken !== null) throw new TokenError(500, 'tokens_unreadable', 'the token file cannot be read, so it was not changed (the previous set is still in force)');
  }

  mint(input: MintInput): Promise<{ token: string; entry: TokenView }> {
    return this.serial(() => {
      this.fresh();
      const label = input.label;
      const kind = input.kind ?? 'human';
      const trust = input.trust ?? 'operator';
      if (kind === 'agent' && trust === 'admin') throw new TokenError(400, 'agent_admin', 'an agent token is observer or operator, never admin');
      if (this.raw.length >= MAX_TOKENS) throw new TokenError(409, 'token_limit', `at most ${MAX_TOKENS} tokens; revoke one first`);
      const t = this.now();
      this.mints = this.mints.filter((m) => t - m < 60_000);
      if (this.mints.length >= MINTS_PER_MINUTE) throw new TokenError(429, 'rate_limited', `at most ${MINTS_PER_MINUTE} tokens a minute`);
      const token = `wck_${randomBytes(32).toString('base64url')}`;
      const rec: Raw = {
        sha256: tokenHash(token),
        actor: { id: input.actorId ?? slug(label), kind, trust },
        label,
        created: new Date(t).toISOString(),
      };
      this.commit([...this.raw, rec]);
      this.mints.push(t);
      return { token, entry: this.view(rec) };
    });
  }

  revoke(id: string): Promise<TokenView> {
    return this.serial(() => {
      this.fresh();
      const hit = this.raw.filter((r) => idOf(r.sha256) === id);
      if (hit.length !== 1) throw new TokenError(404, 'not_found', 'no such token');
      const target = hit[0]!;
      if (isHumanAdmin(target) && this.raw.filter(isHumanAdmin).length === 1) {
        throw new TokenError(409, 'last_admin', 'this is the last admin token: mint another admin token first, or nobody can manage tokens');
      }
      const view = this.view(target);
      this.commit(this.raw.filter((r) => r !== target));
      this.lastUsed.delete(target.sha256);
      return view;
    });
  }

  /** temp + fsync + rename, 0600; memory changes only after the rename succeeded. */
  private commit(next: Raw[]): void {
    try {
      if (lstatSync(this.path).isSymbolicLink()) {
        throw new TokenError(500, 'tokens_path_symlink', 'the token file is a symlink; it was not replaced (point WICKED_CREW_TOKENS at the real file)');
      }
    } catch (err) {
      if (err instanceof TokenError) throw err; // ENOENT: a new file
    }
    const body = `${JSON.stringify({ ...this.extra, version: 1, tokens: next }, null, 2)}\n`;
    parseTokenFile(body, this.path); // never write a file we would refuse to read
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        writeSync(fd, body);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.opts.beforeRename?.();
      renameSync(tmp, this.path);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* never created, or already gone */
      }
      throw new TokenError(500, 'write_failed', `the token file was not changed (${err instanceof Error ? err.message : String(err)})`);
    }
    this.raw = next;
    this.entries = parseTokenFile(body, this.path);
    const st = this.stat();
    this.sig = st === 'absent' || st === null ? null : this.sigOf(st);
    this.closeRevoked();
  }
}

/** Say why (1008), then kill the connection: a revoked token's session ends NOW, not when the peer acknowledges. */
function endSocket(sock: BoundSocket): void {
  try {
    sock.close(1008, 'token revoked');
  } catch {
    /* already closing */
  }
  try {
    sock.terminate();
  } catch {
    /* already gone */
  }
}

function slug(label: string): string {
  const s = label.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return s === '' || s === 'local' ? 'token' : s;
}

/** Validate a mint body: the one place a caller's words become an actor. */
export function parseMint(body: unknown): MintInput {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const bad = (m: string): never => {
    throw new TokenError(400, 'invalid', m);
  };
  const label = typeof b['label'] === 'string' ? b['label'].trim() : '';
  if (label === '' || label.length > MAX_LABEL || /[\u0000-\u001f\u007f]/.test(label)) bad(`label: 1 to ${MAX_LABEL} printable characters`);
  const out: MintInput = { label };
  if (b['trust'] !== undefined) {
    if (b['trust'] !== 'observer' && b['trust'] !== 'operator' && b['trust'] !== 'admin') bad("trust: 'observer' | 'operator' | 'admin'");
    out.trust = b['trust'] as TrustLevel;
  }
  if (b['kind'] !== undefined) {
    if (b['kind'] !== 'human' && b['kind'] !== 'agent') bad("kind: 'human' | 'agent'");
    out.kind = b['kind'] as 'human' | 'agent';
  }
  if (b['actor'] !== undefined) {
    const a = b['actor'];
    if (typeof a !== 'string' || !ID_RE.test(a) || a === 'local' || a.startsWith('plugin:')) bad('actor: 1 to 128 of A-Z a-z 0-9 . _ @ : - (not "local")');
    out.actorId = a as string;
  }
  return out;
}

export interface AuthTokenRouteDeps {
  store: TokenStore | null;
  audit: Pick<AuditLog, 'record'>;
  actorOf: (req: FastifyRequest) => Actor;
  mode: 'required' | 'off';
}

const V = API_PREFIX;

/** Admin and human, judged here as well as in the auth hook (defence in depth: no route is one config line from open). */
function allowed(reply: FastifyReply, actor: Actor): boolean {
  if (actor.kind === 'human' && trustAtLeast(actor, 'admin')) return true;
  void reply.code(403).send({ error: `tokens are managed by a human admin; you are ${actor.kind}/${actor.trust}`, code: 'human_only' });
  return false;
}

export function registerAuthTokenRoutes(app: FastifyInstance, deps: AuthTokenRouteDeps): void {
  const fail = (reply: FastifyReply, err: unknown): FastifyReply => {
    if (err instanceof TokenError) return reply.code(err.status).send({ error: err.message, code: err.code });
    return reply.code(500).send({ error: 'token request failed', code: 'internal' });
  };
  const unmanaged = (reply: FastifyReply): FastifyReply =>
    reply.code(409).send({ error: 'this daemon was started with its own identity source; tokens are not managed here', code: 'tokens_unmanaged' });

  app.get(`${V}/auth/tokens`, async (req, reply) => {
    if (!allowed(reply, deps.actorOf(req))) return reply;
    if (deps.store === null) return unmanaged(reply);
    return { ...deps.store.list(extractToken(req, `${V}/auth/tokens`)), authMode: deps.mode };
  });

  app.post(`${V}/auth/tokens`, { bodyLimit: 4096 }, async (req, reply) => {
    const actor = deps.actorOf(req);
    if (!allowed(reply, actor)) return reply;
    if (deps.store === null) return unmanaged(reply);
    try {
      const { token, entry } = await deps.store.mint(parseMint(req.body));
      deps.audit.record('auth.token.mint', actor, { detail: { id: entry.id, label: entry.label, actor: entry.actor } });
      // The one time the bearer exists outside the requester's hands: not cacheable.
      return reply.code(201).header('Cache-Control', 'no-store').send({ token, entry });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>(`${V}/auth/tokens/:id`, async (req, reply) => {
    const actor = deps.actorOf(req);
    if (!allowed(reply, actor)) return reply;
    if (deps.store === null) return unmanaged(reply);
    try {
      const entry = await deps.store.revoke(req.params.id);
      deps.audit.record('auth.token.revoke', actor, { detail: { id: entry.id, label: entry.label, actor: entry.actor } });
      return { revoked: entry };
    } catch (err) {
      return fail(reply, err);
    }
  });
}
