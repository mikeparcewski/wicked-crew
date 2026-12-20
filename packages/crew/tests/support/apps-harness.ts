// The Apps K2b harness: crew's connector registry (sources saved through the real preview/save routes),
// the source routes, the app store with the REAL source stage, and the app routes, on one Fastify instance
// with bearer tokens naming actors. Each harness lives in its own temp dir; `close()` removes it.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { expect } from 'vitest';

import { AuditLog } from '../../src/api/audit.js';
import { LOCAL_ACTOR, registerAuthHooks } from '../../src/api/auth.js';
import { registerMcpRoutes } from '../../src/api/mcp.js';
import { AppActionStore } from '../../src/apps/actions/store.js';
import { ConversationLineage } from '../../src/apps/actions/lineage.js';
import { ConversationApps } from '../../src/apps/actions/conversation-apps.js';
import { AppStageService, AppStageStore, stageApplyOver } from '../../src/apps/actions/stages.js';
import type { WriteHooks } from '../../src/apps/actions/pg-write.js';
import { AppWritePath } from '../../src/apps/actions/write-path.js';
import { AppExecutor } from '../../src/apps/exec/executor.js';
import type { AppKnowledgeDeps } from '../../src/apps/exec/recall.js';
import type { Viewer } from '../../src/apps/exec/params.js';
import { AppsSourceStage } from '../../src/apps/exec/source-stage.js';
import { registerAppRoutes, type AppRoutesDeps } from '../../src/apps/routes.js';
import { AppStore, type AppRepoRegistry } from '../../src/apps/store.js';
import type { Actor, AppDetail, AppSpec, McpPreviewResponse, McpServer } from '../../src/core/types.js';
import { probeMcpServer } from '../../src/mcp/probe.js';
import { McpRegistry } from '../../src/mcp/registry.js';
import { McpRegistryStore } from '../../src/mcp/registry-store.js';
import type { SecretStore } from '../../src/mcp/secrets.js';
import { registerSourceRoutes } from '../../src/sources/routes.js';
import { LOOPBACK } from './sources-db.js';

export const PRIYA: Actor = { id: 'priya', kind: 'human', trust: 'operator' };
export const SAM: Actor = { id: 'sam', kind: 'human', trust: 'operator' };
export const SEAT: Actor = { id: 'seat-codex', kind: 'agent', trust: 'operator' };
export const VIEWER: Actor = { id: 'olga', kind: 'human', trust: 'observer' };
/** (crew#1325) A system-kind bearer (automation): it may run an app's query, and reads a refusal as its code. */
export const CI: Actor = { id: 'ci', kind: 'system', trust: 'operator' };
const TOKENS: Record<string, Actor> = { priya: PRIYA, sam: SAM, seat: SEAT, olga: VIEWER, ci: CI };

export interface Harness {
  dir: string;
  app: FastifyInstance;
  registry: McpRegistry;
  store: AppStore;
  audit: AuditLog;
  executor: AppExecutor;
  actions: AppActionStore;
  writePath: AppWritePath;
  /** Staged writes (weekly review): the durable store, its file (a restart test opens a new store on it) and the service the routes use. */
  stages: AppStageStore;
  stageFile: string;
  stageService: AppStageService;
  lineage: ConversationLineage;
  lineageFile: string;
  conversationApps: ConversationApps;
  conversationAppsFile: string;
  /** The write path's environment (`APPS_READ_ONLY`). */
  writeEnv: Record<string, string>;
  /** TESTS: the race seams inside a row write's transaction. */
  hooks: WriteHooks;
  /** Who each actor is as a viewer (default: `<id>@example.com`, name = id, no groups). */
  viewers: Record<string, Viewer>;
  env: Record<string, string>;
  call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, as?: keyof typeof TOKENS): Promise<{ status: number; body: Record<string, unknown> & { code?: string } }>;
  /** Save any server through the real preview/save (a REST origin the spec does not list is confirmed). */
  register(config: Record<string, unknown>, acceptedReads?: string[]): Promise<McpServer>;
  /** Save a Postgres source through the real preview/save, with its password in an env secret. */
  addPg(name: string, opts: { port: number; database: string; user: string; password: string }): Promise<McpServer>;
  /** A new app (priya's first version). */
  newApp(slug: string): Promise<AppDetail>;
  /** Land `spec` (+ query texts) on the app's head as priya; answers the route's reply. */
  land(slug: string, spec: AppSpec, texts?: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> & { code?: string; app?: AppDetail } }>;
  close(): Promise<void>;
}

