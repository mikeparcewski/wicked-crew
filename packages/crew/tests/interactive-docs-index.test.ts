// Wave 6 (studio #263 review) — `GET /interactive/docs`: every interactive document across projects,
// listed by the daemon from DISK, without spawning a bridge. The per-project listing asks the
// project's bridge (one `wicked-interactive serve` per root, ≈60 s cold start) — the studio must
// never fan that out on mount. This lists what the bridge lists (slug children with a `versions.json`,
// the bridge's own `listDocs` rules) plus the seams/runs the handoff ledgers know about each doc.
import Fastify, { type FastifyInstance } from 'fastify';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { registerRoutes } from '../src/api/routes.js';
import { AuditLog } from '../src/api/audit.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import { ProjectSettingsStore } from '../src/projects/settings.js';
import { DocRunIndex } from '../src/interactive/doc-run-index.js';
import { DocGroundingStore, type GroundingRecord } from '../src/interactive/doc-grounding.js';
import { listInteractiveDocs } from '../src/interactive/docs-index.js';
import { defaultInteractiveRoot } from '../src/interactive/bridge-root.js';
import { InteractiveHandoffLedger } from '../src/interactive/ledger.js';
import type { CoreAdapter } from '../src/core/adapter.js';

/** A doc dir the way the bridge writes it: `<root>/<name>/versions.json`. */
function writeDoc(root: string, name: string, manifest: Record<string, unknown>): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'versions.json'), JSON.stringify(manifest));
}
const v = (n: number, at: string) => ({ version: n, parent: n === 0 ? null : n - 1, feedback_file: null, html_file: `_v${n}.html`, created_at: at });

