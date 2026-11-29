// crew#2011 P3 (DES-2011 §10, "wire fixture replay: green on main, stays green"): every call product publish sends to
// a PM vendor (tool and argument object), every answer it gives (the card, its hash, the confirm, the resolve, the GET)
// and every journal line it writes, for GitHub and Jira. Recorded on the code before publish moved onto the profile
// (crew-2011-p2-verbs at 822a0afc, whose product-publish.ts is main's); a profile-driven publish must send, answer and
// journal exactly this. tests/product-publish.test.ts and tests/product-publish-jira.test.ts stay as they are.
// (crew#1999) The golden was re-recorded once for that issue's wire addition: `site` on each Jira target and Jira
// publication (13 lines). With `site` taken out, every line equals the 822a0afc recording; GitHub's targets and
// publications are unchanged.
//
// The vendor is a stateful stub PmGate: issues it is asked to create are kept and read back in the real servers'
// shapes (tests/fixtures/pm/recorded-shapes.ts: GitHub's MinimalIssue, Atlassian v2's `{data: {key, fields}}`). The
// registry is the one crew's own save route wrote on main (registry-main-2547289d.json), with a tracker of each system
// linked to the project, and `createJiraIssue` saved with its real input schema.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';

import { composeFactsOf } from '../src/api/compose-facts.js';
import { type ProductPublishDeps, registerProductPublishRoutes } from '../src/api/product-publish.js';
import { RunTimingIndex } from '../src/api/run-timing-index.js';
import type { SessionView } from '../src/core/types.js';
import { trackerIdOf, trackerLinkIdOf, type StoredTracker } from '../src/knowledge/registry/entry.js';
import type { PmEntry } from '../src/knowledge/trackers/set.js';
import type { McpRegistryFile } from '../src/mcp/registry-store.js';
import { atlassianV2, githubMcp, SITE_HOST, SITE_ID } from './fixtures/pm/recorded-shapes.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = JSON.parse(readFileSync(join(HERE, 'fixtures', 'product', 'compose-run-view.json'), 'utf8')) as { projectId: string; draft: string; review: string; view: SessionView };
const PID = FIX.projectId;
const RUN = FIX.view.session.id;
const REFS = [{ repoId: 'repo-a', key: 'REQ-1' }, { repoId: 'repo-a', key: 'REQ-2' }];
const stamp = '2026-11-28T00:00:00.000Z';
const text = (v: unknown) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] });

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
const draftText = (plan: unknown): string => `Here is the plan.\n\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;

const str = { type: 'string' };
const CREATE_SCHEMA = { type: 'object', properties: { cloudId: str, projectKey: str, issueTypeName: str, summary: str, description: str, parent: str }, required: ['cloudId', 'projectKey', 'issueTypeName', 'summary'] };

function tracker(sourceId: string, tenant: string, key: string, siteHost: string | null): StoredTracker {
  const id = trackerIdOf(sourceId, tenant, key);
  const t = { kind: 'project' as const, id: PID };
  return { id, tenant, tenantLabel: tenant === 'github.com' ? null : 'Example site', siteHost, key, label: `${key} tracker`, links: [{ id: trackerLinkIdOf(id, t), target: t, linkedAt: stamp, linkedBy: 'local' }] };
}

interface World { writeOff?: boolean; createSchema?: Record<string, unknown> }
function registry(w: World = {}): McpRegistryFile {
  const file = JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'registry-main-2547289d.json'), 'utf8')) as { servers: Array<Record<string, unknown>> };
  for (const s of file.servers) {
    s['agents'] = { see: true, query: true, projects: [PID], everyProject: false };
    const id = String(s['id']);
    s['trackers'] = s['name'] === 'jira' ? [tracker(id, SITE_ID, 'PROJA', SITE_HOST)] : [tracker(id, 'github.com', 'owner/app', null)];
    for (const t of s['tools'] as Array<Record<string, unknown>>) {
      if (t['name'] === 'createJiraIssue') t['inputSchema'] = w.createSchema ?? CREATE_SCHEMA;
      if (w.writeOff === true && (t['name'] === 'createJiraIssue' || t['name'] === 'issue_write')) t['enabled'] = false;
    }
  }
  return file as unknown as McpRegistryFile;
}

type Call = Record<string, unknown>;
interface Vendor { failCreate?: number; noTypes?: boolean; wrongKey?: boolean }

/** A stateful vendor behind a stub PmGate: what it is asked to create, it keeps and reads back. */
function vendor(calls: Call[], v: Vendor = {}) {
  const gh = new Map<number, { title: string; body: string }>();
  const jira = new Map<string, { summary: string; description: string; type: string; parent: string | null }>();
  let creates = 0;
  const answer = (tool: string, args: Record<string, unknown>): Record<string, unknown> | null => {
    if (tool === 'get_me') return githubMcp.me;
    if (tool === 'atlassianUserInfo') return atlassianV2.userInfo;
    if (tool === 'issue_write') {
      creates++;
      const n = 100 + gh.size;
      gh.set(n, { title: String(args['title']), body: String(args['body']) });
      if (creates === v.failCreate) return { isError: true, content: [{ type: 'text', text: 'failed to create issue: 502 Bad Gateway' }] };
      return text({ id: `I_${n}`, url: `https://github.com/${String(args['owner'])}/${String(args['repo'])}/issues/${n}` });
    }
    if (tool === 'issue_read') {
      const n = Number(args['issue_number']);
      const i = gh.get(n);
      if (i === undefined) return { isError: true, content: [{ type: 'text', text: 'failed to get issue: 404 Not Found' }] };
      return text({ number: n, title: i.title, body: i.body, state: 'open', html_url: `https://github.com/owner/app/issues/${n}`, user: { login: 'pat', id: 1 }, labels: [], assignees: [], comments: 0, created_at: stamp, updated_at: stamp });
    }
    if (tool === 'createJiraIssue') {
      creates++;
      const key = `PROJA-${100 + jira.size}`;
      jira.set(key, { summary: String(args['summary']), description: String(args['description']), type: String(args['issueTypeName']), parent: typeof args['parent'] === 'string' ? args['parent'] : null });
      if (creates === v.failCreate) return text({ error: true, message: 'createJiraIssue failed: 502', statusCode: 502 });
      return text({ key: v.wrongKey === true ? 'OTHER-1' : key, id: String(10000 + jira.size), self: `https://${SITE_HOST}/rest/api/3/issue/${10000 + jira.size}` });
    }
    if (tool === 'getJiraIssue') {
      const key = String(args['issueIdOrKey']);
      const i = jira.get(key);
      if (i === undefined) return atlassianV2.flaggedError;
      return text({ data: { appliedContentFormat: 'markdown', id: '1', key, fields: { summary: i.summary, description: i.description, issuetype: { name: i.type }, ...(i.parent !== null ? { parent: { key: i.parent } } : {}), status: { name: 'To Do', statusCategory: { key: 'new' } } } } });
    }
    if (tool === 'listJiraProjectIssueTypesMetadata') {
      if (v.noTypes === true) return text({ issueTypes: [{ name: 'Story', hierarchyLevel: 0 }] });
      return text({ issueTypes: [{ name: 'Epic', hierarchyLevel: 1 }, { name: 'Story', hierarchyLevel: 0 }, { name: 'Task', hierarchyLevel: 0 }, { name: 'Sub-task', hierarchyLevel: -1, subtask: true }] });
    }
    return null;
  };
  const reply = (tool: string, args: Record<string, unknown>) => {
    const a = answer(tool, args);
    return a === null ? { ok: false as const, code: 'tool_missing', reason: `no ${tool}` } : { ok: true as const, result: a, credential: 'cred-sha' };
  };
  return {
    vendorRead: async (e: PmEntry, tool: string, args: Record<string, unknown>, cls: string, before?: () => Promise<PmEntry | null>, expectCredential?: string) => {
      const again = before === undefined ? e : await before();
      calls.push({ via: 'vendorRead', source: e.name, tool, args, cls, admitted: again !== null, expectCredential: expectCredential ?? null });
      if (again === null) return { ok: false as const, code: 'changed', reason: 'changed before the call was sent' };
      return reply(tool, args);
    },
    personOp: async (e: PmEntry, name: string, cloudId: string, inputs: Record<string, unknown>) => {
      calls.push({ via: 'personOp', source: e.name, name, cloudId, inputs });
      return reply(name, inputs);
    },
    projectOpts: async (e: PmEntry) => (e.system === 'jira' ? { vendorBindsTenant: true, soleSite: SITE_ID } : {}),
  };
}

