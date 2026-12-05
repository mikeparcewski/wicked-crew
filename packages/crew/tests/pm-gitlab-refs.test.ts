// SPDX-License-Identifier: MIT
// crew#2011 G1b (DES-2011 §7.1; the open item #2053 named as W6): GitLab references at launch and for action cards.
// A launch intent and a card take a GitLab issue as `group/sub/project#N` (3+ segments), as its `/-/issues/N` or
// `/-/work_items/N` URL, as a two-segment `group/project#N`, and as `#N` on a repository a GitLab tracker links. A
// two-segment reference or a `#N` that a GitHub tracker of the set shares is ambiguous, never a guess.
//
// Real shapes: the registry entry copies main's own saved GitHub entry (tests/fixtures/pm/registry-main-2547289d.json,
// written by crew's registry store) with the GitLab profile's system, URL and tools; the answers are GitLab's own,
// captured live (tests/fixtures/pm/gitlab/get_work_item.json, get_user.json; synthetic group `acme-group/sub/tracker`).

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';

import { resolveLinkedIssues, type PmLinkedIssueReader } from '../src/core/linked-issues.js';
import type { McpRegistryFile } from '../src/mcp/registry-store.js';
import { trackerIdOf, trackerLinkIdOf } from '../src/knowledge/registry/entry.js';
import { registerTrackerActionRoutes } from '../src/knowledge/trackers/actions.js';
import { bindingFor, bindingPolicy, launchTenantOf } from '../src/knowledge/trackers/bindings.js';
import { configOf } from '../src/mcp/registry.js';
import { candidatesFor, githubRef, pmRegistered, readPmIssues, takenRef } from '../src/knowledge/trackers/issues.js';
import { githubMcp } from './fixtures/pm/recorded-shapes.js';
import { type PmEntry, pmEntriesOf, trackerSetOf } from '../src/knowledge/trackers/set.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const P = 'proj_p';
const REPO = 'app';
const HOST = 'gitlab.com';
const KEY = 'acme-group/sub/tracker';
const stamp = '2026-11-29T00:00:00.000Z';
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'gitlab', name), 'utf8')) as Record<string, unknown>;
const ITEM = fixture('get_work_item.json');
const ME = fixture('get_user.json');
const text = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });

type Link = { kind: 'project' | 'repo'; id: string };
type Trk = { tenant: string; key: string; links: Link[] };

function stored(sourceId: string, t: Trk) {
  const id = trackerIdOf(sourceId, t.tenant, t.key);
  return { id, tenant: t.tenant, tenantLabel: null, siteHost: null, key: t.key, label: t.key, links: t.links.map((target) => ({ id: trackerLinkIdOf(id, target), target, linkedAt: stamp, linkedBy: 'local' })) };
}

/** main's saved registry, its GitHub entry given `github` trackers, plus a GitLab entry built from the same saved shape. */
function registry(gitlab: Trk[], github: Trk[] = [], selfManaged: Trk[] = [], smHost = 'gitlab.example.org'): McpRegistryFile {
  const file = JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'registry-main-2547289d.json'), 'utf8')) as { servers: Array<Record<string, unknown>> };
  const gh = file.servers.find((s) => s['name'] === 'github')!;
  gh['agents'] = { see: true, query: true, projects: [P], everyProject: false };
  gh['trackers'] = github.map((t) => stored(String(gh['id']), t));
  const tool = (name: string) => {
    const b = bindingFor('gitlab', name);
    return {
      name, description: name, inputSchema: { type: 'object' }, outputSchema: null, annotations: {}, classOverride: null, enabled: true,
      schemaHash: `h-${name}`, observedSchemaHash: `h-${name}`, present: true, readAccepted: null,
      disclosure: b === null ? null : { class: 'rows', schemaHash: `h-${name}` },
      binding: b === null ? null : { policy: bindingPolicy(b), schemaHash: `h-${name}` },
    };
  };
  const glId = '11111111-0000-4000-8000-0000000g1b01';
  const gl = {
    ...gh, id: glId, name: 'gitlab', kind: 'mcp-stdio', command: 'wicked-crew-gitlab', args: ['--hostname', HOST], url: null,
    auth: null, pm: { system: 'gitlab' },
    tools: ['get_work_item', 'list_work_items', 'get_user', 'save_note', 'save_work_item'].map(tool),
    trackers: gitlab.map((t) => stored(glId, t)),
  };
  // A second GitLab source, started for a self-managed host (a GitLab source's host is the one it is started for).
  const smId = '11111111-0000-4000-8000-0000000g1b02';
  const sm = { ...gl, id: smId, name: 'gitlab-self', args: ['--hostname', smHost], trackers: selfManaged.map((t) => stored(smId, t)) };
  file.servers = selfManaged.length > 0 ? [gh, gl, sm] : [gh, gl];
  return file as unknown as McpRegistryFile;
}

