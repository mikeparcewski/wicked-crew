/**
 * `/api/v1/projects/:projectId/interactive/*` — crew reverse-proxies the wicked-interactive
 * bridge (DES-MERGE-001 §5.3, §7.2; slice 1).
 *
 * Most traffic is pure transport: interactive's
 * HTTP surface becomes reachable through crew's OWN origin, so the studio client never learns a
 * second origin, never needs CORS, and never carries a bridge port literal — ADR-0022's dynamic
 * port is honored rather than worked around, and the bridge stops being browser-reachable at all.
 *
 * The path encodes the project (§7.2) because the ROOT is per project — an explicit setting, or
 * the project's own partition of the default root (crew#472, `bridge-root.ts`): the same proxy
 * mount serves N interactive instances, one bridge per resolved root.
 *
 * Two things are deliberately hand-rolled over `node:http` rather than delegated to `fetch`:
 *
 *  1. UNBUFFERED STREAMING BOTH WAYS, except HTML documents (guarded below). Interactive's generation surface is SSE;
 *     buffering turns a live narration into a single blob delivered at stream close. Piping raw
 *     sockets keeps every chunk flowing as it arrives, in both directions.
 *  2. VERBATIM FORWARDING. The path remainder and query string are taken from `req.raw.url`,
 *     not from Fastify's decoded wildcard param, so percent-encoding survives the hop intact.
 *
 * Agent-authored HTML documents are also buffered (bounded), decoded and served with the editor WebRTC guard and a
 * closed network policy (#1277). Downloads remain the person's file, never rewritten; SSE remains unbuffered.
 *
 * The doc CREATE exception (acceptance finding F-046): `POST <prefix>/api/docs` is read before it is forwarded,
 * because two things the bridge cannot do have
 * to happen at the daemon: (a) a document may name the repository (or repositories) it is ABOUT
 * (`repo_ref` / `repo_refs`), which only crew can validate against the project's members and
 * only crew can remember — the bridge's create wire builds `doc.created` explicitly and never
 * echoes a field it does not know; and (b) a print/A4 brief with no `style` must reach the
 * bridge's print instructions, so an absent style is inferred from the brief's format words. A
 * named repo the project does not have is a 400 with nothing created (the bridge never sees the
 * request); the refs are stripped from the forwarded body; the binding is recorded from the
 * bridge's create answer (`name`) as a `crew-grounding.json` sidecar beside the new doc's
 * `versions.json` under this project's docs root, for the draft/demo seams (`doc-grounding.ts`).
 * The create response is small JSON, so it is buffered — SSE never rides this route.
 */

import type { Actor } from '../core/types.js';
import { scrubBridgeKey, scrubWithRetries } from './bridge-credential.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { InteractiveDocCreateRequest } from 'wicked-crew-api-types';
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { documentCsp, INLINE_ONLY_POLICY, requestOrigin } from '../editors/csp.js';
import { guardBundle, MAX_INLINE_SCRIPTS } from '../editors/webrtc-guard.js';
import { API_PREFIX } from '../api/api-prefix.js';
import { LOCAL_ACTOR } from '../api/auth.js';
import { rosterForActor } from '../api/host-program.js';
import { FRAME_DOC, FRAME_GRANT_TTL_MS, FRAME_PATH, FRAME_VERSION, mintFrameGrant, withoutGrant } from './frame-grant.js';
import { keepFrameGuard } from '../api/frame-guard.js';
import { internalErrorBody, sanitizeServerErrorBody } from '../api/server-error-body.js';
import type { CoreAdapter } from '../core/adapter.js';
import { DEFAULT_PROJECT_ID } from '../projects/default-project.js';
import type { ProjectSettingsStore } from '../projects/settings.js';
import { BridgeUnavailableError, InteractiveBridgePool, type LiveBridge } from './bridge-pool.js';
import {
  inferDocStyle,
  isDocStyle,
  matchingRepos,
  parseRepoRefs,
  projectRepoCandidates,
  spelledRefs,
  type DocGroundingStore,
} from './doc-grounding.js';
import { projectDocsRoot } from './project-root.js';
import { CHAT_POSTED, DEMO_DOC_MOVED_MESSAGE, WORKING_DOC_REFUSED_MESSAGE, isAnswerableDocKind, isIterationAsk, isWorkingDoc, readDocHead } from './chat-events.js';
import { DOC_NAME } from './draft-events.js';

/** Requests whose client left after the create reached the bridge: their grant is not released early. */
const DROPPED_CREATES = new WeakSet<object>();

/** The 409 text when a second create of one project arrives while the first is still being made. */
const CREATE_IN_PROGRESS = 'another document is being created in this project right now; nothing was created, retry in about 5 seconds';
const CREATE_RETRY_AFTER_SECONDS = 5;

/** Who a create is for when the daemon itself (not a signed-in person's request) opens the grant. */
const DAEMON_ACTOR: Actor = { id: 'daemon', kind: 'system', trust: 'operator' };

/** The bridge route whose request crew reads before forwarding (F-046) — exact path, any query. */
export const DOC_CREATE_PATH = '/api/docs';
/** Create bodies are a brief plus a few fields; anything bigger is not a create crew should buffer. */
export const DOC_CREATE_BODY_MAX = 4 * 1024 * 1024;
/** Bound both the wire bytes and decoded HTML before scanning: an upstream document must not exhaust daemon memory. */
export const DOCUMENT_BODY_MAX = 16 * 1024 * 1024;

/** Shared with `api/testing.ts` — same message, different entry point (#631). */
export const PROXY_SEAT_UNAVAILABLE_REASON =
  'clisJson names a council seat that is not available in the current roster — check GET /roster for available seats and omit clisJson to use the default';

/** crew#631: validate a doc/demo create `clisJson` against the current roster.
 *  Mirrors `api/testing.ts validateClisJson` without the cross-module import. */
function proxyValidateClisJson(clisJson: string, roster: unknown[]): string | null {
  let seats: unknown;
  try { seats = JSON.parse(clisJson); } catch { return PROXY_SEAT_UNAVAILABLE_REASON; }
  if (!Array.isArray(seats)) return PROXY_SEAT_UNAVAILABLE_REASON;
  const keys = new Set(
    (roster as Array<{ key?: unknown }>).flatMap((s) => (typeof s.key === 'string' ? [s.key] : [])),
  );
  if (keys.size === 0) return null;
  for (const seat of seats as Array<{ key?: unknown }>) {
    if (typeof seat?.key === 'string' && !keys.has(seat.key)) return PROXY_SEAT_UNAVAILABLE_REASON;
  }
  return null;
}

/** Per-hop headers that must never be forwarded across a proxy (RFC 9110 §7.6.1). */
/** crew#1359: the most of an upstream 5xx body read for sanitizing (an error body, never a document). */
const UPSTREAM_ERROR_BODY_MAX = 256 * 1024;

/**
 * crew#1359: the body a hijacked reply writes for an upstream answer (the daemon's onSend hook never sees it). A server
 * error is sanitized like the daemon's own (a 500 answers a code and a generic message, other 5xx lose file paths),
 * the original kept in the log; `headers` are adjusted to match. A compressed body is decoded first (gzip, deflate,
 * br, within {@link UPSTREAM_ERROR_BODY_MAX}); a body that is too large, cannot be decoded or uses another encoding is
 * never forwarded as it came: it answers the generic envelope with the upstream's status (xreview r2). Below 500 the
 * body is unchanged.
 */
function upstreamErrorBody(req: FastifyRequest, status: number, raw: Buffer, overflow: boolean, headers: Record<string, string | string[]>): Buffer {
  if (status < 500) return raw;
  const encoding = String(headers['content-encoding'] ?? '').toLowerCase().trim();
  let text: string | null = null;
  if (!overflow) {
    try {
      const opts = { maxOutputLength: UPSTREAM_ERROR_BODY_MAX };
      const decoded =
        encoding === '' || encoding === 'identity' ? raw
        : encoding === 'gzip' || encoding === 'x-gzip' ? gunzipSync(raw, opts)
        : encoding === 'deflate' ? inflateSync(raw, opts)
        : encoding === 'br' ? brotliDecompressSync(raw, opts)
        : null;
      text = decoded === null ? null : decoded.toString('utf8');
    } catch {
      text = null;
    }
  }
  delete headers['content-encoding'];
  if (text === null) {
    req.log.error({ statusCode: status, bytes: raw.length, encoding, overflow }, '[server-error] the interactive bridge answered a server error the daemon could not read; answered the generic body');
    headers['content-type'] = 'application/json; charset=utf-8';
    return Buffer.from(JSON.stringify({ ...internalErrorBody('', req.id), code: status === 500 ? 'internal_error' : 'upstream_error' }), 'utf8');
  }
  const safe = sanitizeServerErrorBody(status, text, req.id);
  if (safe === null) return Buffer.from(text, 'utf8');
  req.log.error({ statusCode: status, body: text }, '[server-error] the interactive bridge answered a server error; the detail is kept here only');
  if (safe.json) headers['content-type'] = 'application/json; charset=utf-8';
  return Buffer.from(safe.body, 'utf8');
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function forwardableRequestHeaders(headers: IncomingHttpHeaders, bridge: LiveBridge): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(name) || value === undefined) continue;
    // Crew's bearer token is CREW's credential. The bridge is a local process with no auth of
    // its own and no use for it; forwarding it would hand a third-party child crew's ambient
    // authority for free. One auth path (§5.3) means crew terminates auth, it does not relay it.
    if (name === 'authorization') continue;
    out[name] = value;
  }
  out['host'] = `${bridge.host}:${bridge.port}`;
  return out;
}

