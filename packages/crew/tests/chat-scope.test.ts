// Chat scope (crew#502, F-067) — the resolver, the scratch root and its statement, the index.
//
// Every case runs over FAKE deps (no engine, no registry file) and a mkdtemp scratch base, so the
// suite never touches the developer's repos, state home or the real `<tmp>/wicked-crew-chats`.

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ChatScopeIndex,
  estateEntityCount,
  CHAT_DECISIONS_DIRECTIVE,
  CHAT_GROUNDING_COMMAND,
  chatScopeStatement,
  chatSearchLines,
  chatStayLines,
  CHAT_FAILED_SEARCH_LINE,
  chatScratchBase,
  prepareChatScratch,
  reapStaleChatNamespaces,
  removeChatScratch,
  resolveChatScope,
  type ChatScopeDeps,
} from '../src/api/chat-scope.js';
import type { RepoEntry } from '../src/core/types.js';

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'chat-scope-'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  // The stub `wicked-estate` some tests point at lives under `base`, which has just been removed.
  delete process.env['WICKED_ESTATE_BIN'];
});

function repo(id: string, name: string, root: string, graph = join(base, `graph-${id}.db`)): RepoEntry {
  return {
    id,
    name,
    root_path: root,
    default_branch: 'main',
    registered_at: 1,
    code_graph_db: graph,
  } as RepoEntry;
}

/** Three registered repos; `gamma`'s graph FILE exists (a built graph), the others' do not. */
function REPOS(): RepoEntry[] {
  const gamma = repo('r-gamma', 'gamma', '/srv/repos/gamma');
  writeFileSync(gamma.code_graph_db as string, 'graph fixture');
  return [repo('r-alpha', 'alpha', '/srv/repos/alpha'), repo('r-beta', 'beta', '/srv/repos/beta'), gamma];
}

/** Fake deps: three registered repos; project `p1` holds crew + core + a dangling member. */
function deps(overrides: Partial<ChatScopeDeps> = {}): ChatScopeDeps & { bindCalls: [string, string | undefined][] } {
  const bindCalls: [string, string | undefined][] = [];
  return {
    bindCalls,
    listRepos: async () => REPOS(),
    projectRepoRefs: async (projectId) =>
      projectId === 'p1' ? ['r-alpha', 'r-beta', 'r-gone'] : [],
    bindProjectGraph: async (projectId, repoRef) => {
      bindCalls.push([projectId, repoRef]);
      return {
        binding: {
          dbPath: `/state/project-graphs/${projectId}/estate.db`,
          ...(repoRef !== undefined ? { repoLabel: `label-${repoRef}` } : {}),
        },
        reason: `bound to the project graph (${repoRef ?? 'repo-less'})`,
      };
    },
    scratchBase: base,
    // crew#642: default returns 1 (indexed) so existing file-exists→bound tests keep passing.
    // New tests inject entityCount: async () => 0 to assert the zero-entity ungrounded path.
    entityCount: async () => 1,
    ...overrides,
  };
}

