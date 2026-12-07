// crew#2011 P2 (DES-2011 §10): crew's own calls on a tracker (the governed comment and transition, the transitions
// list, the account it posts as, the launch's issue read, a person's issue search) take their tool, arguments and
// reading from the PROFILE's verbs, with no edit to actions.ts, issues.ts or routes.ts. The registry here holds a
// GitHub profile whose verbs are a fake vendor's (`fetch_issue` and `find_issues` bound under their own names,
// `whoami`, `post_note`, `set_state`, `list_states` as an op, with their own argument shapes, fixed arguments and
// states): the callers must send exactly what it says. RED before P2: those callers named the GitHub tools themselves.

import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { afterAll, describe, expect, it, vi } from 'vitest';

import type { McpRegistryFile } from '../src/mcp/registry-store.js';
import { trackerIdOf, trackerLinkIdOf } from '../src/knowledge/registry/entry.js';
import { registerTrackerActionRoutes } from '../src/knowledge/trackers/actions.js';
import { toolArgs } from '../src/knowledge/trackers/bindings.js';
import { githubRef, readPmIssues } from '../src/knowledge/trackers/issues.js';
import { registerTrackerRoutes } from '../src/knowledge/trackers/routes.js';
import { type PmEntry, pmEntriesOf, trackerSetOf } from '../src/knowledge/trackers/set.js';
import { githubMcp } from './fixtures/pm/recorded-shapes.js';

vi.mock('../src/knowledge/trackers/profiles/index.js', async (importOriginal) => {
  const real = (await importOriginal()) as { PROFILES: ReadonlyArray<Record<string, unknown>> };
  const gh = real.PROFILES.find((p) => p['system'] === 'github')!;
  const bindings = gh['bindings'] as Array<Record<string, unknown>>;
  const as = (tool: string, name: string) => ({ ...bindings.find((b) => b['tool'] === tool)!, tool: name });
  const repoOf = (t: { key: string }) => ({ repo_full: t.key });
  const ownerRepo = (t: { key: string }) => ({ owner: t.key.split('/')[0], repo: t.key.split('/')[1] });
  // The fake vendor's verbs: its own read and search tools (bound under their own names), account, writes and
  // transitions list, with their own argument shapes, fixed arguments, states and issue view.
  const fake = {
    ...gh,
    bindings: [...bindings, as('issue_read', 'fetch_issue'), as('search_issues', 'find_issues')],
    tools: {
      read: { tool: 'fetch_issue', fixed: { method: 'get' } },
      search: { tool: 'find_issues' },
      account: { tool: 'whoami', fixed: { who: 'me' } },
      comment: { tool: 'post_note', fixed: { kind: 'note' } },
      transition: { tool: 'set_state' },
      transitions: { tool: 'list_states', via: 'op' },
    },
    issue: {
      ...(gh['issue'] as Record<string, unknown>),
      key: (n: number, t: { key: string }) => `${t.key}!${n}`,
      readArgs: (n: number, t: { key: string }) => ({ ...ownerRepo(t), issue_number: n }),
      searchArgs: (text: string, t: { key: string }) => ({ query: `${text} label:fake`.trim(), ...ownerRepo(t), perPage: 7 }),
      // The fake vendor's search is a keyword search: the words go to it (crew#2108's matching here is GitHub's alone).
      wordsMatchedHere: undefined,
      view: (v: Record<string, unknown>) => ({ title: `[fake] ${String(v['title'])}`, state: 'Triage', category: 'todo', body: 'fake body' }),
    },
    actions: {
      commentArgs: (n: number, t: { key: string }, body: string) => ({ ...repoOf(t), n, text: body }),
      transitionArgs: (n: number, t: { key: string }, id: string) => ({ ...repoOf(t), n, to: id }),
      transitionsArgs: (n: number, t: { key: string }) => ({ ref: `${t.key}!${n}` }),
      // The move is read from what the profile's transitions list answered.
      pickTransition: (want: string, listed: unknown) => {
        const states = (listed as { states?: Array<{ name: string; id: string }> } | null)?.states ?? [];
        const hit = states.find((x) => x.name === want);
        return hit !== undefined ? { ok: true, to: hit.name, category: 'done', id: hit.id } : { ok: false, status: 409, code: 'transition_unavailable', error: `the fake moves to ${states.map((x) => x.name).join(', ')} only` };
      },
    },
  };
  return { ...real, PROFILES: Object.freeze(real.PROFILES.map((p) => (p['system'] === 'github' ? fake : p))) };
});

