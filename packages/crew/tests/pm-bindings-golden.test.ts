// crew#2011 (DES-2011 §2, "what proves byte-for-byte"): every answer the Jira and GitHub bindings give, recorded on main
// 2547289d before they moved into profiles: each binding's outgoing argument object or refusal (code and reason) for a
// matrix of asks, each projector's answer to every recorded vendor shape (tests/fixtures/pm/recorded-shapes.ts), and
// readPayload's reading of each shape per system. The golden file is written once on main and never rewritten: a
// moved binding must answer exactly what main answered.

import { describe, expect, it } from 'vitest';

import { bindingFor, boundToolNames, type LinkedTracker, readPayload } from '../src/knowledge/trackers/bindings.js';
import { atlassianV2, githubMcp, SITE_HOST, SITE_ID } from './fixtures/pm/recorded-shapes.js';

const LINKED: LinkedTracker[] = [
  { trackerId: 'trk_sqr', tenant: SITE_ID, key: 'SQR', siteHost: SITE_HOST },
  { trackerId: 'trk_proja', tenant: SITE_ID, key: 'PROJA', siteHost: SITE_HOST },
  { trackerId: 'trk_other_site', tenant: 'c2', key: 'PROJB', siteHost: 'acme-two.atlassian.net' },
  { trackerId: 'trk_app', tenant: 'github.com', key: 'owner/app' },
  { trackerId: 'trk_lib', tenant: 'github.com', key: 'Owner/Lib' },
];
/** Per system: the linked sets each tool is asked under (all of them mixed; then one system's own, on one site). */
const SETS: Record<'jira' | 'github', Array<[string, LinkedTracker[]]>> = {
  jira: [['all', LINKED], ['jira-one-site', LINKED.filter((t) => t.tenant === SITE_ID)], ['none', []]],
  github: [['all', LINKED], ['github', LINKED.filter((t) => t.tenant === 'github.com')], ['none', []]],
};

const ASKS: Record<string, Array<Record<string, unknown>>> = {
  getJiraIssue: [{ issueIdOrKey: 'SQR-1' }, { issueIdOrKey: 'SQR-1', cloudId: SITE_ID, fields: ['summary', 'status'], extra: 1 }, { issueIdOrKey: 'SQR-1', cloudId: 'c2' }, { issueIdOrKey: 'OTHER-1' }, { issueIdOrKey: '10036' }, { issueIdOrKey: 'PROJB-2' }, {}],
  searchJiraIssuesUsingJql: [{ jql: 'status = Done ORDER BY created DESC' }, { jql: '' }, { jql: 'summary ~ "order by milk"', maxResults: 500, cloudId: SITE_ID }, { jql: 'x'.repeat(4_001) }, { jql: 'a', fields: ['summary'], maxResults: 0 }],
  listJiraIssueComments: [{ issueIdOrKey: 'SQR-1' }, { issueIdOrKey: 'SQR-1', maxResults: 5, startAt: 10, orderBy: '-created' }, { issueIdOrKey: 'SQR-1', maxResults: 99, startAt: -1, orderBy: 'bad' }, { issueIdOrKey: 'NOPE-1' }],
  atlassianUserInfo: [{}, { anything: 1 }],
  getAccessibleAtlassianResources: [{}],
  issue_read: [{ method: 'get', owner: 'owner', repo: 'app', issue_number: 7 }, { method: 'get', owner: 'OWNER', repo: 'APP', issue_number: 7 }, { method: 'get_comments', owner: 'owner', repo: 'app', issue_number: 7, perPage: 99, page: 2 }, { method: 'get_labels', owner: 'owner', repo: 'app', issue_number: 7 }, { method: 'get', owner: 'other', repo: 'app', issue_number: 7 }, { method: 'get', owner: 'owner', repo: 'app', issue_number: 0 }, { method: 'get', owner: 'o/x', repo: 'app', issue_number: 1 }],
  search_issues: [{ query: 'is:open bug' }, { query: 'bug repo:owner/app' }, { query: 'bug repo:other/x' }, { query: 'bug org:owner' }, { query: 'bug -repo:owner/app' }, { query: 'bug repo:"owner/app"' }, { query: '' }, { query: 'bug', owner: 'owner', repo: 'app', perPage: 500, sort: 'created', order: 'desc', page: 3 }, { query: 'bug', owner: 'nope', repo: 'x' }],
};

