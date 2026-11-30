// crew#1901 (t21 Jira leg, step B "Link a tracker"): what Atlassian's v2 MCP server answered live on 2026-11-30.
//
// tests/fixtures/pm/atlassian-v2-live-2026-11-30.json holds, verbatim and with nothing that names the site, account or
// token: each picker operation as the server's `discover` described it (its inputs), executeRead's inputSchema, and the
// refusal every Jira read got while the organization had API-token sign-in off. The picker sends each operation only
// inputs the server names, and the refusal says where an admin turns API-token sign-in on.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type { PersonRead, PickerIo } from '../src/knowledge/trackers/binding-kit.js';
import { jiraProfile } from '../src/knowledge/trackers/profiles/jira.js';
import { atlassianV2, SITE_ID } from './fixtures/pm/recorded-shapes.js';

interface LiveOp { executeCall: string; inputs: Array<{ name: string; required: boolean }> }
const LIVE = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pm', 'atlassian-v2-live-2026-11-30.json'), 'utf8'),
) as { discoverOperations: Record<string, LiveOp>; refusal: Record<string, unknown>; answers: Record<'listJiraProjects' | 'listJiraStatuses', Record<string, unknown>> };

const text = (v: unknown): Record<string, unknown> => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });

/** A picker io whose ops answer from `answers` (by operation), recording each op's name and inputs. */
function io(answers: Record<string, Record<string, unknown>>): { io: PickerIo; ops: Array<{ name: string; inputs: Record<string, unknown> }> } {
  const ops: Array<{ name: string; inputs: Record<string, unknown> }> = [];
  const read = (r: Record<string, unknown> | undefined): PersonRead => (r === undefined ? { ok: false, code: 'tool_missing', reason: 'no answer' } : { ok: true, result: r });
  return {
    ops,
    io: {
      source: 'jira',
      call: async (tool) => read(tool === 'getAccessibleAtlassianResources' ? atlassianV2.resources : undefined),
      op: async (name, _tenant, inputs) => {
        ops.push({ name, inputs });
        return read(answers[name]);
      },
    },
  };
}

/** The inputs an operation got that the live server does not name, and the required ones it did not get. */
function offSchema(name: string, inputs: Record<string, unknown>): { unknown: string[]; missing: string[] } {
  const live = LIVE.discoverOperations[name];
  if (live === undefined) throw new Error(`no live schema for ${name}`);
  // cloudId goes beside name and inputs (executeRead's own field), not inside them.
  const names = new Set(live.inputs.map((i) => i.name).filter((n) => n !== 'cloudId'));
  return {
    unknown: Object.keys(inputs).filter((k) => !names.has(k)),
    missing: live.inputs.filter((i) => i.required && i.name !== 'cloudId' && !(i.name in inputs)).map((i) => i.name),
  };
}

const PROJECTS = text({ values: [{ key: 'KAN', name: 'KAN project' }], total: 1, isLast: true, startAt: 0 });

describe('the Jira picker sends each operation the inputs the live v2 server names (crew#1901)', () => {
  it('a project search sends listJiraProjects `query`, the input the server takes', async () => {
    const { io: x, ops } = io({ listJiraProjects: PROJECTS });
    await jiraProfile.picker.list(x, 'KAN', {}, null);
    const sent = ops.find((o) => o.name === 'listJiraProjects');
    expect(sent?.inputs).toMatchObject({ query: 'KAN' });
    expect(offSchema('listJiraProjects', sent!.inputs)).toEqual({ unknown: [], missing: [] });
  });

  it("a key's lookup searches by that key the same way", async () => {
    const { io: x, ops } = io({ listJiraProjects: PROJECTS });
    const found = await jiraProfile.picker.lookup(x, SITE_ID, 'KAN');
    expect(found).toMatchObject({ ok: true, key: 'KAN' });
    for (const o of ops.filter((y) => y.name === 'listJiraProjects')) {
      expect(o.inputs).toMatchObject({ query: 'KAN' });
      expect(offSchema('listJiraProjects', o.inputs)).toEqual({ unknown: [], missing: [] });
    }
  });

  it("a project's structure asks listJiraStatuses in mode project, by projectKey", async () => {
    // An issue type in the answer, so the fields read runs too and all three operations are checked.
    const { io: x, ops } = io({ listJiraProjectIssueTypesMetadata: text({ issueTypes: [{ id: '10001', name: 'Task' }] }) });
    await jiraProfile.picker.structure(x, SITE_ID, 'KAN');
    expect(ops.map((o) => o.name)).toEqual(['listJiraProjectIssueTypesMetadata', 'listJiraStatuses', 'getJiraIssueTypeMetaWithFields']);
    const st = ops.find((o) => o.name === 'listJiraStatuses');
    expect(st?.inputs).toEqual({ mode: 'project', projectKey: 'KAN' });
    for (const o of ops) expect(offSchema(o.name, o.inputs), o.name).toEqual({ unknown: [], missing: [] });
  });
});

describe('the live answers, after the organization turned API-token sign-in on, read as the picker shows them (crew#1901)', () => {
  it("the project search's answer lists KAN", async () => {
    const { io: x } = io({ listJiraProjects: LIVE.answers.listJiraProjects });
    const page = await jiraProfile.picker.list(x, 'KAN', {}, null);
    expect(page.ok && page.rows.map((r) => r.key)).toEqual(['KAN']);
  });

  it("a project's states carry the category the live answer gives (`category`, not `statusCategory`)", async () => {
    const { io: x } = io({ listJiraStatuses: LIVE.answers.listJiraStatuses });
    const s = await jiraProfile.picker.structure(x, SITE_ID, 'KAN');
    expect(s.states).toEqual([
      { name: 'To Do', category: 'todo' },
      { name: 'In Review', category: 'doing' },
      { name: 'In Progress', category: 'doing' },
      { name: 'Done', category: 'done' },
    ]);
  });
});

describe('the refusal of an organization with API-token sign-in off names where an admin turns it on (crew#1901)', () => {
  it('the picker says to turn on API token in Atlassian Administration, not "its other words are not shown"', async () => {
    const { io: x } = io({ listJiraProjects: LIVE.refusal });
    const page = await jiraProfile.picker.list(x, '', {}, null);
    expect(page.ok).toBe(false);
    const reason = page.ok ? '' : page.reason;
    expect(reason).toContain('Atlassian Administration > Connectors > Atlassian MCP server > Authentication > API token');
    expect(reason).not.toContain('Please ask your organization admin');
  });
});
