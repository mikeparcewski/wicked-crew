// crew#1838, re-pointed by crew#2011 A2 (DES-2011 §4.4): a launch whose intent names AB#<id> reads that work item into
// the run's linked-issues block through the registered Azure DevOps PM source (Microsoft's @azure-devops/mcp, an
// mcp-stdio source), like every tracker reference: the launch's tracker set, the source's bound read and its projector,
// then the comments for that admitted item. No source registered: the block says "not read: connect Azure DevOps in
// Data sources" (the Q-PM5 wording), and nothing reads it another way. A GitHub repository whose project links Azure
// Boards reads AB# too. A bare #N on an Azure DevOps repository is still never handed to gh, and a pull request named
// as one ("Revise PR #1") is not read as an issue (crew#1840's W2).
//
// The server is tests/fixtures/pm/fake-ado.mjs: the package 2.11.1's own tools/list, and answers as the package writes
// them (the live REST capture of work item 1, tests/fixtures/ado/wi-1-get.json, inside its Spotlighting frame; the
// other answers' provenance is in tests/pm-ado-profile.test.ts). It is started as the real one is
// (`… @azure-devops/mcp@2.11.1 example-org -a pat -d core work-items search`), so crew reads the organization from the
// entry's own arguments. Every call goes through the real DataGate, broker and tracker action routes.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import type { GhExec } from '../src/core/deliver.js';
import { normalizeIssueRef, resolveLinkedIssues, type PmLinkedIssueReader } from '../src/core/linked-issues.js';
import type { McpCallResponse } from '../src/core/types.js';
import { DataGate } from '../src/knowledge/gate/gate.js';
import { SourceReadLog } from '../src/knowledge/gate/record.js';
import { trackerIdOf, trackerLinkIdOf, type StoredTracker } from '../src/knowledge/registry/entry.js';
import { registerTrackerActionRoutes } from '../src/knowledge/trackers/actions.js';
import { bindingFor, bindingPolicy } from '../src/knowledge/trackers/bindings.js';
import { pmRegistered, readPmIssues } from '../src/knowledge/trackers/issues.js';
import { McpBroker } from '../src/mcp/broker.js';
import { McpCallRecordFile } from '../src/mcp/call-records.js';
import { McpRegistry } from '../src/mcp/registry.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import type { SecretStore } from '../src/mcp/secrets.js';
import { SourceCatalogStore } from '../src/sources/store.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_ADO = join(HERE, 'fixtures', 'pm', 'fake-ado.mjs');
const TOOLS = (JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'ado', 'tools-list-subset.json'), 'utf8')) as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools;
const TOKEN = 'ado-fake-0123456789abcdef'; // ggignore: a made-up test value, never a real token
const ADO_ID = '11111111-0000-4000-8000-00000000a001';
const ADO2_ID = '11111111-0000-4000-8000-00000000a002';
const P = 'proj_p';
const ORG = 'example-org';
const TITLE = 'Bug: sum() drops the first element, so sum([1,2,3]) returns 5 and mean() is wrong';
/** The run's repository, in the linked source's own organization. */
const ADO_ORIGIN = `https://dev.azure.com/${ORG}/proj/_git/repo`;
/** The intent the crew#1838 live proof launched (leg 2). */
const LEG2_INTENT = 'In the wicked repo, fix AB#1: sum() in src/math.js returns the wrong total. The work item has the repro and the acceptance criteria.';
/** The revision launch body's problem the live proof sent (leg 3). */
const LEG3_PROBLEM = 'Revise PR #1: add a test in test/math.test.js that sum([0, 2, 3]) is 5 and sum([-1, 1]) is 0 (refs AB#1). Keep src/math.js as it is.';
const stamp = new Date().toISOString();

class NoSecrets implements SecretStore {
  readonly available = true;
  async get(): Promise<string | null> {
    return null;
  }
  async has(): Promise<boolean> {
    return false;
  }
  async set(): Promise<void> {}
  async delete(): Promise<void> {}
}

/** The tools as a person saved them on the source's sheet: the bound reads reviewed `rows`. */
const tools = () =>
  TOOLS.map((t) => {
    const b = bindingFor('ado', t.name);
    return {
      name: t.name,
      description: null,
      inputSchema: t.inputSchema,
      outputSchema: null,
      annotations: { readOnlyHint: true },
      classOverride: null,
      enabled: true,
      schemaHash: `h-${t.name}`,
      observedSchemaHash: `h-${t.name}`,
      present: true,
      disclosure: b !== null ? { class: 'rows', schemaHash: `h-${t.name}` } : null,
      binding: b === null ? null : { policy: bindingPolicy(b), schemaHash: `h-${t.name}` },
    };
  });

