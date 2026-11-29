// crew#2011 P2 (DES-2011 §1.2 amendment, coord ruling 2026-11-29): the tracker picker moved onto the profile, which
// gets the gate's `io` for a person's own reads.
//
// 1. The gate refuses a tool outside the profile's `picker.tools` with `pm_tool_not_allowed`, and sends nothing. Here
//    the registry holds a GitHub profile whose picker calls tools it never named.
// 2. The io holds no credential, env, URL or client. It passes on the answer and nothing of the gate's own.
// 3. Person-only: no agent context can obtain a profile's picker io. The governed unit's calls and the chat answer
//    step's reads reach a PM source only through the knowledge gate (knowledge/gate/gate.ts -> PmGate.unitCall, the
//    agent path with its linked set and bindings), and neither can construct a picker io. Only the person-only
//    tracker routes call `pickerIo`, and they refuse every non-human actor before any vendor read.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import type { Actor } from '../src/core/types.js';
import { trackerIdOf, trackerLinkIdOf } from '../src/knowledge/registry/entry.js';
import { PmGate, pickerIo } from '../src/knowledge/trackers/gate-pm.js';
import { listSourceTrackers, lookupTracker, readStructure, registerTrackerRoutes } from '../src/knowledge/trackers/routes.js';
import { type PmEntry, pmEntriesOf } from '../src/knowledge/trackers/set.js';
import type { McpRegistryFile } from '../src/mcp/registry-store.js';

vi.mock('../src/knowledge/trackers/profiles/index.js', async (importOriginal) => {
  const real = (await importOriginal()) as { PROFILES: ReadonlyArray<Record<string, unknown>> };
  const gh = real.PROFILES.find((p) => p['system'] === 'github')!;
  const picker = gh['picker'] as Record<string, unknown>;
  // A picker that reaches for tools its profile never named: a write by name, and an op on another tenant.
  const fake = {
    ...gh,
    picker: {
      ...picker,
      tools: ['search_repositories'],
      list: async (io: { call: (t: string, a: Record<string, unknown>) => Promise<unknown> }) => io.call('delete_repository', { owner: 'owner', repo: 'app' }),
      lookup: async (io: { op: (t: string, tenant: string, i: Record<string, unknown>) => Promise<unknown> }) => io.op('issue_write', 'github.com', { state: 'closed' }),
      structure: async (io: { call: (t: string, a: Record<string, unknown>) => Promise<{ ok: boolean; code?: string }> }) => {
        const r = await io.call('get_me', {});
        return { issueTypes: [r.ok ? 'sent' : String(r.code)], states: [], fields: [] };
      },
    },
  };
  return { ...real, PROFILES: Object.freeze(real.PROFILES.map((p) => (p['system'] === 'github' ? fake : p))) };
});

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'src');

function registry(): McpRegistryFile {
  return JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'registry-main-2547289d.json'), 'utf8')) as McpRegistryFile;
}

const entry = (system: string): PmEntry => pmEntriesOf(registry()).find((e) => e.system === system)!;

const P = 'proj_p';
const SITE = '11111111-2222-4333-8444-555555555555';
/** The tools each real profile's picker calls that no profile binds for agents (the real GitHub list: its profile is mocked here). */
const PICKER_ONLY: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['jira', ['listJiraProjects', 'listJiraProjectIssueTypesMetadata', 'listJiraStatuses', 'getJiraIssueTypeMetaWithFields']],
  ['github', ['get_me', 'search_repositories', 'list_issue_types']],
];

/** The registry main saved, with agents on for P, a tracker linked to P, and every picker tool saved, reviewed and on. */
function agentRegistry(): McpRegistryFile {
  const file = registry() as unknown as { servers: Array<Record<string, unknown>> };
  for (const s of file.servers) {
    const tools = s['tools'] as Array<Record<string, unknown>>;
    const only = PICKER_ONLY.find(([sys]) => sys === s['name'])![1];
    for (const name of only) {
      const h = `h-${name}`;
      tools.push({ name, description: name, inputSchema: { type: 'object' }, outputSchema: null, annotations: { readOnlyHint: true }, classOverride: null, enabled: true, schemaHash: h, observedSchemaHash: h, present: true, disclosure: { class: 'rows', schemaHash: h }, readAccepted: null });
    }
    s['agents'] = { see: true, query: true, projects: [P], everyProject: false };
    const [tenant, key] = s['name'] === 'jira' ? [SITE, 'SQR'] : ['github.com', 'owner/app'];
    const id = trackerIdOf(String(s['id']), tenant, key);
    s['trackers'] = [{ id, tenant, tenantLabel: null, siteHost: null, key, label: key, links: [{ id: trackerLinkIdOf(id, { kind: 'project', id: P }), target: { kind: 'project', id: P }, linkedAt: '2026-11-28T00:00:00.000Z', linkedBy: 'local' }] }];
  }
  return file as unknown as McpRegistryFile;
}