const ANSWERS: Record<string, Record<string, unknown>> = { get_work_item: ITEM, get_user: ME, save_note: text({ ok: true }) };

function stubPm(calls: Array<{ tool: string; args: Record<string, unknown> }>, answers = ANSWERS) {
  const answer = (tool: string) => (answers[tool] === undefined ? { ok: false as const, code: 'tool_missing', reason: `no ${tool}` } : { ok: true as const, result: answers[tool]!, credential: 'cred' });
  return {
    vendorRead: async (_e: PmEntry, tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      return answer(tool);
    },
    personOp: async (_e: PmEntry, name: string, _tenant: string, inputs: Record<string, unknown>) => {
      calls.push({ tool: name, args: inputs });
      return answer(name);
    },
    // The gate proves a GitLab entry's host from the arguments it is started with.
    projectOpts: async (e: PmEntry) => (e.system === 'gitlab' ? { vendorBindsTenant: false, soleSite: null, launchTenant: launchTenantOf(configOf(e.record), 'gitlab') } : {}),
  };
}

function reader(file: McpRegistryFile, calls: Array<{ tool: string; args: Record<string, unknown> }>, repoId: string | null = null): PmLinkedIssueReader {
  const entries = pmEntriesOf(file);
  return { ...pmRegistered(entries), read: (refs) => readPmIssues(stubPm(calls) as never, entries, { projectId: P, repoId }, async () => [REPO], refs) };
}

const ghNever = async (): Promise<never> => {
  throw new Error('gh must not run for a GitLab reference');
};
/** A gh that counts its calls (resolveLinkedIssues catches a throw, so a throw alone proves nothing). */
function ghCounting(): { exec: typeof ghNever; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, exec: (async (args: string[]) => {
    calls.push(args);
    return { stdout: '', stderr: 'not found', code: 1 };
  }) as unknown as typeof ghNever };
}

