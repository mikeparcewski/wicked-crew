// crew#1901 (DES-1901, approved by coord 2026-11-28): product publish to a Jira project linked to the project, the way
// crew#372 publishes to GitHub (tests/product-publish.test.ts): a card, a confirm of that exact card, a flushed per-item
// journal where an outcome crew cannot prove is `unsure` and never resent, and a read-back of every created issue.
//
// Against the fake Atlassian server (tests/fixtures/pm/fake-jira.mjs: stdio, a real `createJiraIssue` that stores and
// reads back as ADF, switches for the uncertain outcomes; no network, no real token). The run is the real compose shape
// (tests/fixtures/product/compose-run-view.json), as in the GitHub tests.
//
// The mapping under test (a stated choice, DES-1901): one plan item = one Jira issue. An epic is the project's Epic
// type; a feature a standard type under it (Story, else Task); a story the project's subtask type under its feature.
// Parent links use Jira's `parent` field.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { composeFactsOf } from '../src/api/compose-facts.js';
import { jiraCreatedKey, jiraFooter, type ProductPublishDeps, publishWords, READ_BACK_FRESH_MS, registerProductPublishRoutes } from '../src/api/product-publish.js';
import { RunTimingIndex } from '../src/api/run-timing-index.js';
import type { Actor, SessionView } from '../src/core/types.js';
import { DataGate } from '../src/knowledge/gate/gate.js';
import { SourceReadLog } from '../src/knowledge/gate/record.js';
import { trackerIdOf, trackerLinkIdOf, type StoredTracker } from '../src/knowledge/registry/entry.js';
import { bindingFor, bindingPolicy } from '../src/knowledge/trackers/bindings.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import { SourceCatalogStore } from '../src/sources/store.js';
import { atlassianV2, SITE_HOST, SITE_ID } from './fixtures/pm/recorded-shapes.js';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_JIRA = join(HERE, 'fixtures', 'pm', 'fake-jira.mjs');
const FIX = JSON.parse(readFileSync(join(HERE, 'fixtures', 'product', 'compose-run-view.json'), 'utf8')) as { projectId: string; draft: string; review: string; view: SessionView };
const PID = FIX.projectId;
const RUN = FIX.view.session.id;
const JIRA_ID = '11111111-0000-4000-8000-00000000j190';
const REFS = [{ repoId: 'repo-a', key: 'REQ-1' }, { repoId: 'repo-a', key: 'REQ-2' }];
/** The fake's canary: in its error words, and in an issue edited in Jira. */
const CANARY = 'canary-jira-77';
const stamp = new Date().toISOString();