describe('GET /interactive/docs — daemon-wide, non-spawning', () => {
  let base: string;
  let defaultRoot: string;
  let p1Root: string;
  let app: FastifyInstance;
  let settings: ProjectSettingsStore;
  let docRuns: DocRunIndex;
  const projectList = vi.fn(async () => [
    { id: 'p1', name: 'P1', description: null, status: 'active', scope: 'project:p1', created_at: 1, updated_at: 1 },
    { id: 'p2', name: 'P2', description: null, status: 'active', scope: 'project:p2', created_at: 1, updated_at: 1 },
  ]);

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'docs-index-'));
    // The DEFAULT project's root is the default docs root under the (hermetic) state home; p1 binds
    // its OWN root; p2 has no binding of its own — it resolves to its partition under the default
    // root, which holds nothing (a missing root is an empty project).
    defaultRoot = defaultInteractiveRoot();
    p1Root = join(base, 'p1-docs');
    mkdirSync(defaultRoot, { recursive: true });
    mkdirSync(p1Root, { recursive: true });
    writeDoc(defaultRoot, 'overview', { head: 1, versions: [v(0, '2026-09-10T10:00:00.000Z'), v(1, '2026-09-11T09:00:00.000Z')] });
    writeDoc(defaultRoot, 'old-demo', { kind: 'demo', head: 0, versions: [v(0, '2026-09-01T00:00:00.000Z')], retired_at: '2026-09-02T00:00:00.000Z' });
    writeDoc(defaultRoot, 'broken', {}); // valid JSON, but no lineage → head null, versions 0
    writeFileSync(join(defaultRoot, 'garbage.json'), 'not a doc dir'); // a stray file, ignored
    mkdirSync(join(defaultRoot, 'Not-A-Slug'));
    writeFileSync(join(defaultRoot, 'Not-A-Slug', 'versions.json'), '{"head":0,"versions":[]}'); // fails the slug grammar
    mkdirSync(join(defaultRoot, 'malformed'));
    writeFileSync(join(defaultRoot, 'malformed', 'versions.json'), '{not json'); // skipped, as the bridge skips it
    mkdirSync(join(defaultRoot, 'projects', 'p9'), { recursive: true }); // the partitions dir is not a doc
    writeDoc(p1Root, 'brief', { kind: 'source', style: 'web', artifact_kind: 'workshop-checklist', head: 2, versions: [v(0, '2026-09-11T11:00:00.000Z'), v(1, '2026-09-11T11:30:00.000Z'), v(2, '2026-09-11T12:00:00.000Z')] });

    settings = new ProjectSettingsStore(join(base, 'project-settings.json'), () => undefined);
    settings.set('p1', { interactiveRoot: p1Root });

    // The ledgers: overview was drafted then chatted about (two runs); brief was drafted once.
    const draft = new InteractiveHandoffLedger(join(base, 'draft-ledger.json'));
    draft.recordLaunch('overview', 'run-o1');
    draft.recordLaunch('brief', 'run-b1');
    const chat = new InteractiveHandoffLedger(join(base, 'chat-ledger.json'));
    chat.recordLaunch('overview:m:msg-1', 'run-o2');
    docRuns = new DocRunIndex(() => [
      { name: 'draft', ledger: draft, path: join(base, 'draft-ledger.json') },
      { name: 'chat', ledger: chat, path: join(base, 'chat-ledger.json') },
    ]);

    const mockAdapter = {
      sessionsDetail: vi.fn().mockResolvedValue([]),
      listRepos: vi.fn().mockResolvedValue([]),
      projectList,
      projectGet: vi.fn(async (id: string) => (id === 'p1' || id === 'p2' ? { id, status: 'active' } : null)),
    };
    app = Fastify({ logger: false });
    registerRoutes(
      app,
      mockAdapter as unknown as CoreAdapter,
      new GateCache(),
      new ElicitationCache(),
      { bus: null, index: new MembershipIndex(), log: () => undefined, settings },
      undefined,
      { docRuns },
    );
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    rmSync(defaultRoot, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  });

  type Row = { projectId: string; name: string; kind: string; head: number | null; versions: number; updatedAt: string | null; retired?: true; kinds: string[]; runs: string[] };
  type Body = { docs: Row[]; unreachable: Array<{ projectId: string; root: string | null; error: string }> };

  it('lists every readable doc across the roots, newest first, with the seams and runs the ledgers know — and never spawns anything', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/interactive/docs' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Body;
    expect(body.unreachable).toEqual([]);
    expect(body.docs.map((d) => [d.projectId, d.name])).toEqual([
      ['p1', 'brief'], // 12:00 — newest
      ['default', 'overview'], // 09:00
      ['default', 'broken'], // no lineage → sorts last (null updatedAt)
    ]);
    expect(body.docs[0]).toMatchObject({ kind: 'source', head: 2, versions: 3, updatedAt: '2026-09-11T12:00:00.000Z', kinds: ['draft'], runs: ['run-b1'] });
    expect(body.docs[1]).toMatchObject({ kind: 'doc', head: 1, versions: 2, updatedAt: '2026-09-11T09:00:00.000Z', kinds: ['draft', 'chat'], runs: ['run-o1', 'run-o2'] });
    expect(body.docs[2]).toMatchObject({ kind: 'doc', head: null, versions: 0, updatedAt: null, kinds: [], runs: [] });
    // Retired rows, the non-slug dir, the malformed manifest and the partitions dir are not rows.
    expect(body.docs.some((d) => d.name === 'old-demo' || d.name === 'Not-A-Slug' || d.name === 'malformed' || d.name === 'projects')).toBe(false);
    // p2's partition is a separate (empty) root: the default root's docs are listed ONCE, under default.
    expect(body.docs.filter((d) => d.name === 'overview')).toHaveLength(1);
    expect(projectList).toHaveBeenCalled();
  });

  it('?includeRetired=1 lists tombstones too, marked', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/interactive/docs', query: { includeRetired: '1' } });
    const body = res.json() as Body;
    const retired = body.docs.find((d) => d.name === 'old-demo');
    expect(retired).toMatchObject({ projectId: 'default', kind: 'demo', retired: true, retiredAt: '2026-09-02T00:00:00.000Z' });
  });

  it('a root that exists but cannot be read is reported in `unreachable`, never dropped silently; a missing root is an empty project', async () => {
    const locked = join(base, 'locked-docs');
    mkdirSync(locked);
    writeDoc(locked, 'secret', { head: 0, versions: [v(0, '2026-09-11T00:00:00.000Z')] });
    chmodSync(locked, 0o000);
    const missing = join(base, 'never-created');
    const s2 = new ProjectSettingsStore(join(base, 'ps2.json'), () => undefined);
    s2.set('p1', { interactiveRoot: locked });
    s2.set('p2', { interactiveRoot: missing });
    try {
      const listing = await listInteractiveDocs({
        adapter: { projectList } as unknown as CoreAdapter,
        settings: s2,
        docRuns,
      });
      if (process.getuid?.() === 0) {
        expect(listing.docs.some((d) => d.name === 'secret')).toBe(true); // root reads everything
      } else {
        expect(listing.unreachable).toEqual([expect.objectContaining({ projectId: 'p1', root: locked })]);
        expect(listing.unreachable[0]!.error).toMatch(/EACCES|permission/i);
      }
      // p2's missing root: no rows, no complaint.
      expect(listing.unreachable.some((u) => u.projectId === 'p2')).toBe(false);
      expect(listing.docs.some((d) => d.projectId === 'p2')).toBe(false);
      // The default root still lists.
      expect(listing.docs.some((d) => d.name === 'overview')).toBe(true);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it('crew#896: a row carries the grounding the draft seam recorded beside it and the manifest style, as the per-project list does', async () => {
    const store = new DocGroundingStore();
    const record: GroundingRecord = { repo_refs: ['offsite-plan'], source: 'named', skipped: [], member_count: 2 };
    store.recordGrounding(p1Root, 'brief', 'p1', record);
    try {
      const listing = await listInteractiveDocs({
        adapter: { projectList } as unknown as CoreAdapter,
        settings,
        docRuns,
        groundingStore: store,
      });
      const brief = listing.docs.find((d) => d.name === 'brief');
      expect(brief).toMatchObject({ projectId: 'p1', style: 'web', artifact_kind: 'workshop-checklist', grounding: record });
      // A doc with no sidecar and no manifest style carries neither key (absent, not null).
      const overview = listing.docs.find((d) => d.name === 'overview')!;
      expect('grounding' in overview).toBe(false);
      expect('style' in overview).toBe(false);

      // The route wires the daemon's store: the served index carries the same record.
      const app2 = Fastify({ logger: false });
      registerRoutes(
        app2,
        { sessionsDetail: vi.fn().mockResolvedValue([]), listRepos: vi.fn().mockResolvedValue([]), projectList } as unknown as CoreAdapter,
        new GateCache(),
        new ElicitationCache(),
        { bus: null, index: new MembershipIndex(), log: () => undefined, settings },
        undefined,
        { docRuns, docGrounding: store },
      );
      await app2.ready();
      try {
        const res = await app2.inject({ method: 'GET', url: '/api/v1/interactive/docs' });
        expect(res.statusCode).toBe(200);
        const served = (res.json() as { docs: Array<Record<string, unknown>> }).docs.find((d) => d['name'] === 'brief');
        expect(served).toMatchObject({ style: 'web', grounding: record });
      } finally {
        await app2.close();
      }
    } finally {
      store.remove(p1Root, 'brief');
    }
  });

  it('a private chat\'s run is named only to its opener; the document stays listed for the team', async () => {
    const app3 = Fastify({ logger: false });
    app3.addHook('onRequest', async (req) => {
      (req as { actor?: unknown }).actor = { id: String(req.headers['x-who']), kind: 'human', trust: ({ watcher: 'observer', root: 'admin' } as Record<string, string>)[String(req.headers['x-who'])] ?? 'operator' };
    });
    registerRoutes(
      app3,
      { sessionsDetail: vi.fn().mockResolvedValue([]), listRepos: vi.fn().mockResolvedValue([]), projectList } as unknown as CoreAdapter,
      new GateCache(),
      new ElicitationCache(),
      { bus: null, index: new MembershipIndex(), log: () => undefined, settings },
      { audit: AuditLog.noop(), authMode: 'required' },
      {
        docRuns,
        chatHistory: {
          dir: join(base, 'chat-history'),
          ownedBy: (id: string, who: string | null) => id === 'c1' && who === 'maria', has: () => false,
          idOfInstance: (id: string) => id, privateRunMark: (id: string) => (id === 'run-o2' ? { chatId: 'c1', instance: 'i1' } : 'none'),
        } as never,
      },
    );
    await app3.ready();
    try {
      const runsFor = async (who: string): Promise<string[]> => {
        const res = await app3.inject({ method: 'GET', url: '/api/v1/interactive/docs', headers: { 'x-who': who } });
        expect(res.statusCode, res.body).toBe(200);
        return (res.json() as Body).docs.find((d) => d.name === 'overview')!.runs;
      };
      expect(await runsFor('maria')).toEqual(['run-o1', 'run-o2']);
      for (const who of ['sam', 'watcher', 'root']) expect(await runsFor(who), who).toEqual(['run-o1']);
    } finally {
      await app3.close();
    }
  });

  it('two projects bound to one root list its docs once (agy round 1: the dedup needs a shared root)', async () => {
    settings.set('p2', { interactiveRoot: p1Root });
    try {
      const listing = await listInteractiveDocs({ adapter: { projectList } as unknown as CoreAdapter, settings, docRuns });
      expect(listing.docs.filter((d) => d.name === 'brief')).toHaveLength(1);
    } finally {
      settings.set('p2', { interactiveRoot: null });
    }
  });

  it('an engine without the project bindings lists the default root alone', async () => {
    const listing = await listInteractiveDocs({
      adapter: {} as unknown as CoreAdapter, // no projectList
      settings,
      docRuns,
    });
    expect(listing.unreachable).toEqual([]);
    expect(listing.docs.map((d) => d.name)).toEqual(['overview', 'broken']);
  });
});
