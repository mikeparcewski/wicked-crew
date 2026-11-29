// crew#2011 P2 (DES-2011 §10, "golden of every refusal code+reason and outgoing args"): every call the tracker routes,
// the governed actions and the launch's issue read send to a PM vendor (tool and argument object), and every answer
// and refusal they give, for Jira and GitHub. Recorded on P1 (2fcc8943) before the vendor branches moved onto the
// profile's verbs; a profile-driven caller must send and answer exactly this.
//
// The vendor is a stub PmGate that records each call and answers from tests/fixtures/pm/recorded-shapes.ts (the real
// Atlassian v2 and GitHub MCP shapes), or, for the operations that file does not record, the shapes the fake servers
// (tests/fixtures/pm/fake-jira.mjs, fake-github.mjs) answer. The registry is the one crew's own save route wrote on main
// (registry-main-2547289d.json), with trackers linked.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';

import type { McpRegistryFile } from '../src/mcp/registry-store.js';
import { trackerIdOf, trackerLinkIdOf, type StoredTracker } from '../src/knowledge/registry/entry.js';
import { registerTrackerActionRoutes } from '../src/knowledge/trackers/actions.js';
import { githubRef, jiraRefs, readPmIssues } from '../src/knowledge/trackers/issues.js';
import { listSourceTrackers, lookupTracker, readStructure, registerTrackerRoutes } from '../src/knowledge/trackers/routes.js';
import { type PmEntry, pmEntriesOf, trackerSetOf } from '../src/knowledge/trackers/set.js';
import { atlassianV2, githubMcp, SITE_HOST, SITE_ID } from './fixtures/pm/recorded-shapes.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const P = 'proj_p';
const stamp = '2026-11-28T00:00:00.000Z';
const text = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });

function tracker(sourceId: string, tenant: string, key: string, siteHost: string | null, targets: Array<{ kind: 'project' | 'repo'; id: string }>): StoredTracker {
  const id = trackerIdOf(sourceId, tenant, key);
  return { id, tenant, tenantLabel: tenant === 'github.com' ? null : 'Example site', siteHost, key, label: `${key} tracker`, links: targets.map((t) => ({ id: trackerLinkIdOf(id, t), target: t, linkedAt: stamp, linkedBy: 'local' })) };
}

function registry(): McpRegistryFile {
  const file = JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'registry-main-2547289d.json'), 'utf8')) as { servers: Array<Record<string, unknown>> };
  for (const s of file.servers) {
    s['agents'] = { see: true, query: true, projects: [P], everyProject: false };
    const id = String(s['id']);
    s['trackers'] =
      s['name'] === 'jira'
        ? [tracker(id, SITE_ID, 'SQR', SITE_HOST, [{ kind: 'project', id: P }]), tracker(id, SITE_ID, 'PROJA', SITE_HOST, [{ kind: 'project', id: P }])]
        : [tracker(id, 'github.com', 'owner/app', null, [{ kind: 'project', id: P }, { kind: 'repo', id: 'r' }])];
  }
  return file as unknown as McpRegistryFile;
}

/** The answers a vendor gives, by tool or operation name; a name with none answers `tool_missing`. */
const ANSWERS: Record<string, Record<string, unknown>> = {
  getJiraIssue: atlassianV2.issue,
  atlassianUserInfo: atlassianV2.userInfo,
  getAccessibleAtlassianResources: atlassianV2.resources,
  listJiraIssueTransitions: text({ transitions: [{ id: '21', name: 'Start review', to: { name: 'In Review', statusCategory: { key: 'indeterminate' } } }, { id: '31', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } }] }),
  addOrEditJiraIssueComment: text({ id: 'cm-1', body: 'ok' }),
  transitionJiraIssue: text({ ok: true }),
  listJiraProjects: text({ values: [{ key: 'SQR', name: 'SQR project', id: 's-SQR' }, { key: 'PROJA', name: 'PROJA project', id: 's-PROJA' }, { key: 'bad-key', name: 'x' }], total: 3, isLast: true, startAt: 0 }),
  listJiraProjectIssueTypesMetadata: text({ issueTypes: [{ id: '10001', name: 'Task' }, { id: '10002', name: 'Bug' }], total: 2 }),
  listJiraStatuses: text({ values: [{ name: 'To Do', statusCategory: 'TODO' }, { name: 'In Review', statusCategory: 'IN_PROGRESS' }, { name: 'Done', statusCategory: 'DONE' }] }),
  getJiraIssueTypeMetaWithFields: text({ fields: [{ fieldId: 'summary', name: 'Summary', schema: { type: 'string' } }] }),
  searchJiraIssuesUsingJql: atlassianV2.search,
  search_issues: githubMcp.searchIssues,
  issue_read: githubMcp.issue,
  get_me: githubMcp.me,
  search_repositories: githubMcp.repos,
  add_issue_comment: text({ id: 12, html_url: 'https://github.com/owner/app/issues/7#issuecomment-12' }),
  issue_write: text({ number: 7, state: 'closed' }),
  list_issue_types: text({ issue_types: [{ name: 'Bug' }, { name: 'Feature' }] }),
};