/**
 * Point a `Location` back at the proxy. The bridge answers on its own origin and knows nothing
 * about the mount prefix, so both spellings it can emit have to be re-anchored: an absolute URL
 * on the bridge origin, and a root-relative path. Anything else (a foreign origin, a relative
 * path) is left exactly as-is — rewriting those would be inventing a redirect target.
 */
export function rewriteLocation(location: string, bridge: LiveBridge, prefix: string): string {
  for (const host of new Set([bridge.host, 'localhost', '127.0.0.1'])) {
    const origin = `http://${host}:${bridge.port}`;
    if (location.startsWith(origin)) return `${prefix}${location.slice(origin.length)}`;
  }
  if (location.startsWith('/')) return `${prefix}${location}`;
  return location;
}

export interface InteractiveProxyDeps {
  /** The daemon must explicitly opt in. Caller identity is checked on each request. */
  allowLocalFilePicker?: boolean;
  settings: ProjectSettingsStore;
  pool: InteractiveBridgePool;
  /** The daemon state home the DEFAULT docs root hangs off (crew ≥ 0.7.35, D-L7-1; tests point it at a scratch dir). */
  stateHome?: string;
  /** The HOME a leading `~` in an EXPLICIT `interactiveRoot` expands against. */
  home?: string;
  /** The create-time doc → subject-repo binding store (F-046). Absent = the create is pure
   *  transport like every other route (a directly-driven route set with no grounding). */
  grounding?: DocGroundingStore;
  /** The current council roster — when supplied, a doc/demo create body with a `clisJson` that
   *  names a seat not in the roster is refused 400 before the bridge sees the request (#631). */
  roster?: () => unknown[];
  /** DES-CHAT-ARTIFACTS-001 §5.2 (A3): the accepted proposal a create's `chat_id` + `proposal_id` names, for this actor.
   *  Absent = every `chat_id` / `proposal_id` is refused. */
  proposalGrant?: (chatId: string, proposalId: string, actorId: string) => ProposalGrant | null;
  /** The caller's actor id (the route's `actorOf`); absent = the local person. */
  actorOf?: (req: FastifyRequest) => string;
  /** The caller itself (crew#1323: a non-human's seat records are the daemon's own); absent = the local person. */
  callerOf?: (req: FastifyRequest) => Actor;
  log?: (msg: string) => void;
}

/**
 * What an accepted proposal lets ONE create do (A3): make the document its identity derived (`doc`, in the mount whose
 * route project is `projectId`), grounded on the repositories its stored resolution lists, filed or Unfiled.
 */
export interface ProposalGrant {
  doc: string;
  /** The route's project id (`default` for Unfiled). */
  projectId: string;
  repos: ReadonlyArray<{ id: string; name: string }>;
}

/** The create body as `prepareDocCreate` reads it — the published `InteractiveDocCreateRequest`
 *  (wire-contract.test.ts pins the two against each other). */
export type DocCreateBody = InteractiveDocCreateRequest;

/** Crew's 400 on a create that names a repository the document cannot be grounded on (F-046);
 *  wire: crew-api-types `InteractiveDocCreateRefusal`. */
export interface DocCreateRefusal {
  error: string;
  code: 'repo_not_in_project' | 'unfiled_doc_repo' | 'invalid_repo_ref' | 'ambiguous_repo_ref' | 'project_mismatch' | 'proposal_grant_refused' | 'invalid_artifact_kind';
  requested: string[];
  missing?: string[];
  /** `ambiguous_repo_ref`: the refs that name several repos, each with its candidates. */
  ambiguous?: Array<{ ref: string; candidates: Array<{ id: string; name: string }> }>;
  available?: Array<{ id: string; name: string }>;
}

/** The 502 a create earns when the bridge dropped the connection AFTER the request was sent: the
 *  doc may or may not exist, so the proxy never replays a non-idempotent POST (codex on crew#506). */
export const CREATE_UNDETERMINED = {
  code: 'create_undetermined',
  error:
    'the interactive bridge dropped the connection after the create was sent — the document may already ' +
    'exist; list the project\'s documents before creating it again',
} as const;

/** The 502 a UI emit earns when the bridge dropped the connection AFTER the body was sent (F-RECON-013
 *  gate path): the event may or may not have landed on the bus — the thread will show it if it did. */
export const EMIT_UNDETERMINED = {
  code: 'emit_undetermined',
  error:
    'the interactive bridge dropped the connection after the event was sent — it may or may not have ' +
    'landed; reload the thread before sending it again',
} as const;

/** Thrown by `forwardCreate` — carries whether the request had already reached the bridge. */
interface CreateForwardError extends Error {
  createDispatched?: boolean;
}

/** A create read and validated at the daemon, ready to forward (or to refuse). */
export interface PreparedCreate {
  /** The bytes to forward — `normalized` serialized, or the original bytes when they were not a JSON object. */
  body: Buffer;
  contentType: string;
  /** The create as the bridge receives it — EXACTLY the published `InteractiveDocCreateRequest`
   *  (codex on crew#506: the wire type at the real boundary). Fields the contract does not know
   *  are not forwarded; `repo_ref`/`repo_refs` are consumed here and never ride. Absent when the
   *  body was not a JSON object (pure passthrough — the bridge answers its own 400). */
  normalized?: DocCreateBody;
  /** Recorded under the doc name the bridge answers with, when the request named repositories. */
  binding?: { projectId: string; repoRefs: string[]; style?: string | undefined; clisJson?: string | undefined; channel?: 'studio' | 'cli' | 'api' | undefined; actor?: string | undefined };
  /** A3: the accepted proposal this create answers (checked through its record); never forwarded to the bridge. */
  proposal?: { chatId: string; proposalId: string };
  refusal?: DocCreateRefusal;
}

/** `true` for the bridge's doc-create request (method + exact path, query ignored). */
export function isDocCreate(method: string | undefined, target: string): boolean {
  const path = target.split('?')[0] ?? target;
  return method === 'POST' && path === DOC_CREATE_PATH;
}

/**
 * `true` for a WRITE whose path is not spelled canonically. The bridge's router (Express) reads case variants, a
 * trailing slash and a path parameter as the same route, so each is another way into the create handler that this
 * daemon's one-create lock and create checks (which read the exact path) would not see. Refused outright, and so is any
 * write carrying an encoded slash, dot or backslash, a doubled slash or a dot segment, or whose once-decoded,
 * case-folded, slash-collapsed form is the create route but whose spelling is not exactly it. Reads are untouched.
 */