const ODD: Record<string, Record<string, unknown>> = {
  nothing: {},
  notJson: { content: [{ type: 'text', text: 'not json' }] },
  twoBlocks: { content: [{ type: 'text', text: '{}' }, { type: 'text', text: '[]' }] },
};
/** Per system: its own vendor's recorded shapes, the other vendor's issue answer, and shapes no reader knows. */
const SHAPES: Record<'jira' | 'github', Record<string, Record<string, unknown>>> = {
  jira: { ...Object.fromEntries(Object.entries(atlassianV2).map(([k, v]) => [`atlassianV2.${k}`, v as Record<string, unknown>])), 'githubMcp.issue': githubMcp.issue as Record<string, unknown>, ...ODD },
  github: { ...Object.fromEntries(Object.entries(githubMcp).map(([k, v]) => [`githubMcp.${k}`, v as Record<string, unknown>])), 'atlassianV2.issue': atlassianV2.issue as Record<string, unknown>, ...ODD },
};
const ALL_SHAPES: Record<string, Record<string, unknown>> = { ...SHAPES.jira, ...SHAPES.github };

const OPTS = { none: undefined, bound: { vendorBindsTenant: true, soleSite: SITE_ID }, boundElsewhere: { vendorBindsTenant: true, soleSite: 'c2' } };

/** One line per answer (`<key>\t<compact JSON>`), so a changed answer is one changed line in the diff. */
function record(): string[] {
  const out: string[] = [];
  const line = (key: string, v: unknown): void => {
    out.push(`${key}\t${JSON.stringify(v)}`);
  };
  for (const system of ['jira', 'github'] as const) {
    // GitHub's projectors take no options; Jira's lean on the tenant proof.
    const opts = system === 'jira' ? OPTS : { none: undefined };
    for (const tool of boundToolNames(system)) {
      const b = bindingFor(system, tool)!;
      line(`${system}/${tool} disclosure`, b.disclosure);
      // Every distinct argument object a binding prepares is answered with every shape (once, whatever asked for it).
      const answered = new Set<string>();
      for (const [l, linked] of SETS[system]) {
        for (const [i, args] of ASKS[tool]!.entries()) {
          const prepared = b.bindArgs(args, linked);
          line(`${system}/${tool} ask ${i} linked ${l}`, prepared);
          if (!prepared.ok || answered.has(JSON.stringify(prepared))) continue;
          answered.add(JSON.stringify(prepared));
          for (const [name, shape] of Object.entries(SHAPES[system])) for (const [o, x] of Object.entries(opts)) line(`${system}/${tool} ask ${i} linked ${l} answer ${name} opts ${o}`, b.project(shape, prepared, x));
        }
      }
    }
  }
  for (const [name, shape] of Object.entries(ALL_SHAPES)) for (const system of ['jira', 'github', null] as const) line(`readPayload ${name} system ${String(system)}`, readPayload(shape, 'the tracker', system));
  return out;
}

describe('crew#2011: the Jira and GitHub bindings answer exactly what main answered', () => {
  it('every outgoing argument object, refusal and projected answer equals the golden recorded on main', async () => {
    await expect(`${record().join('\n')}\n`).toMatchFileSnapshot('./fixtures/pm/bindings-golden-2547289d.txt');
  });

  it('the golden is not vacuous: every bound tool, and both issue_read methods, answered items for some recorded shape', () => {
    const lines = record();
    const answered = (prefix: string): boolean => lines.some((l) => l.startsWith(prefix) && l.includes(' answer ') && /\t\{"ok":true,"items":\[\{/.test(l));
    for (const system of ['jira', 'github'] as const) for (const tool of boundToolNames(system)) expect({ tool, answered: answered(`${system}/${tool} `) }).toEqual({ tool, answered: true });
    // The comments method of issue_read (ask 2) is answered on its own, not only the issue read.
    expect(lines.some((l) => l.startsWith('github/issue_read ask 2 ') && l.includes(' answer githubMcp.comments ') && l.includes('"comments":[{'))).toBe(true);
  });
});