type Call = Record<string, unknown>;

function stubPm(calls: Call[], answers: Record<string, Record<string, unknown>> = ANSWERS) {
  const answer = (tool: string) => (answers[tool] === undefined ? { ok: false as const, code: 'tool_missing', reason: `no ${tool}` } : { ok: true as const, result: answers[tool]!, credential: 'cred-sha' });
  return {
    vendorRead: async (e: PmEntry, tool: string, args: Record<string, unknown>, cls: string, before?: () => Promise<PmEntry | null>, expectCredential?: string) => {
      const again = before === undefined ? e : await before();
      calls.push({ via: 'vendorRead', source: e.name, tool, args, cls, admitted: again !== null, expectCredential: expectCredential ?? null });
      if (again === null) return { ok: false as const, code: 'changed', reason: 'changed before the call was sent' };
      return answer(tool);
    },
    personOp: async (e: PmEntry, name: string, cloudId: string, inputs: Record<string, unknown>) => {
      calls.push({ via: 'personOp', source: e.name, name, cloudId, inputs });
      return answer(name);
    },
    personCall: async (e: PmEntry, tool: string, args: Record<string, unknown>) => {
      calls.push({ via: 'personCall', source: e.name, tool, args });
      return answer(tool);
    },
    // Atlassian's own server, the credential reaching the one site: the recorded address-free answers prove it.
    projectOpts: async () => ({ vendorBindsTenant: true, soleSite: SITE_ID }),
  };
}

const lines: string[] = [];
const line = (key: string, v: unknown): void => {
  lines.push(`${key}\t${JSON.stringify(v)}`);
};

