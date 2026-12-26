/**
 * `/api/v1/apps` (DES-APPS-001 §7.6), the app store's routes.
 *
 *  - `GET /apps[?project=][&archived=active|archived|all]` (observer), `POST /apps {slug, name?, projectId}` (operator):
 *    list (the active apps unless asked); add an app.
 *  - `GET /apps/:app` (observer): the spec at head, the versions with their receipts, the undo pointer.
 *  - `GET /apps/:app/calls` (human operator): up to 200 call records, newest last, memory only; a restart starts empty.
 *  - `GET /apps/:app/versions/:version` (observer, G3/G16): an accepted version's files as they were.
 *  - `POST /apps/:app/archive`, `/unarchive` (HUMAN operator, G16): hide the app from the list and refuse its version
 *    changes (edits, undo, redo, restore, new turns), or open it again; nothing is deleted. Reads, queries and the
 *    action routes are not changed by archiving.
 *  - `POST /apps/:app/edits`, `/undo`, `/redo`, `/restore` (HUMAN operator): each carries the version it was
 *    made on (`409 stale_base`); while a turn runs, `409 turn_in_flight`.
 *  - `POST /apps/:app/query` (observer, a person): the executor (K2b, `exec/executor.ts`) runs one named
 *    query of an accepted version; without one, the receipt and the query are checked, then `501`.
 *  - actions (prepare, run, records, grant, revoke; HUMAN operator): the write path (K2b, `actions/`) when the
 *    daemon has one, else `501` after the human check; `GET …/actions/:id/grant` (observer) reads a grant.
 *    Publish (HUMAN operator): a new governed run bound to a persisted manifest.
 *  - `POST /apps/:app/turns` (HUMAN operator, K5): one message launches one `apps-turn` run and holds the app (`501` while this daemon
 *    has no launcher).
 *  - `POST /apps/check {token, app, commit}`: the `apps_check` Tool's route, authenticated by the unit's
 *    capability token (bearer-exempt like `/mcp/call`); `503` while the engine cannot verify one.
 *
 * Human-only means an actor of kind `human` at operator trust or above (the editors routes' rule): an
 * authenticated `kind: agent, trust: operator` caller cannot mint a receipt. Under `auth=off` every
 * same-user caller is the local human: Apps guards against frames, other origins and agent seats, not the
 * person's own processes (DES §7.3).
 */

import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { record, z } from '../zod.js';

import { LOCAL_ACTOR, trustAtLeast, viewOf } from '../api/auth.js';
import type { AuditLog } from '../api/audit.js';
import type { Actor, AppEditOp, AppErrorBody, AppPublishBody } from '../core/types.js';
import { APP_NAMED_ID_RE, parseSpec } from './spec.js';
import { APP_SLUG_RE, AppStore, AppStoreError, candidateDigest, type AppListKey } from './store.js';
import { QUERY_TEXT_MAX_BYTES } from './check.js';
import { AppWriteError, type AppWritePath } from './actions/write-path.js';
import type { AppStageService, StageRecord } from './actions/stages.js';
import { type ConversationLineage, CONVERSATION_ID_RE } from './actions/lineage.js';
import type { ConversationApps } from './actions/conversation-apps.js';
import { assignmentsOf } from './assignments.js';
import { AppExecError, type AppExecutor } from './exec/executor.js';
import { AppGitError } from './git.js';
import { appDetailFor, appRefusalFor, appVersionReadFor, type AppRefusal } from './views.js';
import { produce, PublishService, type PublishDeps } from './publish/run.js';
import { publishCheck } from './publish/check.js';

const V = '/api/v1';

/**
 * An edit body holds a whole spec (2 MB) and up to 50 query texts (64 KB each): 12 MB covers every edit the
 * contract allows, JSON escaping included, and is published on `AppEditsBody` (codex r1 on the store).
 */
const EDIT_BODY_LIMIT = 12 * 1024 * 1024;

export interface AppRoutesDeps {
  store: AppStore;
  audit: Pick<AuditLog, 'record'>;
  /** Whether a project exists; absent = not checked (an engine without projects). */
  projectExists?: (id: string) => Promise<boolean>;
  /**
   * Verifies a unit's capability token for `POST /apps/check` and answers the run it belongs to. Absent
   * until the engine carries one: the route answers 503 and does nothing.
   */
  verifyUnitToken?: (token: string) => Promise<{ runId: string; phase: string } | null>;
  /** (K2b) The executor; absent = the query route checks the receipt and answers 501. */
  executor?: AppExecutor;
  /** (K2b) The write path; absent = the action routes answer 501 after the human check. */
  writePath?: AppWritePath;
  /** (weekly review) Staged writes; absent = the stage routes are not served. */
  stages?: AppStageService;
  /** (weekly review) Which chat continues which; absent = no lineage routes and every chat is its own root. */
  lineage?: ConversationLineage;
  /** (weekly review) Which apps a conversation built; absent = no association routes and a turn's `conversation` is ignored. */
  conversationApps?: ConversationApps;
  publish?: PublishDeps;
}

const actorOf = (req: FastifyRequest): Actor => req.actor ?? LOCAL_ACTOR;

function refuse(reply: FastifyReply, status: number, body: AppErrorBody): FastifyReply {
  return reply.code(status).send(body);
}