export function isNonCanonicalWrite(method: string | undefined, target: string): boolean {
  const m = (method ?? 'GET').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return false;
  // A fragment, a backslash, a space or a control character is no part of a path the router reads the way this does
  // (Express routes on the pathname without a fragment; `#` survives in the raw target): refused wherever it sits.
  if (/[#\\\u0000-\u0020\u007f]/u.test(target)) return true;
  const raw = target.split('?')[0] ?? target;
  if (/%(?:2f|2e|5c|00)/iu.test(raw) || /\/\/|\/\.{1,2}(?:\/|$)/u.test(raw)) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return true;
  }
  const folded = decoded.toLowerCase().replace(/;.*$/u, '').replace(/\/+/gu, '/').replace(/\/+$/u, '');
  return folded === DOC_CREATE_PATH && raw !== DOC_CREATE_PATH;
}

/** The bridge's UI-emit route — where the studio posts `chat.posted` (an ask) and the like. */
export const DOC_EVENTS_PATH = '/api/events';
/** An emit body is small JSON; anything bigger is not a chat message. */
export const DOC_EVENTS_BODY_MAX = 1024 * 1024;

/** `true` for the bridge's UI-emit request (method + exact path, query ignored). */
export function isDocEventsPost(method: string | undefined, target: string): boolean {
  // Every spelling interactive's router accepts (case-insensitive, trailing slash) is the same route (codex on #1197).
  const path = (target.split('?')[0] ?? target).toLowerCase().replace(/\/+$/u, '');
  return method?.toUpperCase() === 'POST' && path === DOC_EVENTS_PATH;
}

/**
 * Spike 3: the document a WRITE names in its path (`/d/:doc/…`, `/api/docs/:doc…`), or null. A run's working document
 * takes no write through the proxy at all: crew writes it, from the run's block.
 */
export function pathDocumentId(method: string | undefined, target: string): string | null {
  const m = (method ?? 'GET').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null;
  const path = target.split('?')[0] ?? target;
  const hit = /^\/(?:d|api\/docs)\/([^/]+)/iu.exec(path);
  if (hit === null) return null;
  try { return decodeURIComponent(hit[1] ?? ''); } catch { return null; }
}

/**
 * Crew's 422 on an ask no seam can answer (F-RECON-013): a `chat.posted` USER ask on a document
 * whose manifest kind has no answering seam (a `demo` doc's asks are the demo seam's since
 * crew#501, so today only a kind no seam knows). The bridge
 * would have accepted the emit (200) and the chat seam would have declined it in a log line, so
 * the thread showed "generating" until its silence budget blamed the service. Refused HERE, before
 * the bridge sees it, so the sender learns at once — the studio's own send-failure path renders
 * `error`; `code` and `remedy` are for a skin that wants to say more.
 */
export interface InteractiveAskRefusal {
  error: string;
  code: 'ask_unsupported_for_doc_kind';
  document_id: string;
  doc_kind: string;
  remedy: string;
}

/** The refusal for an ask on a doc of `kind`, or `null` when a seam answers that kind
 *  (chat-events.ts `isAnswerableDocKind`). */
/** The `payload.document_id` of a doc events POST body, or null. */
export function eventDocumentId(raw: Buffer): string | null {
  try {
    const body = JSON.parse(raw.toString('utf8')) as { payload?: { document_id?: unknown } };
    const id = body?.payload?.document_id;
    return typeof id === 'string' && id !== '' ? id : null;
  } catch {
    return null;
  }
}

export function askRefusalFor(documentId: string, kind: string): InteractiveAskRefusal | null {
  if (isAnswerableDocKind(kind)) return null;
  return {
    code: 'ask_unsupported_for_doc_kind',
    document_id: documentId,
    doc_kind: kind,
    error:
      kind === 'demo'
        ? DEMO_DOC_MOVED_MESSAGE
        : `asks on documents of kind '${kind}' have no answering seam on this daemon. Nothing was sent.`,
    remedy: 'open the document in the surface that owns its kind, or create a source document for a governed draft.',
  };
}

/** The body a `chat.posted` emit must carry to be an ASK this gate judges (anything else passes). */
export function askOf(raw: Buffer): { documentId: string; text: string } | null {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null) return null;
  const b = body as { event_type?: unknown; payload?: unknown };
  if (b.event_type !== CHAT_POSTED || typeof b.payload !== 'object' || b.payload === null) return null;
  const pl = b.payload as { role?: unknown; text?: unknown; document_id?: unknown };
  if (pl.role !== 'user' || typeof pl.text !== 'string' || typeof pl.document_id !== 'string') return null;
  if (!DOC_NAME.test(pl.document_id) || !isIterationAsk(pl.text)) return null;
  return { documentId: pl.document_id, text: pl.text };
}

async function readBody(stream: IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > max) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * The create's daemon-side half (F-046): read the body, validate `repo_ref(s)` against the
 * project's repositories, infer a missing `style` from the brief, strip what the bridge must not
 * see, and say what to record once the bridge names the doc. Pure over its inputs — the route
 * decides what to do with a refusal; exported so the rule is unit-testable without a bridge.
 */