const base = mkdtempSync(join(tmpdir(), 'pm-verbs-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

async function actions(): Promise<void> {
  const file = registry();
  for (const [label, answers] of [['answers', ANSWERS], ['no-account', { ...ANSWERS, atlassianUserInfo: undefined, get_me: undefined }], ['write-refused', { ...ANSWERS, addOrEditJiraIssueComment: text({ error: true, message: 'addOrEditJiraIssueComment failed: 403', statusCode: 403 }), add_issue_comment: { isError: true, content: [{ type: 'text', text: 'failed: 403 Forbidden' }] } }]] as const) {
    const calls: Call[] = [];
    const app = Fastify({ logger: false });
    registerTrackerActionRoutes(app, {
      store: { read: async () => file },
      pm: stubPm(calls, answers as Record<string, Record<string, unknown>>) as never,
      addresses: { of: async () => [{ trackerId: trackerIdOf(String((file.servers[0] as { id: string }).id), SITE_ID, 'SQR'), source: 'jira', system: 'jira', ref: 'SQR-1' }] },
      runScope: async (id) => (id === 'run-pm' ? { projectId: P, repoId: 'r' } : null),
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
      recordDir: join(base, `actions-${label}`),
      now: () => Date.parse(stamp),
    });
    await app.ready();
    const asks: Array<Record<string, unknown>> = [
      { issue: 'SQR-1', comment: 'hello', transition: 'Done' },
      { issue: 'SQR-1', transition: 'Nope' },
      { issue: 'owner/app#7', comment: 'hi', transition: 'closed' },
      { issue: '#7', transition: 'open' },
      { issue: 'owner/app#7', transition: 'reopened' },
      { issue: 'NOPE-1', comment: 'x' },
      { issue: 'other/x#1', comment: 'x' },
    ];
    for (const [i, ask] of asks.entries()) {
      calls.length = 0;
      const card = await app.inject({ method: 'POST', url: '/api/v1/runs/run-pm/tracker-actions', payload: ask });
      line(`actions ${label} ask ${i} card`, { status: card.statusCode, body: card.json(), calls });
      const hash = (card.json() as { actionHash?: string }).actionHash;
      if (hash === undefined) continue;
      calls.length = 0;
      const done = await app.inject({ method: 'POST', url: '/api/v1/runs/run-pm/tracker-actions', payload: { ...ask, confirm: hash } });
      line(`actions ${label} ask ${i} confirm`, { status: done.statusCode, body: done.json(), calls });
    }
    const listed = await app.inject({ method: 'GET', url: '/api/v1/runs/run-pm/tracker-actions' });
    line(`actions ${label} list`, { status: listed.statusCode, body: listed.json() });
    await app.close();
  }
}

async function trackerRoutes(): Promise<void> {
  const entries = pmEntriesOf(registry());
  const jira = entries.find((e) => e.system === 'jira')!;
  const github = entries.find((e) => e.system === 'github')!;
  const run = async (key: string, f: (pm: ReturnType<typeof stubPm>) => Promise<unknown>, answers?: Record<string, Record<string, unknown>>): Promise<void> => {
    const calls: Call[] = [];
    const out = await f(stubPm(calls, answers));
    line(key, { out, calls });
  };
  const broken = { ...ANSWERS, getAccessibleAtlassianResources: atlassianV2.authError, search_repositories: githubMcp.error, get_me: text({ nope: 1 }), listJiraProjects: text({ wrong: [] }) };
  for (const [label, answers] of [['answers', ANSWERS], ['broken', broken]] as const) {
    await run(`list ${label} jira all`, (pm) => listSourceTrackers(pm, jira, '', {}, null), answers);
    await run(`list ${label} jira q`, (pm) => listSourceTrackers(pm, jira, 'sq', {}, SITE_ID), answers);
    await run(`list ${label} jira other site`, (pm) => listSourceTrackers(pm, jira, '', {}, 'c2'), answers);
    await run(`list ${label} jira cursor`, (pm) => listSourceTrackers(pm, jira, '', { t: 0, s: 50 }, null), answers);
    await run(`list ${label} github me`, (pm) => listSourceTrackers(pm, github, '', {}, null), answers);
    await run(`list ${label} github q`, (pm) => listSourceTrackers(pm, github, 'app$x', { p: 2 }, null), answers);
    await run(`lookup ${label} jira`, (pm) => lookupTracker(pm, jira, SITE_ID, 'SQR'), answers);
    await run(`lookup ${label} jira absent`, (pm) => lookupTracker(pm, jira, SITE_ID, 'NOPE'), answers);
    await run(`lookup ${label} jira other site`, (pm) => lookupTracker(pm, jira, 'c2', 'SQR'), answers);
    await run(`lookup ${label} jira bad key`, (pm) => lookupTracker(pm, jira, SITE_ID, 'owner/app'), answers);
    await run(`lookup ${label} github`, (pm) => lookupTracker(pm, github, 'github.com', 'owner/app'), answers);
    await run(`lookup ${label} github case`, (pm) => lookupTracker(pm, github, 'github.com', 'OWNER/App'), answers);
    await run(`lookup ${label} github absent`, (pm) => lookupTracker(pm, github, 'github.com', 'owner/none'), answers);
    await run(`lookup ${label} github tenant`, (pm) => lookupTracker(pm, github, 'ghe.example', 'owner/app'), answers);
    await run(`lookup ${label} github bad key`, (pm) => lookupTracker(pm, github, 'github.com', 'SQR'), answers);
    await run(`structure ${label} jira`, (pm) => readStructure(pm, jira, SITE_ID, 'SQR'), answers);
    await run(`structure ${label} github`, (pm) => readStructure(pm, github, 'github.com', 'owner/app'), answers);
  }
  // The cursors the picker WRITES (a next page of one site, the next site, GitHub's next page), and a projects answer
  // crew cannot read after the sites were read (review r1 of crew#2029).
  const twoSites = text({ data: { resources: [{ cloudId: SITE_ID, url: `https://${SITE_HOST}`, products: [{ id: 'jira', access: 'read-write' }] }, { cloudId: 'c2', url: 'https://second.atlassian.net', products: [{ id: 'jira', access: 'read-write' }] }] } });
  const more = { ...ANSWERS, listJiraProjects: text({ values: [{ key: 'SQR', name: 'SQR project' }], total: 120, isLast: false, startAt: 0 }), search_repositories: text({ total_count: 120, incomplete_results: false, items: [{ full_name: 'owner/app' }] }) };
  await run('list more jira next page', (pm) => listSourceTrackers(pm, jira, '', {}, null), more);
  await run('list more jira next site', (pm) => listSourceTrackers(pm, jira, '', {}, null), { ...ANSWERS, getAccessibleAtlassianResources: twoSites });
  await run('list more jira last site', (pm) => listSourceTrackers(pm, jira, '', { t: 1, s: 0 }, null), { ...ANSWERS, getAccessibleAtlassianResources: twoSites });
  await run('list more github next page', (pm) => listSourceTrackers(pm, github, '', {}, null), more);
  await run('list more github page 3', (pm) => listSourceTrackers(pm, github, 'app', { p: 3 }, null), more);
  await run('lookup more jira paged', (pm) => lookupTracker(pm, jira, SITE_ID, 'PROJA'), more);
  await run('list projects-unreadable jira', (pm) => listSourceTrackers(pm, jira, '', {}, null), { ...ANSWERS, listJiraProjects: text({ wrong: [] }) });
  await run('lookup projects-unreadable jira', (pm) => lookupTracker(pm, jira, SITE_ID, 'SQR'), { ...ANSWERS, listJiraProjects: text({ wrong: [] }) });
}

async function issueSearch(): Promise<void> {
  const file = registry();
  for (const [label, answers] of [['answers', ANSWERS], ['vendor-error', { ...ANSWERS, searchJiraIssuesUsingJql: atlassianV2.scopeError, search_issues: githubMcp.error }]] as const) {
    const calls: Call[] = [];
    const app = Fastify({ logger: false });
    const pm = { ...stubPm(calls, answers as Record<string, Record<string, unknown>>), trackerSet: async (scope: { projectId: string | null; repoId: string | null }, es: PmEntry[]) => trackerSetOf(es, scope.projectId, scope.repoId === null ? [] : [scope.repoId]) };
    registerTrackerRoutes(app, {
      store: { read: async () => file, mutate: async () => undefined } as never,
      pm: pm as never,
      projects: { get: async () => null, repos: async () => [], ofRepo: async () => [], allRepos: async () => [] },
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
    });
    await app.ready();
    for (const url of [`/api/v1/tracker-links/issues?project=${P}`, `/api/v1/tracker-links/issues?project=${P}&q=login%20"bug"`, '/api/v1/tracker-links/issues?repo=r&q=x']) {
      calls.length = 0;
      const r = await app.inject({ method: 'GET', url });
      line(`search ${label} ${url}`, { status: r.statusCode, body: r.json(), calls });
    }
    await app.close();
  }
}

async function issueReads(): Promise<void> {
  const entries = pmEntriesOf(registry());
  const keys = new Set(['SQR', 'PROJA']);
  const refs = [...jiraRefs('see SQR-1, PROJA-2 and OTHER-3', keys), githubRef('owner/app#7')!, githubRef('#7')!, githubRef('other/x#1')!];
  for (const [label, scope, answers] of [
    ['repo', { projectId: P, repoId: 'r' }, ANSWERS],
    ['no-repo', { projectId: null, repoId: null }, ANSWERS],
    ['vendor-error', { projectId: P, repoId: 'r' }, { ...ANSWERS, getJiraIssue: atlassianV2.flaggedError, issue_read: githubMcp.error }],
  ] as const) {
    const calls: Call[] = [];
    const out = await readPmIssues(stubPm(calls, answers as Record<string, Record<string, unknown>>), entries, scope, undefined, refs);
    line(`issues ${label}`, { out, calls });
  }
}

describe('crew#2011 P2: the tracker routes, actions and issue reads send and answer exactly what P1 did', () => {
  it('every outgoing call, answer and refusal equals the golden recorded on P1', async () => {
    lines.length = 0;
    await actions();
    await trackerRoutes();
    await issueSearch();
    await issueReads();
    await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot('./fixtures/pm/verbs-golden-2fcc8943.txt');
  });

  it('the golden is not vacuous: each system carded, acted, listed, looked up and read an issue', () => {
    const has = (prefix: string, needle: string): boolean => lines.some((l) => l.startsWith(prefix) && l.includes(needle));
    expect(has('actions answers ask 0 confirm', '"part":"transition","ok":true')).toBe(true);
    expect(has('actions answers ask 2 confirm', '"part":"transition","ok":true')).toBe(true);
    expect(has('list answers jira all', '"key":"SQR"')).toBe(true);
    expect(has('list answers github me', '"key":"owner/app"')).toBe(true);
    expect(has('lookup answers jira\t', '"ok":true')).toBe(true);
    expect(has('lookup answers github\t', '"ok":true')).toBe(true);
    // Each cursor the picker writes is in the golden, non-null.
    for (const k of ['list more jira next page', 'list more jira next site', 'list more github next page']) expect([k, has(`${k}\t`, '"next":"')]).toEqual([k, true]);
    expect(has('list projects-unreadable jira', '"code":"unknown_shape"')).toBe(true);
    expect(has('issues repo', '"resolved":true,"title":"Security questionnaire (synthetic)"')).toBe(true);
    expect(has('issues repo', '"resolved":true,"title":"Bug"')).toBe(true);
    expect(has('search answers', '"key":"SQR-1"')).toBe(true);
    expect(has('search answers', '"key":"owner/app#7"')).toBe(true);
  });
});