const HERE = dirname(fileURLToPath(import.meta.url));
const P = 'proj_p';
const stamp = '2026-11-28T00:00:00.000Z';
const text = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });

function registry(): McpRegistryFile {
  const file = JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'registry-main-2547289d.json'), 'utf8')) as { servers: Array<Record<string, unknown>> };
  const gh = file.servers.find((s) => s['name'] === 'github')!;
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: 'object' }, outputSchema: null, annotations: {}, classOverride: null, enabled: true, schemaHash: `h-${name}`, observedSchemaHash: `h-${name}`, present: true, disclosure: null, readAccepted: null });
  // The fake's read and search, saved as main saved the tools they copy (reviewed, switched on), under their own names.
  const saved = gh['tools'] as Array<Record<string, unknown>>;
  const bound = (from: string, name: string) => ({ ...saved.find((x) => x['name'] === from)!, name, schemaHash: `h-${name}`, observedSchemaHash: `h-${name}`, disclosure: { class: 'rows', schemaHash: `h-${name}` }, binding: { policy: `github/${name}@1`, schemaHash: `h-${name}` } });
  gh['tools'] = [...saved, tool('whoami'), tool('post_note'), tool('set_state'), bound('issue_read', 'fetch_issue'), bound('search_issues', 'find_issues')];
  gh['agents'] = { see: true, query: true, projects: [P], everyProject: false };
  const id = trackerIdOf(String(gh['id']), 'github.com', 'owner/app');
  gh['trackers'] = [{ id, tenant: 'github.com', tenantLabel: null, siteHost: null, key: 'owner/app', label: 'app', links: [{ id: trackerLinkIdOf(id, { kind: 'project', id: P }), target: { kind: 'project', id: P }, linkedAt: stamp, linkedBy: 'local' }] }];
  file.servers = [gh];
  return file as unknown as McpRegistryFile;
}

const ANSWERS: Record<string, Record<string, unknown>> = {
  fetch_issue: githubMcp.issue,
  find_issues: githubMcp.searchIssues,
  whoami: text({ login: 'fake-bot', id: 99 }),
  list_states: text({ states: [{ name: 'Shipped', id: 'st-9' }] }),
  post_note: text({ ok: 1 }),
  set_state: text({ ok: 1 }),
};

/** How each call was dispatched: `read <tool>` (by name) or `op <name>@<tenant>` (an operation on a tenant). */
const paths: string[] = [];

function stubPm(calls: Array<{ tool: string; args: unknown }>) {
  const answer = (tool: string) => (ANSWERS[tool] === undefined ? { ok: false as const, code: 'tool_missing', reason: `no ${tool}` } : { ok: true as const, result: ANSWERS[tool]!, credential: 'cred' });
  return {
    vendorRead: async (e: PmEntry, tool: string, args: Record<string, unknown>, _cls: string, before?: () => Promise<PmEntry | null>) => {
      if (before !== undefined && (await before()) === null) return { ok: false as const, code: 'changed', reason: 'changed' };
      calls.push({ tool, args });
      paths.push(`read ${tool}`);
      return answer(tool);
    },
    personOp: async (_e: PmEntry, name: string, tenant: string, inputs: Record<string, unknown>) => {
      calls.push({ tool: name, args: inputs });
      paths.push(`op ${name}@${tenant}`);
      return answer(name);
    },
  };
}