function tracker(sourceId: string, tenant: string, key: string, targets: Array<{ kind: 'project' | 'repo'; id: string }>): StoredTracker {
  const id = trackerIdOf(sourceId, tenant, key);
  return { id, tenant, tenantLabel: null, siteHost: null, key, label: key, links: targets.map((t) => ({ id: trackerLinkIdOf(id, t), target: t, linkedAt: stamp, linkedBy: 'local' })) };
}

let base: string;
let mcpDir: string;
let log: string;
let store: McpRegistryStore;
let gate: DataGate;
let broker: McpBroker;

/** The registry: the Azure DevOps source started for `org`, its trackers; a second source when asked. */
function write(trackers: StoredTracker[], opts: { org?: string; second?: StoredTracker[] } = {}): void {
  const common = { url: null, enabled: true, health: { state: 'ok', consecutiveFailures: 0, checkedAt: stamp, lastError: null }, registeredAt: stamp, updatedAt: stamp, auth: { ref: 'env:PM_FAKE', env: 'PERSONAL_ACCESS_TOKEN', encode: 'basic-user' }, pm: { system: 'ado' }, agents: { see: true, query: true, projects: [P], everyProject: false } };
  // Started the way crew reads an organization from (profiles/ado.ts adoLaunchOrg): the package's own bin with the
  // organization first. The bin here is a shim that runs the fake with this node.
  const bin = join(log, 'mcp-server-azuredevops');
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_ADO)} "$@"\n`);
  chmodSync(bin, 0o755);
  const args = (org: string) => [org, '-a', 'pat', '-d', 'core', 'work-items', 'search', '--log', log];
  const servers = [{ ...common, id: ADO_ID, name: 'ado', kind: 'mcp-stdio', command: bin, args: args(opts.org ?? ORG), tools: tools(), trackers }];
  if (opts.second !== undefined) servers.push({ ...common, id: ADO2_ID, name: 'ado2', kind: 'mcp-stdio', command: bin, args: args('contoso'), tools: tools(), trackers: opts.second });
  writeFileSync(join(mcpDir, 'registry.json'), JSON.stringify({ version: 1, servers }));
  for (const f of ['calls.ndjson', 'urlorg', 'commentsfail', 'commentsorg', 'echo']) rmSync(join(log, f), { force: true });
}
const calls = (): Array<{ tool: string; args: Record<string, unknown> }> => (existsSync(join(log, 'calls.ndjson')) ? readFileSync(join(log, 'calls.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; args: Record<string, unknown> }) : []);

const WICKED = (targets: Array<{ kind: 'project' | 'repo'; id: string }> = [{ kind: 'project', id: P }]) => tracker(ADO_ID, ORG, 'wicked', targets);

/** The launch's reader, as the daemon builds it (api/routes.ts `pmIssueReader`). */
async function reader(repoId: string | null = 'r'): Promise<PmLinkedIssueReader> {
  const entries = await gate.pm.entries();
  const { systems, jiraKeys } = pmRegistered(entries);
  return { systems, jiraKeys, read: (refs) => readPmIssues(gate.pm, entries, { projectId: P, repoId }, async () => ['r'], refs, () => gate.pm.entries()) };
}

/** A gh that must never be asked. */
function gh(): { exec: GhExec; calls: string[][] } {
  const seen: string[][] = [];
  return { exec: async (a) => (seen.push(a), { stdout: '', stderr: 'gh must not run', code: 1 }), calls: seen };
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'pm-ado-'));
  mcpDir = join(base, 'mcp');
  log = join(base, 'ado');
  mkdirSync(mcpDir, { recursive: true });
  mkdirSync(log, { recursive: true });
  store = new McpRegistryStore(mcpDir);
  const SCOPES: Record<string, { projectId: string | null; repoId: string | null }> = { 'wmt-p': { projectId: P, repoId: null } };
  const UNIT = { runId: 'run-pm', ord: 1, attempt: 1, phase: 'build', seat: 'claude' };
  gate = new DataGate({
    store,
    catalogs: new SourceCatalogStore(join(mcpDir, 'catalogs')),
    secret: async (ref) => (ref === 'env:PM_FAKE' ? TOKEN : null),
    record: new SourceReadLog(mcpDir, async () => undefined),
    audit: new AuditLog(join(base, 'audit.log'), () => undefined),
    resolver: () => async (json: string) => {
      const s = SCOPES[(JSON.parse(json) as { token: string }).token];
      if (s === undefined) throw new Error('invalid_token: unknown');
      return JSON.stringify({ unit: UNIT, projectId: s.projectId, repoId: s.repoId, codeGraphDb: null });
    },
    lister: () => async (json: string) => {
      const { calls: cs } = JSON.parse(json) as { calls: Array<{ server: string; tool: string }> };
      return JSON.stringify({ unit: UNIT, tools: cs.map((c) => ({ subject: `mcp:${c.server}/${c.tool}`, class: 'read', decision: 'allow', ruleIds: [] })) });
    },
    members: async () => ['r'],
    log: () => undefined,
    deadlineMs: 20_000,
  });
  const registry = new McpRegistry({ store, secrets: new NoSecrets(), probe: async () => ({ ok: false, error: 'no probe' }) as never, discover: () => [] });
  broker = new McpBroker({ registry, engine: () => null, records: new McpCallRecordFile(mcpDir), gate });
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('crew#2011 A2: AB#<id> reads through the registered Azure DevOps source', () => {
  beforeEach(() => write([WICKED()]));

  it("the live proof's intent reads work item 1 into the block: title, state, the description as text, its comments; gh is never asked", async () => {
    const g = gh();
    const r = await resolveLinkedIssues(LEG2_INTENT, '/srv/wicked', 'wicked', g.exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    expect(g.calls).toEqual([]);
    expect(r.issues).toEqual([{ ref: 'AB#1', resolved: true, title: TITLE, chars: expect.any(Number), trackerId: trackerIdOf(ADO_ID, ORG, 'wicked'), source: 'ado', system: 'ado' }]);
    expect(r.block).toContain(`### AB#1: ${TITLE} (To Do)`);
    expect(r.block).toContain('Repro: in src/math.js, sum([1,2,3]) returns 5 instead of 6.');
    expect(r.block).toContain('Acceptance: sum adds every element; an empty array still sums to 0;');
    expect(r.block).not.toMatch(/<p>|<code>|<b>/);
    // Its comments, read for THIS item after it was admitted: the deleted one is not among them.
    expect(r.block).toContain('Comments (1):');
    expect(r.block).toContain('- Test Reviewer: Also mean([]) should be 0.');
    expect(r.block).not.toContain('withdrawn');
    expect(r.addresses).toEqual([expect.objectContaining({ trackerId: trackerIdOf(ADO_ID, ORG, 'wicked'), source: 'ado', system: 'ado', ref: 'AB#1', asked: 'AB#1' })]);
    expect(calls()).toEqual([
      { tool: 'wit_work_item', args: { action: 'get', id: 1, project: 'wicked' } },
      { tool: 'wit_work_item', args: { action: 'list_comments', project: 'wicked', workItemId: 1, top: 20 } },
    ]);
    // The credential never reaches the block, and neither does an e-mail of the item's identities.
    expect(r.block).not.toContain(TOKEN);
    expect(r.block).not.toContain(Buffer.from(`crew:${TOKEN}`).toString('base64'));
    expect(r.block).not.toContain('example.com');
  }, 30_000);

  it('comments that cannot be read are said, never dropped silently; the item is still read', async () => {
    writeFileSync(join(log, 'commentsfail'), '');
    const r = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', gh().exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    expect(r.issues[0]).toMatchObject({ ref: 'AB#1', resolved: true });
    expect(r.block).toContain('_(its comments could not be read)_');
  }, 30_000);

  it('xreview r1 (codex P1, agy P2): comments whose own addresses name another organization are not shown under the admitted item', async () => {
    writeFileSync(join(log, 'commentsorg'), 'contoso');
    const r = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', gh().exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    expect(r.issues[0]).toMatchObject({ ref: 'AB#1', resolved: true });
    expect(r.block).toContain('_(its comments could not be read)_');
    expect(r.block).not.toContain('mean([]) should be 0');
  }, 30_000);

  it('xreview r1 (codex P2+P3) + r2 (codex P1): an answer that echoes the credential, also tag-split and entity-coded, is scrubbed after the HTML is read and still read', async () => {
    writeFileSync(join(log, 'echo'), '');
    const r = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', gh().exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    // The fake answers only a credential sent as base64 of user:token (as the real server's -a pat reads it), and its
    // answer carries both forms: the item is still read whole, and neither form reaches the block.
    expect(r.issues[0]).toMatchObject({ ref: 'AB#1', resolved: true });
    expect(r.block).toContain('Config: "password=');
    expect(r.block).toContain('split ');
    expect(r.block).toContain('coded ');
    expect(r.block).not.toContain('abcd1234');
    expect(r.block).not.toContain(TOKEN);
    expect(r.block).not.toContain(Buffer.from(`crew:${TOKEN}`).toString('base64'));
    expect(r.block).toContain('Comments (1):');
  }, 30_000);

  it('a GitHub repository whose project links Azure Boards reads AB# too (mixed providers)', async () => {
    const g = gh();
    const r = await resolveLinkedIssues('fix AB#1', '/srv/repo', 'repo', g.exec, [], await reader(), { origin: async () => 'https://github.com/o/repo.git' });
    expect(g.calls).toEqual([]);
    expect(r.issues[0]).toMatchObject({ ref: 'AB#1', resolved: true, system: 'ado' });
  }, 30_000);

  it('IDENTITY REUSE: an id of another project of the organization is not read (System.TeamProject)', async () => {
    const r = await resolveLinkedIssues('see AB#2', '/srv/wicked', 'wicked', gh().exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    expect(r.issues[0]).toMatchObject({ ref: 'AB#2', resolved: false, code: 'unavailable', error: expect.stringContaining('outside the projects linked') });
    expect(r.block).not.toContain('Secret item');
    // No comments were read for it.
    expect(calls().map((c) => c.args['action'])).toEqual(['get']);
  }, 30_000);

  it('IDENTITY REUSE: a source whose answers name another organization than it was started for is not read', async () => {
    writeFileSync(join(log, 'urlorg'), 'contoso');
    const r = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', gh().exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    expect(r.issues[0]).toMatchObject({ ref: 'AB#1', resolved: false, code: 'unavailable' });
    expect(r.block).not.toContain(TITLE);
  }, 30_000);

  it('IDENTITY REUSE: a source started for another organization than the linked project\'s is not read', async () => {
    write([WICKED()], { org: 'contoso' });
    const r = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', gh().exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    expect(r.issues[0]).toMatchObject({ ref: 'AB#1', resolved: false, code: 'unavailable' });
  }, 30_000);

  it('no Azure DevOps project linked to the run: not_linked, nothing read', async () => {
    write([tracker(ADO_ID, ORG, 'wicked', [{ kind: 'project', id: 'proj_other' }])]);
    const r = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', gh().exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    expect(r.issues[0]).toMatchObject({ ref: 'AB#1', resolved: false, code: 'not_linked', error: expect.stringContaining(`no project of ${ORG} is linked`) });
    const onGithub = await resolveLinkedIssues('fix AB#1', '/srv/repo', 'repo', gh().exec, [], await reader(), { origin: async () => 'https://github.com/o/repo.git' });
    expect(onGithub.issues[0]).toMatchObject({ ref: 'AB#1', resolved: false, code: 'not_linked', error: expect.stringContaining('no Azure DevOps project is linked') });
    expect(calls()).toEqual([]);
  }, 30_000);

  it('two Azure DevOps projects in the run\'s set: ambiguous, nothing read', async () => {
    write([WICKED()], { second: [tracker(ADO2_ID, 'contoso', 'wicked', [{ kind: 'repo', id: 'r' }])] });
    const r = await resolveLinkedIssues('fix AB#1', '/srv/repo', 'repo', gh().exec, [], await reader(), { origin: async () => 'https://github.com/o/repo.git' });
    expect(r.issues[0]).toMatchObject({ ref: 'AB#1', resolved: false, code: 'ambiguous' });
    expect(calls()).toEqual([]);
  }, 30_000);

  it('R-B (codex, cross-organization delivery): on an Azure DevOps repository, AB# names a work item of the repository\'s own organization', async () => {
    // The linked project is in example-org; the repository is in contoso. The delivered pull request links contoso's
    // AB#1 (core/deliver.ts adoWorkItemIds), so reading example-org's AB#1 would brief the run on another item.
    const r = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', gh().exec, [], await reader(), { origin: async () => 'https://dev.azure.com/contoso/proj/_git/repo' });
    expect(r.issues[0]).toMatchObject({ ref: 'AB#1', resolved: false, code: 'not_linked', error: expect.stringContaining('contoso') });
    expect(r.block).not.toContain(TITLE);
    expect(r.addresses).toBeUndefined();
    expect(calls()).toEqual([]);
    // With both linked, the repository's organization picks its own: one project, read, never ambiguous.
    write([WICKED()], { second: [tracker(ADO2_ID, 'contoso', 'wicked', [{ kind: 'repo', id: 'r' }])] });
    const same = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', gh().exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    expect(same.issues[0]).toMatchObject({ ref: 'AB#1', resolved: true, system: 'ado' });
  }, 30_000);

  it("the live proof's revision launch: \"Revise PR #1 … (refs AB#1)\" reads AB#1 and never reads PR #1 as an issue", async () => {
    const g = gh();
    const r = await resolveLinkedIssues(LEG3_PROBLEM, '/srv/wicked', 'wicked', g.exec, [], await reader(), { origin: async () => ADO_ORIGIN });
    expect(g.calls).toEqual([]);
    expect(r.issues.map((i) => i.ref)).toEqual(['AB#1']);
    expect(r.issues[0]!.resolved).toBe(true);
  }, 30_000);

  it('an exclusion spelled ab#1 leaves AB#1 out, and nothing is read', async () => {
    expect(normalizeIssueRef('ab#01')).toBe('AB#1');
    const r = await resolveLinkedIssues('fix ab#1', '/srv/wicked', 'wicked', gh().exec, ['ab#1'], await reader(), { origin: async () => ADO_ORIGIN });
    expect(r.issues).toEqual([{ ref: 'AB#1', resolved: false, excluded: true, error: 'left out by the launch (excludeLinkedIssues)' }]);
    expect(calls()).toEqual([]);
  });
});