export async function appsHarness(opts: { stageReview?: ConstructorParameters<typeof AppStageService>[0]['review']; extra?: (app: FastifyInstance, h: Pick<Harness, 'registry' | 'store' | 'audit' | 'executor'>) => void | Promise<void>; now?: () => number; crewDeadlineMs?: number; snapshotDir?: string; visibleSources?: (projectId: string | null) => Promise<ReadonlySet<string>>; knowledge?: AppKnowledgeDeps; routes?: Pick<AppRoutesDeps, 'publish' | 'verifyUnitToken'> } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'apps-k2b-'));
  const env: Record<string, string> = {};
  const secrets: SecretStore = { available: false, get: async () => null, has: async () => false, set: async () => undefined, delete: async () => undefined };
  const registry = new McpRegistry({ store: new McpRegistryStore(join(dir, 'mcp')), secrets, probe: probeMcpServer, discover: () => [], env });
  const audit = new AuditLog(join(dir, 'audit.log'), () => undefined);
  const repos = new Map<string, string>();
  const repoRegistry: AppRepoRegistry = {
    register: async (name, root) => {
      repos.set(name, root);
      return { id: name, name, root_path: root, registered_at: 1, default_branch: 'main' };
    },
    idTaken: async (id) => repos.has(id),
  };
  // (DES-KNOWLEDGE-DATA-001 §9.1) With `knowledge`, recall queries are checked and read against it, in the app's project.
  let storeRef: AppStore | null = null;
  const projectOf = (slug: string): string | null => storeRef?.projectOf(slug) ?? null;
  const visibleSources = opts.visibleSources ?? (async () => new Set((await registry.listForAgents()).servers.map((s) => s.name)));
  const store = new AppStore({ stateFile: join(dir, 'daemon-apps.json'), appsRoot: join(dir, 'apps'), registry: repoRegistry, sourceStage: new AppsSourceStage({ registry, visibleSources, projectOf, ...(opts.snapshotDir !== undefined ? { snapshotDir: opts.snapshotDir } : {}), ...(opts.knowledge !== undefined ? { knowledge: opts.knowledge } : {}) }) });
  storeRef = store;
  const app = Fastify({ logger: false });
  const viewers: Record<string, Viewer> = {};
  const viewerOf = async (a: Actor): Promise<Viewer> => viewers[a.id] ?? { id: a.id, email: `${a.id}@example.com`, name: a.id, groups: null };
  const executor = new AppExecutor({
    store,
    registry,
    visibleSources,
    projectOf,
    ...(opts.snapshotDir !== undefined ? { snapshotDir: opts.snapshotDir } : {}),
    crewInject: async (r) => {
      const res = await app.inject({ method: r.method, url: r.url, headers: r.headers });
      return { statusCode: res.statusCode, body: res.body };
    },
    viewerOf,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.crewDeadlineMs !== undefined ? { crewDeadlineMs: opts.crewDeadlineMs } : {}),
    ...(opts.knowledge !== undefined ? { knowledge: opts.knowledge } : {}),
  });
  const actions = new AppActionStore(join(dir, 'daemon-apps-actions.json'), opts.now);
  const writeEnv: Record<string, string> = {};
  const hooks: WriteHooks = {};
  const writePath = new AppWritePath({ store, actions, registry, visibleSources, projectOf, audit, viewerOf, executor, env: writeEnv, hooks, ...(opts.now !== undefined ? { now: opts.now } : {}) });
  registerAuthHooks(app, { mode: 'required', verifiers: [{ name: 'test', verify: async (t) => TOKENS[t] ?? null }], allowedOrigins: null });
  const actorOf = (req: { actor?: Actor | null }): Actor => req.actor ?? LOCAL_ACTOR;
  registerMcpRoutes(app, { registry, audit, actorOf });
  registerSourceRoutes(app, { registry, audit, actorOf, rowWriteGrants: writePath });
  const stageFile = join(dir, 'daemon-apps-stages.json');
  const stages = new AppStageStore(stageFile, opts.now);
  const lineageFile = join(dir, 'daemon-conversation-lineage.json');
  const lineage = new ConversationLineage(lineageFile);
  const conversationAppsFile = join(dir, 'daemon-conversation-apps.json');
  const conversationApps = new ConversationApps(conversationAppsFile, opts.now);
  const stageService = new AppStageService({ lineage, ...(opts.stageReview !== undefined ? { review: opts.stageReview } : {}), stages, basis: (slug, action, version) => writePath.stageBasis(slug, action, version), headVersion: async (slug) => (await store.detail(slug)).head.version, audit, apply: stageApplyOver({ writePath, actions, store, executor }), ...(opts.now !== undefined ? { now: opts.now } : {}) });
  registerAppRoutes(app, { store, audit, executor, writePath, stages: stageService, lineage, conversationApps, ...opts.routes });
  await opts.extra?.(app, { registry, store, audit, executor });
  await app.ready();
  const call: Harness['call'] = async (method, url, payload, as = 'priya') => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${as}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    let body: Record<string, unknown> = {};
    try {
      body = res.json() as Record<string, unknown>;
    } catch {
      body = { raw: res.body };
    }
    return { status: res.statusCode, body };
  };
  const h: Harness = {
    dir,
    app,
    registry,
    store,
    audit,
    executor,
    actions,
    writePath,
    stages,
    stageFile,
    stageService,
    lineage,
    lineageFile,
    conversationApps,
    conversationAppsFile,
    writeEnv,
    hooks,
    viewers,
    env,
    call,
    async register(config, acceptedReads) {
      const p = await call('POST', '/mcp/servers/preview', config);
      expect(p.status, JSON.stringify(p.body)).toBe(200);
      const preview = p.body as unknown as McpPreviewResponse;
      const saved = await call('POST', '/mcp/servers', { previewHash: preview.previewHash, acceptedReads: acceptedReads ?? preview.tools.filter((t) => t.class === 'read').map((t) => t.name), ...(preview.egress?.confirmRequired === true ? { allowOrigin: preview.egress.origin } : {}) });
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      return saved.body as unknown as McpServer;
    },
    async addPg(name, o) {
      const ref = `APPS_K2B_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
      env[ref] = o.password;
      const config = { name, kind: 'sql', sql: { driver: 'postgres', host: '127.0.0.1', port: o.port, database: o.database, user: o.user, tls: 'disable' }, auth: { ref: `env:${ref}` }, address: LOOPBACK };
      const p = await call('POST', '/mcp/servers/preview', config);
      expect(p.status, JSON.stringify(p.body)).toBe(200);
      const saved = await call('POST', '/mcp/servers', { previewHash: (p.body as unknown as McpPreviewResponse).previewHash });
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      return saved.body as unknown as McpServer;
    },
    async newApp(slug) {
      const r = await call('POST', '/apps', { slug, projectId: 'p1' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return (r.body as { app: AppDetail }).app;
    },
    async land(slug, spec, texts = {}) {
      const head = (await store.detail(slug)).head.version;
      const ops = [{ op: 'spec', spec }, ...Object.entries(texts).map(([query, text]) => ({ op: 'query-text', query, text }))];
      return call('POST', `/apps/${slug}/edits`, { base: head, ops }) as Promise<{ status: number; body: Record<string, unknown> & { code?: string; app?: AppDetail } }>;
    },
    async close() {
      await app.close();
      await audit.flush();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return h;
}

/** A one-page spec over `queries` and `actions`, with a table per query so every query is used. */
export function specWith(queries: AppSpec['queries'], actions: AppSpec['actions'] = [], extra: Partial<AppSpec> = {}): AppSpec {
  return {
    schema: 'wicked.apps/v1',
    name: 'K2b',
    pages: [
      {
        id: 'page-1',
        title: 'Page 1',
        components: [{ id: 'note', type: 'text', box: { x: 0, y: 0, w: 4, h: 1 }, text: 'k2b' }],
      },
    ],
    queries,
    actions,
    linkHosts: [],
    ...extra,
  };
}