const lines: string[] = [];
const line = (key: string, v: unknown): void => {
  lines.push(`${key}\t${JSON.stringify(v)}`);
};

const base = mkdtempSync(join(tmpdir(), 'pm-publish-golden-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let dirs = 0;

/** One daemon's publish routes over `file` and a fresh vendor; its journal in a directory of its own. */
async function daemon(file: McpRegistryFile, calls: Call[], v: Vendor = {}) {
  const index = new RunTimingIndex();
  index.noteLaunchFacts(RUN, { projectId: PID, compose: composeFactsOf(PID, REFS, 'stories', FIX.draft, FIX.review) });
  const journalDir = join(base, `j${++dirs}`);
  let now = Date.parse(stamp);
  const deps: ProductPublishDeps = {
    store: { read: async () => file },
    pm: vendor(calls, v) as never,
    projectExists: async (id) => id === PID,
    composeOf: (runId) => index.composeOf(runId),
    runView: async (runId) => (runId === RUN ? FIX.view : undefined),
    workOutput: async (unitId) => (unitId === `${RUN}:draft` ? draftText(PLAN) : null),
    audit: { record: () => undefined },
    actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
    journalDir,
    syncJournalDirs: async () => undefined,
    now: () => (now += 1),
  };
  const app = Fastify({ logger: false });
  registerProductPublishRoutes(app, deps);
  await app.ready();
  /** The same daemon state (journal, vendor, clock) under a new route instance: a restart, with no read-back memo. */
  const restart = async () => {
    const again = Fastify({ logger: false });
    registerProductPublishRoutes(again, deps);
    await again.ready();
    return again;
  };
  const journal = (): unknown[] => {
    const root = join(journalDir, 'product-publish');
    const out: unknown[] = [];
    let ds: string[] = [];
    try {
      ds = readdirSync(root).sort();
    } catch {
      return out;
    }
    for (const d of ds) for (const f of readdirSync(join(root, d)).sort()) for (const l of readFileSync(join(root, d, f), 'utf8').split('\n')) if (l.trim() !== '') out.push(JSON.parse(l));
    return out;
  };
  return { app, journal, restart };
}

const url = `/api/v1/projects/${PID}/product/publish`;

async function flows(): Promise<void> {
  for (const target of ['owner/app', `PROJA@${SITE_ID}`]) {
    const sys = target === 'owner/app' ? 'github' : 'jira';
    // The whole path: card, confirm, the GET after, a second confirm of the same card (nothing more is sent).
    {
      const calls: Call[] = [];
      const { app, journal, restart } = await daemon(registry(), calls);
      const step = async (label: string, f: () => Promise<{ statusCode: number; json: () => unknown }>) => {
        calls.length = 0;
        const r = await f();
        line(`${sys} ${label}`, { status: r.statusCode, body: r.json(), calls });
        return r;
      };
      await step('get before', () => app.inject({ method: 'GET', url: `${url}/${RUN}` }));
      const c = await step('card', () => app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target } }));
      const hash = (c.json() as { publishHash: string }).publishHash;
      await step('confirm', () => app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target, confirm: hash } }));
      line(`${sys} journal`, journal());
      await step('get after', () => app.inject({ method: 'GET', url: `${url}/${RUN}` }));
      await step('confirm again', () => app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target, confirm: hash } }));
      await step('stale hash', () => app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target, confirm: '0'.repeat(64) } }));
      line(`${sys} final journal`, journal());
      await app.close();
      // A restarted daemon reads the publication from its journal alone (its target from the card), with no memo.
      const fresh = await restart();
      await step('get after restart', () => fresh.inject({ method: 'GET', url: `${url}/${RUN}` }));
      await fresh.close();
    }
    // An outcome crew cannot prove (the second create answers an error), then a person resolves it both ways.
    {
      const calls: Call[] = [];
      const { app, journal } = await daemon(registry(), calls, { failCreate: 2 });
      const c = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target } });
      const hash = (c.json() as { publishHash: string }).publishHash;
      calls.length = 0;
      const r = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target, confirm: hash } });
      line(`${sys} unsure confirm`, { status: r.statusCode, body: r.json(), calls });
      const wrongKind = sys === 'jira' ? 101 : 'PROJA-101';
      const right = sys === 'jira' ? 'PROJA-101' : 101;
      for (const [label, issue] of [['resolve wrong kind', wrongKind], ['resolve other item', sys === 'jira' ? 'PROJA-100' : 100], ['resolve', right]] as const) {
        calls.length = 0;
        const x = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target, resolve: { key: 'e1.f1', issue } } });
        line(`${sys} ${label}`, { status: x.statusCode, body: x.json(), calls });
      }
      calls.length = 0;
      const again = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target, confirm: hash } });
      line(`${sys} confirm after resolve`, { status: again.statusCode, body: again.json(), calls });
      line(`${sys} unsure journal`, journal());
      await app.close();
    }
    // A person resolves an unsure item as never created.
    {
      const calls: Call[] = [];
      const { app, journal } = await daemon(registry(), calls, { failCreate: 1 });
      const c = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target } });
      await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target, confirm: (c.json() as { publishHash: string }).publishHash } });
      calls.length = 0;
      const x = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target, resolve: { key: 'e1', issue: null } } });
      line(`${sys} resolve absent`, { status: x.statusCode, body: x.json(), calls });
      line(`${sys} resolve absent journal`, journal());
      await app.close();
    }
    // Refusals before anything is sent.
    for (const [label, file, v] of [
      ['write off', registry({ writeOff: true }), {}],
      ['write shape', registry({ createSchema: { type: 'object', properties: { cloudId: str, projectKey: str, summary: str } } }), {}],
      ['no types', registry(), { noTypes: true }],
      ['wrong key', registry(), { wrongKey: true }],
    ] as const) {
      const calls: Call[] = [];
      const { app, journal } = await daemon(file, calls, v);
      const c = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target } });
      line(`${sys} ${label} card`, { status: c.statusCode, body: c.json(), calls });
      const hash = (c.json() as { publishHash?: string }).publishHash;
      if (hash !== undefined && label === 'wrong key') {
        calls.length = 0;
        const r = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo: target, confirm: hash } });
        line(`${sys} ${label} confirm`, { status: r.statusCode, body: r.json(), calls });
      }
      line(`${sys} ${label} journal`, journal());
      await app.close();
    }
  }
  // Targets crew cannot read or does not link.
  const calls: Call[] = [];
  const { app } = await daemon(registry(), calls);
  for (const repo of ['not a target', 'other/repo', `PROJB@${SITE_ID}`, 'jira:owner/app', `github:PROJA@${SITE_ID}`, 'OWNER/App']) {
    calls.length = 0;
    const r = await app.inject({ method: 'POST', url, payload: { runId: RUN, repo } });
    line(`target ${repo}`, { status: r.statusCode, body: r.json(), calls });
  }
  await app.close();
}