describe('crew#2011 G1b: a launch reads GitLab references through the GitLab profile', () => {
  it('group/sub/project#N, linked to the project, is read with get_work_item on that project', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'project', id: P }] }]);
    const r = await resolveLinkedIssues(`fix ${KEY}#1: the sample is wrong`, undefined, undefined, ghNever, [], reader(file, calls));
    expect(r.issues).toEqual([expect.objectContaining({ ref: `${KEY}#1`, resolved: true, title: 'Sample issue for delivery tests', system: 'gitlab' })]);
    expect(calls).toEqual([expect.objectContaining({ tool: 'get_work_item', args: expect.objectContaining({ project_id: KEY, work_item_iid: 1 }) })]);
    expect(r.addresses).toEqual([expect.objectContaining({ system: 'gitlab', ref: `${KEY}#1` })]);
  });

  it('the work item URL names the same tracker', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'project', id: P }] }]);
    const r = await resolveLinkedIssues(`see https://${HOST}/${KEY}/-/issues/1 for the report`, undefined, undefined, ghNever, [], reader(file, calls));
    expect(r.issues).toEqual([expect.objectContaining({ resolved: true, title: 'Sample issue for delivery tests', system: 'gitlab' })]);
    expect(calls.map((c) => c.tool)).toEqual(['get_work_item']);
  });

  it('an upper-case scheme URL is a reference, and the preview can leave it out as written (xreview round 2)', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'project', id: P }] }]);
    const url = `HTTPS://${HOST}/${KEY}/-/issues/1`;
    const read = await resolveLinkedIssues(`see ${url}`, undefined, undefined, ghNever, [], reader(file, calls));
    expect(read.issues).toEqual([expect.objectContaining({ ref: url, resolved: true, system: 'gitlab' })]);
    calls.length = 0;
    const left = await resolveLinkedIssues(`see ${url}`, undefined, undefined, ghNever, [url], reader(file, calls));
    expect(left.issues).toEqual([expect.objectContaining({ ref: url, excluded: true })]);
    expect(calls).toEqual([]);
  });

  it('a URL on another host never reads the gitlab.com tracker of the same path', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'project', id: P }] }]);
    const gh = ghCounting();
    const r = await resolveLinkedIssues(`see https://gitlab.example.org/${KEY}/-/issues/1`, undefined, undefined, gh.exec, [], reader(file, calls));
    expect(r.issues.every((i) => i.resolved !== true)).toBe(true);
    expect(calls).toEqual([]);
    expect(gh.calls).toEqual([]);
  });

  // xreview round 1 of crew#2060 (codex).
  it.each([`https://${HOST}/${KEY}/-/issues/1#note_42`, `https://${HOST}/${KEY}/-/issues/1?tab=x`, `https://${HOST}/${KEY}/-/work_items/1/`, `(https://${HOST}/${KEY}/-/issues/1).`])('a comment link, query, trailing slash or prose punctuation still names the issue: %s', async (text) => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'project', id: P }] }]);
    const r = await resolveLinkedIssues(`see ${text}`, undefined, undefined, ghNever, [], reader(file, calls));
    expect(r.issues).toEqual([expect.objectContaining({ resolved: true, system: 'gitlab' })]);
  });

  it('a URL that goes on to another page names nothing, and a path inside another URL is no bare reference', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'project', id: P }] }]);
    const gh = ghCounting();
    const r = await resolveLinkedIssues(`see https://${HOST}/${KEY}/-/issues/1/designs and https://other.example/?ref=${KEY}#1`, undefined, undefined, gh.exec, [], reader(file, calls));
    expect(r.issues).toEqual([]);
    expect(calls).toEqual([]);
    expect(gh.calls).toEqual([]);
  });

  it('a github.com URL names GitHub: a GitLab project of the same path is never read for it', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: 'grp/app', links: [{ kind: 'project', id: P }] }]);
    // In any case (xreview round 2): `issueRefs` keeps the URL's spelling, and a GitHub URL is matched case-blind.
    for (const url of ['https://github.com/grp/app/issues/4', 'https://github.com/Grp/App/issues/4']) {
      const gh = ghCounting();
      const r = await resolveLinkedIssues(`see ${url}`, undefined, undefined, gh.exec, [], reader(file, calls));
      expect(calls).toEqual([]);
      expect(r.issues.every((i) => i.system !== 'gitlab')).toBe(true);
      // main's registry has a GitHub source, so the GitHub issue is the PM reader's (not linked here), never gh's.
      expect(r.issues).toEqual([expect.objectContaining({ resolved: false, code: 'not_linked' })]);
      expect(gh.calls).toEqual([]);
    }
  });

  it("a two-segment path inside another site's URL names no GitLab project (xreview round 2)", async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: 'grp/app', links: [{ kind: 'project', id: P }] }]);
    const gh = ghCounting();
    const r = await resolveLinkedIssues('see https://other.example/?ref=grp/app#4', undefined, undefined, gh.exec, [], reader(file, calls));
    expect(calls).toEqual([]);
    expect(r.issues.every((i) => i.system !== 'gitlab')).toBe(true);
    // main's registry has a GitHub source, so the reference is the PM reader's, never gh's.
    expect(gh.calls).toEqual([]);
  });

  it('a bare group/project#N next to a github.com URL of the same path: the bare one is still a reference (xreview round 2)', async () => {
    const intent = 'Read grp/app#4 and https://github.com/grp/app/issues/4';
    // GitLab alone has the path: the bare reference is read there (the URL's GitHub issue is the same ref once
    // `issueRefs` dedupes it; see Known limits).
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const gl = registry([{ tenant: HOST, key: 'grp/app', links: [{ kind: 'project', id: P }] }]);
    const one = await resolveLinkedIssues(intent, undefined, undefined, ghNever, [], reader(gl, calls));
    // Read through GitLab (the captured item is another project's, so the gate shows nothing: the route is the point).
    expect(one.issues).toEqual([expect.objectContaining({ ref: 'grp/app#4', resolved: false, code: 'unavailable' })]);
    expect(calls.map((c) => c.tool)).toEqual(['get_work_item']);
    // Both systems have it: ambiguous, as the bare reference alone is; the URL never makes it GitHub's.
    const both = registry([{ tenant: HOST, key: 'grp/app', links: [{ kind: 'project', id: P }] }], [{ tenant: 'github.com', key: 'grp/app', links: [{ kind: 'project', id: P }] }]);
    const gh = ghCounting();
    const two = await resolveLinkedIssues(intent, undefined, undefined, gh.exec, [], reader(both, []));
    expect(two.issues).toEqual([expect.objectContaining({ ref: 'grp/app#4', resolved: false, code: 'ambiguous' })]);
    expect(gh.calls).toEqual([]);
  });

  it('group/project#N with a GitHub and a GitLab tracker of that path is ambiguous at launch, and reads neither', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: 'grp/app', links: [{ kind: 'project', id: P }] }], [{ tenant: 'github.com', key: 'grp/app', links: [{ kind: 'project', id: P }] }]);
    const gh = ghCounting();
    const r = await resolveLinkedIssues('see grp/app#4', undefined, undefined, gh.exec, [], reader(file, calls));
    expect(r.issues).toEqual([expect.objectContaining({ ref: 'grp/app#4', resolved: false, code: 'ambiguous' })]);
    // The words name the way out for either system: its URL (R-B).
    expect(r.issues[0]!.error).toContain('a github.com issue URL, or a GitLab work item URL');
    expect(calls).toEqual([]);
    expect(gh.calls).toEqual([]);
  });

  it('#N on an Azure DevOps repository a GitLab tracker links is read through it, not refused as a work item', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'repo', id: REPO }] }]);
    const r = await resolveLinkedIssues('see #1', '/repo', REPO, ghNever, [], reader(file, calls, REPO), { origin: async () => 'https://dev.azure.com/org/proj/_git/repo' });
    expect(r.issues).toEqual([expect.objectContaining({ ref: '#1', resolved: true, system: 'gitlab' })]);
  });

  it('#N on a repository a GitLab tracker links is read through it, never gh', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'repo', id: REPO }] }]);
    const r = await resolveLinkedIssues('fixes #1', undefined, REPO, ghNever, [], reader(file, calls, REPO));
    expect(r.issues).toEqual([expect.objectContaining({ ref: '#1', resolved: true, system: 'gitlab' })]);
  });

  it('a 3-segment path in prose names nothing while no GitLab tracker has it', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'project', id: P }] }]);
    const r = await resolveLinkedIssues('see docs/api/v2#3 for the shape', undefined, undefined, ghNever, [], reader(file, calls));
    expect(r.issues).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('crew#2011 G1b: a two-segment reference shared with a GitHub tracker is ambiguous, never a guess', () => {
  it('group/project#N names the GitLab tracker alone when no GitHub tracker has the key', () => {
    const entries = pmEntriesOf(registry([{ tenant: HOST, key: 'grp/app', links: [{ kind: 'project', id: P }] }]));
    const set = trackerSetOf(entries, P, []);
    expect(candidatesFor(githubRef('grp/app#4')!, set, null).map((t) => t.system)).toEqual(['gitlab']);
  });

  it('both systems with the key: two candidates (ambiguous)', () => {
    const both = registry([{ tenant: HOST, key: 'grp/app', links: [{ kind: 'project', id: P }] }], [{ tenant: 'github.com', key: 'grp/app', links: [{ kind: 'project', id: P }] }]);
    const set = trackerSetOf(pmEntriesOf(both), P, []);
    expect(candidatesFor(githubRef('grp/app#4')!, set, null).map((t) => t.system).sort()).toEqual(['github', 'gitlab']);
  });

  it('#N on a repository both a GitHub and a GitLab tracker link: ambiguous', () => {
    const both = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'repo', id: REPO }] }], [{ tenant: 'github.com', key: 'grp/app', links: [{ kind: 'repo', id: REPO }] }]);
    const set = trackerSetOf(pmEntriesOf(both), P, [REPO]);
    expect(candidatesFor(githubRef('#4')!, set, REPO).map((t) => t.system).sort()).toEqual(['github', 'gitlab']);
  });
});

