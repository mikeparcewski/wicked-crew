/**
 * The interactive bridge's way back into an auth-required daemon (crew#2206).
 *
 * The daemon starts `wicked-interactive serve` with `WICKED_CREW_API` set to its own origin. The bridge reads the
 * project (`GET /api/v1/projects/:id`) and registers the document (`POST /api/v1/projects/:id/members`) there, and
 * it sends no Authorization header. Under `WICKED_CREW_AUTH=required` both calls were 401, so no document, deck or
 * page could be created. Changing the bridge is not needed: it builds every URL as `<WICKED_CREW_API><path>`, so the
 * daemon hands it a base that carries a per-spawn capability in its path, `<origin>/_bridge/<key>`.
 *
 * This is crew's one delegation helper (the narrowest form: a user-authorized task hands an internal component a
 * short-lived, project- and action-scoped grant, and the user's authorization stays at the front door). A broader
 * session/delegation system is tracked separately (F12); nothing here widens a credential.
 *
 * The capability is narrow, and every part of it is checked on each request, from the daemon's own memory:
 *  - it is minted for ONE bridge spawn (one docs root) and dies with it: a recycle, a dead pid or a daemon restart
 *    drops it (the key is never written to disk; the sidecar holds only a short hash of it);
 *  - it works only from loopback while the bridge it was minted for is alive;
 *  - the project read and the `interactive.doc` member attach work only WHILE a create for that project is in
 *    flight (re-checked on every call) and then only for what one create makes (a few reads, one attach), so a local
 *    process that dials the bridge's own port gets nothing outside that window;
 *  - a separate video operation may read the derived video palette once as an observer. It cannot read settings,
 *    read the project or attach a document. Both grants start only after front-door authorization;
 *  - the project it is used on must resolve to the SAME docs root the bridge serves, so a bridge for one project
 *    cannot read or attach into another project;
 *  - only the two document-create calls act as a plugin `operator`. Auth off never mints a key.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Actor } from '../core/types.js';

/** The path prefix a bridge's `WICKED_CREW_API` carries. Outside the `/api/v1` guard, stripped before routing. */
export const BRIDGE_PATH_PREFIX = '/_bridge/';