export async function prepareDocCreate(
  raw: Buffer,
  contentType: string | undefined,
  adapter: CoreAdapter,
  projectId: string,
  log?: (msg: string) => void,
  /** A3: the accepted proposal a `chat_id` + `proposal_id` names, for the caller. Absent = refuse them. */
  grantFor?: (chatId: string, proposalId: string) => ProposalGrant | null,
): Promise<PreparedCreate> {
  const passthrough: PreparedCreate = { body: raw, contentType: contentType ?? 'application/json' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return passthrough; // not JSON — the bridge answers its own 400
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return passthrough;
  const body = { ...(parsed as Record<string, unknown>) };

  // THE PROJECT IS THE ROUTE'S (codex on crew#506): the proxy validates and records the binding
  // against `projectId`, so the body's `project` — which the bridge registers the doc under — must
  // be the same project or absent. An omitted value is canonicalized from the route; a different
  // one is refused, never forwarded to file the doc somewhere else. The Unfiled mount creates
  // UNBOUND, so a `project` there is a mismatch too.
  // Every refusal carries the refs AS SPELLED — the project mismatches too (Copilot on crew#506).
  const requested = spelledRefs(body);
  const artifactKind = body['artifact_kind'];
  if (artifactKind !== undefined && (typeof artifactKind !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/u.test(artifactKind) || body['kind'] === 'demo')) {
    return {
      ...passthrough,
      refusal: { error: 'artifact_kind must be a lowercase editor kind on a source document', code: 'invalid_artifact_kind', requested },
    };
  }
  // A non-string `project` is a mismatch too — never coerced, never forwarded.
  if (body['project'] !== undefined && body['project'] !== null && typeof body['project'] !== 'string') {
    return {
      ...passthrough,
      refusal: { error: `the create's "project" must be the project id as a string`, code: 'project_mismatch', requested },
    };
  }
  const bodyProject = typeof body['project'] === 'string' ? body['project'].trim() : '';
  if (projectId === DEFAULT_PROJECT_ID) {
    if (bodyProject !== '') {
      return {
        ...passthrough,
        refusal: {
          error: `this create is on the Unfiled mount but names project "${bodyProject}" — create it under /projects/${bodyProject}/interactive instead`,
          code: 'project_mismatch',
          requested,
        },
      };
    }
    delete body['project'];
  } else if (bodyProject !== '' && bodyProject !== projectId) {
    return {
      ...passthrough,
      refusal: {
        error: `the create names project "${bodyProject}" but was sent to project ${projectId} — one document, one project; nothing was created`,
        code: 'project_mismatch',
        requested,
      },
    };
  } else {
    // Always the EXACT route id — a matching-but-untrimmed spelling (" p-a ") is never forwarded
    // as sent (codex on crew#506).
    body['project'] = projectId;
  }

  const refs = parseRepoRefs(body);
  if (!refs.ok) {
    return { ...passthrough, refusal: { error: refs.error, code: 'invalid_repo_ref', requested: refs.requested } };
  }
  // DES-CHAT-ARTIFACTS-001 §5.2 (A3): a create from a chat's proposal. `chat_id` counts ONLY with `proposal_id`, and only
  // through a matching accepted record of the caller's: its identity names this document in this mount, and its stored
  // resolution lists every repository named. Only then is the Unfiled rule (`unfiled_doc_repo`) lifted, and the
  // repositories resolve against the record (the chat's scope), not the project's members. A bare `chat_id` grants
  // nothing: it is refused, never ignored.
  const chatIdRaw = body['chat_id'];
  const proposalIdRaw = body['proposal_id'];
  let grant: ProposalGrant | null = null;
  if (chatIdRaw !== undefined || proposalIdRaw !== undefined) {
    const refuse = (why: string): PreparedCreate => ({
      ...passthrough,
      refusal: { error: `${why} Nothing was created.`, code: 'proposal_grant_refused', requested: refs.refs },
    });
    if (typeof chatIdRaw !== 'string' || typeof proposalIdRaw !== 'string' || chatIdRaw === '' || proposalIdRaw === '') {
      return refuse('a create names a chat only together with the accepted proposal it answers (`chat_id` and `proposal_id`, both strings).');
    }
    grant = grantFor?.(chatIdRaw, proposalIdRaw) ?? null;
    if (grant === null) return refuse(`chat ${chatIdRaw.slice(0, 80)} holds no accepted proposal ${proposalIdRaw.slice(0, 160)} of yours.`);
    const name = typeof body['name'] === 'string' ? body['name'] : '';
    if (grant.projectId !== projectId || name !== grant.doc) {
      return refuse(`proposal ${proposalIdRaw.slice(0, 160)} makes ${grant.doc} in ${grant.projectId === DEFAULT_PROJECT_ID ? 'Unfiled' : grant.projectId}, not ${name === '' ? 'an unnamed document' : name.slice(0, 64)} in ${projectId === DEFAULT_PROJECT_ID ? 'Unfiled' : projectId}.`);
    }
    const repoRefs: string[] = [];
    for (const ref of refs.refs) {
      const hits = grant.repos.filter((r) => r.id === ref || r.name === ref);
      if (hits.length !== 1) return refuse(`repository "${ref.slice(0, 120)}" is not ${hits.length === 0 ? 'one the accepted proposal lists' : 'named uniquely by the accepted proposal (name it by id)'}.`);
      if (!repoRefs.includes(hits[0]!.id)) repoRefs.push(hits[0]!.id);
    }
    return finishPrepare(body, projectId, repoRefs, log, { chatId: chatIdRaw, proposalId: proposalIdRaw });
  }
  const repoRefs: string[] = [];
  if (refs.refs.length > 0) {
    if (projectId === DEFAULT_PROJECT_ID) {
      return {
        ...passthrough,
        refusal: {
          error:
            'an Unfiled document cannot name a repository — create it inside a project that has the ' +
            'repository as a member (attach it with POST /projects/:id/members {kind:"crew.repo"})',
          code: 'unfiled_doc_repo',
          requested: refs.refs,
        },
      };
    }
    const candidates = await projectRepoCandidates(adapter, projectId, log);
    const missing: string[] = [];
    const ambiguous: Array<{ ref: string; candidates: Array<{ id: string; name: string }> }> = [];
    for (const ref of refs.refs) {
      const hits = matchingRepos(ref, candidates);
      if (hits.length === 0) missing.push(ref);
      else if (hits.length > 1) ambiguous.push({ ref, candidates: hits.map((h) => ({ id: h.repoRef, name: h.name })) });
      else if (!repoRefs.includes(hits[0]!.repoRef)) repoRefs.push(hits[0]!.repoRef);
    }
    if (ambiguous.length > 0) {
      // Two member repos share the spelling (two checkouts of one name under different parents):
      // never the first match — the request must say which, by id (codex on crew#506).
      return {
        ...passthrough,
        refusal: {
          error:
            ambiguous
              .map((a) => `"${a.ref}" names ${a.candidates.length} repositories in project ${projectId} (${a.candidates.map((c) => `${c.name} = ${c.id}`).join(', ')})`)
              .join('; ') + ' — name the repository by id. Nothing was created.',
          code: 'ambiguous_repo_ref',
          requested: refs.refs,
          ambiguous,
          available: candidates.map((c) => ({ id: c.repoRef, name: c.name })),
        },
      };
    }
    if (missing.length > 0) {
      const available = candidates.map((c) => ({ id: c.repoRef, name: c.name }));
      const pick =
        available.length > 0
          ? `pick one of: ${available.map((a) => a.name).join(', ')}`
          : 'this project has no repository members yet';
      return {
        ...passthrough,
        refusal: {
          error:
            `${missing.length === 1 ? 'repository' : 'repositories'} ${missing.map((m) => `"${m}"`).join(', ')} ` +
            `${missing.length === 1 ? 'is' : 'are'} not a member of project ${projectId} — attach ` +
            `${missing.length === 1 ? 'it' : 'them'} (POST /projects/${projectId}/members {kind:"crew.repo", ref:<repo id>}) ` +
            `or ${pick}. Nothing was created.`,
          code: 'repo_not_in_project',
          requested: refs.refs,
          missing,
          available,
        },
      };
    }
  }
  return finishPrepare(body, projectId, repoRefs, log, null);
}

/** The rest of a create, once its repositories are settled (shared by the plain path and a proposal's). */
function finishPrepare(
  body: Record<string, unknown>,
  projectId: string,
  repoRefs: string[],
  log: ((msg: string) => void) | undefined,
  proposal: { chatId: string; proposalId: string } | null,
): PreparedCreate {
  // Style: pass a valid one through; infer an absent/unknown one from the brief's format words so
  // a print brief reaches the bridge's print instructions instead of its `web` default.
  const brief = typeof body['brief'] === 'string' ? body['brief'] : undefined;
  let style: DocCreateBody['style'] = isDocStyle(body['style']) ? body['style'] : undefined;
  if (style === undefined) {
    const inferred = inferDocStyle(brief ?? '');
    if (inferred !== undefined) {
      style = inferred;
      log?.(`interactive create for project ${projectId}: no style given — inferred "${inferred}" from the brief's format words`);
    }
  }

  // The forwarded create IS the published contract — built field by field from what validated,
  // never by spreading the untrusted body: `repo_ref`/`repo_refs` were consumed above, and a field
  // the contract does not know is not forwarded.
  const str = (k: string): string | undefined => (typeof body[k] === 'string' ? (body[k] as string) : undefined);
  // Per-doc council roster override and launch provenance — consumed here, NOT forwarded to the
  // bridge (the bridge does not know these fields; the seam reads them from grounding at launch).
  const clisJson = str('clisJson') ?? str('clis_json');
  const VALID_DOC_CHANNELS = new Set(['studio', 'cli', 'api'] as const);
  const rawChannel = str('channel');
  const channel: 'studio' | 'cli' | 'api' | undefined =
    rawChannel !== undefined && VALID_DOC_CHANNELS.has(rawChannel as 'studio' | 'cli' | 'api')
      ? (rawChannel as 'studio' | 'cli' | 'api')
      : undefined;
  const rawActor = str('actor');
  const actor: string | undefined = rawActor !== undefined && rawActor.length > 0 ? rawActor.slice(0, 256) : undefined;
  const name = str('name');
  const html = str('html');
  const url = str('url');
  const sourceMessageId = str('source_message_id');
  const artifactKind = str('artifact_kind');
  const kind = body['kind'] === 'source' || body['kind'] === 'demo' ? body['kind'] : undefined;
  const sourcePaths = Array.isArray(body['source_paths'])
    ? body['source_paths'].filter((p): p is string => typeof p === 'string')
    : undefined;
  const demoSteps = Array.isArray(body['demo_steps'])
    ? body['demo_steps'].flatMap((d) => {
        if (typeof d !== 'object' || d === null) return [];
        const r = d as Record<string, unknown>;
        return typeof r['index'] === 'number' && typeof r['subject'] === 'string' && typeof r['action'] === 'string'
          ? [{ index: r['index'], subject: r['subject'], action: r['action'] }]
          : [];
      })
    : undefined;
  const project = typeof body['project'] === 'string' ? body['project'] : undefined;
  const normalized: DocCreateBody = {
    ...(name !== undefined ? { name } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(html !== undefined ? { html } : {}),
    ...(brief !== undefined ? { brief } : {}),
    ...(sourcePaths !== undefined ? { source_paths: sourcePaths } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(demoSteps !== undefined ? { demo_steps: demoSteps } : {}),
    ...(style !== undefined ? { style } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(sourceMessageId !== undefined ? { source_message_id: sourceMessageId } : {}),
    ...(artifactKind !== undefined ? { artifact_kind: artifactKind } : {}),
  };

  return {
    body: Buffer.from(JSON.stringify(normalized), 'utf8'),
    contentType: 'application/json',
    normalized,
    ...((repoRefs.length > 0 || clisJson !== undefined || channel !== undefined || actor !== undefined || proposal !== null)
      ? { binding: { projectId, repoRefs, style, ...(clisJson !== undefined ? { clisJson } : {}), ...(channel !== undefined ? { channel } : {}), ...(actor !== undefined ? { actor } : {}) } }
      : {}),
    ...(proposal !== null ? { proposal } : {}),
  };
}

/** The destinations a browser names for loading a document into a frame (Fetch `Sec-Fetch-Dest`). */
const FRAME_DESTINATIONS = new Set(['iframe', 'frame', 'embed', 'object', 'fencedframe']);

/**
 * Whether this request loads a document into a frame for a page of another site. Studio's own frames are same-origin;
 * an editor plugin's frame is sandboxed with an opaque origin, so a navigation it starts is always `cross-site`. A
 * document served here runs with its own policy, not an editor bundle's WebRTC guard (`editors/webrtc-guard.ts`), and
 * studio's shell lets any of its frames point here, so an editor frame could otherwise navigate itself to a document
 * and run that document's scripts in a fresh realm. A browser sends `Sec-Fetch-*` only to a trustworthy origin
 * (localhost, https); without them the request is let through.
 */
export function isCrossSiteFrameLoad(headers: IncomingHttpHeaders): boolean {
  const one = (name: string): string => {
    const v = headers[name];
    return (Array.isArray(v) ? v[0] : v)?.toLowerCase() ?? '';
  };
  return one('sec-fetch-mode') === 'navigate' && one('sec-fetch-site') === 'cross-site' && FRAME_DESTINATIONS.has(one('sec-fetch-dest'));
}

/**
 * Whether a cross-site frame load comes from a page the daemon lets frame it: its clickjacking guard
 * (`api/frame-guard.ts`) has already written `frame-ancestors` (studio's dev server and the operator's allowed origins)
 * on this response. The page's own `Referer` names it; an editor frame sends none, or (if it asks for one) its own URL
 * on the daemon's origin, which never counts.
 */
export function fromFramingPage(referer: string | string[] | undefined, frameGuard: unknown, ownOrigin: string, forwardedHosts: readonly string[] = []): boolean {
  const ref = Array.isArray(referer) ? referer[0] : referer;
  if (typeof ref !== 'string' || ref === '') return false;
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    return false;
  }
  // A page under the daemon's API (an editor bundle asking for its own URL as Referer) is never a framing page, whatever
  // Host a reverse proxy forwards; and neither is the daemon's own authority.
  // The hosts a reverse proxy says it forwarded for (X-Forwarded-Host, Forwarded host=) count as the daemon's own too:
  // that can only refuse more, never exempt more. (Behind a proxy that rewrites Host and forwards neither, an allowed
  // origin that is the daemon's own public origin cannot be told from a hosted skin: do not allowlist the daemon itself.)
  const own = [ownOrigin, ...forwardedHosts.map((h) => `${url.protocol}//${h}`)];
  if (url.origin === 'null' || url.pathname.startsWith('/api/') || own.some((o) => isOwnAuthority(url, o))) return false;
  const origin = url.origin;
  const csp = Array.isArray(frameGuard) ? frameGuard.join(', ') : typeof frameGuard === 'string' ? frameGuard : '';
  const listed = /frame-ancestors([^;,]*)/i.exec(csp)?.[1]?.trim().split(/\s+/) ?? [];
  return listed.includes(origin);
}

/**
 * Whether a Referer names the daemon itself, whatever the scheme: behind a TLS-terminating proxy the request arrives as
 * http (and `Host` may carry `:443`) while the browser's Referer says https with the default port left out. Same host
 * name, and the same port once defaults are filled in; a `Host` with no port matches either default.
 */
function isOwnAuthority(ref: URL, ownOrigin: string): boolean {
  let own: URL;
  try {
    own = new URL(ownOrigin);
  } catch {
    return false;
  }
  if (ref.hostname !== own.hostname) return false;
  const refPort = ref.port !== '' ? ref.port : ref.protocol === 'https:' ? '443' : '80';
  const ownPort = /:\d+$/.test(own.host) ? own.host.slice(own.host.lastIndexOf(':') + 1) : own.port;
  return ownPort === '' ? refPort === '80' || refPort === '443' : ownPort === refPort;
}

/** The hosts a reverse proxy names for the original request: `X-Forwarded-Host` (each, comma-separated) and every
 *  `host=` of `Forwarded`. Only ever used to refuse more. */
export function forwardedHosts(headers: IncomingHttpHeaders): string[] {
  const all = (v: string | string[] | undefined): string[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
  const xfh = all(headers['x-forwarded-host']).flatMap((v) => v.split(',')).map((h) => h.trim()).filter((h) => h !== '');
  const fwd = all(headers['forwarded']).flatMap((v) => [...v.matchAll(/host="?([^";,]+)"?/gi)].map((m) => m[1]!.trim()));
  return [...xfh, ...fwd];
}

/** The words a refused frame shows. */
export const CROSS_SITE_FRAME_REFUSED = 'This document opens only in studio, not from inside another page or an editor plugin.';

// The picker lives on each mounted document. Match the resource independently of its
// mount, before touching project storage. Keep the forwarded request itself unchanged.
function requestsLocalPicker(target: string): boolean {
  const path = (target.split(/[?#]/u, 1)[0] ?? '')
    .replace(/%([0-9a-f]{2})/giu, (_, pair: string) => String.fromCharCode(parseInt(pair, 16)))
    .replaceAll('\\', '/');
  return /\/api\/+fs\/*(?:[;?#]|$)/iu.test(path);
}

export function registerInteractiveProxy(app: FastifyInstance, adapter: CoreAdapter, deps: InteractiveProxyDeps): void {
  const { settings, pool } = deps;
  // Strips exactly the mount prefix off the RAW url, leaving the remainder + query untouched.
  const prefixRe = new RegExp(`^${API_PREFIX}/projects/[^/?#]+/interactive`);

  /** The resolved docs root for a project, or null when no such project exists. */
  const rootFor = (projectId: string): Promise<string | null> => projectDocsRoot(adapter, settings, projectId, deps);

  // crew#2216: the studio's document frame cannot send a bearer, so it asks (with one) for a one-minute URL that names
  // that one rendered version. A read: an observer may mint it. See frame-grant.ts.
  app.post(
    `${API_PREFIX}/projects/:projectId/interactive-frames/:doc/:version/grant`,
    { config: { manifest: { statusCodes: [200, 404] } } },
    async (req, reply) => {
      const { projectId, doc, version } = req.params as { projectId: string; doc: string; version: string };
      if (!FRAME_DOC.test(doc) || !FRAME_VERSION.test(version)) return reply.code(404).send({ error: 'no such document version' });
      if ((await rootFor(projectId)) === null) return reply.code(404).send({ error: `Project ${projectId} not found` });
      const path = `${API_PREFIX}/projects/${encodeURIComponent(projectId)}/interactive/d/${doc}/doc/${version}`;
      if (!FRAME_PATH.test(path)) return reply.code(404).send({ error: 'no such document version' });
      return reply.send({ url: `${path}?grant=${mintFrameGrant(path)}`, expires_in: FRAME_GRANT_TTL_MS / 1000 });
    },
  );

  // Encapsulated so the raw-body parser below applies to the PROXY ONLY. The root instance
  // installs a JSON parser that buffers and parses the body — correct for every other route,
  // fatal here: a parsed body is a consumed stream, and an SSE POST would arrive at the bridge
  // only once the client finished sending.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => {
      done(null, payload);
    });

    /** One proxied request — the wildcard and the typed create route share it. */
    const serve = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      const { projectId } = req.params as { projectId: string };
      // An editor plugin's frame navigating itself here would run a document's scripts outside its WebRTC guard.
      if (isCrossSiteFrameLoad(req.headers) && !fromFramingPage(req.headers.referer, reply.raw.getHeader('content-security-policy'), requestOrigin(req), forwardedHosts(req.headers))) {
        deps.log?.(`interactive ${req.method} ${req.url}: refused, a frame of another site (an editor plugin's or another page's) asked for it`);
        return reply.code(403).type('text/plain; charset=utf-8').send(CROSS_SITE_FRAME_REFUSED);
      }
      const prefix = `${API_PREFIX}/projects/${encodeURIComponent(projectId)}/interactive`;

      // A frame grant is the daemon's to read. Keep it out of every forwarded path.
      const rawTarget = (req.raw.url ?? '').replace(prefixRe, '') || '/';
      const target = withoutGrant(rawTarget);
      if (requestsLocalPicker(target) &&
          (deps.allowLocalFilePicker !== true || deps.callerOf?.(req) !== LOCAL_ACTOR)) {
        return reply.code(403).send({ code: 'local_only', error: 'Choose a folder in a local session on this computer.' });
      }

      const root = await rootFor(projectId);
      if (root === null) return reply.code(404).send({ error: `Project ${projectId} not found` });

      let bridge: LiveBridge;
      try {
        bridge = await pool.ensure(root);
      } catch (err) {
        return unavailable(reply, err, deps.log);
      }

      // crew#2206: the bridge's router reads many spellings as one route; the daemon's lock and its create checks read
      // ONE. A write that is not spelled canonically is refused here and never forwarded.
      if (isNonCanonicalWrite(req.method, target)) {
        deps.log?.(`interactive ${req.method} refused before the bridge: a non-canonical spelling of a path`);
        return reply.code(404).send({ code: 'non_canonical_path', error: 'not found' });
      }

      // F-046: the doc create is read and validated HERE before the bridge sees it (module doc).
      // F-RECON-013: so is a UI emit — a `chat.posted` ASK on a doc whose kind no seam answers is
      // refused with a typed 422 instead of reaching the bus to be declined in a log line. Every
      // other request stays socket-to-socket transport.
      const pathDoc = pathDocumentId(req.method, target);
      if (pathDoc !== null && isWorkingDoc(root, pathDoc)) {
        deps.log?.(`interactive ${req.method} on ${pathDoc} (project ${projectId}) refused before the bridge: it is a run's context document`);
        return reply.code(403).send({ code: 'working_doc', document_id: pathDoc, error: WORKING_DOC_REFUSED_MESSAGE });
      }
      let create: PreparedCreate | null = null;
      let buffered: Pick<PreparedCreate, 'body' | 'contentType'> | null = null;
      let createToken: number | undefined;
      const grounding = deps.grounding;
      if (grounding !== undefined && isDocCreate(req.method, target)) {
        const raw = await readBody(req.raw, DOC_CREATE_BODY_MAX);
        if (raw === null) return reply.code(413).send({ error: `create body exceeds ${DOC_CREATE_BODY_MAX} bytes` });
        const actorId = deps.actorOf?.(req) ?? 'local';
        create = await prepareDocCreate(raw, req.headers['content-type'], adapter, projectId, deps.log, (chatId, pid) => deps.proposalGrant?.(chatId, pid, actorId) ?? null);
        if (create.refusal !== undefined) return reply.code(400).send(create.refusal);
        // crew#631: validate the per-doc seat override against the current roster before the
        // bridge sees the request — the same check the testing routes apply at their boundary.
        if (create.binding?.clisJson !== undefined && deps.roster !== undefined) {
          const seatErr = proxyValidateClisJson(create.binding.clisJson, deps.roster());
          if (seatErr !== null) return reply.code(400).send({ error: seatErr });
        }
        // (crew#1323) A seat record names the program the engine launches: a non-human's is the daemon's own record.
        if (create.binding?.clisJson !== undefined) {
          const seats = rosterForActor(deps.callerOf?.(req) ?? LOCAL_ACTOR, create.binding.clisJson, deps.roster ?? (() => []));
          if ('refusal' in seats) return reply.code(400).send(seats.refusal);
          create.binding.clisJson = seats.clisJson;
        }
        // The seams may see this doc's `doc.created` before the bridge has answered with its
        // name: mark the create in flight so they wait for the binding (doc-grounding.ts).
        if (create.binding !== undefined) createToken = grounding.beginCreate(projectId);
        buffered = create;
      } else if (isDocEventsPost(req.method, target)) {
        const raw = await readBody(req.raw, DOC_EVENTS_BODY_MAX);
        if (raw === null) return reply.code(413).send({ error: `event body exceeds ${DOC_EVENTS_BODY_MAX} bytes` });
        // Spike 3: a run's working document takes no event from the browser at all (no edit, ask, review, theme or
        // export request): crew writes it, from the run's block, and nothing about it launches a run.
        const target_doc = eventDocumentId(raw);
        if (target_doc !== null && isWorkingDoc(root, target_doc)) {
          deps.log?.(`interactive event on ${target_doc} (project ${projectId}) refused before the bridge: it is a run's context document`);
          return reply.code(403).send({ code: 'working_doc', document_id: target_doc, error: WORKING_DOC_REFUSED_MESSAGE });
        }
        const ask = askOf(raw);
        // Fail-open on a doc this daemon cannot read (no manifest, not under this root): the bridge
        // and the seams decide, exactly as before — the gate speaks only when the kind is KNOWN.
        const head = ask === null ? null : readDocHead(root, ask.documentId);
        const refusal = ask !== null && head !== null ? askRefusalFor(ask.documentId, head.kind) : null;
        if (refusal !== null) {
          deps.log?.(
            `interactive ask on ${refusal.document_id} (project ${projectId}, kind '${refusal.doc_kind}') refused ` +
              `before the bridge: ${refusal.code} — nothing emitted`,
          );
          return reply.code(422).send(refusal);
        }
        buffered = { body: raw, contentType: req.headers['content-type'] ?? 'application/json' };
      }
      const send = async (b: LiveBridge): Promise<void> => {
        if (buffered !== null) return forwardCreate(req, reply, b, target, prefix, buffered, create !== null ? grounding : undefined, root, deps.log);
        // Only after front-door auth, project resolution and the working-document guard. A restarted
        // bridge must acquire a fresh grant for the new spawn, so scope this to one forward attempt.
        const endVideo = req.actor ? pool.openVideoPalette?.(root, projectId, req.actor, req.method, target) : undefined;
        try {
          await forward(req, reply, b, target, prefix);
        } finally {
          endVideo?.();
        }
      };

      // crew#2206: the bridge's call back into an auth-required daemon is honoured only while this create is open.
      const endCreate = isDocCreate(req.method, target) ? pool.openCreate(projectId, (req as { actor?: Actor }).actor ?? DAEMON_ACTOR) : undefined;
      if (endCreate === null) {
        if (createToken !== undefined) grounding?.settleCreate(createToken);
        return reply.code(409).header('retry-after', String(CREATE_RETRY_AFTER_SECONDS)).send({ code: 'create_in_progress', error: CREATE_IN_PROGRESS, retry_after_seconds: CREATE_RETRY_AFTER_SECONDS });
      }
      const createdAt = Date.now() - 2000;
      // A create that reached the bridge and was then dropped may still be running there: its grant is not released
      // for the next user's create to inherit, it runs out on its own (two minutes).
      let holdGrant = false;
      try {
        try {
          await send(bridge);
        } catch (err) {
          // A create that already REACHED the bridge is never replayed (codex on crew#506): the
          // bridge may have created and announced the doc before the connection dropped, and a
          // second POST would 409 (or mint a duplicate) while the first doc carries no sidecar.
          // Say what is known — the outcome is undetermined — and let the client look.
          if ((err as CreateForwardError).createDispatched === true) holdGrant = true; // the bridge may still be acting on it
          if (create !== null && (err as CreateForwardError).createDispatched === true && !reply.raw.headersSent) {
            deps.log?.(`interactive create for project ${projectId} was dispatched but the bridge dropped the connection: ${(err as Error).message}`);
            return reply.code(502).send(CREATE_UNDETERMINED);
          }
          if (buffered !== null && (err as CreateForwardError).createDispatched === true && !reply.raw.headersSent) {
            deps.log?.(`interactive emit for project ${projectId} was dispatched but the bridge dropped the connection: ${(err as Error).message}`);
            return reply.code(502).send(EMIT_UNDETERMINED);
          }
          // The cached bridge died between the pid check and the connect (an operator killed it,
          // a crash). Invalidate and let `ensure` restart it — ONE retry, so a genuinely broken
          // bridge fails fast to a 503 instead of looping.
          if (!isConnectionRefused(err) || reply.raw.headersSent) throw err;
          pool.invalidate(root);
          try {
            bridge = await pool.ensure(root);
          } catch (startErr) {
            return unavailable(reply, startErr, deps.log);
          }
          await send(bridge);
        }
      } finally {
        if (endCreate !== undefined) {
          if (!holdGrant && !DROPPED_CREATES.has(req)) endCreate();
          scrubWithRetries(root, createdAt); // a create that failed or dropped may have left the key behind
        }
        if (createToken !== undefined) grounding?.settleCreate(createToken);
      }
      return reply;
    };

    // The doc CREATE is the one bridge route crew reads (F-046), so it is PUBLISHED as a typed
    // endpoint (endpoint-manifest.json: request `InteractiveDocCreateRequest`, answer the bridge's
    // `InteractiveDocCreateResult`, crew's own 400 `InteractiveDocCreateRefusal` / 502
    // `InteractiveDocCreateUndetermined`) instead of hiding behind the untyped wildcard. Fastify
    // prefers the static route over the wildcard; both run the same `serve`.
    scope.post(
      `${API_PREFIX}/projects/:projectId/interactive/api/docs`,
      {
        config: {
          manifest: {
            requestType: 'InteractiveDocCreateRequest',
            responseType: 'InteractiveDocCreateResult',
            statusCodes: [200, 400, 404, 409, 413, 502, 503],
          },
        },
      },
      serve,
    );
    scope.all(`${API_PREFIX}/projects/:projectId/interactive/*`, serve);
  });
}

/**
 * The create's forwarding half (F-046): send the prepared body, BUFFER the bridge's answer (small
 * JSON), record the binding under the doc name it carries when the create succeeded, then relay
 * status/headers/body to the client with the same header discipline as `forward`.
 */
function forwardCreate(
  req: FastifyRequest,
  reply: FastifyReply,
  bridge: LiveBridge,
  target: string,
  prefix: string,
  create: Pick<PreparedCreate, 'body' | 'contentType'> & Partial<Pick<PreparedCreate, 'binding'>>,
  grounding: DocGroundingStore | undefined,
  docsRoot: string,
  log?: (msg: string) => void,
): Promise<void> {
  const startedAt = Date.now() - 2000; // files the bridge touched from here on (a little slack for clock grain)
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const headers = forwardableRequestHeaders(req.headers, bridge);
    headers['content-type'] = create.contentType;
    headers['content-length'] = String(create.body.length);
    delete headers['transfer-encoding'];
    // Once the request body has been flushed to the socket the bridge may have acted on it: from
    // here on a failure is UNDETERMINED, not retryable (see the route's catch).
    let dispatched = false;
    let clientGone = false;
    const fail = (err: Error): void => {
      (err as CreateForwardError).createDispatched = dispatched;
      rejectPromise(err);
    };
    const upstream = httpRequest(
      { host: bridge.host, port: bridge.port, method: 'POST', path: target, headers },
      (res) => {
        dispatched = true;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', (err) => {
          if (clientGone && isClientGoneError(err)) {
            req.log.info({ method: req.method, url: req.url }, 'proxy: client disconnected during doc create');
            resolvePromise();
            return;
          }
          fail(err);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const status = res.statusCode ?? 502;
          if (create.binding !== undefined && grounding !== undefined && status >= 200 && status < 300) {
            try {
              const answer = JSON.parse(body.toString('utf8')) as { name?: unknown };
              if (typeof answer.name === 'string' && answer.name.length > 0) {
                grounding.record(docsRoot, answer.name, {
                  project_id: create.binding.projectId,
                  repo_refs: create.binding.repoRefs,
                  ...(create.binding.style !== undefined ? { style: create.binding.style } : {}),
                  ...(create.binding.clisJson !== undefined ? { clis_json: create.binding.clisJson } : {}),
                  ...(create.binding.channel !== undefined ? { channel: create.binding.channel } : {}),
                  ...(create.binding.actor !== undefined ? { actor: create.binding.actor } : {}),
                });
                log?.(
                  `interactive doc ${answer.name} (project ${create.binding.projectId}) is about ${create.binding.repoRefs.join(', ')} — grounding binding recorded`,
                );
              } else {
                log?.(`interactive create for project ${create.binding.projectId} answered ${status} without a doc name — no grounding binding recorded`);
              }
            } catch (err) {
              log?.(
                `interactive create for project ${create.binding.projectId}: grounding binding NOT recorded (${
                  err instanceof Error ? err.message : String(err)
                }) — the document will be grounded by its brief / the project's sole repo instead`,
              );
            }
          }
          scrubWithRetries(docsRoot, startedAt); // crew#2206: the bridge's base is not left in the doc's project.json
          reply.hijack();
          const out: Record<string, string | string[]> = {};
          for (const [name, value] of Object.entries(res.headers)) {
            if (HOP_BY_HOP.has(name) || value === undefined || name === 'content-length') continue;
            out[name] = name === 'location' && typeof value === 'string' ? rewriteLocation(value, bridge, prefix) : value;
          }
          // crew#1359: a hijacked reply skips the daemon's onSend hook, so an upstream 5xx is sanitized here.
          const answered = upstreamErrorBody(req, status, body, false, out);
          // crew#2206: a refusal the bridge wrote may quote the base it dialled, which carries its credential.
          const sent = status >= 400 ? Buffer.from(scrubBridgeKey(answered.toString('utf8')), 'utf8') : answered;
          out['content-length'] = String(sent.length);
          const createCsp = keepFrameGuard(reply.raw, out['content-security-policy']);
          if (createCsp !== undefined) out['content-security-policy'] = createCsp;
          reply.raw.writeHead(status, out);
          reply.raw.end(sent);
          resolvePromise();
        });
      },
    );
    upstream.on('finish', () => {
      dispatched = true;
    });
    upstream.on('error', (err) => {
      if (clientGone && isClientGoneError(err)) {
        req.log.info({ method: req.method, url: req.url }, 'proxy: client disconnected during doc create');
        if (reply.raw.headersSent) reply.raw.destroy();
        resolvePromise();
        return;
      }
      if (reply.raw.headersSent) reply.raw.destroy();
      fail(err);
    });
    reply.raw.on('close', () => {
      clientGone = true;
      if (dispatched && !reply.raw.writableFinished) DROPPED_CREATES.add(req); // the bridge may still be acting on it
      upstream.destroy();
    });
    upstream.end(create.body);
  });
}