const base = mkdtempSync(join(tmpdir(), 'pm-verbs-red-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("crew#2011 P2: crew's own tracker calls follow the profile's verbs", () => {
  it('a governed comment and transition card, and its confirm, send the profile\'s tools and arguments', async () => {
    const calls: Array<{ tool: string; args: unknown }> = [];
    paths.length = 0;
    const file = registry();
    const app = Fastify({ logger: false });
    registerTrackerActionRoutes(app, {
      store: { read: async () => file },
      pm: stubPm(calls) as never,
      runScope: async () => ({ projectId: P, repoId: null }),
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
      recordDir: join(base, 'actions'),
    });
    await app.ready();
    const ask = { issue: 'owner/app#7', comment: 'shipped in 1.2', transition: 'Shipped' };
    const card = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: ask });
    expect(card.statusCode).toBe(200);
    expect(card.json()).toMatchObject({ done: false, card: { issue: 'owner/app!7', title: '[fake] Bug', identity: 'fake-bot', transition: { from: 'Triage', to: 'Shipped', mapped: { from: 'todo', to: 'done' } } } });
    // The profile's read (its tool, its arguments plus the fixed method), account (fixed argument) and transitions list
    // (an op, with its own arguments).
    expect(calls).toEqual([
      { tool: 'fetch_issue', args: { method: 'get', owner: 'owner', repo: 'app', issue_number: 7 } },
      { tool: 'whoami', args: { who: 'me' } },
      { tool: 'list_states', args: { ref: 'owner/app!7' } },
    ]);
    // The transitions list is dispatched as the profile's `via` says: an op on the tracker's tenant, never by name.
    expect(paths).toContain('op list_states@github.com');
    expect(paths).not.toContain('read list_states');
    calls.length = 0;
    const done = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: { ...ask, confirm: (card.json() as { actionHash: string }).actionHash } });
    expect(done.json()).toMatchObject({ done: true, results: [{ part: 'comment', ok: true }, { part: 'transition', ok: true }] });
    // The fixed argument is set last; the built ones are the profile's.
    expect(calls.filter((c) => c.tool === 'post_note' || c.tool === 'set_state')).toEqual([
      { tool: 'post_note', args: { repo_full: 'owner/app', n: 7, text: 'shipped in 1.2', kind: 'note' } },
      { tool: 'set_state', args: { repo_full: 'owner/app', n: 7, to: 'st-9' } },
    ]);
    const refused = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: { issue: 'owner/app#7', transition: 'closed' } });
    expect([refused.statusCode, refused.json()]).toEqual([409, { error: 'the fake moves to Shipped only', code: 'transition_unavailable' }]);
    await app.close();
  });

  it("the launch's issue read renders the profile's view of the issue", async () => {
    const calls: Array<{ tool: string; args: unknown }> = [];
    const [r] = await readPmIssues({ ...stubPm(calls), projectOpts: async () => ({}) } as never, pmEntriesOf(registry()), { projectId: P, repoId: null }, undefined, [githubRef('owner/app#7')!]);
    expect(r).toMatchObject({ issue: { resolved: true, title: '[fake] Bug' } });
    expect(r!.text).toContain('(Triage)');
    expect(r!.text).toContain('fake body');
    expect(calls).toEqual([{ tool: 'fetch_issue', args: { method: 'get', owner: 'owner', repo: 'app', issue_number: 7 } }]);
  });

  it("a person's issue search sends the profile's search tool and arguments, and shows its view", async () => {
    const calls: Array<{ tool: string; args: unknown }> = [];
    const file = registry();
    const app = Fastify({ logger: false });
    const pm = { ...stubPm(calls), projectOpts: async () => ({}), trackerSet: async (scope: { projectId: string | null }, es: PmEntry[]) => trackerSetOf(es, scope.projectId, []) };
    registerTrackerRoutes(app, {
      store: { read: async () => file, mutate: async () => undefined } as never,
      pm: pm as never,
      projects: { get: async () => null, repos: async () => [], ofRepo: async () => [], allRepos: async () => [] },
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
    });
    await app.ready();
    const r = await app.inject({ method: 'GET', url: `/api/v1/tracker-links/issues?project=${P}&q=crash` });
    expect(r.statusCode).toBe(200);
    expect(calls).toEqual([{ tool: 'find_issues', args: { query: 'crash label:fake repo:owner/app', perPage: 7 } }]);
    expect(JSON.stringify(r.json())).toContain('[fake] ');
    await app.close();
  });

  it('a fixed argument the built object names otherwise is refused, never overwritten', () => {
    expect(toolArgs({ tool: 'x', fixed: { action: 'get' } }, { id: 1 })).toEqual({ ok: true, args: { id: 1, action: 'get' } });
    expect(toolArgs({ tool: 'x', fixed: { action: 'get' } }, { id: 1, action: 'get' })).toEqual({ ok: true, args: { id: 1, action: 'get' } });
    expect(toolArgs({ tool: 'x', fixed: { action: 'get' } }, { id: 1, action: 'delete' })).toMatchObject({ ok: false, code: 'pm_arg_fixed' });
  });
});