describe('resolveChatScope — project scope (the default)', () => {
  it('scopes a project-filed chat to EVERY registered crew.repo member, names the dangling one, and binds the project graph repo-less', async () => {
    const d = deps();
    const res = await resolveChatScope({ chatId: 'c1', projectId: 'p1', repoRefs: [] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.kind).toBe('project');
    expect(res.scope.projectId).toBe('p1');
    expect(res.scope.repos.map((r) => r.id)).toEqual(['r-alpha', 'r-beta']);
    expect(res.scope.repos[0]).toEqual({ id: 'r-alpha', name: 'alpha', rootPath: '/srv/repos/alpha' });
    expect(res.scope.dangling).toEqual(['r-gone']);
    expect(res.scope.graph).toEqual({ bound: true, reason: 'bound to the project graph (repo-less)' });
    expect(d.bindCalls).toEqual([['p1', undefined]]);
    // What the engine is handed: the scratch cwd, the project graph, the members' roots.
    expect(res.engine).toEqual({
      cwd: join(base, 'c1'),
      codeGraphDb: '/state/project-graphs/p1/estate.db',
      readRoots: ['/srv/repos/alpha', '/srv/repos/beta'],
    });
    expect(res.scope.cwd).toBe(join(base, 'c1'));
  });

  it('a project whose graph cannot be bound still scopes the repos and SAYS why there is no graph — with the UI action that would build it (F-2R2-008)', async () => {
    const d = deps({
      bindProjectGraph: async () => ({
        binding: null,
        reason: "This project's code graph has not been built yet — build it from the project page. Chat still reads the repositories directly.",
        action: 'projects.graph.refresh',
      }),
    });
    const res = await resolveChatScope({ chatId: 'c1', projectId: 'p1', repoRefs: [] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.repos).toHaveLength(2);
    expect(res.scope.graph).toEqual({
      bound: false,
      reason: "This project's code graph has not been built yet — build it from the project page. Chat still reads the repositories directly.",
      action: 'projects.graph.refresh',
    });
    expect(res.engine.codeGraphDb).toBeNull();
    expect(res.engine.readRoots).toHaveLength(2);
    // A BOUND decision never carries an action, even if the resolver set one.
    const bound = deps({
      bindProjectGraph: async () => ({ binding: { dbPath: '/g.db' }, reason: 'bound.', action: 'projects.graph.refresh' }),
    });
    const ok = await resolveChatScope({ chatId: 'c2', projectId: 'p1', repoRefs: [] }, bound);
    expect(ok.ok && ok.scope.graph).toEqual({ bound: true, reason: 'bound.' });
  });

  it('a binding that THROWS degrades to no graph with the cause, never a failed open', async () => {
    const d = deps({ bindProjectGraph: async () => { throw new Error('manifest unreadable'); } });
    const res = await resolveChatScope({ chatId: 'c1', projectId: 'p1', repoRefs: [] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/manifest unreadable/);
  });
});

describe('resolveChatScope — explicit repos', () => {
  it('resolves ids AND names, keeps order, dedupes, and binds a single repo through the project when filed', async () => {
    const d = deps();
    const res = await resolveChatScope(
      { chatId: 'c2', projectId: 'p1', repoRefs: ['beta', 'r-beta'] },
      d,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.kind).toBe('repos');
    expect(res.scope.projectId).toBe('p1');
    expect(res.scope.repos.map((r) => r.id)).toEqual(['r-beta']);
    // One repo in scope → the binding is REPO-BOUND so it confirms the graph holds it, and the
    // label it is indexed under rides the wire (informational; the engine binds by dbPath).
    expect(d.bindCalls).toEqual([['p1', 'r-beta']]);
    expect(res.scope.graph).toEqual({ bound: true, reason: 'bound to the project graph (r-beta)', repoLabel: 'label-r-beta' });
    expect(res.engine).toEqual({ cwd: join(base, 'c2'), codeGraphDb: '/state/project-graphs/p1/estate.db', readRoots: ['/srv/repos/beta'] });
  });

  it("a single repo the project declines to bind (not a member / not indexed) falls back to the repo's OWN graph, keeping both reasons", async () => {
    const d = deps({
      bindProjectGraph: async () => ({
        binding: null,
        reason: "repo 'r-gamma' is not a crew.repo member of project p1, so the project graph does not describe it; this run uses the repo's own code graph.",
      }),
    });
    const res = await resolveChatScope({ chatId: 'c2', projectId: 'p1', repoRefs: ['r-gamma'] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // gamma's graph file exists → bound to its own graph; the project's decline is still stated.
    expect(res.scope.graph.bound).toBe(true);
    expect(res.scope.graph.reason).toMatch(/not a crew.repo member/);
    expect(res.scope.graph.reason).toMatch(/own code graph/);
    expect(res.engine.codeGraphDb).toBe(join(base, 'graph-r-gamma.db'));
    // alpha's graph was never built → the fallback is honest about that too.
    const res2 = await resolveChatScope({ chatId: 'c2', projectId: 'p1', repoRefs: ['r-alpha'] }, d);
    expect(res2.ok && res2.scope.graph.bound).toBe(false);
    expect(res2.ok && res2.engine.codeGraphDb).toBeNull();
  });

  it('several explicit repos under a project bind the project graph repo-less', async () => {
    const d = deps();
    const res = await resolveChatScope({ chatId: 'c2', projectId: 'p1', repoRefs: ['r-alpha', 'r-gamma'] }, d);
    expect(res.ok && res.scope.repos.map((r) => r.id)).toEqual(['r-alpha', 'r-gamma']);
    expect(d.bindCalls).toEqual([['p1', undefined]]);
  });

  it("a single repo with NO project is grounded on the repo's OWN graph — when that graph exists", async () => {
    const d = deps();
    const res = await resolveChatScope({ chatId: 'c3', repoRefs: ['r-gamma'] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.projectId).toBeUndefined();
    expect(res.scope.graph.bound).toBe(true);
    expect(res.scope.graph.reason).toMatch(/own code graph/);
    expect(res.engine.codeGraphDb).toBe(join(base, 'graph-r-gamma.db'));
    expect(d.bindCalls).toEqual([]);
  });

  it('a single repo whose registered graph was never BUILT is not reported as grounded', async () => {
    const res = await resolveChatScope({ chatId: 'c3', repoRefs: ['r-alpha'] }, deps());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/no code graph built yet/);
    expect(res.engine.codeGraphDb).toBeNull();
  });

  it('several repos with NO project get no graph, and the reason says how to get one', async () => {
    const res = await resolveChatScope({ chatId: 'c3', repoRefs: ['r-alpha', 'r-beta'] }, deps());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/projectId/);
    expect(res.engine.codeGraphDb).toBeNull();
    expect(res.engine.readRoots).toEqual(['/srv/repos/alpha', '/srv/repos/beta']);
  });

  it('a repo NAME shared by two registered checkouts is ambiguous — a 400 naming the ids, never the first row', async () => {
    const twin = repo('r-alpha-2', 'alpha', '/srv/elsewhere/alpha');
    const res = await resolveChatScope({ chatId: 'c4', repoRefs: ['alpha'] }, deps({ listRepos: async () => [...REPOS(), twin] }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(400);
    expect(res.error).toMatch(/ambiguous/);
    expect(res.error).toContain("'r-alpha'");
    expect(res.error).toContain("'r-alpha-2'");
    // The id still resolves unambiguously.
    const byId = await resolveChatScope({ chatId: 'c4', repoRefs: ['r-alpha-2'] }, deps({ listRepos: async () => [...REPOS(), twin] }));
    expect(byId.ok && byId.scope.repos.map((r) => r.id)).toEqual(['r-alpha-2']);
  });

  it('an unknown ref is a 404 that names EVERY missing ref — and nothing else was resolved', async () => {
    const d = deps();
    const res = await resolveChatScope({ chatId: 'c4', repoRefs: ['r-alpha', 'nope', 'also-nope'] }, d);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(404);
    expect(res.missing).toEqual(['nope', 'also-nope']);
    expect(res.error).toMatch(/'nope'/);
    expect(res.error).toMatch(/'also-nope'/);
    expect(d.bindCalls).toEqual([]);
  });
});

describe('resolveChatScope — no scope, and the id guard', () => {
  it('no project and no repos: kind none, an empty read-root list, no graph, a reason that names the remedy', async () => {
    const res = await resolveChatScope({ chatId: 'c5', repoRefs: [] }, deps());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope).toEqual({
      kind: 'none',
      repos: [],
      cwd: join(base, 'c5'),
      graph: { bound: false, reason: expect.stringMatching(/projectId or repoRefs/) as unknown as string },
      dangling: [],
    });
    expect(res.engine).toEqual({ cwd: join(base, 'c5'), codeGraphDb: null, readRoots: [] });
  });

  it('ANY registered root that overlaps the scratch base is refused (409) on every branch: the scratch root is never inside a repo, nor a repo inside the base', async () => {
    const inside = repo('r-in', 'inside-base', join(base, 'a-repo-under-the-base'));
    const above = repo('r-up', 'above-base', tmpdir());
    for (const [extra, name] of [[inside, 'inside-base'], [above, 'above-base']] as const) {
      const d = deps({ listRepos: async () => [...REPOS(), extra], projectRepoRefs: async () => ['r-alpha'] });
      // Even a chat that never selects the offending repo is refused — the BASE is compromised.
      for (const req of [
        { chatId: 'c-x', repoRefs: ['r-alpha'] },
        { chatId: 'c-y', projectId: 'p1', repoRefs: [] },
        { chatId: 'c-z', repoRefs: [] },
      ]) {
        const res = await resolveChatScope(req, d);
        expect(res.ok, `${name} / ${req.chatId}`).toBe(false);
        if (!res.ok) {
          expect(res.status).toBe(409);
          expect(res.error).toContain(name);
          expect(res.error).toMatch(/overlaps/);
        }
      }
    }
  });

  it('a registered root that EXISTS but cannot be resolved refuses the open only when it is in scope or spelled over the base; otherwise it is logged and the open proceeds (hardening, W7)', async () => {
    // A symlink loop: `realpath` fails with ELOOP — the root is there, its identity is unprovable.
    const loopA = join(base, 'loop-a');
    const loopB = join(base, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const elsewhere = mkdtempSync(join(tmpdir(), 'chat-scope-elsewhere-'));
    try {
      const farA = join(elsewhere, 'far-a');
      const farB = join(elsewhere, 'far-b');
      symlinkSync(farB, farA);
      symlinkSync(farA, farB);
      const logged: string[] = [];
      const unresolvable = repo('r-loop', 'looped', join(farA, 'checkout'));
      const d = deps({ listRepos: async () => [...REPOS(), unresolvable], log: (m) => logged.push(m) });
      // Not in scope, spelled far from the base: noted, the open proceeds on every branch.
      for (const req of [
        { chatId: 'c-x', repoRefs: ['r-alpha'] },
        { chatId: 'c-y', projectId: 'p1', repoRefs: [] },
        { chatId: 'c-z', repoRefs: [] },
      ]) {
        const res = await resolveChatScope(req, d);
        expect(res.ok, req.chatId).toBe(true);
      }
      expect(logged.length).toBe(3);
      expect(logged[0]).toMatch(/looped/);
      expect(logged[0]).toMatch(/cannot be resolved/);
      // IN the chat's scope: refused — the seats would be pointed at a root nobody can prove safe.
      const inScope = await resolveChatScope({ chatId: 'c-s', repoRefs: ['r-loop'] }, d);
      expect(inScope.ok).toBe(false);
      if (!inScope.ok) {
        expect(inScope.status).toBe(409);
        expect(inScope.error).toMatch(/looped/);
        expect(inScope.error).toMatch(/cannot be resolved/);
      }
      const viaProject = await resolveChatScope(
        { chatId: 'c-p', projectId: 'p1', repoRefs: [] },
        deps({ listRepos: async () => [...REPOS(), unresolvable], projectRepoRefs: async () => ['r-loop'], log: (m) => logged.push(m) }),
      );
      expect(viaProject.ok).toBe(false);
      if (!viaProject.ok) expect(viaProject.status).toBe(409);
      // Spelled OVER the base (lexically inside it): refused even when no chat selects it.
      const overBase = repo('r-over', 'over-base', join(loopA, 'checkout'));
      const d2 = deps({ listRepos: async () => [...REPOS(), overBase], log: (m) => logged.push(m) });
      const res = await resolveChatScope({ chatId: 'c-o', repoRefs: ['r-alpha'] }, d2);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBe(409);
        expect(res.error).toMatch(/over-base/);
      }
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('read roots reach the engine resolved, never as the raw registry spelling', async () => {
    const trailing = repo('r-t', 'trailing', '/srv/repos/trailing/');
    const dotted = repo('r-d', 'dotted', '/srv/repos/./dotted/sub/..');
    const d = deps({ listRepos: async () => [...REPOS(), trailing, dotted] });
    const res = await resolveChatScope({ chatId: 'c-r', repoRefs: ['r-t', 'r-d', 'r-alpha'] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.engine.readRoots).toEqual([resolve('/srv/repos/trailing'), resolve('/srv/repos/dotted'), resolve('/srv/repos/alpha')]);
    // The statement still shows the registered spelling: that is what the operator recognises.
    expect(res.scope.repos.map((r) => r.rootPath)).toEqual(['/srv/repos/trailing/', '/srv/repos/./dotted/sub/..', '/srv/repos/alpha']);
  });

  it('the default scratch base is THIS process\'s own namespace, minted once', () => {
    const a = chatScratchBase();
    expect(a).toBe(chatScratchBase());
    expect(a.startsWith(join(tmpdir(), 'wicked-crew-chats') + '/')).toBe(true);
    expect(a).toContain(`${process.pid}-`);
  });

  it('a chat id that would escape the scratch base ("..", ".", a separator) is a 400 before anything is created', async () => {
    // Keep the checked sibling inside the fixture, even if the system temp directory already has an x.
    const scratchBase = mkdtempSync(join(base, 'scratch-'));
    for (const bad of ['..', '.', 'a/b', '../x', '']) {
      const res = await resolveChatScope({ chatId: bad, repoRefs: [] }, deps({ scratchBase }));
      expect(res.ok, bad).toBe(false);
      if (!res.ok) expect(res.status, bad).toBe(400);
    }
    expect(existsSync(join(scratchBase, '..', 'x'))).toBe(false);
    expect(existsSync(join(scratchBase, 'a'))).toBe(false);
  });
});

describe('the scratch root and its statement', () => {
  it('prepareChatScratch creates a PRIVATE root with AGENTS.md and CLAUDE.md that name the repos, the read-only rule and the grounding', async () => {
    const res = await resolveChatScope({ chatId: 'c6', projectId: 'p1', repoRefs: [] }, deps());
    if (!res.ok) throw new Error(res.error);
    prepareChatScratch('c6', res.scope);
    const cwd = join(base, 'c6');
    expect(statSync(cwd).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(cwd).mode & 0o777).toBe(0o700);
    }
    const agents = readFileSync(join(cwd, 'AGENTS.md'), 'utf8');
    const claude = readFileSync(join(cwd, 'CLAUDE.md'), 'utf8');
    expect(claude).toBe(agents);
    expect(agents).toContain('`c6`');
    expect(agents).toContain('/srv/repos/alpha');
    expect(agents).toContain('/srv/repos/beta');
    expect(agents).toMatch(/READ-ONLY/);
    expect(agents).toMatch(/Do NOT modify/);
    // DES-L5 §5-a (D-7) re-cut after the P6 gate (recon-w1-grounding Q1/Q4 cause #1): the
    // statement hands a COMMAND, not a noun — the one worked shim line a seat can run on any
    // carrier — plus the store-pin sentence; never a CLI-registered MCP server; plus the answer
    // contract (P6 criterion 5).
    expect(agents).toMatch(/## Grounding/);
    expect(agents).toContain(`    ${CHAT_GROUNDING_COMMAND}`);
    expect(agents).toContain('the store is pinned by `WICKED_ESTATE_DB`');
    expect(agents).toContain('always pass `--readonly`');
    expect(agents).not.toMatch(/MCP/);
    expect(agents).not.toMatch(/wicked-garden-(mem|search)/);
    expect(agents).toMatch(/## Answer format/);
    expect(agents).toMatch(/"Work State", "Next Move"/);
    const answer = chatScopeStatement('c6', res.scope, undefined, { analysis: false });
    expect(answer).toContain('Keep the worker role, step identifiers, reporting instructions and internal counts out of the answer');
    expect(answer).toContain('give only the requested words');
    expect(chatScopeStatement('c6', res.scope, undefined, { analysis: true })).not.toContain('give only the requested words');
    expect(agents).toMatch(/say so in one line/);
    // crew#618: repo-relative citation instruction and crew#620: wicked-worktrees exclusion.
    expect(agents).toMatch(/relative to their repository root/);
    expect(agents).toMatch(/wicked-worktrees/);
    expect(agents).toContain('`r-gone`');
    expect(agents).toContain('project `p1`');
    // Idempotent: a second prepare over the same root does not throw.
    prepareChatScratch('c6', res.scope);
  });

  it('refuses a scratch root or base that is a planted symlink, and re-prepares over its own root', () => {
    if (process.platform === 'win32') return;
    const elsewhere = mkdtempSync(join(tmpdir(), 'chat-scope-elsewhere-'));
    try {
      // A link where the ROOT should be.
      const linkedRoot = join(base, 'c-link');
      symlinkSync(elsewhere, linkedRoot);
      const scopeAt = (cwd: string) => ({ kind: 'none' as const, repos: [], cwd, graph: { bound: false, reason: 'x' }, dangling: [] });
      expect(() => prepareChatScratch('c-link', scopeAt(linkedRoot))).toThrow(/symlink/);
      expect(existsSync(join(elsewhere, 'AGENTS.md'))).toBe(false);
      // A link where the BASE should be.
      const linkedBase = join(base, 'linked-base');
      symlinkSync(elsewhere, linkedBase);
      expect(() => prepareChatScratch('c-x', scopeAt(join(linkedBase, 'c-x')))).toThrow(/symlink/);
      expect(existsSync(join(elsewhere, 'c-x'))).toBe(false);
      // A link at an ANCESTOR of the base (the shared `wicked-crew-chats` parent): refused before
      // anything is created, even though the base itself does not exist yet (W2/W3).
      const linkedParent = join(base, 'linked-parent');
      symlinkSync(elsewhere, linkedParent);
      expect(() => prepareChatScratch('c-y', scopeAt(join(linkedParent, 'ns', 'c-y')))).toThrow(/symlink/);
      expect(existsSync(join(elsewhere, 'ns'))).toBe(false);
      // An EXISTING chain (the mkdtemp base, a namespace prepared once) is fine: EEXIST is not an
      // error (independent review, W3) — every segment is still verified real and owned.
      const ns = join(base, 'ns-existing');
      prepareChatScratch('c-a', scopeAt(join(ns, 'c-a')));
      prepareChatScratch('c-b', scopeAt(join(ns, 'c-b')));
      expect(statSync(join(ns, 'c-b')).isDirectory()).toBe(true);
      // A base outside the OS temp dir is refused outright, before anything is created.
      const outsideTmp = join('/', 'w2chat-not-a-temp-dir', 'c-z');
      expect(() => prepareChatScratch('c-z', scopeAt(outsideTmp))).toThrow(/not below the OS temp dir/);
      expect(existsSync(join('/', 'w2chat-not-a-temp-dir'))).toBe(false);
      // A planted LINK as an instruction file inside our own root is replaced, never followed.
      const own = join(base, 'c-own');
      mkdirSync(own, { recursive: true, mode: 0o700 });
      const target = join(elsewhere, 'target.md');
      writeFileSync(target, 'operator content');
      symlinkSync(target, join(own, 'AGENTS.md'));
      prepareChatScratch('c-own', scopeAt(own));
      expect(readFileSync(target, 'utf8')).toBe('operator content');
      expect(lstatSync(join(own, 'AGENTS.md')).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(own, 'AGENTS.md'), 'utf8')).toMatch(/Chat scope/);
      // Idempotent over its own root, and the mode is enforced even if it drifted.
      chmodSync(own, 0o755);
      prepareChatScratch('c-own', scopeAt(own));
      expect(statSync(own).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('crew#855: a request for work is never attempted — a repo-bound chat directs work to a job; any other scope points at Continue in Build', () => {
    const bound = chatScopeStatement('c855', {
      kind: 'repos',
      repos: [{ id: 'r1', name: 'alpha', rootPath: '/srv/repos/alpha' }],
      cwd: join(base, 'c855'),
      graph: { bound: false, reason: 'nothing to bind' },
      dangling: [],
    } as unknown as Parameters<typeof chatScopeStatement>[1]);
    expect(bound).toContain('## Requests for work');
    expect(bound).toMatch(/do NOT attempt it/);
    expect(bound).not.toContain('PLAN+');
    expect(bound).toContain('start the work as a job');
    // It sits before the decisions block, which must stay the reply's last section.
    expect(bound.indexOf('## Requests for work')).toBeLessThan(bound.indexOf('## Decisions'));

    for (const scope of [
      { kind: 'project', projectId: 'p1', repos: [{ id: 'r1', name: 'alpha', rootPath: '/a' }, { id: 'r2', name: 'beta', rootPath: '/b' }] },
      { kind: 'everything', repos: [] },
      { kind: 'none', repos: [] },
    ]) {
      const text = chatScopeStatement('c855b', {
        ...scope,
        cwd: join(base, 'c855b'),
        graph: { bound: false, reason: 'nothing to bind' },
        dangling: [],
      } as unknown as Parameters<typeof chatScopeStatement>[1]);
      expect(text, scope.kind).toContain('## Requests for work');
      expect(text, scope.kind).toMatch(/Continue in Build/);
      // No repository a creator step could run in: no PLAN+ line is handed.
      expect(text, scope.kind).not.toMatch(/^\s*PLAN\+/mu);
    }
  });

  it('a project with no readable member is told exactly that — never "opened without a project"', () => {
    const text = chatScopeStatement('c7', {
      kind: 'project',
      projectId: 'p1',
      repos: [],
      cwd: join(base, 'c7'),
      graph: { bound: false, reason: 'nothing to bind' },
      dangling: ['r-gone'],
    });
    expect(text).toMatch(/None readable/);
    expect(text).toContain('project `p1`');
    expect(text).toContain('`r-gone`');
    expect(text).not.toMatch(/opened without a project/);
  });

  it('an unscoped chat is told plainly that no repository is in scope and no graph is attached', () => {
    const text = chatScopeStatement('c7', {
      kind: 'none',
      repos: [],
      cwd: join(base, 'c7'),
      graph: { bound: false, reason: 'nothing to bind' },
      dangling: [],
    });
    expect(text).toMatch(/None\./);
    expect(text).toContain('No code graph is bound: nothing to bind — read the repositories directly and say so.');
    // Nothing pins the store on an unbound chat, so no shim command is handed (it would be refused).
    expect(text).not.toContain('_estate_client.py');
    expect(text).not.toMatch(/MCP/);
    expect(text).not.toMatch(/## Project/);
  });

  it('R-L5-1: the bound statement\'s Grounding section is the pinned snapshot — one worked shim command, the store pin, the tool keys — and fits a 1022-byte PTY line', () => {
    const text = chatScopeStatement('c9', {
      kind: 'repos',
      repos: [{ id: 'r1', name: 'alpha', rootPath: '/srv/repos/alpha' }],
      cwd: join(base, 'c9'),
      graph: { bound: true, reason: 'the repo\'s own code graph', repoLabel: 'alpha' },
      dangling: [],
    } as unknown as Parameters<typeof chatScopeStatement>[1]);
    const start = text.indexOf('## Grounding');
    const end = text.indexOf('## Answer format');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const section = text.slice(start, end);
    expect(section).toBe(
      '## Grounding\n' +
        '\n' +
        'Before you read files, query the code graph through the read-only estate shim. Run this in\n' +
        'your shell (`wicked-garden` is first on PATH; the store is pinned by `WICKED_ESTATE_DB`):\n' +
        '\n' +
        `    ${CHAT_GROUNDING_COMMAND}\n` +
        '\n' +
        'The same form reaches `BlastRadius` and `Lineage` (`{"symbol":"<name>"}`) and `RankHotspots`\n' +
        '(`{"limit":20}`); always pass `--readonly`.\n' +
        "The graph is bound to `alpha` (the repo's own code graph).\n" +
        '\n',
    );
    // The command is the exact shim grammar (`_estate_client.py [--readonly] … call '{"tool":…,"arguments":…}'`)
    // with the estate MCP's `SearchEntity` argument key `name` — `{"query"}` returned 0 matches (F-W1-006).
    expect(CHAT_GROUNDING_COMMAND).toBe(
      'wicked-garden run scripts/_estate_client.py --readonly call \'{"tool":"SearchEntity","arguments":{"name":"<symbol>"}}\'',
    );
    expect(section).not.toMatch(/MCP|Skill|"query"/);
    // The statement is a FILE (AGENTS.md / CLAUDE.md), not a PTY prompt — but the section is kept
    // under the 1022-byte canonical-line budget so it could ride one if a carrier ever inlines it.
    expect(Buffer.byteLength(section, 'utf8')).toBeLessThanOrEqual(1022);
  });

  it('removeChatScratch removes a root inside the base and REFUSES one outside it', () => {
    const inside = join(base, 'c8');
    prepareChatScratch('c8', { kind: 'none', repos: [], cwd: inside, graph: { bound: false, reason: 'x' }, dangling: [] });
    expect(existsSync(inside)).toBe(true);
    removeChatScratch(inside, base);
    expect(existsSync(inside)).toBe(false);
    // Outside the base: untouched.
    const outside = mkdtempSync(join(tmpdir(), 'chat-scope-outside-'));
    try {
      removeChatScratch(outside, base);
      expect(existsSync(outside)).toBe(true);
      removeChatScratch(base, base); // the base itself is not "inside" the base
      expect(existsSync(base)).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('ChatScopeIndex: a reservation is token-bound, a close in flight cancels it, DELETE parks the id until the engine closes it, an engine reap removes the root', async () => {
    const index = new ChatScopeIndex(base, 20);
    const scopeFor = (id: string) => ({ kind: 'none' as const, repos: [], cwd: join(base, id), graph: { bound: false, reason: 'x' }, dangling: [] });
    // reserve → set publishes; a second reserve of a taken id is refused.
    const t1 = index.reserve('a');
    expect(t1).not.toBeNull();
    expect(index.reserve('a')).toBeNull();
    expect(index.stateOf('a')).toBe('reserved');
    prepareChatScratch('a', scopeFor('a'));
    expect(index.set('a', scopeFor('a'), t1!)).toBe(true);
    expect(index.stateOf('a')).toBe('live');
    // A stale token publishes nothing.
    expect(index.set('a', scopeFor('a'), 999)).toBe(false);
    // closed() while reserved PARKS the id (closing) rather than freeing it — the in-flight open's
    // set() fails and its own teardown close is still to come (hardening); the grace, or that
    // close, frees it.
    const t2 = index.reserve('b')!;
    index.closed('b');
    expect(index.stateOf('b')).toBe('closing');
    expect(index.set('b', scopeFor('b'), t2)).toBe(false);
    expect(index.reserve('b')).toBeNull();
    index.closed('b');
    expect(index.has('b')).toBe(false);
    const t2b = index.reserve('b2')!;
    index.closed('b2');
    expect(index.set('b2', scopeFor('b2'), t2b)).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(index.has('b2')).toBe(false);
    // release() honours only the holder's token.
    const t3 = index.reserve('c')!;
    index.release('c', t3 + 1);
    expect(index.stateOf('c')).toBe('reserved');
    index.release('c', t3);
    expect(index.has('c')).toBe(false);
    // beginClose removes the root at once and parks the id; closed() frees it.
    expect(index.beginClose('a')).toEqual(scopeFor('a'));
    expect(existsSync(join(base, 'a'))).toBe(false);
    expect(index.stateOf('a')).toBe('closing');
    expect(index.get('a')).toBeUndefined();
    expect(index.reserve('a')).toBeNull();
    index.closed('a');
    expect(index.has('a')).toBe(false);
    // DELETE against a RESERVED id parks it (closing) instead of freeing it — the in-flight open's
    // teardown close is still to come; closed() frees it.
    const t7 = index.reserve('h')!;
    expect(index.beginClose('h')).toBeUndefined();
    expect(index.stateOf('h')).toBe('closing');
    expect(index.set('h', scopeFor('h'), t7)).toBe(false);
    expect(index.reserve('h')).toBeNull();
    index.closed('h');
    expect(index.has('h')).toBe(false);
    // The grace timer frees a closing id whose event never comes.
    const t4 = index.reserve('d')!;
    prepareChatScratch('d', scopeFor('d'));
    index.set('d', scopeFor('d'), t4);
    index.beginClose('d');
    expect(index.stateOf('d')).toBe('closing');
    await new Promise((r) => setTimeout(r, 60));
    expect(index.has('d')).toBe(false);
    // An engine-side reap (closed() on a LIVE chat) removes the root and frees the id.
    const t5 = index.reserve('e')!;
    prepareChatScratch('e', scopeFor('e'));
    index.set('e', scopeFor('e'), t5);
    index.closed('e');
    expect(existsSync(join(base, 'e'))).toBe(false);
    expect(index.has('e')).toBe(false);
    // Unknown ids are no-ops everywhere.
    index.closed('never');
    expect(index.beginClose('never')).toBeUndefined();
    // ASK-C1 (codex on #808 r5): holdClose parks the id with NO timer until the holder settles it;
    // a reopen is refused meanwhile, a second hold joins (null), an engine close changes nothing,
    // and only the holder's ticket frees it.
    const t8 = index.reserve('k')!;
    prepareChatScratch('k', scopeFor('k'));
    index.set('k', scopeFor('k'), t8);
    const ticket = index.holdClose('k')!;
    expect(existsSync(join(base, 'k'))).toBe(false);
    expect(index.stateOf('k')).toBe('held');
    expect(index.reserve('k')).toBeNull();
    expect(index.holdClose('k'), 'a second DELETE joins').toBeNull();
    index.closed('k'); // an engine frame: the hold stands
    expect(index.stateOf('k')).toBe('held');
    await new Promise((r) => setTimeout(r, 60)); // no grace timer frees a held id
    expect(index.stateOf('k')).toBe('held');
    expect(index.closeHeld('k', ticket + 1), 'not another ticket').toBe(false);
    expect(index.isHeld('k', ticket)).toBe(true);
    expect(index.closeHeld('k', ticket)).toBe(true);
    expect(index.has('k')).toBe(false);
    expect(index.holdClose('free-id'), 'a free id is held too (nothing may open it mid-fold)').not.toBeNull();
    // abortToClosing parks a reservation whose engine close is still on its way; closed() frees it.
    const t6 = index.reserve('f')!;
    index.abortToClosing('f', t6);
    expect(index.stateOf('f')).toBe('closing');
    expect(index.reserve('f')).toBeNull();
    index.closed('f');
    expect(index.has('f')).toBe(false);
    index.abortToClosing('g', 123); // no such reservation: no-op
    expect(index.has('g')).toBe(false);
  });

  it('prepareChatScratch never removes a root it did not create, and creates the root itself non-recursively (hardening, no TOCTOU)', () => {
    const scope = { kind: 'none' as const, repos: [], cwd: join(base, 'pre'), graph: { bound: false, reason: 'x' }, dangling: [] };
    // A root that already exists (another same-user process made it) and then fails the
    // preparation: the root stays — it was never this call's to remove.
    mkdirSync(scope.cwd, { mode: 0o700 });
    mkdirSync(join(scope.cwd, 'AGENTS.md')); // a DIRECTORY where the statement file goes: the write fails
    expect(() => prepareChatScratch('pre', scope)).toThrow();
    expect(existsSync(scope.cwd)).toBe(true);
    rmSync(join(scope.cwd, 'AGENTS.md'), { recursive: true });
    // A root this call CREATES is fully prepared, and re-preparing over its own root rewrites the
    // statement in place (the second create sees EEXIST — its own root — and carries on).
    const own = { ...scope, cwd: join(base, 'own') };
    prepareChatScratch('own', own);
    expect(existsSync(join(own.cwd, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(own.cwd, 'CLAUDE.md'))).toBe(true);
    prepareChatScratch('own', own);
    expect(readFileSync(join(own.cwd, 'AGENTS.md'), 'utf8')).toContain('own');
  });

  it('reapStaleChatNamespaces removes only the real, owned, dead-pid namespaces of OTHER daemons (hardening, W6)', () => {
    const parent = join(base, 'wicked-crew-chats');
    mkdirSync(parent);
    // A pid that is certainly dead: a child that has already exited.
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    expect(dead).toBeGreaterThan(0);
    const deadNs = join(parent, `${dead}-abcdef0123`);
    mkdirSync(deadNs);
    writeFileSync(join(deadNs, 'c1'), '');
    const ownNs = join(parent, `${process.pid}-0123456789`);
    mkdirSync(ownNs);
    const oddName = join(parent, 'not-a-namespace');
    mkdirSync(oddName);
    const deadFile = join(parent, `${dead}-ffff`);
    writeFileSync(deadFile, '');
    const deadLink = join(parent, `${dead}-eeee`);
    symlinkSync(oddName, deadLink);
    const removed = reapStaleChatNamespaces(parent);
    expect(removed).toEqual([deadNs]);
    expect(existsSync(deadNs)).toBe(false);
    expect(existsSync(ownNs)).toBe(true);
    expect(existsSync(oddName)).toBe(true);
    expect(existsSync(deadFile)).toBe(true);
    expect(lstatSync(deadLink).isSymbolicLink()).toBe(true);
    // A parent that is a link, or missing, reaps nothing and never throws.
    const linkParent = join(base, 'linked-parent');
    symlinkSync(parent, linkParent);
    expect(reapStaleChatNamespaces(linkParent)).toEqual([]);
    expect(reapStaleChatNamespaces(join(base, 'missing'))).toEqual([]);
    expect(existsSync(ownNs)).toBe(true);
  });

  it('ChatScopeIndex.delete forgets the chat AND removes its scratch root; idempotent', () => {
    const index = new ChatScopeIndex(base);
    const scope = { kind: 'none' as const, repos: [], cwd: join(base, 'c9'), graph: { bound: false, reason: 'x' }, dangling: [] };
    prepareChatScratch('c9', scope);
    index.set('c9', scope, index.reserve('c9')!);
    expect(index.get('c9')).toBe(scope);
    expect(index.delete('c9')).toBe(scope);
    expect(index.get('c9')).toBeUndefined();
    expect(existsSync(scope.cwd)).toBe(false);
    expect(index.delete('c9')).toBeUndefined();
    expect(index.delete('never-set')).toBeUndefined();
  });
});

// crew#1356: a failed count is uncertainty, not evidence that an existing graph is empty.
describe('repo graph probe uncertainty (crew#1356)', () => {
  const stubEstate = (body: string) => {
    const stub = join(base, 'estate-probe.mjs');
    writeFileSync(stub, `#!/usr/bin/env node\n${body}\n`);
    chmodSync(stub, 0o755);
    process.env['WICKED_ESTATE_BIN'] = stub;
  };

  it('binds a non-empty graph when entityCount returns null, disclosing the uncertainty', async () => {
    const res = await resolveChatScope({ chatId: 'unknown-count', repoRefs: ['r-gamma'] }, deps({ entityCount: async () => null }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(true);
    expect(res.engine.codeGraphDb).toBe(join(base, 'graph-r-gamma.db'));
    expect(res.scope.graph.reason).toContain('its size could not be read just now');
    expect(res.scope.graph.reason).toContain('if a graph search fails, say so');
    expect(res.scope.graph.reason).not.toMatch(/no entities|not indexed/);
  });

  it('binds an existing graph when the default estate probe exits 1', async () => {
    if (process.platform === 'win32') return;
    stubEstate('process.exit(1);');
    const d = deps();
    delete d.entityCount;
    const res = await resolveChatScope({ chatId: 'failed-probe', repoRefs: ['r-gamma'] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(true);
    expect(res.engine.codeGraphDb).toBe(join(base, 'graph-r-gamma.db'));
    expect(res.scope.graph.reason).not.toMatch(/no entities|not indexed/);
  });

  it('leaves a zero-byte graph unbound with the no-entities reason', async () => {
    const empty = repo('empty', 'empty', '/srv/repos/empty');
    writeFileSync(empty.code_graph_db!, '');
    const res = await resolveChatScope({ chatId: 'empty-graph', repoRefs: ['empty'] }, deps({ listRepos: async () => [empty], entityCount: async () => 0 }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.engine.codeGraphDb).toBeNull();
    expect(res.scope.graph.reason).toContain('holds no entities');
  });

  it.each([
    ['exits 1', 'process.exit(1);', null],
    ['unparseable output', "console.log('busy');", null],
    ['populated graph', "console.log('nodes=41 edges=3 files=2');", 41],
  ])('estateEntityCount returns the count or null when estate %s', async (_name, body, count) => {
    if (process.platform === 'win32') return;
    stubEstate(body);
    const db = join(base, 'probe.db');
    writeFileSync(db, 'graph fixture');
    expect(await estateEntityCount(db)).toBe(count);
  });
});

// crew#642 — ownGraph liveness: a graph file that holds zero entities is NOT grounded.
describe('resolveChatScope — crew#642 entityCount liveness gate', () => {
  // Review of #651, finding 1: the dep is OPTIONAL and its contract promises a default that probes
  // `wicked-estate stats --db`. Before this fix the default lived only in `chatScopeDeps`, so a
  // constructor that omitted the dep SKIPPED the gate entirely and reported a schema-only database
  // as grounded — crew#642 all over again, in the one shape the type system permits.
  it('OMITTING entityCount still runs the liveness gate: a zero-entity graph reports ungrounded', async () => {
    // CreateProcess cannot run a shebang file, so the probe would fail to spawn and return 0 —
    // ungrounded for the WRONG reason, which would make this pass without ever parsing `nodes=0`.
    if (process.platform === 'win32') return;
    // A stub `wicked-estate` that answers the stats line estate itself prints, with nodes=0.
    const stub = join(base, 'estate-zero.mjs');
    writeFileSync(stub, "#!/usr/bin/env node\nconsole.log('nodes=0 edges=0 files=0');\n");
    chmodSync(stub, 0o755);
    process.env['WICKED_ESTATE_BIN'] = stub;
    const d = deps();
    delete (d as { entityCount?: unknown }).entityCount; // the dep a future constructor forgets
    const res = await resolveChatScope({ chatId: 'ec-default', repoRefs: ['r-gamma'] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/holds no entities/);
    expect(res.engine.codeGraphDb).toBeNull();
  });

  it('OMITTING entityCount is not a blanket refusal either: the default probe grounds a POPULATED graph (guard)', async () => {
    // Same shebang-stub limit: on Windows the spawn fails, the probe reads 0 and this guard would
    // fail unconditionally on a correct implementation.
    if (process.platform === 'win32') return;
    const stub = join(base, 'estate-full.mjs');
    writeFileSync(stub, "#!/usr/bin/env node\nconsole.log('nodes=5 edges=4 files=2');\n");
    chmodSync(stub, 0o755);
    process.env['WICKED_ESTATE_BIN'] = stub;
    const d = deps();
    delete (d as { entityCount?: unknown }).entityCount;
    const res = await resolveChatScope({ chatId: 'ec-default-full', repoRefs: ['r-gamma'] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Proves the default is really the estate probe rather than a constant 0 — this one passes on
    // the pre-fix tree too (no gate ran there), and is kept as the over-fire guard.
    expect(res.scope.graph.bound).toBe(true);
  });

  // Review of #651, finding 2: `nodes === 0` is the wrong predicate for a gate that must fail
  // closed — every malformed answer (-1, NaN) slipped past it and bound the graph.
  it.each([
    ['a NEGATIVE count', -1],
    ['a NaN count (unparseable probe output)', Number.NaN],
  ])('a malformed entityCount answer — %s — reports ungrounded, not bound', async (_name, value) => {
    const res = await resolveChatScope(
      { chatId: `ec-malformed-${String(value)}`, repoRefs: ['r-gamma'] },
      deps({ entityCount: async () => value as number }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/holds no entities/);
    expect(res.engine.codeGraphDb).toBeNull();
  });

  it('a single repo whose graph file exists but holds ZERO entities reports ungrounded with the indexing remedy — FAILS on main (returns bound:true)', async () => {
    // The count, rather than the file size, proves this graph is empty.
    const res = await resolveChatScope(
      { chatId: 'ec1', repoRefs: ['r-gamma'] },
      deps({ entityCount: async () => 0 }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/holds no entities/);
    expect(res.scope.graph.reason).toMatch(/index the repo/);
    expect(res.engine.codeGraphDb).toBeNull();
  });

  it('a single repo whose graph file does NOT exist reports ungrounded (missing-file path unchanged)', async () => {
    const res = await resolveChatScope(
      { chatId: 'ec2', repoRefs: ['r-alpha'] },
      deps({ entityCount: async () => 1 }), // would be grounded if the file existed
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/no code graph built yet/);
    expect(res.engine.codeGraphDb).toBeNull();
  });

  it('a single repo with an existing, POPULATED graph (entityCount > 0) reports grounded', async () => {
    const res = await resolveChatScope(
      { chatId: 'ec3', repoRefs: ['r-gamma'] },
      deps({ entityCount: async () => 100 }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(true);
    expect(res.engine.codeGraphDb).toBe(join(base, 'graph-r-gamma.db'));
  });

  it('entityCount probe failure (throws) degrades to ungrounded — never a failed open', async () => {
    const res = await resolveChatScope(
      { chatId: 'ec4', repoRefs: ['r-gamma'] },
      deps({ entityCount: async () => { throw new Error('estate unreachable'); } }),
    );
    // The `entityCount` throw propagates into the ownGraph catch → ungrounded, open succeeds.
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.scope.graph.bound).toBe(false);
  });

  it('the project fallback to ownGraph also runs the entityCount check', async () => {
    // Project declined to bind gamma (not a member); ownGraph fallback must apply entityCount.
    const d = deps({
      bindProjectGraph: async () => ({
        binding: null,
        reason: "repo 'r-gamma' is not a crew.repo member of project p1, so the project graph does not describe it; this run uses the repo's own code graph.",
      }),
      entityCount: async () => 0,
    });
    const res = await resolveChatScope({ chatId: 'ec5', projectId: 'p1', repoRefs: ['r-gamma'] }, d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Zero entities → ungrounded, even though the project fallback path ran.
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/holds no entities/);
  });
});

// studio#323 R4 — the named scope vocabulary: system + everything / project / repo. A request
// that NAMES its kind (`kind`) is resolved to exactly that kind or refused (400) — never silently
// inferred into another one; a request without `kind` keeps the legacy inference above.
describe('resolveChatScope — named scope kinds (studio#323 R4)', () => {
  /** Narrow a resolution to its ok arm WITHOUT a skip: a refusal fails the test loudly. */
  function okOf(res: Awaited<ReturnType<typeof resolveChatScope>>) {
    if (!res.ok) throw new Error(`expected an ok resolution, got ${res.status}: ${res.error}`);
    return res;
  }
  function refusalOf(res: Awaited<ReturnType<typeof resolveChatScope>>) {
    if (res.ok) throw new Error(`expected a refusal, got kind ${res.scope.kind}`);
    return res;
  }

  it("'system' is a STATED scope about the platform itself: no repos, no graph, and a reason that says the seats have no live read of the daemon", async () => {
    const d = deps();
    const res = okOf(await resolveChatScope({ chatId: 's1', kind: 'system', repoRefs: [] }, d));
    expect(res.scope.kind).toBe('system');
    expect(res.scope.repos).toEqual([]);
    expect(res.scope.dangling).toEqual([]);
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/platform itself/);
    expect(res.scope.graph.reason).toMatch(/no live read/);
    expect(res.engine).toEqual({ cwd: join(base, 's1'), codeGraphDb: null, readRoots: [] });
    expect(d.bindCalls).toEqual([]);
  });

  it("'system' files into a project when asked, but still reads no repository of it", async () => {
    const d = deps();
    const res = okOf(await resolveChatScope({ chatId: 's2', kind: 'system', projectId: 'p1', repoRefs: [] }, d));
    expect(res.scope.kind).toBe('system');
    expect(res.scope.projectId).toBe('p1');
    expect(res.scope.repos).toEqual([]);
    expect(res.engine.readRoots).toEqual([]);
    expect(d.bindCalls).toEqual([]);
  });

  it("'everything' reads EVERY registered repo (not an enumerated list) and says why no single graph is bound", async () => {
    const d = deps();
    const res = okOf(await resolveChatScope({ chatId: 'e1', kind: 'everything', repoRefs: [] }, d));
    expect(res.scope.kind).toBe('everything');
    expect(res.scope.repos).toEqual([
      { id: 'r-alpha', name: 'alpha', rootPath: '/srv/repos/alpha' },
      { id: 'r-beta', name: 'beta', rootPath: '/srv/repos/beta' },
      { id: 'r-gamma', name: 'gamma', rootPath: '/srv/repos/gamma' },
    ]);
    expect(res.engine.readRoots).toEqual(['/srv/repos/alpha', '/srv/repos/beta', '/srv/repos/gamma']);
    expect(res.engine.codeGraphDb).toBeNull();
    expect(res.scope.graph.bound).toBe(false);
    expect(res.scope.graph.reason).toMatch(/3 registered repos/);
    expect(res.scope.graph.reason).toMatch(/no single code graph spans them/);
    expect(d.bindCalls).toEqual([]);
  });

  it("'everything' over more than 32 registered repos is not capped by the repoRefs enumeration limit", async () => {
    const many = Array.from({ length: 40 }, (_, i) => repo(`r-${i}`, `n-${i}`, `/srv/many/n-${i}`));
    const res = okOf(await resolveChatScope({ chatId: 'e2', kind: 'everything', repoRefs: [] }, deps({ listRepos: async () => many })));
    expect(res.scope.repos).toHaveLength(40);
    expect(res.engine.readRoots).toHaveLength(40);
  });

  it("'everything' on a daemon with no registered repo is still 'everything', with an empty read-root list", async () => {
    const res = okOf(await resolveChatScope({ chatId: 'e3', kind: 'everything', repoRefs: [] }, deps({ listRepos: async () => [] })));
    expect(res.scope.kind).toBe('everything');
    expect(res.scope.repos).toEqual([]);
    expect(res.scope.graph.reason).toMatch(/no repository is registered/);
  });

  it("'project' resolves exactly as the legacy project scope does, and REQUIRES a projectId", async () => {
    const named = okOf(await resolveChatScope({ chatId: 'p-a', kind: 'project', projectId: 'p1', repoRefs: [] }, deps()));
    expect(named.scope.kind).toBe('project');
    expect(named.scope.repos.map((r) => r.id)).toEqual(['r-alpha', 'r-beta']);
    expect(named.scope.dangling).toEqual(['r-gone']);
    const missing = refusalOf(await resolveChatScope({ chatId: 'p-b', kind: 'project', repoRefs: [] }, deps()));
    expect(missing.status).toBe(400);
    expect(missing.error).toMatch(/projectId/);
  });

  it("'repo' (and its legacy spelling 'repos') resolves to the explicit repo list and REQUIRES repoRefs", async () => {
    const one = okOf(await resolveChatScope({ chatId: 'r-a', kind: 'repo', repoRefs: ['gamma'] }, deps()));
    expect(one.scope.kind).toBe('repos');
    expect(one.scope.repos.map((r) => r.id)).toEqual(['r-gamma']);
    const legacy = okOf(await resolveChatScope({ chatId: 'r-b', kind: 'repos', repoRefs: ['r-alpha', 'r-beta'] }, deps()));
    expect(legacy.scope.kind).toBe('repos');
    expect(legacy.scope.repos.map((r) => r.id)).toEqual(['r-alpha', 'r-beta']);
    const none = refusalOf(await resolveChatScope({ chatId: 'r-c', kind: 'repo', repoRefs: [] }, deps()));
    expect(none.status).toBe(400);
    expect(none.error).toMatch(/repoRefs/);
  });

  it("an explicit 'none' is the legacy unscoped chat and takes neither a project nor repos", async () => {
    const plain = okOf(await resolveChatScope({ chatId: 'n-a', kind: 'none', repoRefs: [] }, deps()));
    expect(plain.scope.kind).toBe('none');
    const withProject = refusalOf(await resolveChatScope({ chatId: 'n-b', kind: 'none', projectId: 'p1', repoRefs: [] }, deps()));
    expect(withProject.status).toBe(400);
  });

  it('a kind that cannot carry repoRefs refuses them (400) instead of silently dropping them', async () => {
    for (const kind of ['system', 'everything', 'project', 'none'] as const) {
      const res = refusalOf(
        await resolveChatScope({ chatId: `x-${kind}`, kind, projectId: 'p1', repoRefs: ['r-alpha'] }, deps()),
      );
      expect(res.status, kind).toBe(400);
      expect(res.error, kind).toMatch(/repoRefs/);
    }
  });

  it('the seats READ the named scope: system names the platform, everything names every repository', async () => {
    const sys = okOf(await resolveChatScope({ chatId: 'st-s', kind: 'system', repoRefs: [] }, deps()));
    const sysText = chatScopeStatement('st-s', sys.scope);
    expect(sysText).toMatch(/## Scope: system/);
    expect(sysText).toMatch(/the wicked platform itself/);
    expect(sysText).toMatch(/cannot query the daemon's live state/);
    expect(sysText).not.toMatch(/opened without a project or repo scope/);
    const all = okOf(await resolveChatScope({ chatId: 'st-e', kind: 'everything', repoRefs: [] }, deps()));
    const allText = chatScopeStatement('st-e', all.scope);
    expect(allText).toMatch(/## Scope: everything/);
    expect(allText).toMatch(/every repository registered with this daemon/);
    expect(allText).toContain('`/srv/repos/gamma`');
  });
});

describe('DC-S4b: the Decisions section of the scope statement', () => {
  it('every statement ends its seats\' replies with a wicked-decisions block: the directive is the pinned snapshot, carries the codebook\'s keys, and fits 700 bytes', () => {
    const text = chatScopeStatement('c10', {
      kind: 'none',
      repos: [],
      cwd: join(base, 'c10'),
      graph: { bound: false, reason: 'x' },
      dangling: [],
    } as unknown as Parameters<typeof chatScopeStatement>[1]);
    const start = text.indexOf('## Decisions');
    expect(start).toBeGreaterThan(text.indexOf('## Answer format'));
    const end = text.indexOf('\n## ', start + 1);
    const section = end === -1 ? text.slice(start) : text.slice(start, end + 1);
    expect(section).toBe(CHAT_DECISIONS_DIRECTIVE);
    expect(section).toMatch(/```wicked-decisions/);
    for (const key of ['quote', 'decision_text', 'type', 'codify', 'ambiguous', 'steering_type', 'approves_proposal', 'same_as']) {
      expect(section).toContain(`"${key}"`);
    }
    // The §4.3.3 cap: a seat reads the whole statement, but the directive stays small.
    expect(Buffer.byteLength(section, 'utf8')).toBeLessThanOrEqual(700);
    // A system chat gets the same directive (every seat, every scope kind).
    const sys = chatScopeStatement('c11', { kind: 'system', repos: [], cwd: join(base, 'c11'), graph: { bound: false, reason: 'system' }, dangling: [] } as unknown as Parameters<typeof chatScopeStatement>[1]);
    expect(sys).toContain(CHAT_DECISIONS_DIRECTIVE);
  });
});

describe('crew#1569: the statement on the container seat floor', () => {
  const scopeOf = async (input: Parameters<typeof resolveChatScope>[0]) => {
    const res = await resolveChatScope(input, deps());
    if (!('scope' in res)) throw new Error('scope expected');
    return res.scope;
  };

  it('tells the seat to read the run repo in its working directory, and does not forbid it', async () => {
    const scope = await scopeOf({ chatId: 'k1', repoRefs: ['r-alpha'] });
    const text = chatScopeStatement('k1', scope, undefined, { containerFloor: true, runRepoId: 'r-alpha' });
    expect(text).toContain('- **alpha** (`r-alpha`): your working directory');
    expect(text).not.toMatch(/r-alpha`\): `\/srv/);
    expect(text).toContain('reading your working');
    expect(text).toContain('directory is allowed');
    expect(text).toContain('Do NOT read from any other `wicked-worktrees/` subdirectory');
    expect(text).not.toContain('Do NOT read from any `wicked-worktrees/`');
  });

  it('names the scratch root by its explicit path, marks the working directory read-only, and never calls it the scratch root', async () => {
    const scope = await scopeOf({ chatId: 'k4', repoRefs: ['r-alpha'] });
    const scratch = '/seat/real/scratch/k4';
    const text = chatScopeStatement('k4', scope, undefined, { containerFloor: true, runRepoId: 'r-alpha', scratchRoot: scratch });
    expect(text).toContain(`The scratch root of wicked-crew chat \`k4\` is \`${scratch}\`. It is the ONLY place you may write.`);
    expect(text).toContain('Your working directory is a read-only checkout of a repository, not the scratch root.');
    expect(text).toContain(`write scratch files only under \`${scratch}\``);
    expect(text).toContain('your working directory is read-only');
    expect(text).toContain('writes outside the scratch root are refused');
    // No affirmative claim that this directory (or the working directory) is the scratch root, and no "under this directory".
    expect(text).not.toContain('This directory is the scratch root');
    expect(text).not.toMatch(/working directory (is|as) (the )?scratch root/i);
    expect(text).not.toContain('only under this');
    expect(text).not.toContain('outside this directory');
  });

  it('keeps today\'s statement exactly on the host floor', async () => {
    const scope = await scopeOf({ chatId: 'k2', repoRefs: ['r-alpha'] });
    const host = chatScopeStatement('k2', scope, undefined, { containerFloor: false, runRepoId: 'r-alpha' });
    expect(host).toBe(chatScopeStatement('k2', scope));
    // And exactly the text main produced before crew#1569 (generated from it, the scratch base as a placeholder).
    const main = readFileSync(join(__dirname, 'fixtures', 'chat-scope-host-main.txt'), 'utf8');
    expect(host.split(base).join('<BASE>')).toBe(main);
    expect(host).toContain('`/srv/repos/alpha`');
    expect(host).toContain('Do NOT read from any `wicked-worktrees/` subdirectory');
    expect(host).not.toContain('your working directory');
  });

  it('crew#1497: names each repository path to search, and says a failed search is not evidence', async () => {
    const scope = await scopeOf({ chatId: 'k5', projectId: 'p1', repoRefs: [] });
    const text = chatScopeStatement('k5', scope);
    // One path per repository, never their parent folder (outside the read roots, so refused).
    expect(text).toContain("e.g. `grep -rn '<pattern>' /srv/repos/alpha /srv/repos/beta`");
    expect(text).not.toMatch(/grep -rn '<pattern>' \/srv\/repos[`/ ]*`/);
    expect(text).toContain(CHAT_FAILED_SEARCH_LINE);
    // Under the container floor the run repo is the working directory: searched as `.`.
    const floor = chatScopeStatement('k5', scope, undefined, { containerFloor: true, runRepoId: 'r-alpha' });
    expect(floor).toContain("e.g. `grep -rn '<pattern>' . /srv/repos/beta`");
  });

  it('crew#1795: tells a seat outside its repositories to stay put and name the path, never cd into one', async () => {
    const scope = await scopeOf({ chatId: 'k6', repoRefs: ['r-alpha'] });
    const text = chatScopeStatement('k6', scope);
    expect(text).toContain('Do NOT `cd` into a repository: run every command from where you start, and name the repository\'s path in it instead,');
    expect(text).toContain('e.g. `git -C /srv/repos/alpha log -5` or `ls /srv/repos/alpha`.');
    // Every form the engine refuses (core gate_hook.rs, crew#1795), before and after wicked-core#1849: a cd in a command
    // with any write target (a redirect, even into the seat's own folder), a script interpreter or shell, or a git
    // command that changes something (crew#1854: the line had dropped the redirect). It never promises the answer stops.
    expect(text).toContain('The repositories are read-only: a command that `cd`s into one is refused when\n' +
      'it also writes anywhere (a `>` redirect or any other write target, even one in your own folder), runs a script\n' +
      'interpreter (python, node, a shell script) or runs a git command that changes something.');
    expect(text).not.toContain('your answer stops');
    // The container floor's own checkout is the working directory: nothing to cd into, no line.
    const floor = chatScopeStatement('k6', scope, undefined, { containerFloor: true, runRepoId: 'r-alpha' });
    expect(floor).not.toContain('Do NOT `cd`');
    expect(chatStayLines(['.', "/srv/it's"]).join(' ')).toContain(`git -C '/srv/it'\\''s' log -5`);
  });

  it('crew#1497: the search example quotes odd paths and caps how many it spells', () => {
    expect(chatSearchLines([])).toEqual([]);
    expect(chatSearchLines(["/srv/my repo", "/srv/it's"]).join(' ')).toContain(`'/srv/my repo' '/srv/it'\\''s'`);
    const many = chatSearchLines(['/a', '/b', '/c', '/d']).join(' ');
    // SAYS-VS-DOES: the example runs as written; the rest are named in prose, never as a `…` operand grep would open.
    expect(many).toContain("grep -rn '<pattern>' /a /b /c` (add the other repository paths listed above the same way)");
    expect(many).not.toContain('…');
    expect(many).not.toContain('/d');
  });

  it('on a project scope changes only the run repo line', async () => {
    const scope = await scopeOf({ chatId: 'k3', projectId: 'p1', repoRefs: [] });
    const plain = chatScopeStatement('k3', scope);
    const floor = chatScopeStatement('k3', scope, undefined, { containerFloor: true, runRepoId: 'r-alpha' });
    expect(floor).toContain('- **alpha** (`r-alpha`): your working directory');
    expect(floor).toContain('- **beta** (`r-beta`): `/srv/repos/beta`');
    expect(plain).toContain('- **alpha** (`r-alpha`): `/srv/repos/alpha`');
    // With no run repo named (a project chat has none), nothing changes.
    expect(chatScopeStatement('k3', scope, undefined, { containerFloor: true })).toBe(plain);
  });
});

// studio#1094: only the same live, repo-less scope can acquire its first repository.
describe('ChatScopeIndex.pickFirstRepo', () => {
  it('swaps a live empty scope, keeps refusals, and copies the engine and request', async () => {
    const index = new ChatScopeIndex(base);
    const empty = await resolveChatScope({ chatId: 'pick', repoRefs: [] }, deps());
    const picked = await resolveChatScope({ chatId: 'pick', repoRefs: ['r-alpha'] }, deps());
    if (!empty.ok || !picked.ok) throw new Error('fixture scope refused');
    const refused = [{ cliKey: 'codex', reason: 'signed out', source: 'auth' as const }];
    index.set('pick', empty.scope, index.reserve('pick')!, refused, empty.engine);
    const request = { chatId: 'pick', repoRefs: ['r-alpha'] };
    expect(index.pickFirstRepo('pick', empty.scope, picked.scope, picked.engine, request)).toBe(true);
    picked.engine.readRoots.push('/later');
    request.repoRefs.push('r-beta');
    expect(index.get('pick')).toBe(picked.scope);
    expect(index.refusedOf('pick')).toEqual(refused);
    expect(index.engineOf('pick')?.readRoots).toEqual(['/srv/repos/alpha']);
    expect(index.requestOf('pick')?.repoRefs).toEqual(['r-alpha']);
    expect(index.pickFirstRepo('pick', picked.scope, empty.scope, empty.engine, request)).toBe(false);
  });

  it('refuses a stale previous scope or a non-live slot without changing it', async () => {
    const index = new ChatScopeIndex(base);
    const empty = await resolveChatScope({ chatId: 'pick', repoRefs: [] }, deps());
    const picked = await resolveChatScope({ chatId: 'pick', repoRefs: ['r-alpha'] }, deps());
    if (!empty.ok || !picked.ok) throw new Error('fixture scope refused');
    const request = { chatId: 'pick', repoRefs: ['r-alpha'] };
    expect(index.pickFirstRepo('pick', empty.scope, picked.scope, picked.engine, request)).toBe(false);
    const token = index.reserve('pick')!;
    expect(index.pickFirstRepo('pick', empty.scope, picked.scope, picked.engine, request)).toBe(false);
    index.set('pick', empty.scope, token);
    expect(index.pickFirstRepo('pick', { ...empty.scope }, picked.scope, picked.engine, request)).toBe(false);
    expect(index.get('pick')).toBe(empty.scope);
  });
});