/**
 * DES-CHAT-ARTIFACTS-001 §4.3 (A3): crew's OWN create of a proposal's document, in process. It runs the same
 * `prepareDocCreate` the proxy route runs (so the `chat_id` grant is checked through the accepted record exactly as for
 * any caller), then posts the prepared body to the project's bridge and records the grounding sidecar. Never replayed:
 * a connection lost after the body was sent answers 502 `create_undetermined`, and the caller looks the document up.
 */
export async function createDocInProcess(
  adapter: CoreAdapter,
  deps: Pick<InteractiveProxyDeps, 'settings' | 'pool' | 'grounding' | 'roster' | 'proposalGrant' | 'stateHome' | 'home' | 'log'>,
  projectId: string,
  body: Record<string, unknown>,
  actorId: string,
): Promise<{ status: number; body: unknown }> {
  const root = await projectDocsRoot(adapter, deps.settings, projectId, deps);
  if (root === null) return { status: 404, body: { error: `Project ${projectId} not found` } };
  const create = await prepareDocCreate(Buffer.from(JSON.stringify(body), 'utf8'), 'application/json', adapter, projectId, deps.log, (chatId, pid) => deps.proposalGrant?.(chatId, pid, actorId) ?? null);
  if (create.refusal !== undefined) return { status: 400, body: create.refusal };
  if (create.binding?.clisJson !== undefined && deps.roster !== undefined) {
    const seatErr = proxyValidateClisJson(create.binding.clisJson, deps.roster());
    if (seatErr !== null) return { status: 400, body: { error: seatErr } };
  }
  const bridge = await deps.pool.ensure(root);
  const token = create.binding !== undefined ? deps.grounding?.beginCreate(projectId) : undefined;
  try {
    const endCreate = deps.pool.openCreate(projectId, { id: actorId, kind: 'human', trust: 'operator' }); // the person whose accepted proposal this is
    if (endCreate === null) return { status: 409, body: { code: 'create_in_progress', error: CREATE_IN_PROGRESS, retry_after_seconds: CREATE_RETRY_AFTER_SECONDS } };
    let answer: { status: number; body: Buffer };
    const startedAt = Date.now() - 2000;
    let hold = false;
    try {
      answer = await postToBridge(bridge, DOC_CREATE_PATH, create.body);
    } catch (err) {
      hold = (err as CreateForwardError).createDispatched === true; // still running there: the grant runs out on its own
      throw err;
    } finally {
      if (!hold) endCreate();
      scrubWithRetries(root, startedAt);
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(answer.body.toString('utf8'));
    } catch {
      parsed = { error: answer.body.toString('utf8').slice(0, 400) };
    }
    const name = (parsed as { name?: unknown } | null)?.name;
    if (answer.status >= 200 && answer.status < 300 && create.binding !== undefined && deps.grounding !== undefined && typeof name === 'string' && name !== '') {
      deps.grounding.record(root, name, {
        project_id: create.binding.projectId,
        repo_refs: create.binding.repoRefs,
        ...(create.binding.style !== undefined ? { style: create.binding.style } : {}),
        ...(create.binding.clisJson !== undefined ? { clis_json: create.binding.clisJson } : {}),
        ...(create.binding.channel !== undefined ? { channel: create.binding.channel } : {}),
        ...(create.binding.actor !== undefined ? { actor: create.binding.actor } : {}),
      });
    }
    // crew#2206: an error the bridge wrote may quote the base it dialled, which carries its credential.
    return { status: answer.status, body: JSON.parse(scrubBridgeKey(JSON.stringify(parsed))) as unknown };
  } catch (err) {
    if ((err as CreateForwardError).createDispatched === true) return { status: 502, body: CREATE_UNDETERMINED };
    throw err;
  } finally {
    if (token !== undefined) deps.grounding?.settleCreate(token);
  }
}