describe('crew#2011 A2: with no Azure DevOps source, AB# is said, never read another way', () => {
  it('no PM source at all, on an Azure DevOps or a GitHub repository: "not read: connect Azure DevOps in Data sources"', async () => {
    for (const origin of [ADO_ORIGIN, 'https://github.com/o/repo.git']) {
      const g = gh();
      const r = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', g.exec, [], undefined, { origin: async () => origin });
      expect(g.calls).toEqual([]);
      expect(r.issues).toEqual([{ ref: 'AB#1', resolved: false, code: 'not_linked', error: 'not read: connect Azure DevOps in Data sources' }]);
      expect(r.block).toContain('### AB#1: not read: connect Azure DevOps in Data sources');
    }
  });

  it('a GitHub source registered but no Azure DevOps one: the same', async () => {
    const r = await resolveLinkedIssues('fix AB#1', '/srv/wicked', 'wicked', gh().exec, [], { systems: new Set(['github']), jiraKeys: new Set(), read: async () => [] }, { origin: async () => ADO_ORIGIN });
    expect(r.issues).toEqual([{ ref: 'AB#1', resolved: false, code: 'not_linked', error: 'not read: connect Azure DevOps in Data sources' }]);
  });

  it('a bare #N on an Azure DevOps repository is not handed to gh; it says how to name a work item', async () => {
    const g = gh();
    const r = await resolveLinkedIssues('fix #2', '/srv/wicked', 'wicked', g.exec, [], undefined, { origin: async () => ADO_ORIGIN });
    expect(g.calls).toEqual([]);
    expect(r.issues).toEqual([{ ref: '#2', resolved: false, error: 'this repository is on Azure DevOps: name a work item as AB#<id>' }]);
  });
});

