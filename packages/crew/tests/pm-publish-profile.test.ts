// crew#2011 P3 (DES-2011 §10): product publish takes every vendor-specific piece from the PROFILE's `publish`, so a
// system crew has never published to publishes with no edit to product-publish.ts. The registry here holds a fake
// GitLab profile (a `group/sub/project` target on gitlab.example, issues named by number, its own create and read
// tools, argument shapes, text rules and footer) in place of the real GitLab profile, beside the real GitHub and Jira ones. A person lists it, gets its card,
// confirms it, and every item is created under its parent and read back ok, journaled as crew journals a GitHub issue.
// RED before P3: product-publish named GitHub's and Jira's targets, tools and rules itself.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { composeFactsOf } from '../src/api/compose-facts.js';
import { type ProductPublishDeps, registerProductPublishRoutes } from '../src/api/product-publish.js';
import { RunTimingIndex } from '../src/api/run-timing-index.js';
import type { SessionView } from '../src/core/types.js';
import { trackerIdOf, trackerLinkIdOf } from '../src/knowledge/registry/entry.js';
import type { PmEntry } from '../src/knowledge/trackers/set.js';
import type { McpRegistryFile } from '../src/mcp/registry-store.js';

vi.mock('../src/knowledge/trackers/profiles/index.js', async (importOriginal) => {
  const real = (await importOriginal()) as { PROFILES: ReadonlyArray<Record<string, unknown>> };
  const one = (result: Record<string, unknown>): Record<string, unknown> | null => {
    const c = result['content'] as Array<{ text: string }> | undefined;
    try {
      return c !== undefined && c.length === 1 ? (JSON.parse(c[0]!.text) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const footer = (runId: string, key: string) => `\n\n(gl-publish ${runId} ${key})`;
  const gitlab = {
    system: 'gitlab',
    version: 1,
    tenant: { proof: 'origin' },
    bindings: [
      {
        system: 'gitlab',
        tool: 'get_work_item',
        disclosure: 'rows',
        bindArgs(args: Record<string, unknown>, linked: ReadonlyArray<{ trackerId: string; tenant: string; key: string }>) {
          const t = linked.find((x) => x.key === args['project']);
          if (t === undefined) return { ok: false, code: 'outside_linked_set', reason: 'not linked' };
          return { ok: true, args: { project: t.key, iid: Number(args['iid']) }, tenant: t.tenant, trackers: [t] };
        },
        project(result: Record<string, unknown>, prepared: { trackers: Array<{ trackerId: string; key: string }> }) {
          const v = one(result);
          if (v === null) return { ok: false, code: 'unknown_shape', reason: 'no' };
          return { ok: true, items: [{ trackerId: prepared.trackers[0]!.trackerId, ref: `${prepared.trackers[0]!.key}#${String(v['iid'])}`, value: v }], next: null };
        },
      },
    ],
    tools: { read: { tool: 'get_work_item' }, search: { tool: 'get_work_item' }, account: { tool: 'gl_whoami' }, comment: { tool: 'save_note' }, transition: { tool: 'save_work_item' } },
    issue: { key: (n: number, t: { key: string }) => `${t.key}#${n}`, readArgs: (n: number, t: { key: string }) => ({ project: t.key, iid: n }) },
    publish: {
      ref: 'number',
      named: true,
      words: { vendor: 'GitLab', noun: 'GitLab project', hint: 'a GitLab project as group/sub/project', refHint: () => 'its number', fields: 'title or description' },
      target: {
        parse(raw: string) {
          const m = /^(?:([^\s:/]{1,100}):)?([a-z0-9_.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+)$/.exec(raw.trim());
          return m === null ? null : { source: m[1] ?? null, key: m[2]!, tenant: 'gitlab.example' };
        },
        name: (key: string) => key,
        reaches: (t: { tenant: string }) => t.tenant === 'gitlab.example',
        matches: (t: { key: string }, sel: { key: string }) => t.key === sel.key,
        listed: (t: { key: string }) => ({ system: 'gitlab', label: `${t.key} on gitlab.example` }),
      },
      text: {
        box: '* ',
        invisible: 'GitLab drops',
        title: (t: string) => (t.length > 200 ? 'is too long for GitLab' : null),
        line: () => null,
        body: (lines: readonly string[], runId: string, key: string) => `${lines.join('\n')}${footer(runId, key)}`,
      },
      write: {
        tool: 'create_work_item',
        shape: () => ({ ok: true, w: null }),
        needsRead: true,
        args: (t: { key: string }, it: { title: string; body: string; kind: string }, parent: number | string | null) => ({ project: t.key, title: it.title, description: it.body, type: it.kind, ...(parent !== null ? { parent_iid: parent } : {}) }),
        created(result: Record<string, unknown>, _who: string, t: { key: string }) {
          const v = one(result);
          const iid = v === null ? null : v['iid'];
          // A profile may give no address for a numbered issue (here #12): the journal keeps it, the read-back shows it.
          return typeof iid === 'number' && v!['project'] === t.key ? { ok: true, ref: iid, url: iid === 12 ? null : `https://gitlab.example/${t.key}/-/work_items/${iid}` } : { ok: false, why: 'GitLab answered in a shape crew could not read' };
        },
        prove: false,
      },
      identity(payload: unknown) {
        const p = payload as { username?: unknown; id?: unknown } | null;
        return p !== null && typeof p.username === 'string' ? { identity: p.username, principal: String(p.id) } : null;
      },
      // Publish names the system on the card itself; this profile's card adds nothing.
      card: () => ({}),
      read: {
        number: (ref: number | string) => (typeof ref === 'number' ? ref : null),
        view: (v: Record<string, unknown>) => (typeof v['title'] === 'string' ? { title: v['title'], body: String(v['description'] ?? ''), url: String(v['web_url']), type: null, parent: v['parent_iid'] === undefined ? null : String(v['parent_iid']) } : null),
        show: (ref: number | string) => `#${String(ref)}`,
      },
      readBack: {
        expect: (it: { title: string; body: string }) => `${it.title}\u0000${it.body}`,
        judge: (read: { title: string; body: string }, it: { title: string; body: string }) => read.title === it.title && read.body === it.body,
        isItem: (read: { title: string; body: string }, _runId: string, it: { title: string; body: string }) => read.title === it.title && read.body === it.body,
        url: (_t: unknown, _ref: unknown, read: { url: string | null } | null) => read?.url ?? null,
      },
    },
    errors: {},
  };
  // The fake takes the place of the real GitLab profile (crew#2011 G1), so `gitlab` names this fake alone.
  return { ...real, PROFILES: Object.freeze([...real.PROFILES.filter((p) => p['system'] !== 'gitlab'), gitlab]) };
});

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = JSON.parse(readFileSync(join(HERE, 'fixtures', 'product', 'compose-run-view.json'), 'utf8')) as { projectId: string; draft: string; review: string; view: SessionView };
const PID = FIX.projectId;
const RUN = FIX.view.session.id;
const REFS = [{ repoId: 'repo-a', key: 'REQ-1' }, { repoId: 'repo-a', key: 'REQ-2' }];
const SRC = '11111111-0000-4000-8000-00000000f003';
const KEY = 'grp/sub/app';
const stamp = '2026-11-28T00:00:00.000Z';
const PLAN = {
  epics: [
    {
      title: 'Accounts & access',
      features: [{ title: 'Sign in and out', requirementRefs: REFS, stories: [{ title: 'Email sign in', acceptance: ['A user with an email signs in'] }] }],
    },
  ],
};

function registry(): McpRegistryFile {
  const trackerId = trackerIdOf(SRC, 'gitlab.example', KEY);
  const tool = (name: string, bound: boolean) => ({
    name, description: null, inputSchema: { type: 'object' }, outputSchema: null, annotations: {}, classOverride: null, enabled: true, schemaHash: `h-${name}`, observedSchemaHash: `h-${name}`, present: true,
    disclosure: bound ? { class: 'rows', schemaHash: `h-${name}` } : null,
    ...(bound ? { binding: { policy: `gitlab/${name}@1`, schemaHash: `h-${name}` } } : {}),
  });
  return {
    version: 1,
    servers: [{
      id: SRC, name: 'gl', kind: 'mcp-stdio', command: '/bin/echo', args: [], url: null, auth: { ref: 'env:PM_X', env: 'T' }, pm: { system: 'gitlab' }, enabled: true,
      health: { state: 'ok', consecutiveFailures: 0, checkedAt: stamp, lastError: null }, registeredAt: stamp, updatedAt: stamp,
      agents: { see: true, query: true, projects: [PID], everyProject: false },
      tools: [tool('get_work_item', true), tool('create_work_item', false), tool('gl_whoami', false)],
      trackers: [{ id: trackerId, tenant: 'gitlab.example', tenantLabel: null, siteHost: null, key: KEY, label: 'app', links: [{ id: trackerLinkIdOf(trackerId, { kind: 'project', id: PID }), target: { kind: 'project', id: PID }, linkedAt: stamp, linkedBy: 'local' }] }],
    }],
  } as unknown as McpRegistryFile;
}

/** The fake GitLab: what it creates it keeps, and reads back. `lostAt`: that create is stored, then its answer lost. */
function vendor(calls: Array<{ tool: string; args: Record<string, unknown> }>, lostAt: number | null = null) {
  const made = new Map<number, Record<string, unknown>>();
  const text = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });
  return {
    vendorRead: async (e: PmEntry, tool: string, args: Record<string, unknown>, _cls: string, before?: () => Promise<PmEntry | null>) => {
      if (before !== undefined && (await before()) === null) return { ok: false as const, code: 'changed', reason: 'changed' };
      calls.push({ tool, args });
      if (tool === 'gl_whoami') return { ok: true as const, result: text({ username: 'gl-pat', id: 42 }), credential: 'cred' };
      if (tool === 'create_work_item') {
        const iid = 10 + made.size;
        made.set(iid, { iid, project: args['project'], title: args['title'], description: args['description'], parent_iid: args['parent_iid'], web_url: `https://gitlab.example/${String(args['project'])}/-/work_items/${iid}` });
        if (iid === lostAt) return { ok: false as const, code: 'unavailable', reason: 'the connection closed' };
        return { ok: true as const, result: text({ iid, project: args['project'] }), credential: 'cred' };
      }
      if (tool === 'get_work_item') {
        const v = made.get(Number(args['iid']));
        return v === undefined ? { ok: false as const, code: 'unavailable', reason: 'no such item' } : { ok: true as const, result: text(v), credential: 'cred' };
      }
      return { ok: false as const, code: 'tool_missing', reason: `no ${tool}` };
    },
    projectOpts: async () => ({}),
  };
}

const base = mkdtempSync(join(tmpdir(), 'pm-publish-profile-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('crew#2011 P3: a profile publishes with no product-publish edit', () => {
  it('a fake GitLab profile is listed, carded, confirmed, created under its parents and read back ok', async () => {
    const index = new RunTimingIndex();
    index.noteLaunchFacts(RUN, { projectId: PID, compose: composeFactsOf(PID, REFS, 'stories', FIX.draft, FIX.review) });
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const pm = vendor(calls);
    const file = registry();
    const journalDir = join(base, 'j');
    const deps: ProductPublishDeps = {
      store: { read: async () => file },
      pm: pm as never,
      projectExists: async (id) => id === PID,
      composeOf: (runId) => index.composeOf(runId),
      runView: async (runId) => (runId === RUN ? FIX.view : undefined),
      workOutput: async (unitId) => (unitId === `${RUN}:draft` ? `\`\`\`json\n${JSON.stringify(PLAN)}\n\`\`\`\n` : null),
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
      journalDir,
      syncJournalDirs: async () => undefined,
      now: () => Date.parse(stamp),
    };
    const app = Fastify({ logger: false });
    registerProductPublishRoutes(app, deps);
    await app.ready();
    const url = `/api/v1/projects/${PID}/product/publish`;

    const listed = await app.inject({ method: 'GET', url: `${url}/${RUN}` });
    expect(listed.statusCode, listed.body).toBe(200);
    expect((listed.json() as { targets: unknown[] }).targets).toEqual([{ repo: KEY, source: 'gl', system: 'gitlab', label: `${KEY} on gitlab.example`, publishable: { ok: true, items: 3 } }]);

    const card = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: KEY } });
    expect(card.statusCode, card.body).toBe(200);
    const c = card.json() as { publishHash: string; card: { items: Array<{ key: string; body: string; parentKey: string | null }> } & Record<string, unknown> };
    expect(c.card).toMatchObject({ repo: KEY, source: 'gl', identity: 'gl-pat', system: 'gitlab' });
    // The profile's own text rules: its checklist box and footer.
    expect(c.card.items.map((i) => [i.key, i.parentKey])).toEqual([['e1', null], ['e1.f1', 'e1'], ['e1.f1.s1', 'e1.f1']]);
    expect(c.card.items[2]!.body).toBe(`Acceptance criteria:\n* A user with an email signs in\n\n(gl-publish ${RUN} e1.f1.s1)`);
    expect(calls.map((x) => x.tool)).toEqual(['gl_whoami']);

    calls.length = 0;
    const done = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: KEY, confirm: c.publishHash } });
    expect(done.statusCode, done.body).toBe(200);
    const pub = (done.json() as { publication: { system?: string; published: boolean; items: Array<{ key: string; state: string; number: number | null; url: string | null; readBack: string | null }> } }).publication;
    expect(pub.system).toBe('gitlab');
    expect(pub.items.map((i) => [i.key, i.state, i.number, i.url, i.readBack])).toEqual([
      ['e1', 'created', 10, `https://gitlab.example/${KEY}/-/work_items/10`, 'ok'],
      ['e1.f1', 'created', 11, `https://gitlab.example/${KEY}/-/work_items/11`, 'ok'],
      ['e1.f1.s1', 'created', 12, `https://gitlab.example/${KEY}/-/work_items/12`, 'ok'],
    ]);
    expect(pub.published).toBe(true);
    // The profile's create arguments, each under its parent's number; each read back by the profile's read verb.
    expect(calls.filter((x) => x.tool === 'create_work_item').map((x) => [x.args['type'], x.args['parent_iid'] ?? null])).toEqual([['epic', null], ['feature', 10], ['story', 11]]);
    expect(calls.filter((x) => x.tool === 'get_work_item').map((x) => x.args)).toEqual([{ project: KEY, iid: 10 }, { project: KEY, iid: 11 }, { project: KEY, iid: 12 }]);
    // Journaled as crew journals a numbered issue.
    const root = join(journalDir, 'product-publish');
    const lines = readdirSync(root).flatMap((d) => readdirSync(join(root, d)).flatMap((f) => readFileSync(join(root, d, f), 'utf8').trim().split('\n'))).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.filter((l) => l['kind'] === 'created').map((l) => [l['key'], l['number'], l['ref'] ?? null, l['url']])).toEqual([
      ['e1', 10, null, `https://gitlab.example/${KEY}/-/work_items/10`],
      ['e1.f1', 11, null, `https://gitlab.example/${KEY}/-/work_items/11`],
      ['e1.f1.s1', 12, null, null],
    ]);
    // The same card again sends nothing more.
    calls.length = 0;
    const again = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: KEY, confirm: c.publishHash } });
    expect(again.statusCode, again.body).toBe(200);
    expect(calls.filter((x) => x.tool === 'create_work_item')).toEqual([]);
    // The GET lists the publication by the card's system.
    const pubs = async (a: typeof app) => {
      const r = await a.inject({ method: 'GET', url: `${url}/${RUN}` });
      expect(r.statusCode, r.body).toBe(200);
      return (r.json() as { publications: Array<{ system?: string; repo: string; published: boolean; items: Array<{ readBack: string | null }> }> }).publications.map((p) => [p.system, p.repo, p.published, p.items.map((i) => i.readBack)]);
    };
    expect(await pubs(app)).toEqual([['gitlab', KEY, true, ['ok', 'ok', 'ok']]]);
    await app.close();
    // A restarted daemon finds it from the journal alone (the target from the card's system) and reads each issue back
    // through the profile's read, with no memo.
    const fresh = Fastify({ logger: false });
    registerProductPublishRoutes(fresh, deps);
    await fresh.ready();
    calls.length = 0;
    expect(await pubs(fresh)).toEqual([['gitlab', KEY, true, ['ok', 'ok', 'ok']]]);
    expect(calls.map((x) => [x.tool, x.args['iid']])).toEqual([['get_work_item', 10], ['get_work_item', 11], ['get_work_item', 12]]);
    await fresh.close();
  });

  it('an answer lost after GitLab stored the item is unsure; a person resolves it by number and the rest goes under it', async () => {
    const index = new RunTimingIndex();
    index.noteLaunchFacts(RUN, { projectId: PID, compose: composeFactsOf(PID, REFS, 'stories', FIX.draft, FIX.review) });
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry();
    const deps: ProductPublishDeps = {
      store: { read: async () => file },
      pm: vendor(calls, 11) as never,
      projectExists: async (id) => id === PID,
      composeOf: (runId) => index.composeOf(runId),
      runView: async (runId) => (runId === RUN ? FIX.view : undefined),
      workOutput: async (unitId) => (unitId === `${RUN}:draft` ? `\`\`\`json\n${JSON.stringify(PLAN)}\n\`\`\`\n` : null),
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
      journalDir: join(base, 'resolve'),
      syncJournalDirs: async () => undefined,
      now: () => Date.parse(stamp),
    };
    const app = Fastify({ logger: false });
    registerProductPublishRoutes(app, deps);
    await app.ready();
    const url = `/api/v1/projects/${PID}/product/publish`;
    const states = (r: { json: () => unknown }) => (r.json() as { publication: { items: Array<{ key: string; state: string; number: number | null; why?: string }> } }).publication.items.map((i) => [i.key, i.state, i.number, i.why ?? null]);
    const hash = ((await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: KEY } })).json() as { publishHash: string }).publishHash;
    const first = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: KEY, confirm: hash } });
    expect(states(first)).toEqual([['e1', 'created', 10, null], ['e1.f1', 'unsure', null, 'the connection closed; GitLab may have created it'], ['e1.f1.s1', 'missing', null, null]]);
    // Named the way this profile names an issue, or not at all.
    const byKey = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: KEY, resolve: { key: 'e1.f1', issue: 'PROJA-11' } } });
    expect([byKey.statusCode, (byKey.json() as { code: string; error: string }).error]).toEqual([409, `${KEY} is a GitLab project: name the issue by its number`]);
    // Another item's issue is not this one: its title and description are not what was approved for e1.f1.
    const other = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: KEY, resolve: { key: 'e1.f1', issue: 10 } } });
    expect([other.statusCode, (other.json() as { error: string }).error]).toEqual([409, '#10 is not e1.f1: its title or description is not what was approved for it']);
    calls.length = 0;
    const resolved = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: KEY, resolve: { key: 'e1.f1', issue: 11 } } });
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect(states(resolved)).toEqual([['e1', 'created', 10, null], ['e1.f1', 'created', 11, null], ['e1.f1.s1', 'missing', null, null]]);
    // Read to prove it is e1.f1, then read back for the answer's state (as a GitHub resolve reads it).
    expect(calls.map((x) => [x.tool, x.args['iid']])).toEqual([['get_work_item', 11], ['get_work_item', 11]]);
    calls.length = 0;
    const rest = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: KEY, confirm: hash } });
    expect(states(rest)).toEqual([['e1', 'created', 10, null], ['e1.f1', 'created', 11, null], ['e1.f1.s1', 'created', 12, null]]);
    expect((rest.json() as { publication: { published: boolean } }).publication.published).toBe(true);
    expect(calls.filter((x) => x.tool === 'create_work_item').map((x) => x.args['parent_iid'])).toEqual([11]);
    await app.close();
  });
});