const KEY_RE = /^[a-f0-9]{48}$/;
const PREFIXED = /^\/_bridge\/([^/?#]*)(\/[^?#]*)?/;
/** Every spelling of a bridge key in text a person or a log may see. */
const KEY_IN_TEXT = /\/_bridge\/[A-Za-z0-9._~%-]+/g;

/** The key a request arrived under, set by {@link bridgeRewriteUrl} (keyed by the raw request, never a header). */
const ARRIVED_UNDER = new WeakMap<object, string>();

/** Fastify `rewriteUrl`: route `/_bridge/<key>/<path>` as `/<path>`, remembering the key for the auth hook. */
export function bridgeRewriteUrl(req: { url?: string | undefined }): string {
  const url = req.url ?? '/';
  const split = splitBridgeUrl(url);
  if (split === null) return url;
  ARRIVED_UNDER.set(req, split.key);
  return split.rest;
}

/** The bridge key a request came in under, or undefined when it did not use the bridge prefix. */
export function bridgeKeyOf(raw: object): string | undefined {
  return ARRIVED_UNDER.get(raw);
}

/** What the auth boundary needs to admit a bridge call: the minted keys and the project-to-root map. */
export interface BridgeGate {
  credentials: BridgeCredentials;
  /** True while the bridge serving `root` is a live process (a crashed bridge's key is dead at once). */
  isLive(root: string): boolean;
  /** Where each admitted call is recorded: the user the grant acts for, and the bridge (via) with its spawn id. */
  audit?(user: Actor, detail: Record<string, unknown>): void;
  /** The docs root (the pool key) a project's documents live under, or null for an unknown project. */
  rootFor(projectId: string): Promise<string | null>;
}

const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
/** The two calls a document create makes back (`wicked-interactive` `service/project.js`), by route shape. */
const CALLS: ReadonlySet<string> = new Set(['GET /api/v1/projects/x', 'POST /api/v1/projects/x/members']);

export type BridgeVerdict = { ok: true; user: Actor; spawn: string; paletteProjectId?: string } | { ok: false; status: 401 | 403; error: string };

/** Judge one bridge call from what the daemon itself holds. `route` is the matched route's shape (`:id` as `x`). */
export async function judgeBridgeCall(
  gate: BridgeGate,
  call: { key: string; method: string; route: string; projectId: string; peer: string },
): Promise<BridgeVerdict> {
  const root = gate.credentials.rootOf(call.key);
  if (root === null) return { ok: false, status: 401, error: 'Invalid or unknown token' };
  if (!gate.isLive(root)) {
    gate.credentials.revoke(root);
    return { ok: false, status: 401, error: 'Invalid or unknown token' };
  }
  if (!LOOPBACK.has(call.peer)) return { ok: false, status: 403, error: 'the interactive bridge runs on the daemon\'s own machine' };
  if (call.method === 'GET' && call.route === '/api/v1/appearance/video-palette') {
    // The callback carries no project id. Only a still-live, unambiguous video grant can supply it.
    const video = await gate.credentials.takeVideoPalette(root, (id) => gate.rootFor(id));
    if (video === null || !gate.isLive(root) || gate.credentials.rootOf(call.key) !== root) {
      return { ok: false, status: 403, error: 'the video palette requires an active video operation for this project' };
    }
    return { ok: true, user: video.user, spawn: gate.credentials.spawnIdOf(call.key), paletteProjectId: video.projectId };
  }
  if (!CALLS.has(`${call.method.toUpperCase()} ${call.route}`)) return { ok: false, status: 403, error: 'the interactive bridge may only read its project and attach its documents' };
  let projectRoot: string | null;
  try {
    projectRoot = await gate.rootFor(call.projectId);
  } catch {
    projectRoot = null;
  }
  if (projectRoot !== root) return { ok: false, status: 403, error: 'that project is not the one this interactive bridge serves' };
  const user = gate.credentials.spend(call.projectId, call.method.toUpperCase() === 'GET' ? 'reads' : 'attaches');
  if (user === null) return { ok: false, status: 403, error: 'no document create is in progress for that project' };
  return { ok: true, user, spawn: gate.credentials.spawnIdOf(call.key) };
}

/** True when a failed `fetch` to the bridge never connected (nothing was dispatched, so nothing is running there): its
 *  grant can be released at once instead of running out on its own. Anything else (a timeout, a reset after the
 *  request went out) may still be acting. */
export function neverReachedBridge(err: unknown): boolean {
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH';
}

/** A grant lives for one create: well past a create's own calls, short beside a bridge's life. */
const GRANT_TTL_MS = 120_000;
interface Grant {
  reads: number;
  attaches: number;
  user: Actor;
  expiresAt: number;
}

interface VideoGrant {
  projectId: string;
  user: Actor;
  expiresAt: number;
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/** The scoped identity a bridge's request acts as. */
export const BRIDGE_ACTOR = Object.freeze({ id: 'interactive-bridge', kind: 'plugin', trust: 'operator' } as const);

/** Mask every bridge key in `text` (an error that quotes the base URL the bridge dialled, a log line). */
export function scrubBridgeKey(text: string): string {
  return text.replace(KEY_IN_TEXT, `${BRIDGE_PATH_PREFIX}[redacted]`);
}

/** The key and the daemon path of a `/_bridge/<key>/<path>` URL, or null when it is not one. */
export function splitBridgeUrl(url: string): { key: string; rest: string } | null {
  const m = PREFIXED.exec(url);
  if (m === null) return null;
  const tail = url.slice(m[0].length);
  return { key: m[1] ?? '', rest: `${m[2] ?? '/'}${tail}` };
}

export class BridgeCredentials {
  /** sha256(key) -> docs root. Only the hash is held; a lookup hashes what it was given. */
  private readonly byHash = new Map<string, string>();
  private readonly byRoot = new Map<string, string>();
  /** projectId -> the ONE create in flight through the daemon's own (authenticated) front door, with its budget. */
  private readonly creating = new Map<string, Grant>();
  private readonly video = new Map<string, Set<VideoGrant>>();
  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = GRANT_TTL_MS, private readonly reads = 3) {}

  /**
   * An authenticated document create for `projectId` is now in flight; call the result when it is answered. At most ONE
   * grant is live per project, so a callback is always the one create's and audit names one user. Null when a create
   * of that project is already in flight (the caller answers 409). The grant licenses what one create makes: a few
   * project reads and ONE attach. Once it ends (or expires) the key opens nothing, though the bridge lives on.
   */
  beginCreate(projectId: string, user: Actor): (() => void) | null {
    const live = this.creating.get(projectId);
    if (live !== undefined && live.expiresAt > this.now()) return null;
    const w: Grant = { reads: this.reads, attaches: 1, user, expiresAt: this.now() + this.ttlMs };
    this.creating.set(projectId, w);
    return () => {
      if (this.creating.get(projectId) === w) this.creating.delete(projectId);
    };
  }

  /** Spend one `read` or `attach` from an unexpired grant of `projectId`: the user it acts for, or null. */
  spend(projectId: string, what: 'reads' | 'attaches'): Actor | null {
    const w = this.creating.get(projectId);
    if (w === undefined || w.expiresAt <= this.now() || w[what] <= 0) return null;
    w[what] -= 1;
    return w.user;
  }

  /** One palette fetch, only for this live spawn and only until the authorized cut request finishes. */
  beginVideoPalette(root: string, projectId: string, user: Actor): (() => void) | undefined {
    if (!this.byRoot.has(root)) return undefined;
    const grants = this.video.get(root) ?? new Set<VideoGrant>();
    const grant = { projectId, user, expiresAt: this.now() + this.ttlMs };
    grants.add(grant);
    this.video.set(root, grants);
    return () => {
      grants.delete(grant);
      if (!grants.size && this.video.get(root) === grants) this.video.delete(root);
    };
  }

  /** Concurrent calls by the same person may share a bridge. The callback cannot identify a particular
   *  user, so overlapping users or project bindings must fall back rather than misattribute a read. */
  async takeVideoPalette(root: string, rootFor: BridgeGate['rootFor']): Promise<VideoGrant | null> {
    const grants = this.video.get(root);
    if (grants === undefined) return null;
    const active = (): VideoGrant[] => [...grants].filter((g) => g.expiresAt > this.now());
    const pending = active();
    const first = pending[0];
    if (first === undefined) return null;
    const different = ({ projectId, user }: VideoGrant): boolean =>
      projectId !== first.projectId || user.id !== first.user.id || user.kind !== first.user.kind || user.trust !== first.user.trust;
    if (pending.some(different)) return null;
    try {
      if (await rootFor(first.projectId) !== root) return null;
    } catch {
      return null;
    }
    // Recheck after the asynchronous lookup. Revoked spawns and closed grants cannot donate their read.
    if (this.video.get(root) !== grants || active().some(different)) return null;
    const grant = pending.find((g) => grants.has(g) && g.expiresAt > this.now());
    if (grant === undefined) return null;
    grants.delete(grant);
    return grant;
  }

  /** The short non-secret id of the spawn a key belongs to (what audit names as the bridge). */
  spawnIdOf(key: string): string {
    return sha(key).slice(0, 12);
  }

  /** Mint (replacing any earlier) the key for the bridge of `root`. */
  mint(root: string): string {
    this.revoke(root);
    const key = randomBytes(24).toString('hex');
    const h = sha(key);
    this.byHash.set(h, root);
    this.byRoot.set(root, h);
    return key;
  }

  revoke(root: string): void {
    this.video.delete(root);
    const h = this.byRoot.get(root);
    if (h !== undefined) this.byHash.delete(h);
    this.byRoot.delete(root);
  }

  /** A short non-secret id of the key held for `root` ('none' when there is none): what the sidecar records. */
  idFor(root: string): string {
    const h = this.byRoot.get(root);
    return h === undefined ? 'none' : h.slice(0, 12);
  }

  /** The docs root a presented key was minted for, or null. */
  rootOf(key: string): string | null {
    if (!KEY_RE.test(key)) return null;
    const h = sha(key);
    const root = this.byHash.get(h);
    if (root === undefined) return null;
    const mine = this.byRoot.get(root);
    return mine !== undefined && mine.length === h.length && timingSafeEqual(Buffer.from(mine), Buffer.from(h)) ? root : null;
  }
}

/**
 * `wicked-interactive` writes the base it dialled into a new document's `project.json` (`crew_api`), key included,
 * and nothing reads it back. The daemon rewrites that field to the bare origin, in every document directory under
 * `docsRoot` modified since `sinceMs` (0 = all: a sweep). Keyed on time, not on an answered name, because the bridge
 * may have written the file and then failed. Returns how many files still hold a key (a write that failed), so a
 * caller can retry.
 */
export function scrubRecentBreadcrumbs(docsRoot: string, sinceMs: number): number {
  let entries: string[];
  try {
    entries = readdirSync(docsRoot);
  } catch {
    return 0;
  }
  let left = 0;
  for (const dir of entries) {
    const file = join(docsRoot, dir, 'project.json');
    let crumb: { crew_api?: unknown } | null;
    try {
      if (statSync(file).mtimeMs < sinceMs) continue;
      crumb = JSON.parse(readFileSync(file, 'utf8')) as { crew_api?: unknown } | null;
    } catch {
      continue; // no breadcrumb here (not a document, an unbound one) or unreadable: nothing to scrub
    }
    if (crumb === null || typeof crumb.crew_api !== 'string' || !crumb.crew_api.includes(BRIDGE_PATH_PREFIX)) continue;
    try {
      crumb.crew_api = crumb.crew_api.slice(0, crumb.crew_api.indexOf(BRIDGE_PATH_PREFIX));
      writeFileSync(file, `${JSON.stringify(crumb, null, 2)}\n`, 'utf8');
    } catch {
      left += 1;
    }
  }
  return left;
}

/** Scrub now and again after 1, 5, 15, 60 s and past the longest grant (a dropped create's): a late write, a failed write. */
export function scrubWithRetries(docsRoot: string, sinceMs: number): void {
  scrubRecentBreadcrumbs(docsRoot, sinceMs);
  for (const ms of [1_000, 5_000, 15_000, 60_000, GRANT_TTL_MS + 5_000]) setTimeout(() => void scrubRecentBreadcrumbs(docsRoot, sinceMs), ms).unref();
}

/** Every key left in a docs root: the root itself and each per-project partition under it. At boot, and whenever a
 *  bridge starts or exits, so a crash or a failed cleanup never leaves a key behind for long. */
export function sweepStaleKeys(defaultRoot: string): void {
  scrubRecentBreadcrumbs(defaultRoot, 0);
  let parts: string[] = [];
  try {
    parts = readdirSync(join(defaultRoot, 'projects'));
  } catch {
    /* no partitions */
  }
  for (const p of parts) scrubRecentBreadcrumbs(join(defaultRoot, 'projects', p), 0);
}
