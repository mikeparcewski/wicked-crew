// crew#2011 P1 (DES-2011 §1.2, §10): a PM system is a PROFILE, and the gate reads the profile registry. A profile the
// gate has never seen (a fake on the `gitlab` system, which ships none) is registered, bound and read through the real
// PmGate with no gate edit: only `profiles/index.ts` names it. Its tools are stored under ITS OWN policy version, so a
// stored binding of another version is not in force.

import { describe, expect, it, vi } from 'vitest';

import { McpServerConfigSchema } from '../src/api/mcp.js';
import type { McpRegistryFile } from '../src/mcp/registry-store.js';
import { recordShapeProblem } from '../src/mcp/registry.js';
import { pmOf, trackerIdOf, trackerLinkIdOf } from '../src/knowledge/registry/entry.js';
import { bindingFor, bindingInForce, bindingOnSave, bindingPolicy, boundToolNames, vendorBindsTenant } from '../src/knowledge/trackers/bindings.js';
import { PmGate } from '../src/knowledge/trackers/gate-pm.js';
import { pmEntriesOf } from '../src/knowledge/trackers/set.js';

const fake = vi.hoisted(() => {
  const text = (v: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });
  // A self-contained profile: plain data and pure functions, as DES-2011 §1.2 has it. Version 3, so the policy
  // string is read from the profile, never from a global.
  const profile = {
    system: 'gitlab' as const,
    version: 3,
    tenant: { proof: 'origin' as const },
    bindings: [
      {
        system: 'gitlab' as const,
        tool: 'get_work_item',
        disclosure: 'rows' as const,
        bindArgs(args: Record<string, unknown>, linked: ReadonlyArray<{ trackerId: string; tenant: string; key: string }>) {
          const t = linked.find((x) => x.key === args['project']);
          if (t === undefined) return { ok: false as const, code: 'outside_linked_set', reason: 'not linked' };
          return { ok: true as const, args: { project: t.key, iid: Number(args['iid']) }, tenant: t.tenant, trackers: [t] };
        },
        project(result: Record<string, unknown>, prepared: { trackers: Array<{ trackerId: string; key: string }>; args: Record<string, unknown> }) {
          const block = (result['content'] as Array<{ text: string }>)[0]!;
          const item = JSON.parse(block.text) as { iid: number; title: string };
          return { ok: true as const, items: [{ trackerId: prepared.trackers[0]!.trackerId, ref: `${prepared.trackers[0]!.key}#${item.iid}`, value: { title: item.title } }], next: null };
        },
      },
    ],
  };
  // A second fake whose tenant is a call argument, proven only on its vendor's own https server.
  const argProfile = { system: 'ado' as const, version: 1, tenant: { proof: 'arg' as const, arg: 'org', vendorOrigins: ['https://vendor.example'] }, bindings: [] };
  return { profile, argProfile, text };
});

vi.mock('../src/knowledge/trackers/profiles/index.js', () => ({ PROFILES: Object.freeze([fake.profile, fake.argProfile]) }));

const P = 'proj_p';
const SRC = '11111111-0000-4000-8000-00000000f001';
const stamp = '2026-11-28T00:00:00.000Z';

function registry(policy: string, tool = 'get_work_item'): McpRegistryFile {
  const trackerId = trackerIdOf(SRC, 'gitlab.example', 'grp/sub/app');
  return {
    version: 1,
    servers: [
      {
        id: SRC,
        name: 'gl',
        kind: 'mcp-stdio',
        command: '/bin/echo',
        args: [],
        url: null,
        auth: { ref: 'env:PM_X', env: 'T' },
        pm: { system: 'gitlab' },
        enabled: true,
        health: { state: 'ok', consecutiveFailures: 0, checkedAt: stamp, lastError: null },
        registeredAt: stamp,
        updatedAt: stamp,
        agents: { see: true, query: true, projects: [P], everyProject: false },
        tools: [
          {
            name: tool,
            description: null,
            inputSchema: { type: 'object' },
            outputSchema: null,
            annotations: { readOnlyHint: true },
            classOverride: null,
            enabled: true,
            schemaHash: 'h1',
            observedSchemaHash: 'h1',
            present: true,
            disclosure: { class: 'rows', schemaHash: 'h1' },
            binding: { policy, schemaHash: 'h1' },
          },
        ],
        trackers: [{ id: trackerId, tenant: 'gitlab.example', tenantLabel: null, siteHost: null, key: 'grp/sub/app', label: 'app', links: [{ id: trackerLinkIdOf(trackerId, { kind: 'project', id: P }), target: { kind: 'project', id: P }, linkedAt: stamp, linkedBy: 'local' }] }],
      },
    ],
  } as unknown as McpRegistryFile;
}

function gateOver(file: McpRegistryFile, sent: Array<{ tool: string; args: unknown }>): PmGate {
  return new PmGate({
    store: { read: async () => file },
    secret: async () => 'not-a-real-credential',
    record: { append: async () => undefined },
    audit: { record: () => undefined },
    schedulers: { for: () => ({ admit: async () => ({ done: () => undefined }) }) } as never,
    invoke: (async (_config: unknown, _secret: unknown, tool: string, args: unknown) => {
      sent.push({ tool, args });
      return fake.text({ iid: 7, title: 'a fake item' });
    }) as never,
  });
}

const scope = { unit: { runId: 'run-x', ord: 1, attempt: 1, phase: 'build', seat: 'claude' }, projectId: P, repoId: null };