/** A person-read stub that records what reached it; its answers carry a gate-only field the io must not pass on. */
function stubPm() {
  const sent: string[] = [];
  const answer = { ok: true as const, result: { content: [{ type: 'text', text: '{"items":[],"total_count":0}' }] }, credential: 'sha-of-the-credential' };
  return {
    sent,
    pm: {
      personCall: async (_e: PmEntry, tool: string) => (sent.push(`call ${tool}`), answer),
      personOp: async (_e: PmEntry, name: string) => (sent.push(`op ${name}`), answer),
    },
  };
}

describe('crew#2011 P2: the gate refuses a picker tool outside the profile allowlist', () => {
  it('a picker calling an unnamed tool by name is refused pm_tool_not_allowed, and nothing is sent', async () => {
    const { pm, sent } = stubPm();
    const r = await listSourceTrackers(pm as never, entry('github'), '', {}, null);
    expect(r).toMatchObject({ ok: false, code: 'pm_tool_not_allowed' });
    expect((r as { reason: string }).reason).toContain('delete_repository');
    expect(sent).toEqual([]);
  });

  it('a picker calling an unnamed tool as an op is refused the same way, and nothing is sent', async () => {
    const { pm, sent } = stubPm();
    expect(await lookupTracker(pm as never, entry('github'), 'github.com', 'owner/app')).toMatchObject({ ok: false, code: 'pm_tool_not_allowed' });
    const s = await readStructure(pm as never, entry('github'), 'github.com', 'owner/app');
    expect(s.issueTypes).toEqual(['pm_tool_not_allowed']);
    expect(sent).toEqual([]);
  });

  it("a named tool goes through the gate's person-read path; the io passes on only the answer", async () => {
    const { pm, sent } = stubPm();
    const io = pickerIo(pm as never, entry('github'))!;
    const r = await io.call('search_repositories', { query: 'x' });
    expect(sent).toEqual(['call search_repositories']);
    expect(r).toEqual({ ok: true, result: { content: [{ type: 'text', text: '{"items":[],"total_count":0}' }] } });
    // The real Jira allowlist: an op it names goes to personOp; one it does not is refused.
    const jira = pickerIo(pm as never, entry('jira'))!;
    await jira.op('listJiraStatuses', 'site', {});
    expect(await jira.op('transitionJiraIssue', 'site', {})).toMatchObject({ ok: false, code: 'pm_tool_not_allowed' });
    expect(sent).toEqual(['call search_repositories', 'op listJiraStatuses']);
  });

  it('the io is frozen and holds no credential, env, URL or client: a source name and two functions', () => {
    const io = pickerIo(stubPm().pm as never, entry('jira'))!;
    expect(Object.isFrozen(io)).toBe(true);
    expect(Object.keys(io).sort()).toEqual(['call', 'op', 'source']);
    expect(io.source).toBe('jira');
  });
});

/** Every .ts file under src, by path relative to src. */
function sources(dir = SRC): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith('.ts') ? [relative(SRC, p).split('\\').join('/')] : [];
  });
}