describe('crew#2011 G1b: a GitLab issue gets a governed comment card', () => {
  const base = mkdtempSync(join(tmpdir(), 'pm-g1b-'));
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it('group/sub/project#N: the card reads the item and the account, and names the issue', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'project', id: P }] }]);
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
    const card = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: { issue: `${KEY}#1`, comment: 'shipped' } });
    expect(card.statusCode).toBe(200);
    expect(card.json()).toMatchObject({ done: false, card: { title: 'Sample issue for delivery tests', identity: 'gl-user-a' } });
    expect(calls.map((c) => c.tool)).toEqual(['get_work_item', 'get_user']);
    const url = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: { issue: `https://${HOST}/${KEY}/-/issues/1#note_42`, comment: 'shipped' } });
    expect(url.statusCode).toBe(200);
    await app.close();
  });

  it('a project on two GitLab hosts: the action reference is the host-qualified URL, and a card takes it', async () => {
    const file = registry([{ tenant: HOST, key: KEY, links: [{ kind: 'project', id: P }] }], [], [{ tenant: 'gitlab.example.org', key: KEY, links: [{ kind: 'project', id: P }] }]);
    const set = trackerSetOf(pmEntriesOf(file), P, []);
    const t = set.find((x) => x.tenant === HOST)!;
    const taken = takenRef(t, set, `${KEY}#1`);
    expect(taken).toBe(`https://${HOST}/${KEY}/-/issues/1`);
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const app = Fastify({ logger: false });
    registerTrackerActionRoutes(app, {
      store: { read: async () => file },
      pm: stubPm(calls) as never,
      runScope: async () => ({ projectId: P, repoId: null }),
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
      recordDir: join(base, 'actions2'),
    });
    await app.ready();
    const bare = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: { issue: `${KEY}#1`, comment: 'shipped' } });
    expect(bare.statusCode).toBe(409);
    // The 409 names each candidate's host and source (xreview round 2).
    const why = String((bare.json() as { error: string }).error);
    expect(why).toContain(`GitLab on ${HOST} (source gitlab)`);
    expect(why).toContain('GitLab on gitlab.example.org (source gitlab-self)');
    const card = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: { issue: taken, comment: 'shipped' } });
    expect(card.statusCode).toBe(200);
    await app.close();
  });

  it('a GitHub issue whose path a GitLab tracker shares: its action reference is its github.com URL, and a card takes it (R-B)', async () => {
    // main gave a GitHub card on `owner/app#7` with no GitLab tracker in the reading; G1b makes the bare form ambiguous,
    // so the GitHub tracker is taken by its own URL, as the GitLab one is (recorded GitHub MCP shapes, owner/app#7).
    const file = registry([{ tenant: HOST, key: 'owner/app', links: [{ kind: 'project', id: P }] }], [{ tenant: 'github.com', key: 'owner/app', links: [{ kind: 'project', id: P }] }]);
    const gh = (file as unknown as { servers: Array<Record<string, unknown>> }).servers.find((x) => x['name'] === 'github')!;
    gh['tools'] = (gh['tools'] as Array<Record<string, unknown>>).map((t) => {
      const b = bindingFor('github', String(t['name']));
      return b === null ? t : { ...t, binding: { policy: bindingPolicy(b), schemaHash: t['schemaHash'] } };
    });
    const set = trackerSetOf(pmEntriesOf(file), P, []);
    const ghT = set.find((x) => x.system === 'github')!;
    const glT = set.find((x) => x.system === 'gitlab')!;
    expect(takenRef(ghT, set, 'owner/app#7')).toBe('https://github.com/owner/app/issues/7');
    expect(takenRef(glT, set, 'owner/app#7')).toBe(`https://${HOST}/owner/app/-/issues/7`);
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const app = Fastify({ logger: false });
    registerTrackerActionRoutes(app, {
      store: { read: async () => file },
      pm: stubPm(calls, { ...ANSWERS, issue_read: githubMcp.issue, get_me: githubMcp.me }) as never,
      runScope: async () => ({ projectId: P, repoId: null }),
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
      recordDir: join(base, 'actions4'),
    });
    await app.ready();
    const bare = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: { issue: 'owner/app#7', comment: 'shipped' } });
    expect(bare.statusCode).toBe(409);
    const card = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: { issue: 'https://github.com/owner/app/issues/7', comment: 'shipped' } });
    expect(card.statusCode).toBe(200);
    expect(calls.map((c) => c.tool)).toContain('issue_read');
    await app.close();
  });

  it('a host-qualified action reference longer than 300 characters is a card the action endpoint takes (xreview round 2)', async () => {
    // The longest key a link takes (201 characters, `CreateTrackerLinkSchema`) on a long self-managed host.
    const longKey = `acme-group/${'a'.repeat(182)}/tracker`;
    const longHost = `gitlab-${'h'.repeat(56)}.${'k'.repeat(20)}.example.org`;
    expect(longKey.length).toBe(201);
    const file = registry([{ tenant: HOST, key: longKey, links: [{ kind: 'project', id: P }] }], [], [{ tenant: longHost, key: longKey, links: [{ kind: 'project', id: P }] }], longHost);
    const set = trackerSetOf(pmEntriesOf(file), P, []);
    const taken = takenRef(set.find((x) => x.tenant === longHost)!, set, `${longKey}#1`);
    expect(taken.length).toBeGreaterThan(300);
    // The captured item, moved to the long project: only its host and path change.
    const moved = JSON.parse(JSON.stringify(ITEM).replaceAll(`https://${HOST}/${KEY}`, `https://${longHost}/${longKey}`).replaceAll(KEY, longKey)) as Record<string, unknown>;
    const app = Fastify({ logger: false });
    registerTrackerActionRoutes(app, {
      store: { read: async () => file },
      pm: stubPm([], { ...ANSWERS, get_work_item: moved }) as never,
      runScope: async () => ({ projectId: P, repoId: null }),
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
      recordDir: join(base, 'actions3'),
    });
    await app.ready();
    const card = await app.inject({ method: 'POST', url: '/api/v1/runs/run-x/tracker-actions', payload: { issue: taken, comment: 'shipped' } });
    expect(card.statusCode).toBe(200);
    await app.close();
  });
});