describe('crew#2011 P3: product publish sends, answers and journals exactly what it did before the move', () => {
  it('every vendor call, answer and journal line equals the golden recorded on the pre-change code', async () => {
    lines.length = 0;
    await flows();
    await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot('./fixtures/pm/publish-golden-822a0afc.txt');
  });

  it('the golden is not vacuous: each system created every item, read each back ok, and refused what it should', async () => {
    if (lines.length === 0) await flows(); // run alone
    const has = (prefix: string, needle: string): boolean => lines.some((l) => l.startsWith(`${prefix}\t`) && l.includes(needle));
    for (const sys of ['github', 'jira']) {
      expect([sys, has(`${sys} confirm`, '"published":true')]).toEqual([sys, true]);
      expect([sys, has(`${sys} unsure confirm`, '"state":"unsure"')]).toEqual([sys, true]);
      expect([sys, has(`${sys} resolve`, '"done":true')]).toEqual([sys, true]);
      expect([sys, has(`${sys} write off card`, '"code":"write_tool_off"')]).toEqual([sys, true]);
    }
    expect(has('jira card', '"issueType":"Sub-task"')).toBe(true);
    expect(has('jira no types card', '"code":"issue_type_missing"')).toBe(true);
    expect(has('jira write shape card', '"code":"write_tool_shape"')).toBe(true);
    expect(has('github confirm', '"readBack":"ok"')).toBe(true);
    expect(has('jira confirm', '"readBack":"ok"')).toBe(true);
    // A restarted daemon finds each publication from its journal, read back ok by the profile's read.
    for (const sys of ['github', 'jira']) {
      expect([sys, has(`${sys} get after restart`, '"published":true')]).toEqual([sys, true]);
      expect([sys, has(`${sys} final journal`, '"kind":"created"')]).toEqual([sys, true]);
      expect([sys, has(`${sys} resolve absent journal`, '"kind":"resolved"')]).toEqual([sys, true]);
    }
    expect(has('jira get after restart', '"system":"jira"')).toBe(true);
    expect(has('jira wrong key confirm', '"state":"unsure"')).toBe(true);
  });
});