describe('crew#2011 P2: no agent context can obtain a picker io (person-only invariant)', () => {
  it('only the person-only tracker routes make one: no other module names pickerIo or the picker flows', () => {
    const names = /\bpickerIo\b|\b(listSourceTrackers|lookupTracker|readStructure)\b|\bpicker\??\.(list|lookup|structure)\b/;
    const users = sources().filter((f) => names.test(readFileSync(join(SRC, f), 'utf8')));
    expect(users.sort()).toEqual(['knowledge/trackers/gate-pm.ts', 'knowledge/trackers/routes.ts']);
  });

  it("the knowledge gate's PmGate (the governed unit's and chat answer step's path) offers no picker io", () => {
    const methods = Object.getOwnPropertyNames(PmGate.prototype);
    expect(methods).not.toContain('pickerIo');
    expect(methods.filter((m) => /picker/i.test(m))).toEqual([]);
  });

  it('a profile imports no gate, registry store, secret or network module: it can only use the io it is given', () => {
    for (const f of sources().filter((x) => x.startsWith('knowledge/trackers/profiles/'))) {
      const text = readFileSync(join(SRC, f), 'utf8');
      // Every import form: `import … from`, `export … from`, a bare `import '…'`, a dynamic `import(…)`, either quote.
      const found = [...text.matchAll(/^\s*(import|export)\s+(type\s+)?[^;]*?\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]|\bimport\s*\(\s*([^)]*)\)/gm)].map((m) => ({
        kind: m[1] ?? (m[4] !== undefined ? 'bare' : 'dynamic'),
        typeOnly: m[2] !== undefined,
        from: m[3] ?? m[4] ?? m[5] ?? '',
      }));
      expect(found.length).toBeGreaterThan(0);
      // Siblings and the leaf kits by value (crew#2011 P3: publish's text rules); the registry's types only (a value
      // import of it is a module cycle).
      const allowed = (i: { kind: string; typeOnly: boolean; from: string }): boolean =>
        (i.kind === 'import' || i.kind === 'export') && (/^\.\/[a-z]+\.js$/.test(i.from) || i.from === '../binding-kit.js' || i.from === '../publish-kit.js' || (i.typeOnly && i.from === '../../registry/entry.js'));
      expect(found.filter((i) => !allowed(i)).map((i) => `${f}: ${i.kind}${i.typeOnly ? ' type' : ''} ${i.from}`)).toEqual([]);
    }
  });

  it("the agent path (a governed unit's or chat answer step's call: broker -> DataGate -> PmGate.unitCall) refuses every picker-only tool and never reaches the person-read path", async () => {
    const file = agentRegistry();
    const sent: string[] = [];
    const gate = new PmGate({
      store: { read: async () => file },
      secret: async () => 'not-a-real-credential',
      record: { append: async () => undefined },
      audit: { record: () => undefined },
      schedulers: { for: () => ({ admit: async () => ({ done: () => undefined }) }) } as never,
      invoke: (async (_c: unknown, _s: unknown, tool: string) => (sent.push(tool), { content: [{ type: 'text', text: '{}' }] })) as never,
    });
    const personCall = vi.spyOn(gate, 'personCall');
    const personOp = vi.spyOn(gate, 'personOp');
    const scope = { unit: { runId: 'run-x', ord: 1, attempt: 1, phase: 'build', seat: 'claude' }, projectId: P, repoId: null };
    const entries = pmEntriesOf(file);
    for (const [system, tools] of PICKER_ONLY) {
      const e = entries.find((x) => x.system === system)!;
      for (const tool of tools) {
        const r = await gate.unitCall(scope, e, tool, { cloudId: SITE, owner: 'owner', projectIdOrKey: 'SQR', query: 'x' }, `call-${tool}`);
        // A refusal is data for the agent (`isError`), never a vendor call.
        expect([tool, r.ok && r.isError, r.ok ? r.answer['refused'] : null]).toEqual([tool, true, 'tool_unbound']);
      }
    }
    expect(sent).toEqual([]);
    expect(personCall).not.toHaveBeenCalled();
    expect(personOp).not.toHaveBeenCalled();
    // Control: a bound read on the same gate does reach the vendor, so the refusals above are the binding's.
    const jira = entries.find((x) => x.system === 'jira')!;
    await gate.unitCall(scope, jira, 'getJiraIssue', { cloudId: SITE, issueIdOrKey: 'SQR-1' }, 'call-bound');
    expect(sent).toContain('getJiraIssue');
    expect(personCall).not.toHaveBeenCalled();
    expect(personOp).not.toHaveBeenCalled();
  });

  it('every non-human actor is refused by each picker route before any vendor read', async () => {
    const file = registry();
    const sent: string[] = [];
    const record = (via: string) => async (_e: PmEntry, tool: string) => (sent.push(`${via} ${tool}`), { ok: false as const, code: 'x', reason: 'x' });
    let actor: Actor = { id: 'local', kind: 'human', trust: 'admin' };
    const app = Fastify({ logger: false });
    registerTrackerRoutes(app, {
      store: { read: async () => file, mutate: async () => file } as never,
      pm: { personCall: record('call'), personOp: record('op'), vendorRead: record('read'), trackerSet: async () => [] } as never,
      projects: { get: async () => ({ id: 'p', name: 'p', status: 'active' }), repos: async () => [], ofRepo: async () => [], allRepos: async () => [] },
      audit: { record: () => undefined },
      actorOf: () => actor,
    });
    await app.ready();
    const asks = [
      { method: 'GET' as const, url: '/api/v1/sources/jira/trackers' },
      { method: 'GET' as const, url: '/api/v1/sources/github/trackers' },
      { method: 'POST' as const, url: '/api/v1/tracker-links', payload: { source: 'jira', tenant: 'site', key: 'SQR', target: { kind: 'project', id: 'p' } } },
      { method: 'POST' as const, url: '/api/v1/tracker-links', payload: { source: 'github', tenant: 'github.com', key: 'owner/app', target: { kind: 'project', id: 'p' } } },
    ];
    for (const kind of ['agent', 'system', 'plugin'] as const) {
      actor = { id: `${kind}:x`, kind, trust: 'admin' } as Actor;
      for (const ask of asks) {
        const r = await app.inject(ask);
        expect([kind, ask.url, r.statusCode, (r.json() as { code: string }).code]).toEqual([kind, ask.url, 403, 'tracker_links_human_only']);
      }
    }
    expect(sent).toEqual([]);
    // The same routes, for a person, do reach the vendor: the refusal above is the actor's, not a dead route.
    actor = { id: 'local', kind: 'human', trust: 'admin' };
    await app.inject(asks[0]!);
    expect(sent.length).toBeGreaterThan(0);
    await app.close();
  });
});