describe('crew#1838 AB#<id> and PR #N on a GitHub repository', () => {
  const GH_ISSUE = JSON.stringify({ title: 'Crash on empty input', state: 'OPEN', body: 'b', comments: [] });
  const ghWith = (answers: Record<string, string>): { exec: GhExec; calls: string[][] } => {
    const seen: string[][] = [];
    const exec: GhExec = async (args) => {
      seen.push(args);
      const out = answers[args.slice(2, args.indexOf('--json')).join(' ')];
      return out === undefined ? { stdout: '', stderr: 'not found', code: 1 } : { stdout: out, stderr: '', code: 0 };
    };
    return { exec, calls: seen };
  };

  it('a GitHub #N beside an unread AB# is read as before', async () => {
    const g = ghWith({ '541': GH_ISSUE });
    const r = await resolveLinkedIssues('fix #541 (also tracked as AB#1)', '/srv/repo', 'repo', g.exec, [], undefined, { origin: async () => 'https://github.com/o/repo.git' });
    expect(g.calls.map((c) => c.slice(0, 3))).toEqual([['issue', 'view', '541']]);
    expect(r.issues).toEqual([
      { ref: '#541', resolved: true, title: 'Crash on empty input', chars: expect.any(Number) },
      { ref: 'AB#1', resolved: false, code: 'not_linked', error: 'not read: connect Azure DevOps in Data sources' },
    ]);
  });

  it('"Revise PR #1" names a pull request, not issue #1; "PR#1" too; a #1 also named on its own is still read', async () => {
    const g = ghWith({ '1': GH_ISSUE });
    const origin = { origin: async () => 'https://github.com/o/repo.git' };
    expect((await resolveLinkedIssues('Revise PR #1: add a test', '/srv/repo', 'repo', g.exec, [], undefined, origin)).issues).toEqual([]);
    expect((await resolveLinkedIssues('Update pull request #1 and PR#1', '/srv/repo', 'repo', g.exec, [], undefined, origin)).issues).toEqual([]);
    expect(g.calls).toEqual([]);
    const both = await resolveLinkedIssues('Revise PR #1 so it also fixes #1', '/srv/repo', 'repo', g.exec, [], undefined, origin);
    expect(both.issues.map((i) => i.ref)).toEqual(['#1']);
  });
});

