// crew#2011 P1 (DES-2011 §6 STALE READS): moving the Jira and GitHub bindings into profiles is a no-op for every
// registry already on disk. The fixture is a registry.json written by crew's own save route on main 2547289d
// (McpRegistry.preview + save; the binding is stamped by bindingOnSave at src/mcp/registry.ts:448), with every Jira and
// GitHub tool name crew calls or refuses. Green on main; it must stay green, unchanged, through the profile move.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { McpRegistryFile } from '../src/mcp/registry-store.js';
import { bindingFor, bindingInForce, bindingOnSave, bindingPolicy, boundToolNames } from '../src/knowledge/trackers/bindings.js';
import { pmEntriesOf } from '../src/knowledge/trackers/set.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FILE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'registry-main-2547289d.json'), 'utf8')) as McpRegistryFile;

const BOUND: Record<string, string[]> = {
  jira: ['getJiraIssue', 'searchJiraIssuesUsingJql', 'listJiraIssueComments', 'atlassianUserInfo', 'getAccessibleAtlassianResources'],
  github: ['issue_read', 'search_issues'],
};

describe('crew#2011 P1: stored bindings written by main stay in force', () => {
  const entries = pmEntriesOf(FILE);

  it('both entries are read as PM entries of their system', () => {
    expect(entries.map((e) => [e.name, e.system])).toEqual([['jira', 'jira'], ['github', 'github']]);
  });

  it('every bound tool stored by main is in force, under the same policy string; every other tool is unbound', () => {
    for (const e of entries) {
      for (const t of e.record.tools) {
        const want = BOUND[e.system]!.includes(t.name);
        expect({ tool: t.name, inForce: bindingInForce(e.system, t) !== null }).toEqual({ tool: t.name, inForce: want });
        expect(t.binding ?? null).toEqual(want ? { policy: `${e.system}/${t.name}@1`, schemaHash: t.schemaHash } : null);
        // A re-save stamps the same policy: nothing stored goes stale on the next save either.
        expect(bindingOnSave(e.system, { name: t.name, schemaHash: t.schemaHash! })).toEqual(want ? t.binding : null);
      }
    }
  });

  it('the bound tool lists and their policies are exactly main\'s', () => {
    for (const system of ['jira', 'github'] as const) {
      expect(boundToolNames(system)).toEqual(BOUND[system]);
      for (const tool of BOUND[system]!) expect(bindingPolicy(bindingFor(system, tool)!)).toBe(`${system}/${tool}@1`);
    }
    // crew#2011 G1: gitlab is new, so it has no stored binding from main to keep in force; its own are version 1.
    expect(boundToolNames('gitlab')).toEqual(['get_work_item', 'list_work_items']);
    // crew#2011 A2: ado is new too.
    expect(boundToolNames('ado')).toEqual(['wit_work_item', 'search_workitem']);
  });
});