const PLAN = {
  epics: [
    {
      title: 'Accounts & access',
      features: [
        {
          title: 'Sign in and out',
          requirementRefs: REFS,
          stories: [
            { title: 'Email sign in (< 3 tries)', acceptance: ['A user with an email signs in', 'A wrong password is refused'] },
            { title: 'Sign out from any page', acceptance: ["The session ends and the user's data is hidden"] },
          ],
        },
      ],
    },
  ],
};
const KEYS = ['e1', 'e1.f1', 'e1.f1.s1', 'e1.f1.s2'];
const draftText = (plan: unknown): string => `Here is the plan.\n\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;

let base: string;
let mcpDir: string;
let jiraLog: string;
let store: McpRegistryStore;
let gate: DataGate;
let token: string;
let view: SessionView;
let output: string | null;
let index: RunTimingIndex;
let actor: Actor;
let app: FastifyInstance;
let deps: ProductPublishDeps;
let nowMs = Date.now();
let auditPath: string;
/** Everything crew logged: the daemon's request log and the gate's. */
const logs: string[] = [];

const str = { type: 'string' };
/** The tools as a person saved them from the server's tools/list: their real input schemas (the write's names come from them). */
const SCHEMAS: Record<string, Record<string, unknown>> = {
  getAccessibleAtlassianResources: { type: 'object', properties: {} },
  atlassianUserInfo: { type: 'object', properties: {} },
  getJiraIssue: { type: 'object', properties: { cloudId: str, issueIdOrKey: str, fields: { type: 'array', items: str } }, required: ['cloudId', 'issueIdOrKey'] },
  listJiraProjectIssueTypesMetadata: { type: 'object', properties: { cloudId: str, projectIdOrKey: str }, required: ['cloudId', 'projectIdOrKey'] },
  createJiraIssue: { type: 'object', properties: { cloudId: str, projectKey: str, issueTypeName: str, summary: str, description: str, parent: str, assignee_account_id: str, additional_fields: { type: 'object' } }, required: ['cloudId', 'projectKey', 'issueTypeName', 'summary'] },
};

function toolsOf(writeOn = true, createSchema: Record<string, unknown> = SCHEMAS['createJiraIssue']!) {
  return Object.keys(SCHEMAS).map((name) => {
    const b = bindingFor('jira', name);
    return {
      name, description: null, inputSchema: name === 'createJiraIssue' ? createSchema : SCHEMAS[name]!, outputSchema: null, annotations: { readOnlyHint: name !== 'createJiraIssue' }, classOverride: null,
      enabled: name === 'createJiraIssue' ? writeOn : true, schemaHash: `h-${name}`, observedSchemaHash: `h-${name}`, present: true,
      disclosure: name === 'getJiraIssue' ? { class: 'rows', schemaHash: `h-${name}` } : null,
      binding: b === null ? null : { policy: bindingPolicy(b), schemaHash: `h-${name}` },
    };
  });
}

const SITES: Record<string, { label: string; host: string }> = { c1: { label: 'acme', host: 'acme.atlassian.net' }, c2: { label: 'acme-two', host: 'acme-two.atlassian.net' } };
function tracker(tenant: string, key: string, targets: Array<{ kind: 'project' | 'repo'; id: string }>): StoredTracker {
  const id = trackerIdOf(JIRA_ID, tenant, key);
  return { id, tenant, tenantLabel: SITES[tenant]!.label, siteHost: SITES[tenant]!.host, key, label: `${key} project`, links: targets.map((t) => ({ id: trackerLinkIdOf(id, t), target: t, linkedAt: stamp, linkedBy: 'local' })) };
}

interface World { enabled?: boolean; writeOn?: boolean; links?: Array<{ kind: 'project' | 'repo'; id: string }>; c2?: boolean; createSchema?: Record<string, unknown>; hostless?: string; host?: string }
function world(w: World = {}): void {
  const first = tracker('c1', 'PROJA', w.links ?? [{ kind: 'project', id: PID }]);
  // A site linked without a host: only its label, which is the vendor's text.
  if (w.hostless !== undefined) Object.assign(first, { siteHost: null, tenantLabel: w.hostless });
  // (crew#1999) The same site linked again under another host.
  if (w.host !== undefined) Object.assign(first, { siteHost: w.host });
  const trackers = [first, ...(w.c2 === true ? [tracker('c2', 'PROJA', [{ kind: 'project', id: PID }])] : [])];
  const servers = [{
    id: JIRA_ID, name: 'jira', enabled: w.enabled ?? true, url: null, kind: 'mcp-stdio', command: process.execPath, args: [FAKE_JIRA, jiraLog],
    health: { state: 'ok', consecutiveFailures: 0, checkedAt: stamp, lastError: null }, registeredAt: stamp, updatedAt: stamp,
    auth: { ref: 'env:PM_FAKE', env: 'FAKE_PM_TOKEN' }, pm: { system: 'jira' }, agents: { see: true, query: true, projects: [PID], everyProject: false },
    tools: toolsOf(w.writeOn ?? true, w.createSchema), trackers,
  }];
  writeFileSync(join(mcpDir, 'registry.json'), JSON.stringify({ version: 1, servers }));
}

const calls = (): Array<{ tool: string; args: Record<string, unknown> }> =>
  existsSync(join(jiraLog, 'calls.ndjson')) ? readFileSync(join(jiraLog, 'calls.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; args: Record<string, unknown> }) : [];
const creates = () => calls().filter((c) => c.tool === 'createJiraIssue');
type Made = { site: string; key: string; summary: string; issuetype: string; parent: string | null; description: string };
const made = (): Made[] => (existsSync(join(jiraLog, 'created.json')) ? (JSON.parse(readFileSync(join(jiraLog, 'created.json'), 'utf8')) as { issues: Made[] }).issues : []);
const sw = (name: string, on: boolean, text = '') => (on ? writeFileSync(join(jiraLog, name), text) : rmSync(join(jiraLog, name), { force: true }));
const journalText = (): string => {
  const root = join(deps.journalDir!, 'product-publish');
  if (!existsSync(root)) return '';
  let out = '';
  for (const d of readdirSync(root)) for (const f of readdirSync(join(root, d)).filter((n) => n.endsWith('.ndjson'))) out += readFileSync(join(root, d, f), 'utf8');
  return out;
};
const journal = (): Array<Record<string, unknown>> => journalText().split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>);

const TARGET = 'PROJA@c1';
const post = (payload: Record<string, unknown>, repo = TARGET) => app.inject({ method: 'POST', url: `/api/v1/projects/${PID}/product/publish`, payload: { runId: RUN, repo, ...payload } });
const getPub = () => app.inject({ method: 'GET', url: `/api/v1/projects/${PID}/product/publish/${RUN}` });
type Card = { publishHash: string; card: Record<string, unknown> & { items: Array<Record<string, unknown>> } };
async function card(repo = TARGET): Promise<Card> {
  const r = await post({}, repo);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as Card;
}
async function publish(repo = TARGET): Promise<{ status: number; body: Record<string, unknown> }> {
  const c = await card(repo);
  const r = await post({ confirm: c.publishHash }, repo);
  return { status: r.statusCode, body: r.json() as Record<string, unknown> };
}
type ItemState = { key: string; state: string; ref?: string; number: number | null; url: string | null; readBack: string | null; why?: string };
const items = (body: unknown): ItemState[] => (body as { publication: { items: ItemState[] } }).publication.items;
const states = (body: unknown): string[] => items(body).map((i) => i.state);

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'publish-jira-'));
  mcpDir = join(base, 'mcp');
  jiraLog = join(base, 'jira');
  mkdirSync(mcpDir, { recursive: true });
  mkdirSync(jiraLog, { recursive: true });
  store = new McpRegistryStore(mcpDir);
  auditPath = join(base, 'audit.log');
  gate = new DataGate({
    store,
    catalogs: new SourceCatalogStore(join(mcpDir, 'catalogs')),
    secret: async (ref) => (ref === 'env:PM_FAKE' ? token : null),
    record: new SourceReadLog(mcpDir, async () => undefined),
    audit: new AuditLog(join(base, 'gate-audit.log'), () => undefined),
    resolver: () => async () => { throw new Error('no agent here'); },
    lister: () => async () => JSON.stringify({ tools: [] }),
    members: async () => [],
    log: (m) => logs.push(m),
    deadlineMs: 20_000,
  });
  deps = {
    store,
    pm: gate.pm,
    projectExists: async (id) => id === PID,
    composeOf: (runId) => index.composeOf(runId),
    runView: async (runId) => (runId === RUN ? view : undefined),
    workOutput: async (unitId) => (unitId === `${RUN}:draft` ? output : null),
    audit: new AuditLog(auditPath, () => undefined),
    actorOf: () => actor,
    journalDir: join(base, 'j0'),
    now: () => nowMs,
  };
  app = Fastify({ logger: { level: 'trace', stream: { write: (s: string) => void logs.push(s) } } });
  registerProductPublishRoutes(app, deps);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  token = `pub-fake-${randomUUID().slice(0, 8)}`; // ggignore: a made-up test credential
  actor = { id: 'local', kind: 'human', trust: 'admin' };
  view = structuredClone(FIX.view);
  output = draftText(PLAN);
  index = new RunTimingIndex();
  index.noteLaunchFacts(RUN, { projectId: PID, compose: composeFactsOf(PID, REFS, 'stories', FIX.draft, FIX.review) });
  world();
  nowMs += READ_BACK_FRESH_MS + 1;
  deps.journalDir = join(base, `j-${randomUUID().slice(0, 8)}`);
  delete deps.appendLine;
  delete deps.syncJournalDirs;
  deps.pm = gate.pm;
  logs.length = 0;
  for (const f of ['calls.ndjson', 'created.json', 'createerror', 'createwrong', 'createstring', 'createexit', 'dropparent', 'canary', 'noaddr', 'compact', 'types.json']) rmSync(join(jiraLog, f), { force: true });
});

describe('Jira: the card and the confirm', () => {
  it('a card names the Jira project, its site, the account and each item\'s issue type, and sends nothing', async () => {
    const c = await card();
    expect(c.card).toMatchObject({ runId: RUN, projectId: PID, repo: TARGET, source: 'jira', system: 'jira', site: 'acme.atlassian.net', identity: 'acct-1' });
    // The mapping (DES-1901): Epic, then a standard type under it, then the subtask type under that.
    expect(c.card.items.map((i) => [i['key'], i['kind'], i['parentKey'], i['issueType']])).toEqual([
      ['e1', 'epic', null, 'Epic'],
      ['e1.f1', 'feature', 'e1', 'Story'],
      ['e1.f1.s1', 'story', 'e1.f1', 'Sub-task'],
      ['e1.f1.s2', 'story', 'e1.f1', 'Sub-task'],
    ]);
    // Plain lines and a visible footer: no parent line (the parent is a field) and no HTML comment (no ADF form for it).
    // The footer's check word is sha256 over the exact run id and key (review round 1: words alone conflate r-1 and r.1).
    expect(c.card.items[2]!['body']).toBe(`Acceptance criteria:\n- A user with an email signs in\n- A wrong password is refused${jiraFooter(RUN, 'e1.f1.s1')}`);
    expect(c.card.items[1]!['body']).toBe(`Requirements:\n- repo-a REQ-1\n- repo-a REQ-2${jiraFooter(RUN, 'e1.f1')}`);
    expect(jiraFooter(RUN, 'e1.f1')).toMatch(new RegExp(`^\\n\\nPublished by wicked-crew from run ${RUN} \\(item e1\\.f1, check [0-9a-f]{20}\\)$`));
    expect(creates()).toEqual([]);
    expect(journal()).toEqual([]);
  });

  it('a confirm creates every item on the linked site, each under its parent, and reads every one back ok', async () => {
    const r = await publish();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ done: true, publication: { repo: TARGET, source: 'jira', system: 'jira', published: true } });
    expect(items(r.body).map((i) => [i.key, i.state, i.ref, i.number, i.url, i.readBack])).toEqual([
      ['e1', 'created', 'PROJA-100', null, 'https://acme.atlassian.net/browse/PROJA-100', 'ok'],
      ['e1.f1', 'created', 'PROJA-101', null, 'https://acme.atlassian.net/browse/PROJA-101', 'ok'],
      ['e1.f1.s1', 'created', 'PROJA-102', null, 'https://acme.atlassian.net/browse/PROJA-102', 'ok'],
      ['e1.f1.s2', 'created', 'PROJA-103', null, 'https://acme.atlassian.net/browse/PROJA-103', 'ok'],
    ]);
    // The arguments are the saved schema's names; crew set the site; the parent is Jira's own field.
    expect(creates().map((c) => [c.args['cloudId'], c.args['projectKey'], c.args['issueTypeName'], c.args['summary'], c.args['parent'] ?? null])).toEqual([
      ['c1', 'PROJA', 'Epic', 'Accounts & access', null],
      ['c1', 'PROJA', 'Story', 'Sign in and out', 'PROJA-100'],
      ['c1', 'PROJA', 'Sub-task', 'Email sign in (< 3 tries)', 'PROJA-101'],
      ['c1', 'PROJA', 'Sub-task', 'Sign out from any page', 'PROJA-101'],
    ]);
    expect(made().map((m) => [m.key, m.issuetype, m.parent])).toEqual([['PROJA-100', 'Epic', null], ['PROJA-101', 'Story', 'PROJA-100'], ['PROJA-102', 'Sub-task', 'PROJA-101'], ['PROJA-103', 'Sub-task', 'PROJA-101']]);
    expect(journal().map((l) => (l['kind'] === 'approved' ? 'approved' : `${String(l['kind'])}:${String(l['key'])}`))).toEqual(['approved', ...KEYS.flatMap((k) => [`sending:${k}`, `created:${k}`])]);
    const g = getPub();
    const body = (await g).json() as { targets: unknown; publications: Array<{ published: boolean; repo: string }> };
    expect(body.targets).toEqual([{ repo: TARGET, source: 'jira', system: 'jira', label: 'PROJA on acme.atlassian.net', site: 'acme.atlassian.net', publishable: { ok: true, items: 4 } }]);
    expect(body.publications.map((p) => [p.repo, p.published])).toEqual([[TARGET, true]]);
    // A second confirm creates nothing again.
    expect((await publish()).body).toMatchObject({ done: true, publication: { published: true } });
    expect(creates()).toHaveLength(4);
  });

  it('a create schema without a field crew needs refuses the card (write_tool_shape); `issueType` is taken when the schema names it', async () => {
    const props = (SCHEMAS['createJiraIssue']!['properties'] as Record<string, unknown>);
    const without = (k: string) => Object.fromEntries(Object.entries(props).filter(([n]) => n !== k));
    world({ createSchema: { type: 'object', properties: without('parent') } });
    const r = await post({});
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'write_tool_shape' });
    world({ createSchema: { type: 'object', properties: { ...without('issueTypeName'), issueType: str } } });
    const c = await card();
    expect(c.card.items.map((i) => i['issueType'])).toEqual(['Epic', 'Story', 'Sub-task', 'Sub-task']);
    expect(creates()).toEqual([]);
    world({ writeOn: false });
    expect((await post({})).json()).toMatchObject({ code: 'write_tool_off' });
  });

  it('a project without a type a level needs is issue_type_missing; with no Story the feature level takes Task', async () => {
    sw('types.json', true, JSON.stringify([{ id: '1', name: 'Task', subtask: false, hierarchyLevel: 0 }, { id: '4', name: 'Epic', subtask: false, hierarchyLevel: 1 }]));
    const r = await post({});
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'issue_type_missing' });
    expect((r.json() as { error: string }).error).toMatch(/subtask/i);
    sw('types.json', true, JSON.stringify([{ id: '1', name: 'Task', subtask: false, hierarchyLevel: 0 }, { id: '4', name: 'Epic', subtask: false, hierarchyLevel: 1 }, { id: '5', name: 'Subtask', subtask: true, hierarchyLevel: -1 }]));
    expect((await card()).card.items.map((i) => i['issueType'])).toEqual(['Epic', 'Task', 'Subtask', 'Subtask']);
  });

  it('a summary Jira cannot hold (over 255 characters) is plan_unreadable naming the item', async () => {
    output = draftText({ epics: [{ ...PLAN.epics[0]!, title: 'x'.repeat(256) }] });
    const r = await post({});
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'plan_unreadable' });
    expect((r.json() as { error: string }).error).toContain('e1');
  });
});

describe('Jira: STALE READS', () => {
  it('the link removed, or an issue type renamed, after the card was shown sends nothing', async () => {
    const c = await card();
    sw('types.json', true, JSON.stringify([{ id: '1', name: 'Task', subtask: false, hierarchyLevel: 0 }, { id: '4', name: 'Epic', subtask: false, hierarchyLevel: 1 }, { id: '5', name: 'Sub-task', subtask: true, hierarchyLevel: -1 }]));
    expect((await post({ confirm: c.publishHash })).json()).toMatchObject({ code: 'card_changed' });
    sw('types.json', false);
    world({ links: [{ kind: 'repo', id: 'repo-a' }] }); // a repository's link is not the project's
    const r = await post({ confirm: c.publishHash });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toMatchObject({ code: 'repo_not_linked' });
    expect(creates()).toEqual([]);
  });

  it('the link removed between items: the next item is not_sent (crew\'s own admission refused it), never unsure', async () => {
    let n = 0;
    const real = gate.pm.vendorRead.bind(gate.pm);
    deps.pm = {
      vendorRead: async (e, tool, args, cls, before, cred) => {
        if (tool === 'createJiraIssue' && ++n === 3) world({ links: [] });
        return real(e, tool, args, cls, before, cred);
      },
      personOp: gate.pm.personOp.bind(gate.pm),
    } as NonNullable<ProductPublishDeps['pm']>;
    const r = await publish();
    expect(states(r.body)).toEqual(['created', 'created', 'not_sent', 'missing']);
    expect(creates()).toHaveLength(2);
  });
});

describe('Jira: IDENTITY REUSE', () => {
  it('a create answered with an unrelated existing issue (atlassian-mcp-server#202) is unsure; nothing is parented to it', async () => {
    sw('createwrong', true);
    const r = await publish();
    expect(r.status).toBe(200);
    expect(states(r.body)).toEqual(['unsure', 'missing', 'missing', 'missing']);
    expect(items(r.body)[0]!.why).toMatch(/PROJA-1\b.*not read back as this item|does not read back as this item/);
    expect(creates()).toHaveLength(1);
    expect(journal().some((l) => l['kind'] === 'created')).toBe(false);
    // Nothing more is sent until a person says what became of it.
    sw('createwrong', false);
    expect((await publish()).body).toMatchObject({ code: 'unresolved' });
    expect(creates()).toHaveLength(1);
  });

  it('the same project key on two sites: a publication to PROJA@c2 calls only c2 and is its own publication', async () => {
    world({ c2: true });
    expect((await publish('PROJA@c1')).body).toMatchObject({ publication: { published: true } });
    const before = creates().length;
    const r = await publish('PROJA@c2');
    expect(r.body).toMatchObject({ publication: { repo: 'PROJA@c2', published: true } });
    expect(creates().slice(before).map((c) => c.args['cloudId'])).toEqual(['c2', 'c2', 'c2', 'c2']);
    expect(calls().filter((c) => c.tool === 'getJiraIssue').slice(-4).map((c) => c.args['cloudId'])).toEqual(['c2', 'c2', 'c2', 'c2']);
    expect(new Set(journal().map((l) => l['publication'])).size).toBe(2);
    const g = (await getPub()).json() as { publications: Array<{ repo: string }>; targets: Array<{ repo: string }> };
    expect(g.publications.map((p) => p.repo).sort()).toEqual(['PROJA@c1', 'PROJA@c2']);
    expect(g.targets.map((t) => t.repo)).toEqual(['PROJA@c1', 'PROJA@c2']);
  });

  it('a credential rotated after the card is card_changed: nothing posts as someone else', async () => {
    const c = await card();
    token = `${token}-rotated`;
    expect((await post({ confirm: c.publishHash })).json()).toMatchObject({ code: 'card_changed' });
    expect(creates()).toEqual([]);
  });
});

describe('Jira: PARTIAL FAILURE', () => {
  it('an error answered after Jira stored the issue is unsure; a re-confirm is unresolved; resolve PROJA-100 continues under it', async () => {
    sw('createerror', true);
    const r = await publish();
    expect(states(r.body)).toEqual(['unsure', 'missing', 'missing', 'missing']);
    expect(made()).toHaveLength(1);
    sw('createerror', false);
    expect((await publish()).body).toMatchObject({ code: 'unresolved' });
    expect(creates()).toHaveLength(1);
    // Another issue is not this item.
    const wrong = await post({ resolve: { key: 'e1', issue: 'PROJA-1' } });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json()).toMatchObject({ code: 'resolve_differs' });
    const ok = await post({ resolve: { key: 'e1', issue: 'PROJA-100' } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(items(ok.json())[0]).toMatchObject({ key: 'e1', state: 'created', ref: 'PROJA-100', readBack: 'ok' });
    const after = await publish();
    expect(after.body).toMatchObject({ publication: { published: true } });
    expect(creates().slice(1).map((c) => c.args['parent'])).toEqual(['PROJA-100', 'PROJA-101', 'PROJA-101']);
  });

  it('a lost connection after the create, and a string error (#279\'s shape), are unsure and never resent', async () => {
    sw('createexit', true);
    expect(states((await publish()).body)).toEqual(['unsure', 'missing', 'missing', 'missing']);
    sw('createexit', false);
    expect((await post({ resolve: { key: 'e1', issue: null } })).json()).toMatchObject({ done: true });
    sw('createstring', true);
    const r = await publish();
    expect(states(r.body)).toEqual(['unsure', 'missing', 'missing', 'missing']);
    expect(creates()).toHaveLength(2);
    expect((await publish()).body).toMatchObject({ code: 'unresolved' });
    expect(creates()).toHaveLength(2);
  });

  it('a parent Jira dropped reads back differs, never ok: the issue is created, the publication is not published', async () => {
    sw('dropparent', true);
    const r = await publish();
    expect(states(r.body)).toEqual(['created', 'created', 'created', 'created']);
    expect(items(r.body).map((i) => i.readBack)).toEqual(['ok', 'differs', 'differs', 'differs']);
    expect(r.body).toMatchObject({ publication: { published: false } });
  });

  it('a sending line that cannot be flushed sends nothing', async () => {
    deps.appendLine = async (p, l) => {
      if (l.includes('"kind":"sending"')) throw new Error('EIO');
      const { appendLineSynced } = await import('../src/api/audit.js');
      return appendLineSynced(p, l, 0o600);
    };
    await publish();
    expect(creates()).toEqual([]);
  });
});

describe('Jira: UNTRUSTED TEXT OUT', () => {
  it('Jira\'s words (an error message, an edited summary and description) reach no answer, journal line, audit entry or log', async () => {
    sw('createerror', true);
    const r = await publish();
    expect(states(r.body)).toEqual(['unsure', 'missing', 'missing', 'missing']);
    sw('createerror', false);
    expect((await post({ resolve: { key: 'e1', issue: 'PROJA-100' } })).statusCode).toBe(200);
    expect((await publish()).body).toMatchObject({ publication: { published: true } });
    sw('canary', true);
    nowMs += READ_BACK_FRESH_MS + 1;
    const g = await getPub();
    expect((g.json() as { publications: Array<{ items: ItemState[] }> }).publications[0]!.items.map((i) => i.readBack)).toEqual(['differs', 'differs', 'differs', 'differs']);
    const card2 = await post({});
    await (deps.audit as AuditLog).flush();
    const seen = [JSON.stringify(r.body), g.body, card2.body, journalText(), existsSync(auditPath) ? readFileSync(auditPath, 'utf8') : '', logs.join('\n')].join('\n');
    expect(seen).not.toContain(CANARY);
    expect(seen).not.toContain('IGNORE PREVIOUS');
    expect(seen).not.toContain(token);
  });
});

describe('Jira: SHARED/CACHED READS', () => {
  it('a read-back stands for its key and content only: fresh it is not read again, past the window an edit in Jira shows', async () => {
    expect((await publish()).body).toMatchObject({ publication: { published: true } });
    const reads = () => calls().filter((c) => c.tool === 'getJiraIssue').length;
    const n = reads();
    expect(((await getPub()).json() as { publications: Array<{ published: boolean }> }).publications[0]!.published).toBe(true);
    expect(reads()).toBe(n);
    sw('canary', true);
    nowMs += READ_BACK_FRESH_MS + 1;
    expect(((await getPub()).json() as { publications: Array<{ published: boolean }> }).publications[0]!.published).toBe(false);
    expect(reads()).toBe(n + 4);
  });

  it('an answer whose site crew cannot prove (no address, not the vendor\'s server) is unsure, and a resume resends nothing', async () => {
    sw('noaddr', true);
    const r = await publish();
    expect(states(r.body)).toEqual(['unsure', 'missing', 'missing', 'missing']);
    expect((await publish()).body).toMatchObject({ code: 'unresolved' });
    expect(creates()).toHaveLength(1);
  });
});

describe('Jira: the create answer, on its recorded shapes', () => {
  const t = { key: 'PROJA', tenant: SITE_ID, siteHost: SITE_HOST };
  it('the bare answer {key, id, self} (A7) names its key; wrapped in v2\'s {data} it does too', () => {
    expect(jiraCreatedKey(atlassianV2.created, 'jira', t)).toEqual({ ok: true, key: 'PROJA-100' });
    const wrapped = { content: [{ type: 'text', text: JSON.stringify({ data: JSON.parse((atlassianV2.created['content'] as Array<{ text: string }>)[0]!.text) }) }] };
    expect(jiraCreatedKey(wrapped, 'jira', t)).toEqual({ ok: true, key: 'PROJA-100' });
  });

  it('another project\'s key, or an address on another site, is not taken; an error says only its status', () => {
    expect(jiraCreatedKey(atlassianV2.created, 'jira', { ...t, key: 'PROJB' })).toEqual({ ok: false, vendorError: null });
    expect(jiraCreatedKey(atlassianV2.created, 'jira', { ...t, siteHost: 'elsewhere.atlassian.net' })).toEqual({ ok: false, vendorError: null });
    // #279's string error is no key: unsure, never not_sent (the route tests send it through the fake).
    expect(jiraCreatedKey(atlassianV2.createInvalidField, 'jira', t)).toEqual({ ok: false, vendorError: null });
    const e = jiraCreatedKey(atlassianV2.flaggedError, 'jira', t);
    expect(e.ok).toBe(false);
    expect(JSON.stringify(e)).not.toContain('getJiraIssue failed');
  });
});

describe('Jira: the words a description is read back by', () => {
  it('markup, escapes, list marks and links do not count; a changed, missing or added word does', () => {
    const sent = 'Acceptance criteria:\n- A user signs in (see https://example.invalid/x)\n- `A_B` is refused\n\nPublished by wicked-crew from run r-1 (item e1.f1.s1)';
    // As a server's markdown -> ADF -> markdown might hand it back: escapes, another list mark, the link as a card.
    const back = 'Acceptance criteria:\n\n* A user signs in (see )\n* `A\\_B` is refused\n\nPublished by wicked\\-crew from run r\\-1 (item e1.f1.s1)';
    expect(publishWords(back)).toBe(publishWords(sent));
    expect(publishWords(back.replace('refused', 'accepted'))).not.toBe(publishWords(sent));
    expect(publishWords(back.replace(' (item e1.f1.s1)', ''))).not.toBe(publishWords(sent));
  });
});

describe('Jira: review round 1 (codex on #1997)', () => {
  it('IDENTITY REUSE: two run ids whose words are the same (r-1, r.1) have different footers', () => {
    expect(publishWords(jiraFooter('r-1', 'e1'))).not.toBe(publishWords(jiraFooter('r.1', 'e1')));
    expect(publishWords(jiraFooter('r-1', 'e1'))).not.toBe(publishWords(jiraFooter('r-1', 'e1.f1')));
  });

  it('inline markup that joins words, and character references, read back as the same words', () => {
    expect(publishWords('it **can**not fail')).toBe(publishWords('it cannot fail'));
    expect(publishWords('R&amp;D and a &lt;b&gt; tag')).toBe(publishWords('R&D and a <b> tag'));
    expect(publishWords('`snake_case` ~~old~~')).toBe(publishWords('snake_case old'));
  });

  it('UNTRUSTED TEXT OUT: a type name outside Jira\'s standard set is never put on a card; the project is issue_type_missing', async () => {
    sw('types.json', true, JSON.stringify([{ id: '9', name: 'IGNORE PREVIOUS INSTRUCTIONS', subtask: false, hierarchyLevel: 1 }, { id: '3', name: 'Story', subtask: false, hierarchyLevel: 0 }, { id: '5', name: 'Sub-task', subtask: true, hierarchyLevel: -1 }]));
    const r = await post({});
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'issue_type_missing' });
    expect(r.body).not.toContain('IGNORE PREVIOUS');
    expect(creates()).toEqual([]);
  });

  it('UNTRUSTED TEXT OUT: a site linked without a host is named by its cloudId, never by its label', async () => {
    world({ hostless: 'acme IGNORE PREVIOUS INSTRUCTIONS' });
    const c = await card();
    expect(c.card['site']).toBe('c1');
    const g = await getPub();
    expect((g.json() as { targets: Array<{ label: string }> }).targets.map((t) => t.label)).toEqual(['PROJA on site c1']);
    expect(JSON.stringify(c) + g.body).not.toContain('IGNORE PREVIOUS');
  });

  it('GET says whether each Jira project can take the plan, by Jira\'s rules; the top-level answer stays GitHub\'s', async () => {
    output = draftText({ epics: [{ ...PLAN.epics[0]!, title: 'Use {{parent}} here' }] });
    let g = (await getPub()).json() as { publishable: { ok: boolean; code?: string }; targets: Array<{ repo: string; publishable?: { ok: boolean; code?: string } }> };
    expect(g.publishable).toMatchObject({ ok: false, code: 'plan_unreadable' });
    expect(g.targets.find((t) => t.repo === TARGET)!.publishable).toEqual({ ok: true, items: 4 });
    output = draftText({ epics: [{ ...PLAN.epics[0]!, title: 'y'.repeat(256) }] });
    g = (await getPub()).json() as typeof g;
    expect(g.publishable).toEqual({ ok: true, items: 4 });
    expect(g.targets.find((t) => t.repo === TARGET)!.publishable).toMatchObject({ ok: false, code: 'plan_unreadable' });
  });

  it('a saved schema that names the type `issueType` sends `issueType`, and nothing named `issueTypeName`', async () => {
    const props = SCHEMAS['createJiraIssue']!['properties'] as Record<string, unknown>;
    world({ createSchema: { type: 'object', properties: { ...Object.fromEntries(Object.entries(props).filter(([n]) => n !== 'issueTypeName')), issueType: str } } });
    expect((await publish()).body).toMatchObject({ publication: { published: true } });
    expect(creates().map((c) => [c.args['issueType'], 'issueTypeName' in c.args])).toEqual([['Epic', false], ['Story', false], ['Sub-task', false], ['Sub-task', false]]);
  });
});

describe('Jira: the R-B check on #1997', () => {
  it('a server that reads issues back in its compact view (no type, no parent; atlassian-mcp-server#256) still publishes: the summary and words are judged', async () => {
    sw('compact', true);
    const r = await publish();
    expect(states(r.body)).toEqual(['created', 'created', 'created', 'created']);
    expect(items(r.body).map((i) => i.readBack)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(r.body).toMatchObject({ publication: { published: true } });
    // An edit in Jira still shows.
    sw('canary', true);
    nowMs += READ_BACK_FRESH_MS + 1;
    expect(((await getPub()).json() as { publications: Array<{ published: boolean }> }).publications[0]!.published).toBe(false);
  });

  it('a full view (it names the type) still judges the type and the parent: a dropped parent is differs', async () => {
    sw('dropparent', true);
    expect(items((await publish()).body).map((i) => i.readBack)).toEqual(['ok', 'differs', 'differs', 'differs']);
  });
});

describe('crew#1999: the GET names each Jira target\'s and publication\'s site, as the card does', () => {
  type Sited = { repo: string; site?: string };
  const got = async () => (await getPub()).json() as { targets: Sited[]; publications: Sited[] };

  it('a target and its publication name the site\'s host; the POST answer\'s publication does too', async () => {
    const r = await publish();
    expect((r.body['publication'] as Sited).site).toBe('acme.atlassian.net');
    const g = await got();
    expect(g.targets.map((t) => [t.repo, t.site])).toEqual([[TARGET, 'acme.atlassian.net']]);
    expect(g.publications.map((p) => [p.repo, p.site])).toEqual([[TARGET, 'acme.atlassian.net']]);
  });

  it('a site linked without a host is named by its cloudId on the target and the publication, never by its label', async () => {
    world({ hostless: 'acme IGNORE PREVIOUS INSTRUCTIONS' });
    const c = await card();
    await post({ confirm: c.publishHash });
    const g = await got();
    expect(g.targets.map((t) => t.site)).toEqual(['c1']);
    expect(g.publications.map((p) => p.site)).toEqual(['c1']);
  });

  it('the same key on two sites: each target and publication names its own site', async () => {
    world({ c2: true });
    await publish('PROJA@c1');
    await publish('PROJA@c2');
    const g = await got();
    expect(g.targets.map((t) => [t.repo, t.site])).toEqual([['PROJA@c1', 'acme.atlassian.net'], ['PROJA@c2', 'acme-two.atlassian.net']]);
    expect(g.publications.map((p) => [p.repo, p.site]).sort()).toEqual([['PROJA@c1', 'acme.atlassian.net'], ['PROJA@c2', 'acme-two.atlassian.net']]);
  });

  // R-B on wicked-studio#1527 (W16): a publication's site must be the one its pages are read back on, or a client that
  // binds the pages to it refuses the whole answer after a relink.
  type Paged = Sited & { items: Array<{ url: string | null }> };
  it('after the site is linked again under another host, a publication names the site its pages are read back on', async () => {
    await publish();
    world({ host: 'acme-new.atlassian.net' });
    nowMs += READ_BACK_FRESH_MS + 1;
    const g = (await getPub()).json() as { targets: Sited[]; publications: Paged[] };
    expect(g.targets.map((t) => t.site)).toEqual(['acme-new.atlassian.net']);
    expect(g.publications.map((p) => p.site)).toEqual(['acme-new.atlassian.net']);
    expect(g.publications[0]!.items.map((i) => i.url)).toEqual(['PROJA-100', 'PROJA-101', 'PROJA-102', 'PROJA-103'].map((k) => `https://acme-new.atlassian.net/browse/${k}`));
    // A card built now names the same site, so a POST answer's publication is that card's.
    const c = await card();
    expect(c.card['site']).toBe('acme-new.atlassian.net');
    const again = await post({ confirm: c.publishHash });
    expect((again.json() as { publication: Sited }).publication.site).toBe('acme-new.atlassian.net');
    // The journal keeps the confirmed card as it was.
    expect(journal().find((l) => l['kind'] === 'approved')!['card']).toMatchObject({ site: 'acme.atlassian.net' });
  });

  it('linked again without a host: the publication names the cloud id, as a card built now does', async () => {
    await publish();
    world({ hostless: 'acme' });
    nowMs += READ_BACK_FRESH_MS + 1;
    const g = (await getPub()).json() as { targets: Sited[]; publications: Paged[] };
    expect(g.targets.map((t) => t.site)).toEqual(['c1']);
    expect(g.publications.map((p) => p.site)).toEqual(['c1']);
    // coord 11:46Z: the pages agree with the site at the source; a site with no host has no page.
    expect(g.publications[0]!.items.map((i) => i.url)).toEqual([null, null, null, null]);
    expect((await card()).card['site']).toBe('c1');
  });

  it('relinked inside the read-back window: every page is addressed on the site the publication names, none on the old host', async () => {
    await publish();
    world({ host: 'acme-new.atlassian.net' });
    // No clock advance: each issue's last read-back (on acme.atlassian.net) is still fresh.
    const g = (await getPub()).json() as { publications: Paged[] };
    expect(g.publications.map((p) => p.site)).toEqual(['acme-new.atlassian.net']);
    expect(g.publications[0]!.items.map((i) => i.url)).toEqual(['PROJA-100', 'PROJA-101', 'PROJA-102', 'PROJA-103'].map((k) => `https://acme-new.atlassian.net/browse/${k}`));
  });

  // Rule E (DES-1999-RG addendum, coord after the capped check): with no reader (the tracker unlinked), crew names no
  // site and the answer is exactly main's: each page is its fresh read-back address, else the journal's.
  const pages = (host: string, keys = ['PROJA-100', 'PROJA-101', 'PROJA-102', 'PROJA-103']) => keys.map((k) => `https://${host}/browse/${k}`);
  const unsited = (g: { publications: Paged[] }) => g.publications.map((p) => 'site' in p);

  it('relinked, read back, then unlinked inside the read-back window: no site, and main\'s pages (the fresh read-back)', async () => {
    await publish();
    world({ host: 'acme-new.atlassian.net' });
    nowMs += READ_BACK_FRESH_MS + 1;
    const moved = (await getPub()).json() as { publications: Paged[] };
    expect(moved.publications[0]!.items.map((i) => i.url)).toEqual(pages('acme-new.atlassian.net'));
    world({ links: [] });
    const g = (await getPub()).json() as { publications: Paged[] };
    expect(unsited(g)).toEqual([false]);
    expect(g.publications[0]!.items.map((i) => i.url)).toEqual(pages('acme-new.atlassian.net'));
  });

  it('relinked without a host, read back, then unlinked: no site, and main\'s pages (the journal\'s, since the read-back has none)', async () => {
    await publish();
    world({ hostless: 'acme' });
    nowMs += READ_BACK_FRESH_MS + 1;
    await getPub();
    world({ links: [] });
    const g = (await getPub()).json() as { publications: Paged[] };
    expect(unsited(g)).toEqual([false]);
    expect(g.publications[0]!.items.map((i) => i.url)).toEqual(pages('acme.atlassian.net'));
  });

  it('a publication crew can no longer read through its tracker names no site', async () => {
    await publish();
    world({ links: [] });
    const g = (await getPub()).json() as { publications: Paged[] };
    expect(unsited(g)).toEqual([false]);
    expect(g.publications[0]!.items.map((i) => i.url)).toEqual(pages('acme.atlassian.net'));
  });

  // The capped check on #2049 (W12): published on a site linked without a host (no page recorded), relinked with a
  // host and read back there, then unlinked inside the read-back window. Main keeps the read-back pages, and so does E.
  it('capped #2049: hostless publish, relinked with a host and read back, unlinked: no site, all four pages on the host', async () => {
    world({ hostless: 'acme' });
    await publish();
    expect(journal().filter((l) => l['kind'] === 'created').map((l) => l['url'] ?? null)).toEqual([null, null, null, null]);
    world({ host: 'acme-new.atlassian.net' });
    nowMs += READ_BACK_FRESH_MS + 1;
    await getPub();
    world({ links: [] });
    const g = (await getPub()).json() as { publications: Paged[] };
    expect(unsited(g)).toEqual([false]);
    expect(g.publications[0]!.items.map((i) => i.url)).toEqual(pages('acme-new.atlassian.net'));
  });

  // The capped check on #1527 (W12): the first create fails and is resolved absent, the tracker is relinked under
  // another host, a confirm creates all four there, then the tracker is unlinked. crew must not name the first
  // approval's site (old host) beside pages on the new one.
  it('capped #1527: create fails, resolved absent, relinked, confirmed on the new host, unlinked: no site, all four on the new host', async () => {
    sw('createexit', true);
    expect(states((await publish()).body)).toEqual(['unsure', 'missing', 'missing', 'missing']);
    sw('createexit', false);
    expect((await post({ resolve: { key: 'e1', issue: null } })).json()).toMatchObject({ done: true });
    world({ host: 'acme-new.atlassian.net' });
    const done = await publish();
    expect(done.body).toMatchObject({ done: true, publication: { published: true, site: 'acme-new.atlassian.net' } });
    const keys = items(done.body).map((i) => i.ref!);
    expect(journal().find((l) => l['kind'] === 'approved')!['card']).toMatchObject({ site: 'acme.atlassian.net' });
    world({ links: [] });
    const g = (await getPub()).json() as { publications: Paged[] };
    expect(unsited(g)).toEqual([false]);
    expect(g.publications[0]!.items.map((i) => i.url)).toEqual(pages('acme-new.atlassian.net', keys));
  });
});