/** POST a small JSON body to the bridge and buffer its answer. A failure after the body was flushed is marked
 *  `createDispatched` (the bridge may have acted on it). */
function postToBridge(bridge: LiveBridge, target: string, body: Buffer): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let dispatched = false;
    const upstream = httpRequest(
      {
        host: bridge.host,
        port: bridge.port,
        method: 'POST',
        path: target,
        headers: { host: `${bridge.host}:${bridge.port}`, 'content-type': 'application/json', 'content-length': String(body.length) },
      },
      (res) => {
        dispatched = true;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', (err) => {
          (err as CreateForwardError).createDispatched = true;
          rejectPromise(err);
        });
        res.on('end', () => resolvePromise({ status: res.statusCode ?? 502, body: Buffer.concat(chunks) }));
      },
    );
    upstream.on('finish', () => {
      dispatched = true;
    });
    upstream.on('error', (err) => {
      (err as CreateForwardError).createDispatched = dispatched;
      rejectPromise(err);
    });
    upstream.end(body);
  });
}

function isConnectionRefused(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH';
}

/**
 * Errors that mean "the upstream tore down its side after the CLIENT already left" — normal
 * teardown noise when a browser tab closes mid-stream. Only used when `clientGone` is already
 * true so we are sure the client left first and the upstream is reacting to the destroyed socket.
 */