describe('crew#2011 P1: the gate reads the profile registry', () => {
  it('a profile the gate has never seen is a PM system: its entry is read, its tools bound by its own version', () => {
    expect(bindingFor('gitlab', 'get_work_item')).not.toBeNull();
    expect(boundToolNames('gitlab')).toEqual(['get_work_item']);
    expect(bindingPolicy({ system: 'gitlab', tool: 'get_work_item' })).toBe('gitlab/get_work_item@3');
    expect(bindingOnSave('gitlab', { name: 'get_work_item', schemaHash: 'h1' })).toEqual({ policy: 'gitlab/get_work_item@3', schemaHash: 'h1' });
    const [e] = pmEntriesOf(registry('gitlab/get_work_item@3'));
    expect(e?.system).toBe('gitlab');
    expect(bindingInForce('gitlab', e!.record.tools[0]!)).not.toBeNull();
    // A system with no profile is still no PM system.
    expect(bindingFor('jira', 'getJiraIssue')).toBeNull();
  });

  it('an agent reads through the real PmGate: bound, called, projected and enveloped, with no gate edit', async () => {
    const sent: Array<{ tool: string; args: unknown }> = [];
    const file = registry('gitlab/get_work_item@3');
    const gate = gateOver(file, sent);
    const [e] = pmEntriesOf(file);
    const r = await gate.unitCall(scope, e!, 'get_work_item', { project: 'grp/sub/app', iid: 7, extra: 'dropped' }, 'call-1');
    expect(r).toMatchObject({ ok: true, isError: false, answer: { system: 'gitlab', tool: 'get_work_item', count: 1, items: [{ ref: 'grp/sub/app#7', title: 'a fake item' }] } });
    expect(sent).toEqual([{ tool: 'get_work_item', args: { project: 'grp/sub/app', iid: 7 } }]);
  });

  it('a stored binding of another version of the profile is not in force (STALE READS): nothing is sent', async () => {
    const sent: Array<{ tool: string; args: unknown }> = [];
    const file = registry('gitlab/get_work_item@1');
    const [e] = pmEntriesOf(file);
    const r = await gateOver(file, sent).unitCall(scope, e!, 'get_work_item', { project: 'grp/sub/app', iid: 7 }, 'call-2');
    expect(r).toMatchObject({ ok: true, isError: true, answer: { refused: 'tool_unbound' } });
    expect(sent).toEqual([]);
  });

  it('a tool the profile does not bind, stored with a plausible policy string, is not in force: nothing is sent', async () => {
    const sent: Array<{ tool: string; args: unknown }> = [];
    const file = registry('gitlab/delete_work_item@3', 'delete_work_item');
    const [e] = pmEntriesOf(file);
    expect(bindingPolicy({ system: 'gitlab', tool: 'delete_work_item' })).toBe('gitlab/delete_work_item@none');
    const r = await gateOver(file, sent).unitCall(scope, e!, 'delete_work_item', { project: 'grp/sub/app', iid: 7 }, 'call-3');
    expect(r).toMatchObject({ ok: true, isError: true, answer: { refused: 'tool_unbound' } });
    expect(sent).toEqual([]);
  });

  it('registration and a stored record admit the systems with a profile, and only those', () => {
    const body = (system: unknown) => ({ name: 'gl', kind: 'mcp-stdio', command: '/bin/echo', args: [], pm: { system } });
    expect(McpServerConfigSchema.safeParse(body('gitlab')).success).toBe(true);
    // jira has no profile in this registry: refused at registration, on disk, and by pmOf.
    for (const bad of ['jira', 'linear', 42]) expect(McpServerConfigSchema.safeParse(body(bad)).success).toBe(false);
    const rec = registry('gitlab/get_work_item@3').servers[0]!;
    expect(recordShapeProblem(rec)).toBeNull();
    for (const bad of ['jira', 'linear', 42, null]) expect(recordShapeProblem({ ...rec, pm: { system: bad } })).toBe('a pm marker naming a system this release does not govern');
    expect(pmOf({ kind: 'mcp-stdio', pm: { system: 'jira' } })).toBeNull();
    expect(pmOf({ kind: 'mcp-stdio', pm: { system: 'gitlab' } })).toEqual({ system: 'gitlab' });
  });

  it("the vendor proves the tenant only for an `arg` profile, on its own https origin, with no userinfo", () => {
    const http = (url: string) => ({ kind: 'mcp-http', url });
    expect(vendorBindsTenant(http('https://vendor.example/mcp'), 'ado')).toBe(true);
    expect(vendorBindsTenant(http('http://vendor.example/mcp'), 'ado')).toBe(false);
    expect(vendorBindsTenant(http('https://u:p@vendor.example/mcp'), 'ado')).toBe(false);
    expect(vendorBindsTenant(http('https://other.example/mcp'), 'ado')).toBe(false);
    expect(vendorBindsTenant({ kind: 'mcp-stdio', url: 'https://vendor.example/mcp' }, 'ado')).toBe(false);
    // An `origin` profile, and a system with no profile (Atlassian's own server included), prove nothing this way.
    expect(vendorBindsTenant(http('https://vendor.example/mcp'), 'gitlab')).toBe(false);
    expect(vendorBindsTenant(http('https://mcp.atlassian.com/v1/mcp'), 'jira')).toBe(false);
  });
});