function badRequest(reply: FastifyReply, err: z.ZodError): FastifyReply {
  return refuse(reply, 400, { code: 'bad_request', error: err.issues.slice(0, 10).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
}

/**
 * Zod reports an over-long array and still parses every element (codex r2 on the store), so a body's
 * arrays are measured before the schema sees it.
 */
function overLong(body: unknown, key: string, max: number): boolean {
  const v = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined;
  return Array.isArray(v) && v.length > max;
}

/** `reader`: the actor the refusal is answered to as {@link appRefusalFor} reduces it (the query route); absent = whole. */
function fail(reply: FastifyReply, err: unknown, reader?: Actor): FastifyReply {
  const send = (status: number, body: AppRefusal): FastifyReply => reply.code(status).send(reader === undefined ? body : appRefusalFor(reader, body));
  if (err instanceof AppStoreError) return send(err.status, { code: err.code, error: err.message, ...err.extra });
  if (err instanceof AppExecError || err instanceof AppWriteError) {
    if (err.extra.retryAfterMs !== undefined) void reply.header('retry-after', String(Math.max(1, Math.ceil(err.extra.retryAfterMs / 1000))));
    return send(err.status, { code: err.code, error: err.message, ...err.extra });
  }
  // The app repo was changed in a way crew refuses to read or write through (a link, a commondir file, an
  // object that does not hash to its id): nothing landed.
  if (err instanceof AppGitError && err.code === 'corrupt') return send(409, { code: 'unreadable_tree', error: err.message });
  // (crew#1325, codex r1) An error crew did not name (a store's parse error quotes the text it stopped in) is a 500
  // as before; a non-human reader's carries no words. The error itself is logged.
  if (reader !== undefined && viewOf(reader) === 'agent') {
    reply.log.error({ err }, 'an app query failed');
    throw new Error('the query was not answered (internal error)');
  }
  throw err;
}

const base = z.int().min(1);
const slugParam = z.string().regex(APP_SLUG_RE);
export const AppCreateSchema = z.strictObject({ slug: z.string().min(1).max(64), name: z.string().min(1).max(120).optional(), projectId: z.string().min(1).max(128) });
// The spec rides as `unknown` and is parsed by `parseSpec` (the structure bound, then the schema) in the
// handler, so an over-large document never reaches zod whole (codex r1 on the schema PR).
const EditOpSchema = z.discriminatedUnion('op', [
  // `.optional()`: zod 4 requires a `z.unknown()` key to be present; zod 3 let it be absent (then
  // `parseSpec` refuses the missing document with its own findings), and so does this.
  z.strictObject({ op: z.literal('spec'), spec: z.unknown().optional() }),
  z.strictObject({ op: z.literal('query-text'), query: z.string().regex(APP_NAMED_ID_RE), text: z.string().max(QUERY_TEXT_MAX_BYTES) }),
]);
export const AppEditsSchema = z.strictObject({ base, ops: z.array(EditOpSchema).min(1).max(50), summary: z.string().min(1).max(200).optional() });
export const AppHistoryMoveSchema = z.strictObject({ base });
/** (G16) Archive and unarchive take no fields: `{}` (or no body). */
export const AppArchiveSchema = z.strictObject({});
const LIST_SCOPES = ['active', 'archived', 'all'] as const;

/** (crew#1678) The most apps one page of `GET /apps` answers. */
export const APPS_PAGE_MAX = 200;

/** Which list a cursor continues: its `project` (`null` = every project) and `archived` scope. */
type AppsListFilter = { project: string | null; scope: (typeof LIST_SCOPES)[number] };

/** The list a cursor belongs to, as a short fixed-length tag (a project id may be long: the cursor stays bounded). */
function appsListTag(filter: AppsListFilter): string {
  return createHash('sha256').update(JSON.stringify([filter.project, filter.scope])).digest('base64url').slice(0, 16);
}

/** (crew#1678) A page's `nextCursor`: the last app's place in the list's order and the list it is in, opaque to a client. */
function appsCursorOf(key: AppListKey, filter: AppsListFilter): string {
  return Buffer.from(JSON.stringify([key.createdAt, key.slug, appsListTag(filter)]), 'utf8').toString('base64url');
}

/** The place a cursor names, or `undefined` when it is malformed or was given for another list (project or scope). */
function appsCursorKey(cursor: string, filter: AppsListFilter): AppListKey | undefined {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length !== 3) return undefined;
    const [createdAt, slug, tag] = v as [unknown, unknown, unknown];
    if (tag !== appsListTag(filter)) return undefined;
    return typeof createdAt === 'number' && Number.isFinite(createdAt) && typeof slug === 'string' && slug !== '' ? { createdAt, slug } : undefined;
  } catch {
    return undefined;
  }
}
const version = z.union([z.int().min(1), z.string().regex(/^[0-9a-fA-F]{40}$/)]);
export const AppRestoreSchema = z.strictObject({ base, version });
export const AppQuerySchema = z.strictObject({ version, query: z.string().regex(APP_NAMED_ID_RE), params: record(z.string(), z.unknown()).optional() });
export const AppTurnSchema = z.strictObject({ base, message: z.string().min(1).max(8000), about: z.array(z.string().min(1).max(64)).max(20).optional(), oneSeat: z.boolean().optional(), conversation: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, 'a conversation id is 1-128 of A-Z a-z 0-9 _ . : -').optional() });
export const ConversationAppSchema = z.strictObject({ app: z.string().regex(APP_SLUG_RE), run: z.string().min(1).max(128).optional() });
const audienceValues = z.array(z.string().min(1).max(256)).min(1).max(100);
export const AppPublishSchema = z.strictObject({
  base,
  targets: z.array(z.enum(['studio', 'site', 'embed', 'teams'])).min(1).max(4),
  site: z.strictObject({ origin: z.string().min(1).max(2048) }),
  identity: z.strictObject({ profile: z.enum(['oidc', 'entra']), issuer: z.string().min(1).max(2048), clientId: z.string().min(1).max(256), tenantId: z.string().max(128).optional(), scope: z.string().max(2048).optional(), allowRanges: z.array(z.string().max(64)).max(100).optional() }).nullable(),
  audience: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('public') }),
    z.strictObject({ kind: z.literal('oidc-groups'), groups: audienceValues, claim: z.string().min(1).max(256).optional() }),
    z.strictObject({ kind: z.literal('oidc-email-domain'), domains: audienceValues }),
    z.strictObject({ kind: z.literal('entra-roles'), roles: audienceValues }),
    z.strictObject({ kind: z.literal('entra-groups'), groups: audienceValues }),
  ]),
  embedOrigins: z.array(z.string().max(2048)).max(100).optional(),
});
export const AppsProduceSchema = z.strictObject({ token: z.string().min(1).max(4096) });
/** (weekly review) A caller-owned idempotency key: the same key on every prepare of one staged write, so a re-prepare never sends a new one. */
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** `commit`: the builder's candidate COMMIT in the app repo (crew reads its tree and writes the lock on it). */
export const AppActionPrepareSchema = z.strictObject({ version, params: record(z.string(), z.unknown()).optional(), idempotencyKey: z.string().regex(IDEMPOTENCY_KEY_RE, 'an idempotency key is 8-64 of A-Z a-z 0-9 _ -').optional() });
// `z.guid()`: any 8-4-4-4-12 hex id, as zod 3's `.uuid()` accepted (zod 4's `z.uuid()` also checks the RFC variant).
export const AppTurnAcceptSchema = z.strictObject({ expectedDigest: z.string().regex(/^[0-9a-f]{64}$/).optional() });
export const AppTurnPreviewQuerySchema = z.strictObject({ query: z.string().regex(APP_NAMED_ID_RE), params: record(z.string(), z.unknown()).optional() });
export const AppStageSchema = z.strictObject({ version, params: record(z.string(), z.unknown()).optional(), conversation: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, 'a conversation id is 1-128 of A-Z a-z 0-9 _ . : -').optional() });
export const ConversationLineageSchema = z.strictObject({ parent: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, 'a conversation id is 1-128 of A-Z a-z 0-9 _ . : -') });
export const AppStageApproveSchema = z.strictObject({ preview: z.string().regex(/^[0-9a-f]{64}$/).optional() });
export const AppStageReconcileSchema = z.strictObject({ person: z.enum(['applied', 'not_applied']).optional() });
export const AppActionRunSchema = z.strictObject({ record: z.guid() });
export const AppActionGrantSchema = z.strictObject({ version });
export const AppsCheckSchema = z.union([
  // (K5) The Tool's form: the engine's snapshot of the builder's worktree; crew finds the app by the unit's run.
  z.strictObject({ token: z.string().min(1).max(4096), tree: z.string().regex(/^[0-9a-fA-F]{40}$/), manifest: z.unknown().optional() }),
  z.strictObject({ token: z.string().min(1).max(4096), app: slugParam, commit: z.string().regex(/^[0-9a-fA-F]{40}$/), manifest: z.unknown().optional() }),
]);