export function isClientGoneError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg === 'aborted' || msg.toLowerCase().startsWith('aborted');
}

/** §5.6's failure shape: a machine-readable code plus a command the operator can actually run. */
function unavailable(reply: FastifyReply, err: unknown, log?: (msg: string) => void): FastifyReply {
  if (!(err instanceof BridgeUnavailableError)) throw err;
  log?.(`interactive bridge unavailable: ${err.message}`);
  return reply.code(503).send({ code: 'bridge_unavailable', hint: err.hint });
}

/**
 * One proxied exchange, socket to socket. `reply.hijack()` hands us the raw response before
 * Fastify can serialize or buffer anything, which is what lets an SSE chunk reach the browser
 * the moment the bridge emits it rather than at stream close.
 */
function forward(
  req: FastifyRequest,
  reply: FastifyReply,
  bridge: LiveBridge,
  target: string,
  prefix: string,
): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    let clientGone = false;
    const upstream = httpRequest(
      {
        host: bridge.host,
        port: bridge.port,
        method: req.method,
        path: target,
        headers: forwardableRequestHeaders(req.headers, bridge),
      },
      (res) => {
        reply.hijack();
        let documentFinished = false;
        const headers: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          if (HOP_BY_HOP.has(name) || value === undefined) continue;
          headers[name] = name === 'location' && typeof value === 'string' ? rewriteLocation(value, bridge, prefix) : value;
        }
        // crew#1048: a document is untrusted HTML served on the daemon's origin. Sandbox it in the
        // response itself, so opening it directly (not in studio's sandboxed iframe) gives its
        // scripts an opaque origin, never the daemon's API. Any upstream CSP still applies too.
        const contentType = String(res.headers['content-type'] ?? '');
        const html = contentType.split(';')[0]?.trim().toLowerCase() === 'text/html';
        const document = html && !/^attachment/i.test(String(res.headers['content-disposition'] ?? '').trimStart());
        if (html) {
          const upstreamCsp = headers['content-security-policy'];
          headers['content-security-policy'] = [
            ...(upstreamCsp === undefined ? [] : Array.isArray(upstreamCsp) ? upstreamCsp : [upstreamCsp]),
            'sandbox allow-scripts',
          ];
        }
        const baseCsp = headers['content-security-policy'];
        const setCsp = (hashes: readonly string[] = []): void => {
          const policy = document ? [
            ...(baseCsp === undefined ? [] : Array.isArray(baseCsp) ? baseCsp : [baseCsp]),
            documentCsp(hashes), INLINE_ONLY_POLICY,
          ] : baseCsp;
          // The daemon's clickjacking guard stays beside every upstream and document policy, including refusals.
          const csp = keepFrameGuard(reply.raw, policy);
          if (csp !== undefined) headers['content-security-policy'] = csp;
        };
        setCsp();
        if (document) {
          delete headers['etag'];
          delete headers['last-modified'];
          headers['cache-control'] = 'no-store';
          headers['x-dns-prefetch-control'] = 'off';
          headers['referrer-policy'] = 'no-referrer';
          headers['x-content-type-options'] = 'nosniff';
        }
        const status = res.statusCode ?? 502;
        if (status >= 500) {
          // crew#1359: a hijacked reply skips the daemon's onSend hook. An upstream server error is read whole (bounded)
          // and sanitized like the daemon's own: a 500 answers a code and a generic message, other 5xx lose file paths.
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size <= UPSTREAM_ERROR_BODY_MAX) chunks.push(c);
          });
          res.on('end', () => {
            const out = upstreamErrorBody(req, status, Buffer.concat(chunks), size > UPSTREAM_ERROR_BODY_MAX, headers);
            delete headers['transfer-encoding'];
            headers['content-length'] = String(out.length);
            reply.raw.writeHead(status, headers);
            reply.raw.end(out);
            resolvePromise();
          });
        } else if (document && req.method !== 'HEAD') {
          // No headers or partial bytes leave until the whole document is safe to serve. Cap compressed input AND
          // decompressed output so neither an endless upstream nor a compression bomb can grow this buffer unbounded.
          let chunks: Buffer[] = [];
          let size = 0;
          delete headers['content-encoding'];
          delete headers['transfer-encoding'];
          delete headers['content-length'];
          const finish = (body: Buffer, code = status): void => {
            documentFinished = true;
            chunks = [];
            headers['content-length'] = String(body.length);
            reply.raw.writeHead(code, headers);
            reply.raw.end(body);
            resolvePromise();
          };
          const refuse = (error: string): void => {
            headers['content-type'] = 'application/json; charset=utf-8';
            finish(Buffer.from(JSON.stringify({ code: 'document_refused', error })), 502);
            res.destroy();
          };
          res.on('data', (c: Buffer) => {
            if (documentFinished) return;
            size += c.length;
            if (size > DOCUMENT_BODY_MAX) refuse(`document body exceeds ${DOCUMENT_BODY_MAX} bytes`);
            else chunks.push(c);
          });
          res.on('end', () => {
            if (documentFinished) return;
            const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
            let body: Buffer = Buffer.concat(chunks);
            try {
              const opts = { maxOutputLength: DOCUMENT_BODY_MAX };
              if (encoding === 'gzip') body = gunzipSync(body, opts);
              else if (encoding === 'deflate') body = inflateSync(body, opts);
              else if (encoding === 'br') body = brotliDecompressSync(body, opts);
              else if (encoding !== '' && encoding !== 'identity') {
                refuse(`unsupported document content-encoding: ${encoding}`);
                return;
              }
            } catch (err) {
              refuse((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
                ? `decoded document body exceeds ${DOCUMENT_BODY_MAX} bytes`
                : `could not decode document content-encoding: ${encoding}`);
              return;
            }
            // A different charset cannot be hashed as UTF-8 safely: preserve its decoded bytes and render without JS.
            const charset = /;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/i.exec(contentType);
            if (charset === null || ['utf-8', 'utf8'].includes((charset[1] ?? charset[2] ?? charset[3] ?? '').trim().toLowerCase())) {
              const guarded = guardBundle(body, MAX_INLINE_SCRIPTS);
              if (guarded.tooMany !== undefined) {
                req.log.warn({ count: guarded.tooMany, limit: MAX_INLINE_SCRIPTS }, 'proxy: document has too many inline scripts; served with scripts disabled');
              } else {
                body = guarded.body;
                setCsp(guarded.scriptHashes);
              }
            }
            finish(body);
          });
        } else {
          reply.raw.writeHead(status, headers);
          // No `pipeline` and no buffering layer: `pipe` forwards each chunk as it lands, and
          // Node flushes it because we never set a highWaterMark barrier in between.
          res.pipe(reply.raw);
          res.on('end', () => resolvePromise());
        }
        res.on('error', (err) => {
          if (documentFinished) return;
          if (clientGone && isClientGoneError(err)) {
            req.log.info({ method: req.method, url: req.url }, 'proxy: client disconnected before upstream finished');
            reply.raw.destroy();
            resolvePromise();
            return;
          }
          reply.raw.destroy();
          rejectPromise(err);
        });
      },
    );

    upstream.on('error', (err) => {
      if (clientGone && isClientGoneError(err)) {
        req.log.info({ method: req.method, url: req.url }, 'proxy: client disconnected, upstream aborted');
        if (reply.raw.headersSent) reply.raw.destroy();
        resolvePromise();
        return;
      }
      if (reply.raw.headersSent) reply.raw.destroy();
      rejectPromise(err);
    });
    // If the client hangs up mid-stream (closing an SSE tab), stop pulling from the bridge.
    // clientGone prevents a race where the upstream then errors with ECONNRESET/aborted from
    // being re-raised as an unhandled rejection when we already know the client left.
    reply.raw.on('close', () => {
      clientGone = true;
      upstream.destroy();
    });
    req.raw.pipe(upstream);
  });
}