describe('crew#2011 A2: an agent reads Azure Boards through the gate, inside its linked projects', () => {
  beforeEach(() => write([WICKED()]));

  const call = async (subject: string, args: Record<string, unknown>): Promise<{ body: McpCallResponse; answer: Record<string, unknown> | null }> => {
    const a = await broker.call({ token: 'wmt-p', subject, args } as never);
    const body = a.body as McpCallResponse;
    const text = (body.result?.['content'] as Array<{ text?: string }> | undefined)?.[0]?.text;
    return { body, answer: text === undefined ? null : (JSON.parse(text) as Record<string, unknown>) };
  };
  const refs = (a: Record<string, unknown> | null): string[] => ((a?.['items'] as Array<{ ref: string }> | undefined) ?? []).map((i) => i.ref);

  it('search_workitem is sent for the linked projects only, and a foreign project\'s result is dropped', async () => {
    const r = await call('mcp:ado/search_workitem', { searchText: 'sum' });
    expect(r.body.outcome, JSON.stringify(r.body)).toBe('ok');
    expect(refs(r.answer)).toEqual(['AB#1']);
    expect(calls().at(-1)).toEqual({ tool: 'search_workitem', args: { searchText: 'sum', project: ['wicked'], top: 20 } });
    expect(JSON.stringify(r.body)).not.toContain('Secret item');
  }, 30_000);

  it('wit_work_item: another action is refused before it is sent; an id of another project is withheld', async () => {
    const my = await call('mcp:ado/wit_work_item', { action: 'my', project: 'wicked' });
    expect(my.answer?.['refused']).toBe('bad_request');
    expect(calls()).toEqual([]);
    const foreign = await call('mcp:ado/wit_work_item', { action: 'get', id: 2, project: 'wicked' });
    expect(foreign.answer?.['refused']).toBe('outside_linked_set');
    expect(calls()).toEqual([{ tool: 'wit_work_item', args: { action: 'get', id: 2, project: 'wicked' } }]);
    expect(JSON.stringify(foreign.body)).not.toContain('Secret item');
    const one = await call('mcp:ado/wit_work_item', { action: 'get', id: 1, project: 'wicked' });
    expect(refs(one.answer)).toEqual(['AB#1']);
  }, 30_000);
});

describe('crew#2011 A2: no governed write on Azure DevOps (its server names no signed-in account)', () => {
  it('a card for AB#1 is refused 409 pm_writes_unavailable, before anything is read or sent', async () => {
    write([WICKED([{ kind: 'project', id: P }, { kind: 'repo', id: 'r' }])]);
    const app = Fastify({ logger: false });
    registerTrackerActionRoutes(app, {
      store,
      pm: gate.pm,
      addresses: { of: async () => [] },
      runScope: async (id) => (id === 'run-pm' ? { projectId: P, repoId: 'r' } : null),
      members: async () => ['r'],
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
      recordDir: join(base, 'actions'),
    });
    await app.ready();
    const r = await app.inject({ method: 'POST', url: '/api/v1/runs/run-pm/tracker-actions', payload: { issue: 'AB#1', comment: 'done' } });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'pm_writes_unavailable', error: expect.stringContaining('names no signed-in account') });
    expect(calls()).toEqual([]);
    await app.close();
  });
});
