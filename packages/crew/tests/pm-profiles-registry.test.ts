// crew#2011 P1: the profile registry itself. It loads in any import order (a DAG: binding-kit <- profiles <- index <-
// bindings), under vitest and under plain Node ESM; it is frozen all the way down; and a malformed list throws when it
// loads rather than binding something crew did not intend.

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { vendorBindsTenant } from '../src/knowledge/trackers/bindings.js';
import { checkProfiles, PROFILES } from '../src/knowledge/trackers/profiles/index.js';
import type { PmProfile } from '../src/knowledge/trackers/profiles/types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TRACKERS = join(HERE, '..', 'src', 'knowledge', 'trackers');
const FIRST = ['profiles/jira.ts', 'profiles/github.ts', 'profiles/gitlab.ts', 'profiles/ado.ts', 'profiles/index.ts', 'bindings.ts', 'binding-kit.ts', '../registry/entry.ts'];

describe('crew#2011 P1: the profile registry', () => {
  it.each(FIRST)('loads with %s imported first (vitest)', async (first) => {
    vi.resetModules();
    await import(pathToFileURL(join(TRACKERS, first)).href);
    const idx = (await import('../src/knowledge/trackers/profiles/index.js')) as { PROFILES: readonly PmProfile[] };
    const b = (await import('../src/knowledge/trackers/bindings.js')) as typeof import('../src/knowledge/trackers/bindings.js');
    expect(idx.PROFILES.map((p) => p.system)).toEqual(['github', 'jira', 'gitlab', 'ado']);
    expect(b.boundToolNames('jira')).toHaveLength(5);
  });

  it('loads with each module imported first under plain Node ESM', () => {
    for (const first of FIRST) {
      const code = `await import(${JSON.stringify(pathToFileURL(join(TRACKERS, first)).href)}); const { PROFILES } = await import(${JSON.stringify(pathToFileURL(join(TRACKERS, 'profiles/index.ts')).href)}); process.stdout.write(PROFILES.map((p) => p.system).join(','));`;
      const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: join(HERE, '..'), encoding: 'utf8', timeout: 30_000 });
      expect({ first, out }).toEqual({ first, out: 'github,jira,gitlab,ado' });
    }
  });

  it('is frozen all the way down', () => {
    expect(Object.isFrozen(PROFILES)).toBe(true);
    for (const p of PROFILES) {
      expect([p.system, Object.isFrozen(p), Object.isFrozen(p.tenant), Object.isFrozen(p.bindings), p.bindings.every((b) => Object.isFrozen(b))]).toEqual([p.system, true, true, true, true]);
      if (p.tenant.proof === 'arg') expect(Object.isFrozen(p.tenant.vendorOrigins)).toBe(true);
    }
    const jira = PROFILES.find((p) => p.system === 'jira')!;
    expect(() => (jira.tenant as unknown as { vendorOrigins: string[] }).vendorOrigins.push('https://evil.example')).toThrow();
    expect(vendorBindsTenant({ kind: 'mcp-http', url: 'https://evil.example/mcp' }, 'jira')).toBe(false);
  });

  const VERBS = { read: { tool: 't' }, search: { tool: 'find' }, account: { tool: 'me' }, comment: { tool: 'note' }, transition: { tool: 'close' } };

  it('a malformed list throws when it loads', () => {
    const b = (system: string, tool: string) => ({ system, tool, disclosure: 'rows', bindArgs: () => ({ ok: false, code: 'x', reason: 'x' }), project: () => ({ ok: false, code: 'x', reason: 'x' }) });
    const p = (over: Record<string, unknown> = {}) => ({ system: 'gitlab', version: 1, tenant: { proof: 'origin', host: 'vendor.example' }, bindings: [b('gitlab', 't'), b('gitlab', 'find')], tools: VERBS, actions: {}, picker: { tools: ['list_projects'] }, ...over }) as unknown as PmProfile;
    const verbs = (over: Record<string, unknown>) => ({ tools: { ...VERBS, ...over } });
    expect(() => checkProfiles([p()])).not.toThrow();
    expect(() => checkProfiles(PROFILES)).not.toThrow();
    expect(() => checkProfiles([])).toThrow(/empty/);
    expect(() => checkProfiles([p(), p()])).toThrow(/two profiles/);
    expect(() => checkProfiles([p({ system: 'linear' })])).toThrow(/not a PM system/);
    for (const version of [0, 1.5, -1, Number.NaN]) expect(() => checkProfiles([p({ version })])).toThrow(/version/);
    expect(() => checkProfiles([p({ bindings: [b('jira', 't')] })])).toThrow(/binding of jira/);
    expect(() => checkProfiles([p({ bindings: [b('gitlab', 't'), b('gitlab', 't')] })])).toThrow(/twice/);
    expect(() => checkProfiles([p({ tenant: { proof: 'arg', arg: 'org', vendorOrigins: ['http://vendor.example'] } })])).toThrow(/vendor origins/);
    // An origin proof names its one host: the entry URL's host is no longer read (GitLab proves its host at launch).
    for (const host of [undefined, '', 'not a host']) expect(() => checkProfiles([p({ tenant: { proof: 'origin', host } })])).toThrow(/tenant host is not a host/);
    expect(() => checkProfiles([p({ tenant: { proof: 'arg', arg: '', vendorOrigins: ['https://vendor.example'] } })])).toThrow(/tenant argument/);
    // crew#2011 P2: the picker names its reads, each once, none of them a write verb's.
    for (const tools of [undefined, [], [''], ['a', 'a'], [3]]) expect(() => checkProfiles([p({ picker: { tools } })])).toThrow(/picker tools/);
    expect(() => checkProfiles([p({ picker: { tools: ['list_projects', 'note'] } })])).toThrow(/picker may call its write tool note/);
    expect(() => checkProfiles([p({ picker: { tools: ['list_projects', 'close'] } })])).toThrow(/picker may call its write tool close/);
    // Every verb names a tool; only the transitions list may be an op.
    for (const verb of ['read', 'search', 'account', 'comment', 'transition']) {
      // (crew#2011 A2) The account is optional: a profile with none offers no governed write.
      if (verb === 'account') expect(() => checkProfiles([p(verbs({ [verb]: undefined }))])).not.toThrow();
      else expect(() => checkProfiles([p(verbs({ [verb]: undefined }))])).toThrow(new RegExp(`names no ${verb} tool`));
      expect(() => checkProfiles([p(verbs({ [verb]: { tool: '' } }))])).toThrow(new RegExp(`names no ${verb} tool`));
      expect(() => checkProfiles([p(verbs({ [verb]: { ...VERBS[verb as keyof typeof VERBS], via: 'op' } }))])).toThrow(/always called by name/);
    }
    // Crew's own reads are bound; its writes are not, and no read names a write tool.
    expect(() => checkProfiles([p(verbs({ read: { tool: 'unbound' } }))])).toThrow(/read tool unbound has no binding/);
    expect(() => checkProfiles([p(verbs({ search: { tool: 'unbound' } }))])).toThrow(/search tool unbound has no binding/);
    expect(() => checkProfiles([p(verbs({ comment: { tool: 't' } }))])).toThrow(/write tool t is bound for agents/);
    expect(() => checkProfiles([p(verbs({ transition: { tool: 'find' } }))])).toThrow(/write tool find is bound for agents/);
    expect(() => checkProfiles([p(verbs({ account: { tool: 'note' } }))])).toThrow(/account tool note is a write tool/);
    expect(() => checkProfiles([p({ ...verbs({ transitions: { tool: 'close' } }), actions: { transitionsArgs: () => ({}) } })])).toThrow(/transitions tool close is a write tool/);
    // A transitions list and its arguments come together.
    expect(() => checkProfiles([p(verbs({ transitions: { tool: 'moves', via: 'op' } }))])).toThrow(/transitions with no arguments/);
    expect(() => checkProfiles([p({ actions: { transitionsArgs: () => ({}) } })])).toThrow(/arguments with no list/);
    expect(() => checkProfiles([p({ ...verbs({ transitions: { tool: 'moves', via: 'op' } }), actions: { transitionsArgs: () => ({}) } })])).not.toThrow();
    // crew#2011 P3: publish's create is a write tool (never bound, read or picked), and one publisher at most names no system.
    const publish = (tool: string, named = true) => ({ publish: { named, write: { tool } } });
    expect(() => checkProfiles([p(publish('create'))])).not.toThrow();
    expect(() => checkProfiles([p(publish(''))])).toThrow(/publishes with no create tool/);
    expect(() => checkProfiles([p(publish('t'))])).toThrow(/write tool t is bound for agents/);
    expect(() => checkProfiles([p(publish('me'))])).toThrow(/account tool me is a write tool/);
    expect(() => checkProfiles([p({ ...publish('list_projects'), picker: { tools: ['list_projects'] } })])).toThrow(/picker may call its write tool list_projects/);
    const ado = (named: boolean) => p({ system: 'ado', bindings: [b('ado', 't'), b('ado', 'find')], ...publish('create', named) });
    expect(() => checkProfiles([p(publish('create', false)), ado(false)])).toThrow(/two profiles publish without naming their system/);
    expect(() => checkProfiles([p(publish('create', false)), ado(true)])).not.toThrow();
    // Its issue types are a read, and a create it proves by reading it back needs that read checked first.
    const typed = (tool: string) => p({ publish: { named: true, write: { tool: 'create' }, types: { tool } } });
    expect(() => checkProfiles([typed('types')])).not.toThrow();
    expect(() => checkProfiles([typed('')])).toThrow(/publish types with no tool/);
    expect(() => checkProfiles([typed('create')])).toThrow(/publish types tool create is a write tool/);
    expect(() => checkProfiles([typed('note')])).toThrow(/publish types tool note is a write tool/);
    expect(() => checkProfiles([p({ publish: { named: true, write: { tool: 'create', prove: true, needsRead: false } } })])).toThrow(/proves a create by a read it does not check/);
    expect(() => checkProfiles([p({ publish: { named: true, write: { tool: 'create', prove: true, needsRead: true } } })])).not.toThrow();
    // crew#2011 P4: a link names a known family and its parts are what the deliver text calls.
    const link = (over: Record<string, unknown>) => p({ link: { family: 'key', isRef: () => true, titleKey: true, trackLine: null, bareAs: false, ...over } });
    expect(() => checkProfiles([link({})])).not.toThrow();
    expect(() => checkProfiles([link({ trackLine: () => 'x' })])).not.toThrow();
    for (const over of [{ family: 'id' }, { isRef: /x/ }, { titleKey: 'yes' }, { bareAs: undefined }, { trackLine: 'Tracks' }]) expect(() => checkProfiles([link(over)])).toThrow(/link is not a valid one/);
  });

  it("each real profile's picker and reads name no write tool, and every verb names a tool", () => {
    expect(PROFILES.map((x) => x.system).sort()).toEqual(['ado', 'github', 'gitlab', 'jira']);
    for (const x of PROFILES) {
      const writes = [x.tools.comment.tool, x.tools.transition.tool, ...(x.publish !== undefined ? [x.publish.write.tool] : [])];
      for (const w of writes) expect(typeof w === 'string' && w !== '').toBe(true);
      for (const tool of [...x.picker.tools, x.tools.read.tool, x.tools.search.tool, ...(x.tools.account !== undefined ? [x.tools.account.tool] : []), ...(x.tools.comments !== undefined ? [x.tools.comments.tool] : [])]) expect(writes).not.toContain(tool);
    }
  });
});