export function registerAppRoutes(app: FastifyInstance, deps: AppRoutesDeps): void {
  const { store } = deps;
  if (deps.publish !== undefined) store.publisher = new PublishService(deps.publish);

  const humanOnly = (req: FastifyRequest, reply: FastifyReply, what: string): boolean => {
    const actor = actorOf(req);
    if (actor.kind === 'human' && trustAtLeast(actor, 'operator')) return true;
    void refuse(reply, 403, { code: 'human_only', error: `only a human operator can ${what} (you are ${actor.kind}/${actor.trust})` });
    return false;
  };
  const slugOf = (req: FastifyRequest, reply: FastifyReply): string | null => {
    const parsed = slugParam.safeParse((req.params as { app?: string }).app);
    if (parsed.success && store.has(parsed.data)) return parsed.data;
    void refuse(reply, 404, { code: 'unknown_app', error: `no app ${JSON.stringify((req.params as { app?: string }).app)}` });
    return null;
  };
  const landed = async (slug: string, v: Awaited<ReturnType<AppStore['edit']>>) => ({ app: await store.detail(slug), landed: v });
  const audited = (req: FastifyRequest, slug: string, v: { version: number; receipt: { kind: string } | null; base: number | null }, how: string): void => {
    deps.audit.record('apps.version.landed', actorOf(req), { detail: { app: slug, version: v.version, base: v.base, receipt: v.receipt?.kind ?? null, how } });
  };

  app.get(`${V}/apps`, { config: { manifest: { responseType: 'AppsListResponse', statusCodes: [200, 400] } } }, async (req, reply) => {
    const q = z.object({
      project: z.string().min(1).max(128).optional(),
      archived: z.enum(LIST_SCOPES).optional(),
      // (crew#1678) A page at a time: `limit` apps, after `cursor` (the previous page's `nextCursor`).
      limit: z.coerce.number().int().min(1).max(APPS_PAGE_MAX).optional(),
      cursor: z.string().min(1).max(512).optional(),
    }).safeParse(req.query ?? {});
    if (!q.success) return badRequest(reply, q.error);
    const scope = q.data.archived ?? 'active';
    if (q.data.limit === undefined) {
      if (q.data.cursor !== undefined) return refuse(reply, 400, { code: 'bad_request', error: 'cursor: a cursor continues a paged list; send limit with it' });
      return { apps: store.list(q.data.project, scope) };
    }
    const filter: AppsListFilter = { project: q.data.project ?? null, scope };
    const after = q.data.cursor === undefined ? null : appsCursorKey(q.data.cursor, filter);
    if (after === undefined) return refuse(reply, 400, { code: 'bad_request', error: 'cursor: not a cursor of this list (send the same project and archived as the page that gave it)' });
    const page = store.listPage(q.data.project, scope, q.data.limit, after);
    return { apps: page.apps, nextCursor: page.next === null ? null : appsCursorOf(page.next, filter) };
  });

  app.post(`${V}/apps`, { config: { manifest: { requestType: 'CreateAppBody', responseType: 'AppDetailResponse', statusCodes: [201, 400, 404, 409, 422, 503] } } }, async (req, reply) => {
    const parsed = AppCreateSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const { slug, projectId } = parsed.data;
    try {
      await store.assertNewSlug(slug);
      if (deps.projectExists !== undefined && !(await deps.projectExists(projectId))) {
        return refuse(reply, 404, { code: 'unknown_project', error: `no project ${JSON.stringify(projectId)}` });
      }
      const detail = await store.create({ slug, name: parsed.data.name ?? slug, projectId, actor: actorOf(req) });
      deps.audit.record('apps.app.created', actorOf(req), { detail: { app: slug, projectId, repoId: detail.repoId, receipt: detail.head.receipt } });
      return reply.code(201).send({ app: appDetailFor(actorOf(req), detail) });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get(`${V}/apps/:app`, { config: { manifest: { responseType: 'AppDetailResponse', statusCodes: [200, 404, 409, 503] } } }, async (req, reply) => {
    const slug = slugOf(req, reply);
    if (slug === null) return reply;
    try {
      return { app: appDetailFor(actorOf(req), await store.detail(slug)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // The executor's ring is for observing this daemon; durable history belongs in the audit log. Its records name
  // each viewer, so a human operator reads them, never an observer, a seat or a plugin (coord review W4).
  app.get(`${V}/apps/:app/calls`, { config: { manifest: { responseType: 'AppCallRecordsResponse', statusCodes: [200, 403, 404, 501] } } }, async (req, reply) => {
    const slug = slugOf(req, reply);
    if (slug === null) return reply;
    if (!humanOnly(req, reply, "read an app's call records")) return reply;
    if (deps.executor === undefined) return refuse(reply, 501, { code: 'not_implemented', error: 'this daemon has no app query executor' });
    return { app: slug, records: deps.executor.callRecords(slug) };
  });

  // (G3, G16b) An accepted version as it was: a version number, or a commit of the app's repo.
  app.get(`${V}/apps/:app/versions/:version`, { config: { manifest: { responseType: 'AppVersionReadResponse', statusCodes: [200, 404, 409, 503] } } }, async (req, reply) => {
    const slug = slugOf(req, reply);
    if (slug === null) return reply;
    const raw = String((req.params as { version?: string }).version ?? '');
    const n = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : null;
    const version = n !== null && Number.isSafeInteger(n) ? n : /^[0-9a-fA-F]{40}$/.test(raw) ? raw : null;
    if (version === null) return refuse(reply, 404, { code: 'unknown_version', error: `${slug} has no version ${JSON.stringify(raw.slice(0, 64))}` });
    try {
      return { version: appVersionReadFor(actorOf(req), await store.versionRead(slug, version)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // (G16, operator ruling D5) Archive with Restore: a person hides an app and closes it to changes, or opens it again.
  for (const direction of ['archive', 'unarchive'] as const) {
    app.post(
      `${V}/apps/:app/${direction}`,
      { config: { manifest: { requestType: 'AppArchiveBody', responseType: 'AppDetailResponse', statusCodes: [200, 400, 403, 404, 409, 503] } } },
      async (req, reply) => {
        if (!humanOnly(req, reply, `${direction} an app`)) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        const parsed = AppArchiveSchema.safeParse(req.body ?? {});
        if (!parsed.success) return badRequest(reply, parsed.error);
        try {
          const changed = direction === 'archive' ? await store.archive(slug, { actor: actorOf(req) }) : await store.unarchive(slug);
          if (changed) deps.audit.record(direction === 'archive' ? 'apps.app.archived' : 'apps.app.unarchived', actorOf(req), { detail: { app: slug } });
          return { app: appDetailFor(actorOf(req), await store.detail(slug)) };
        } catch (err) {
          return fail(reply, err);
        }
      },
    );
  }

  app.post(
    `${V}/apps/:app/edits`,
    { bodyLimit: EDIT_BODY_LIMIT, config: { manifest: { requestType: 'AppEditsBody', responseType: 'AppLandedResponse', statusCodes: [200, 400, 403, 404, 409, 422, 503] } } },
    async (req, reply) => {
      if (!humanOnly(req, reply, 'edit an app')) return reply;
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      if (overLong(req.body, 'ops', 50)) return refuse(reply, 400, { code: 'bad_request', error: 'an edit holds at most 50 ops' });
      const parsed = AppEditsSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      const ops: AppEditOp[] = [];
      for (const [i, op] of parsed.data.ops.entries()) {
        if (op.op === 'query-text') {
          ops.push(op);
          continue;
        }
        const spec = parseSpec(op.spec);
        if (spec.spec === null) {
          const findings = spec.findings.map((f) => ({ ...f, path: `$.ops[${i}].spec${f.path.slice(1)}` }));
          return refuse(reply, 422, { code: 'check_failed', error: findings.map((f) => f.message).slice(0, 5).join('; '), findings });
        }
        ops.push({ op: 'spec', spec: spec.spec });
      }
      try {
        const v = await store.edit(slug, { base: parsed.data.base, ops, summary: parsed.data.summary, actor: actorOf(req) });
        audited(req, slug, v, 'edit');
        return await landed(slug, v);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  for (const direction of ['undo', 'redo'] as const) {
    app.post(
      `${V}/apps/:app/${direction}`,
      { config: { manifest: { requestType: 'AppHistoryMoveBody', responseType: 'AppLandedResponse', statusCodes: [200, 400, 403, 404, 409, 422, 503] } } },
      async (req, reply) => {
        if (!humanOnly(req, reply, `${direction} an app version`)) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        const parsed = AppHistoryMoveSchema.safeParse(req.body);
        if (!parsed.success) return badRequest(reply, parsed.error);
        try {
          const v = await store.move(slug, direction, { base: parsed.data.base, actor: actorOf(req) });
          audited(req, slug, v, direction);
          return await landed(slug, v);
        } catch (err) {
          return fail(reply, err);
        }
      },
    );
  }

  app.post(
    `${V}/apps/:app/restore`,
    { config: { manifest: { requestType: 'AppRestoreBody', responseType: 'AppLandedResponse', statusCodes: [200, 400, 403, 404, 409, 422, 503] } } },
    async (req, reply) => {
      if (!humanOnly(req, reply, 'restore an app version')) return reply;
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      const parsed = AppRestoreSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      try {
        const v = await store.restore(slug, { base: parsed.data.base, version: parsed.data.version, actor: actorOf(req) });
        audited(req, slug, v, 'restore');
        return await landed(slug, v);
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  app.post(
    `${V}/apps/:app/query`,
    { config: { manifest: { requestType: 'AppQueryBody', responseType: 'AppQueryResponse', statusCodes: [200, 400, 403, 404, 409, 422, 429, 501, 502, 503, 504] } } },
    async (req, reply) => {
      // An app's live data reaches a person through the app's host only: never a plugin actor, and never an
      // agent seat (no value read from a row goes to a model, DES §5.2), whatever its trust.
      const actor = actorOf(req);
      if (actor.kind === 'plugin' || actor.kind === 'agent') return refuse(reply, 403, { code: 'human_only', error: `an app's query answers a person through the app; a ${actor.kind} actor cannot run one` });
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      const parsed = AppQuerySchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      if (deps.executor !== undefined) {
        try {
          const auth = req.headers.authorization;
          return await deps.executor.runQuery({ app: slug, version: parsed.data.version, query: parsed.data.query, ...(parsed.data.params !== undefined ? { params: parsed.data.params } : {}), actor, ...(typeof auth === 'string' ? { authorization: auth } : {}) });
        } catch (err) {
          return fail(reply, err, actor);
        }
      }
      try {
        // DES §7.2 steps 1-2: an accepted receipt for (app, tree), and the query in that tree.
        const { spec } = await store.acceptedSpec(slug, parsed.data.version);
        if (!spec.queries.some((q) => q.id === parsed.data.query)) {
          return refuse(reply, 404, { code: 'unknown_query', error: `this version of ${slug} has no query ${parsed.data.query}` });
        }
        return refuse(reply, 501, { code: 'not_implemented', error: 'queries do not run on this daemon yet; nothing was sent to a source' });
      } catch (err) {
        return fail(reply, err, actor);
      }
    },
  );

  // The write path (K2b) when this daemon has one. The boundary holds either way:
  // a human operator only.
  const stub = (method: 'POST' | 'GET' | 'DELETE', path: string, what: string): void => {
    app.route({
      method,
      url: `${V}/apps/:app${path}`,
      config: { manifest: { statusCodes: [403, 404, 501] } },
      handler: async (req, reply) => {
        if (!humanOnly(req, reply, what)) return reply;
        if (slugOf(req, reply) === null) return reply;
        return refuse(reply, 501, { code: 'not_implemented', error: `${what} is not served by this daemon yet; nothing happened` });
      },
    });
  };
  const wp = deps.writePath;
  const actionId = (req: FastifyRequest, reply: FastifyReply): string | null => {
    const id = (req.params as { id?: string }).id;
    if (typeof id === 'string' && APP_NAMED_ID_RE.test(id)) return id;
    void refuse(reply, 404, { code: 'unknown_action', error: `no action ${JSON.stringify(id)}` });
    return null;
  };
  if (wp === undefined) {
    stub('POST', '/actions/:id/prepare', 'prepare an action');
    stub('POST', '/actions/:id/run', 'run an action');
    stub('GET', '/actions/records/:id', 'read an action record');
    stub('POST', '/actions/:id/grant', 'grant an action');
    stub('DELETE', '/actions/:id/grant', 'revoke an action');
  } else {
    const codes = [200, 400, 403, 404, 409, 429, 502, 503];
    app.post(`${V}/apps/:app/actions/:id/prepare`, { config: { manifest: { requestType: 'AppActionPrepareBody', responseType: 'AppActionPrepareResponse', statusCodes: codes } } }, async (req, reply) => {
      if (!humanOnly(req, reply, 'prepare an action')) return reply;
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      const id = actionId(req, reply);
      if (id === null) return reply;
      const parsed = AppActionPrepareSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      try {
        return await wp.prepareAction(slug, id, { version: parsed.data.version, ...(parsed.data.params !== undefined ? { params: parsed.data.params } : {}), ...(parsed.data.idempotencyKey !== undefined ? { idempotencyKey: parsed.data.idempotencyKey } : {}), actor: actorOf(req) });
      } catch (err) {
        return fail(reply, err);
      }
    });
    const stages = deps.stages;
    if (stages !== undefined) {
      const view = (s: StageRecord) => ({ id: s.id, app: s.app, action: s.action, version: s.version, tree: s.tree, conversation: s.conversation, ...(s.lineageRoot !== undefined ? { conversationId: s.lineageRoot } : {}), state: s.state, key: s.key, attempt: s.attempt, digest: s.digest, params: s.params, ...(s.reason !== undefined ? { reason: s.reason } : {}), ...(s.record !== undefined ? { record: s.record } : {}), ...(s.result !== undefined ? { result: s.result } : {}), ...(s.preview !== undefined ? { preview: s.preview } : {}), ...(s.review !== undefined ? { review: s.review } : {}), createdAt: s.createdAt, updatedAt: s.updatedAt });
      // The effective pre-write review requirement the SAME server policy enforces on approve (read-only; unknown or unreadable = independent).
      // staleReview (always present): a passed review that attested another preview than the one held (or no recorded basis). Added here, not in `view`, so it never competes with the other view fields.
      const staleReview = (s: StageRecord): boolean => s.review?.state === 'passed' && (s.review.basisDigest === undefined || (s.preview !== undefined && s.review.basisDigest !== s.preview.digest));
      const viewR = async (s: StageRecord) => ({ ...view(s), staleReview: staleReview(s), reviewRequirement: await stages.effectiveReviewRequirement() });
      const sid = (req: FastifyRequest): string => String((req.params as { sid?: string }).sid ?? '');
      app.post(`${V}/apps/:app/actions/:id/stage`, { config: { manifest: { requestType: 'AppStageBody', responseType: 'AppStageResponse', statusCodes: [200, 400, 403, 404, 409] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'stage a write')) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        const id = actionId(req, reply);
        if (id === null) return reply;
        const parsed = AppStageSchema.safeParse(req.body);
        if (!parsed.success) return badRequest(reply, parsed.error);
        try {
          const out = await stages.stage(slug, id, { version: parsed.data.version, ...(parsed.data.params !== undefined ? { params: parsed.data.params } : {}), ...(parsed.data.conversation !== undefined ? { conversation: parsed.data.conversation } : {}), actor: actorOf(req) });
          return { stage: await viewR(out.stage), created: out.created };
        } catch (err) {
          return fail(reply, err);
        }
      });
      app.get(`${V}/apps/:app/stages`, { config: { manifest: { responseType: 'AppStageList', statusCodes: [200, 403, 404] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'read staged writes')) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        return { stages: await Promise.all(stages.list(slug, actorOf(req)).map(viewR)) };
      });
      app.get(`${V}/apps/:app/stages/:sid`, { config: { manifest: { responseType: 'AppStageView', statusCodes: [200, 403, 404] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'read a staged write')) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        try {
          return await viewR(stages.view(slug, sid(req), actorOf(req)));
        } catch (err) {
          return fail(reply, err);
        }
      });
      const outcomeReply = async (reply: FastifyReply, out: { stage: StageRecord; outcome: string; reason?: string; result?: unknown }) => {
        const body = { stage: await viewR(out.stage), outcome: out.outcome, ...(out.reason !== undefined ? { reason: out.reason } : {}), ...(out.result !== undefined ? { result: out.result } : {}) };
        return out.outcome === 'unknown' ? reply.code(409).send({ code: 'outcome_unknown', error: 'whether it happened is not known; nothing was sent again: reconcile it', ...body }) : body;
      };
      app.post(`${V}/apps/:app/stages/:sid/preview`, { config: { manifest: { responseType: 'AppStageView', statusCodes: [200, 403, 404, 409, 501] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'preview a staged write')) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        try {
          return await viewR(await stages.preview(slug, sid(req), actorOf(req)));
        } catch (err) {
          return fail(reply, err);
        }
      });
      app.post(`${V}/apps/:app/stages/:sid/approve`, { config: { manifest: { requestType: 'AppStageApproveBody', responseType: 'AppStageOutcomeResponse', statusCodes: [200, 400, 403, 404, 409, 501] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'approve a staged write')) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        const parsed = AppStageApproveSchema.safeParse(req.body ?? {});
        if (!parsed.success) return badRequest(reply, parsed.error);
        try {
          return await outcomeReply(reply, await stages.approve(slug, sid(req), actorOf(req), parsed.data.preview));
        } catch (err) {
          return fail(reply, err);
        }
      });
      app.post(`${V}/apps/:app/stages/:sid/reconcile`, { config: { manifest: { requestType: 'AppStageReconcileBody', responseType: 'AppStageOutcomeResponse', statusCodes: [200, 400, 403, 404, 409, 501] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'reconcile a staged write')) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        const parsed = AppStageReconcileSchema.safeParse(req.body ?? {});
        if (!parsed.success) return badRequest(reply, parsed.error);
        try {
          return await outcomeReply(reply, await stages.reconcile(slug, sid(req), actorOf(req), parsed.data.person));
        } catch (err) {
          return fail(reply, err);
        }
      });
      app.post(`${V}/apps/:app/stages/:sid/review`, { config: { manifest: { responseType: 'AppStageView', statusCodes: [200, 403, 404, 409] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'ask for a review of a staged write')) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        try {
          return await viewR(await stages.requestReview(slug, sid(req), actorOf(req)));
        } catch (err) {
          return fail(reply, err);
        }
      });
      app.get(`${V}/apps/:app/assignments`, { config: { manifest: { responseType: 'AppAssignmentsResponse', statusCodes: [200, 403, 404] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'read the assignments of an app')) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        const actor = actorOf(req);
        return { assignments: assignmentsOf({ app: slug, receipts: store.receiptList(slug), stages: stages.list(slug, actor), rootOf: (chat) => deps.lineage?.rootOf(actor.id, chat) ?? chat, actor, ...(deps.conversationApps !== undefined ? { chatOfRun: (runId: string) => deps.conversationApps!.chatOfRun(actor.id, runId) } : {}) }) };
      });
      app.post(`${V}/apps/:app/stages/:sid/decline`, { config: { manifest: { responseType: 'AppStageView', statusCodes: [200, 403, 404, 409] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'decline a staged write')) return reply;
        const slug = slugOf(req, reply);
        if (slug === null) return reply;
        try {
          return await viewR(await stages.decline(slug, sid(req), actorOf(req)));
        } catch (err) {
          return fail(reply, err);
        }
      });
    }
    app.post(`${V}/apps/:app/actions/:id/run`, { config: { manifest: { requestType: 'AppActionRunBody', responseType: 'AppActionRunResponse', statusCodes: codes } } }, async (req, reply) => {
      if (!humanOnly(req, reply, 'run an action')) return reply;
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      const id = actionId(req, reply);
      if (id === null) return reply;
      const parsed = AppActionRunSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      try {
        return await wp.runAction(slug, id, { record: parsed.data.record, actor: actorOf(req) });
      } catch (err) {
        return fail(reply, err);
      }
    });
    app.get(`${V}/apps/:app/actions/records/:id`, { config: { manifest: { responseType: 'AppActionRecordView', statusCodes: [200, 403, 404] } } }, async (req, reply) => {
      if (!humanOnly(req, reply, 'read an action record')) return reply;
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      try {
        return wp.recordView(slug, String((req.params as { id?: string }).id ?? ''), actorOf(req));
      } catch (err) {
        return fail(reply, err);
      }
    });
    app.post(`${V}/apps/:app/actions/:id/grant`, { config: { manifest: { requestType: 'AppActionGrantBody', responseType: 'AppActionGrantResponse', statusCodes: codes } } }, async (req, reply) => {
      if (!humanOnly(req, reply, 'grant an action')) return reply;
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      const id = actionId(req, reply);
      if (id === null) return reply;
      const parsed = AppActionGrantSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      try {
        return { grant: await wp.grant(slug, id, { version: parsed.data.version, actor: actorOf(req) }) };
      } catch (err) {
        return fail(reply, err);
      }
    });
    app.delete(`${V}/apps/:app/actions/:id/grant`, { config: { manifest: { responseType: 'AppActionRevokeResponse', statusCodes: [200, 403, 404] } } }, async (req, reply) => {
      if (!humanOnly(req, reply, 'revoke an action')) return reply;
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      const id = actionId(req, reply);
      if (id === null) return reply;
      return { revoked: await wp.revoke(slug, id, actorOf(req)) };
    });
    app.get(`${V}/apps/:app/actions/:id/grant`, { config: { manifest: { responseType: 'AppActionGrantResponse', statusCodes: [200, 404] } } }, async (req, reply) => {
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      const id = actionId(req, reply);
      if (id === null) return reply;
      const g = wp.getGrant(slug, id);
      if (g === null) return refuse(reply, 404, { code: 'not_granted', error: `action ${id} of ${slug} holds no grant` });
      return { grant: g };
    });
  }
  app.post(`${V}/apps/:app/publish`, { config: { manifest: { requestType: 'AppPublishBody', statusCodes: [202, 400, 403, 404, 409, 422, 503] } } }, async (req, reply) => {
    if (!humanOnly(req, reply, 'publish an app')) return reply;
    const slug = slugOf(req, reply);
    if (slug === null) return reply;
    const parsed = AppPublishSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    if (parsed.data.targets.includes('teams')) return reply.code(400).send({ code: 'teams_not_offered', error: 'Teams publishing is not offered in this build' });
    try {
      const p = await store.beginPublish(slug, { body: parsed.data as AppPublishBody, actor: actorOf(req) });
      deps.audit.record('apps.publish.launched', actorOf(req), { runId: p.runId, detail: { app: slug, base: p.base, manifestDigest: p.digest } });
      return reply.code(202).send({ runId: p.runId, manifestDigest: p.digest });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post(
    `${V}/apps/:app/turns`,
    { config: { manifest: { requestType: 'AppTurnBody', responseType: 'AppTurnResponse', statusCodes: [202, 400, 403, 404, 409, 501, 503] } } },
    async (req, reply) => {
      // (K5) A turn is a person's message: an agent-kind caller (whatever its trust) cannot start one, so no seat can
      // drive an app's changes or mint a `reviewed` version for a message nobody sent.
      if (!humanOnly(req, reply, 'send a message to an app')) return reply;
      const slug = slugOf(req, reply);
      if (slug === null) return reply;
      if (overLong(req.body, 'about', 20)) return refuse(reply, 400, { code: 'bad_request', error: 'a turn is about at most 20 components' });
      const parsed = AppTurnSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      try {
        const turn = await store.beginTurn(slug, { base: parsed.data.base, message: parsed.data.message, about: parsed.data.about ?? [], actor: actorOf(req), ...(parsed.data.oneSeat === true ? { oneSeat: true } : {}) });
        deps.audit.record('apps.turn.launched', actorOf(req), { runId: turn.runId, detail: { app: slug, base: turn.base } });
        // A Build App turn started from a conversation remembers it: History can reopen the app from that conversation.
        if (parsed.data.conversation !== undefined && deps.conversationApps !== undefined) {
          try {
            deps.conversationApps.record(actorOf(req).id, parsed.data.conversation, slug, turn.runId);
          } catch (err) {
            req.log.warn({ err }, 'apps: the conversation association could not be saved (the turn runs)');
          }
        }
        return reply.code(202).send({ runId: turn.runId, turn });
      } catch (err) {
        return fail(reply, err);
      }
    },
  );

  // What the person is asked to accept (read-only, HUMAN only): the CANDIDATE's checked spec and queries, and reads pinned to it.
  const turnOf = (req: FastifyRequest): string => String((req.params as { runId?: string }).runId ?? '');
  app.get(`${V}/apps/:app/turns/:runId/preview`, { config: { manifest: { responseType: 'AppTurnPreview', statusCodes: [200, 403, 404, 409] } } }, async (req, reply) => {
    if (!humanOnly(req, reply, 'preview a turn waiting for acceptance')) return reply;
    const slug = slugOf(req, reply);
    if (slug === null) return reply;
    try {
      const c = await store.turnCandidate(slug, turnOf(req));
      const texts = c.files.queryText;
      const truncated = c.truncated;
      const digest = candidateDigest(c.tree, c.files.spec, texts);
      return {
        runId: turnOf(req), app: slug, state: 'awaiting_acceptance', base: c.base, head: c.head, headMoved: c.head !== c.base, acceptable: c.head === c.base && !c.truncated,
        candidate: { tree: c.tree, commit: c.commit, digest, spec: c.files.spec, queries: c.files.spec.queries.map((q) => ({ id: q.id, kind: q.kind, source: q.source, ...(q.description !== undefined ? { description: q.description } : {}) })), queryText: truncated ? {} : texts, check: c.check, truncated },
        // `lands` says what WILL be recorded if the person accepts: the preview is shown before any acceptance, so the label is
        // conditional (wording only; the receipt written on acceptance is unchanged).
        lands: { receipt: 'accepted', reviewer: null, label: 'if you accept: recorded as accepted by the person, with no independent review' },
        builder: c.builder, summary: c.summary, change: c.change,
      };
    } catch (err) {
      return fail(reply, err);
    }
  });
  app.post(`${V}/apps/:app/turns/:runId/preview/query`, { config: { manifest: { requestType: 'AppTurnPreviewQueryBody', responseType: 'AppQueryResponse', statusCodes: [200, 400, 403, 404, 409, 429, 502, 503] } } }, async (req, reply) => {
    if (!humanOnly(req, reply, 'read through a turn preview')) return reply;
    const slug = slugOf(req, reply);
    if (slug === null) return reply;
    const parsed = AppTurnPreviewQuerySchema.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    if (deps.executor === undefined) return refuse(reply, 501, { code: 'not_implemented', error: 'queries do not run on this daemon yet; nothing was sent to a source' });
    const actor = actorOf(req);
    try {
      const c = await store.turnCandidate(slug, turnOf(req));
      const auth = req.headers.authorization;
      return await deps.executor.runQuery({ app: slug, version: c.base, query: parsed.data.query, ...(parsed.data.params !== undefined ? { params: parsed.data.params } : {}), actor, candidate: { files: c.files, tree: c.tree }, ...(typeof auth === 'string' ? { authorization: auth } : {}) });
    } catch (err) {
      return fail(reply, err, actor);
    }
  });

  // A one-seat turn waits for the person: accept it (it lands as `accepted`) or discard it. HUMAN only; an agent seat can do
  // neither, so no seat can land its own work.
  app.post(`${V}/apps/:app/turns/:runId/accept`, { config: { manifest: { requestType: 'AppTurnAcceptBody', statusCodes: [200, 400, 403, 404, 409] } } }, async (req, reply) => {
    if (!humanOnly(req, reply, 'accept a turn')) return reply;
    const slug = slugOf(req, reply);
    if (slug === null) return reply;
    const runId = String((req.params as { runId?: string }).runId ?? '');
    try {
      const body = AppTurnAcceptSchema.safeParse(req.body ?? {});
      if (!body.success) return badRequest(reply, body.error);
      const v = await store.acceptTurn(slug, runId, actorOf(req), body.data.expectedDigest);
      deps.audit.record('apps.turn.accepted', actorOf(req), { runId, detail: { app: slug, version: v.version, receipt: 'accepted' } });
      return await landed(slug, v);
    } catch (err) {
      return fail(reply, err);
    }
  });
  app.post(`${V}/apps/:app/turns/:runId/discard`, { config: { manifest: { statusCodes: [200, 403, 404, 409] } } }, async (req, reply) => {
    if (!humanOnly(req, reply, 'discard a turn')) return reply;
    const slug = slugOf(req, reply);
    if (slug === null) return reply;
    const runId = String((req.params as { runId?: string }).runId ?? '');
    try {
      await store.discardTurn(slug, runId);
      deps.audit.record('apps.turn.discarded', actorOf(req), { runId, detail: { app: slug } });
      return { discarded: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // Which chat continues which (a model switch that opened a new chat). HUMAN only; kept per person.
  if (deps.lineage !== undefined) {
    const lineage = deps.lineage;
    const chatOf = (req: FastifyRequest): string => String((req.params as { chat?: string }).chat ?? '');
    const answer = (actor: Actor, chat: string) => ({ conversationId: lineage.rootOf(actor.id, chat), chain: lineage.chain(actor.id, chat) });
    app.get(`${V}/conversations/:chat/lineage`, { config: { manifest: { responseType: 'ConversationLineageResponse', statusCodes: [200, 400, 403] } } }, async (req, reply) => {
      if (!humanOnly(req, reply, 'read a conversation lineage')) return reply;
      if (!CONVERSATION_ID_RE.test(chatOf(req))) return refuse(reply, 400, { code: 'bad_request', error: 'a conversation id is 1-128 of A-Z a-z 0-9 _ . : -' });
      return answer(actorOf(req), chatOf(req));
    });
    app.post(`${V}/conversations/:chat/lineage`, { config: { manifest: { requestType: 'ConversationLineageBody', responseType: 'ConversationLineageResponse', statusCodes: [200, 400, 403, 409] } } }, async (req, reply) => {
      if (!humanOnly(req, reply, 'link a conversation to the one it continues')) return reply;
      const parsed = ConversationLineageSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(reply, parsed.error);
      try {
        lineage.link(actorOf(req).id, chatOf(req), parsed.data.parent, { ownsStages: (c) => deps.stages?.ownsScope(actorOf(req), c) === true });
        return answer(actorOf(req), chatOf(req));
      } catch (err) {
        return fail(reply, err);
      }
    });
  }

  // Which apps a conversation built (HUMAN only, per person). Independent of the lineage routes: with no lineage a chat is its own
  // whole lineage.
  const chatOf2 = (req: FastifyRequest): string => String((req.params as { chat?: string }).chat ?? '');
  if (deps.conversationApps !== undefined) {
      const assoc = deps.conversationApps;
      const rows = (actor: Actor, chat: string) => ({ conversationId: (deps.lineage?.rootOf(actor.id, chat) ?? chat), apps: assoc.list(actor.id, (deps.lineage?.membersOf(actor.id, chat) ?? new Set([chat]))).filter((a) => store.has(a.app)) });
      app.get(`${V}/conversations/:chat/apps`, { config: { manifest: { responseType: 'ConversationAppsResponse', statusCodes: [200, 400, 403] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'list the apps a conversation built')) return reply;
        if (!CONVERSATION_ID_RE.test(chatOf2(req))) return refuse(reply, 400, { code: 'bad_request', error: 'a conversation id is 1-128 of A-Z a-z 0-9 _ . : -' });
        return rows(actorOf(req), chatOf2(req));
      });
      app.post(`${V}/conversations/:chat/apps`, { config: { manifest: { requestType: 'ConversationAppBody', responseType: 'ConversationAppsResponse', statusCodes: [200, 400, 403, 404, 409] } } }, async (req, reply) => {
        if (!humanOnly(req, reply, 'say a conversation built an app')) return reply;
        if (!CONVERSATION_ID_RE.test(chatOf2(req))) return refuse(reply, 400, { code: 'bad_request', error: 'a conversation id is 1-128 of A-Z a-z 0-9 _ . : -' });
        const parsed = ConversationAppSchema.safeParse(req.body);
        if (!parsed.success) return badRequest(reply, parsed.error);
        // One answer for an app that does not exist and a turn that is not on record: the reply never says which.
        if (!store.has(parsed.data.app) || (parsed.data.run !== undefined && !store.hasTurn(parsed.data.app, parsed.data.run))) return refuse(reply, 404, { code: 'unknown_app', error: 'no such app or turn' });
        try {
          assoc.record(actorOf(req).id, chatOf2(req), parsed.data.app, parsed.data.run);
          return rows(actorOf(req), chatOf2(req));
        } catch (err) {
          return fail(reply, err);
        }
      });
    }

  // WORKER-FACING (bearer-exempt, `isUnitTokenRoute`): the capability token in the body is the credential,
  // verified on every call. Nothing here reads `req.actor`.
  app.post(
    `${V}/apps/check`,
    { config: { manifest: { requestType: 'AppsCheckBody', responseType: 'AppsCheckResponse', statusCodes: [200, 400, 401, 403, 404, 409, 503] } } },
    async (req, reply) => {
    if (deps.verifyUnitToken === undefined) {
      return refuse(reply, 503, { code: 'apps_unavailable', error: "this engine cannot verify a unit's token for apps_check yet; nothing was checked" });
    }
    const parsed = AppsCheckSchema.safeParse(req.body);
    if (!parsed.success) return refuse(reply, 400, { code: 'bad_request', error: 'body must be { token, tree } or { token, app, commit }' });
    const unit = await deps.verifyUnitToken(parsed.data.token);
    if (unit === null) return reply.code(401).send({ code: 'invalid_token', error: 'the unit token is not valid' });
    // Only the turn's `check` step may check it: a builder's or a reviewer's token is refused (they are the
    // seats the check judges and the seat that judges after it).
    // Fail closed: a unit crew cannot attest as the check step (an unknown or absent step included) is refused.
    if (unit.phase !== 'check') {
      return refuse(reply, 403, { code: 'not_the_check', error: `the ${unit.phase} step of run ${unit.runId} cannot run the Apps check; only its check step can` });
    }
    const publishSlug = store.publishRunApp(unit.runId);
    if (store.publishOf(unit.runId) !== null && publishSlug !== null) {
      try {
        return await publishCheck(store.publishCheckDeps(publishSlug), { slug: publishSlug, runId: unit.runId });
      } catch (err) {
        return fail(reply, err);
      }
    }
    const slug = 'tree' in parsed.data ? store.turnApp(unit.runId) : parsed.data.app;
    if (slug === null || !store.has(slug)) return refuse(reply, 404, { code: 'unknown_app', error: 'tree' in parsed.data ? `run ${unit.runId} is no app's turn in flight` : `no app ${slug}` });
    try {
      return await store.checkTurn(slug, unit.runId, 'tree' in parsed.data ? { tree: parsed.data.tree } : { commit: parsed.data.commit });
    } catch (err) {
      return fail(reply, err);
    }
    },
  );

  app.post(`${V}/apps/produce`, { config: { manifest: { statusCodes: [200, 400, 401, 403, 409, 503] } } }, async (req, reply) => {
    if (deps.verifyUnitToken === undefined) return refuse(reply, 503, { code: 'apps_unavailable', error: "this engine cannot verify a unit's token for apps-produce yet" });
    const parsed = AppsProduceSchema.safeParse(req.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const unit = await deps.verifyUnitToken(parsed.data.token);
    if (unit === null) return refuse(reply, 401, { code: 'invalid_token', error: 'the unit token is not valid' });
    if (unit.phase !== 'produce' || store.publishOf(unit.runId) === null) {
      return reply.code(403).send({ code: 'not_the_produce', error: 'only a publish run\'s produce step can produce its image' });
    }
    try {
      // (crew#1978) A failed image step's engine output goes to this daemon's own log only, keyed by run.
      const published = await produce({ store, engineLog: (f) => req.log.warn(f, 'apps publish: the image step failed') }, { runId: unit.runId });
      // The consequential step of a publish is on the audit trail too (review r1), not only its launch.
      deps.audit.record('apps.publish.produced', published.actor, { runId: unit.runId, detail: { app: store.publishRunApp(unit.runId), version: published.version, manifestDigest: published.manifestDigest, image: published.image.id } });
      return { ok: true, published };
    } catch (err) {
      return fail(reply, err);
    }
  });
}