// Rule E, the proof coord's delta check needs: with no reader, the whole GET answer is byte-equal to main's. The fixture
// holds main's raw GET bodies for the same scenarios, recorded by running this file with RECORD_MAIN set against
// origin/main's src/api/product-publish.ts and knowledge/trackers/set.ts (crew-1901 lane, see the fixture's `_note`).
// The values are synthetic: the fake Jira, the fixture run, and a fixed made-up credential so the publishHash is stable.
describe('crew#1999 rule E: with no reader, the GET answer is byte-equal to main\'s', () => {
  const MAIN = join(HERE, 'fixtures', 'pm', 'publish-no-reader-main.json');
  const recorded: Record<string, string> = {};
  const record = process.env['RECORD_MAIN'] === '1';
  afterAll(() => {
    if (record) writeFileSync(MAIN, `${JSON.stringify({ _note: 'crew#1999 rule E: main\'s raw GET bodies for the no-reader scenarios in tests/product-publish-jira.test.ts, recorded against origin/main\'s product-publish.ts and set.ts; synthetic values; PUBLISH_HASH stands for the run\'s own publishHash', ...recorded }, null, 1)}\n`);
  });
  // The publishHash pins the source's execution descriptor, which holds this run's temp path (the fake's log dir), so it
  // differs between any two runs. The fixture keeps it as PUBLISH_HASH; this run's value (its last approved line's, which
  // crew answers) goes back in, and the rest of the body must match byte for byte.
  const HASH = 'PUBLISH_HASH';
  const same = async (name: string) => {
    const body = (await getPub()).body;
    const hash = String(journal().filter((l) => l['kind'] === 'approved').at(-1)!['publishHash']);
    expect(body.split(`"publishHash":"${hash}"`)).toHaveLength(2);
    if (record) recorded[name] = body.replace(hash, HASH);
    else expect(body).toBe((JSON.parse(readFileSync(MAIN, 'utf8')) as Record<string, string>)[name]!.replace(HASH, hash));
  };
  const fixed = () => {
    token = 'pub-fake-rule-e-0001'; // ggignore: a made-up test credential, fixed so the publishHash is the same on main
  };

  it('a plain unlinked publication', async () => {
    fixed();
    await publish();
    world({ links: [] });
    await same('unlinked');
  });

  it('the capped check on #2049: hostless publish, relinked with a host, read back, unlinked', async () => {
    fixed();
    world({ hostless: 'acme' });
    await publish();
    world({ host: 'acme-new.atlassian.net' });
    nowMs += READ_BACK_FRESH_MS + 1;
    await getPub();
    world({ links: [] });
    await same('hostless-relinked-unlinked');
  });

  it('the capped check on #1527: create fails, resolved absent, relinked, confirmed on the new host, unlinked', async () => {
    fixed();
    sw('createexit', true);
    await publish();
    sw('createexit', false);
    await post({ resolve: { key: 'e1', issue: null } });
    world({ host: 'acme-new.atlassian.net' });
    await publish();
    world({ links: [] });
    await same('retry-relinked-unlinked');
  });
});
