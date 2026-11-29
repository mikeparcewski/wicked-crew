// crew#2011 P4 (DES-2011 §10, §6 IDENTITY REUSE): how a PR names a tracker's issues is the PROFILE's `link`, and two
// reference families never share one key. The registry here holds a fake key-family profile (`gitlab` labels it; its
// keys read `KAN-7`, as Linear's do) in place of the real GitLab profile, beside the real GitHub and Jira ones. RED before P4:
// - deliver-text named Jira's title key and `Tracks:` line itself, so the fake's refs never reached the PR;
// - a fake key-family tracker could be linked beside Jira's with the same key, and a launch read `SQR-1` as Jira's;
// - the crew#1377 marker knew GitHub's forms only, so a quoted `Fixes a/b/c#1` (a GitLab subgroup path), a GitLab
//   issue URL or an `implements #9` reached the published text unmarked. (crew never read `a/b/c#1` as a reference:
//   `issueRefs` gives none before and after, pinned below as a guard.)

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { CLOSING_REFERENCE_MARKER, composeDeliverText, type DeliverTextFacts, issueRefs, quoteClosingReferences } from '../src/core/deliver-text.js';
import { trackerIdOf, trackerLinkIdOf } from '../src/knowledge/registry/entry.js';
import { resolveLinkedIssues } from '../src/core/linked-issues.js';
import { candidatesFor, jiraRefs, pmRegistered, type PmRef, takenRef } from '../src/knowledge/trackers/issues.js';
import { PROFILES } from '../src/knowledge/trackers/profiles/index.js';
import { registerTrackerRoutes } from '../src/knowledge/trackers/routes.js';
import { pmEntriesOf, type TrackerSetEntry } from '../src/knowledge/trackers/set.js';
import type { McpRegistryFile } from '../src/mcp/registry-store.js';

vi.mock('../src/knowledge/trackers/profiles/index.js', async (importOriginal) => {
  const real = (await importOriginal()) as { PROFILES: ReadonlyArray<Record<string, unknown>> };
  const jira = real.PROFILES.find((p) => p['system'] === 'jira')!;
  // Not a publish target: only its references and links are under test.
  const rest: Record<string, unknown> = { ...jira };
  delete rest['publish'];
  const fake = {
    ...rest,
    system: 'gitlab',
    bindings: [],
    picker: {
      ...(jira['picker'] as Record<string, unknown>),
      tools: ['find_team'],
      lookup: async (_io: unknown, _tenant: string, key: string) => ({ ok: true, key, label: `${key} team`, tenantLabel: null }),
      structure: async () => ({ issueTypes: [], states: [], fields: [] }),
    },
    link: {
      family: 'key',
      isRef: (ref: string) => /^[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,9}$/.test(ref),
      titleKey: true,
      trackLine: (refs: readonly string[]) => `Linear: ${refs.join(' ')}`,
      bareAs: false,
    },
  };
  // The fake takes the place of the real GitLab profile (crew#2011 G1), so `gitlab` names this fake alone.
  return { ...real, PROFILES: Object.freeze([...real.PROFILES.filter((p) => p['system'] !== 'gitlab'), fake]) };
});

const HERE = dirname(fileURLToPath(import.meta.url));
const P = 'proj_p';
const SITE = '11111111-2222-4333-8444-555555555555';
const GL = '11111111-0000-4000-8000-00000000f004';
const stamp = '2026-11-28T00:00:00.000Z';

const facts = (intent: string, trackerRefs: DeliverTextFacts['trackerRefs']): DeliverTextFacts => ({ runId: 'r1', intent, workflowId: 'bug-fix', repoRef: 'c', runUrl: null, source: 'run', phases: [], checks: null, checksNote: null, verdicts: [], ...(trackerRefs !== undefined ? { trackerRefs } : {}) });

describe('crew#2011 P4: a PR names a tracker issue as its profile links it', () => {
  it("a fake key-family profile's ref leads the title and rides its own line, after Jira's, with no deliver-text edit", () => {
    const t = composeDeliverText(facts('Fix the export', [{ system: 'jira', ref: 'PROJA-1' }, { system: 'gitlab', ref: 'KAN-7' }, { system: 'gitlab', ref: 'not a key' }]));
    expect(t.title).toBe('PROJA-1 KAN-7 chore: Fix the export');
    expect(t.body).toContain('Tracks: PROJA-1 (Jira)\n\nLinear: KAN-7\n\n## Run');
    expect(t.body).not.toContain('not a key');
  });

  it('`fixes a/b/c#1` (a subgroup path) is never read as `b/c#1`, and its closing word is marked in the published intent', () => {
    // crew reads no reference out of it (a guard: this already held before P4)...
    for (const intent of ['Fixes a/b/c#1', 'fixes: x/a/b/c#1', 'see a/b/c#1']) expect([intent, issueRefs(intent, 'c')]).toEqual([intent, { fixes: [], refs: [] }]);
    // ...and the intent crew publishes never hands a forge `Fixes a/b/c#1` to read as `b/c#1` (RED before P4: the
    // crew#1377 marker knew `owner/repo#N` only).
    const t = composeDeliverText(facts('Fixes a/b/c#1', undefined));
    expect(t.body).not.toMatch(/^Fixes /m);
    expect(t.body).toContain(`Fixes${CLOSING_REFERENCE_MARKER} a/b/c#1`);
    expect(issueRefs('fixes #618/#619 and owner/c#5', 'c')).toEqual({ fixes: ['#618', '#619', 'owner/c#5'], refs: [] });
  });
});

describe('crew#2011 P4 (coord ruling: one marker list for every forge): a quoted closing clause GitLab would act on is marked', () => {
  const M = CLOSING_REFERENCE_MARKER;
  // Each row: the text, the word that must carry the marker. RED before P4: the crew#1377 list knew GitHub's forms only.
  const cases: Array<[string, string, string]> = [
    ['multi-segment path', 'Fixes a/b/c#1', 'Fixes'],
    ['GitLab issue URL', 'Closes https://gitlab.example.com/grp/sub/app/-/issues/9', 'Closes'],
    ['GitLab work item URL', 'resolves https://gitlab.example.com/grp/app/-/work_items/12', 'resolves'],
    ['implement', 'we implement #9 here', 'implement'],
    ['implements', 'Implements: #9', 'Implements'],
    ['implemented', 'implemented #9 already', 'implemented'],
    ['implementing', 'Implementing grp/sub/app#9', 'Implementing'],
    // Review round 1 (codex P2): an instance on an explicit port, and a GitHub Enterprise or legacy GitLab issue URL.
    ['GitLab issue URL on a port', 'Closes https://gitlab.example.com:8443/grp/app/-/issues/9', 'Closes'],
    ['GitLab work item URL on a port', 'fixes http://10.0.0.5:8080/grp/app/-/work_items/3', 'fixes'],
    ['GitHub Enterprise issue URL', 'Resolves https://ghe.example.com/o/r/issues/5', 'Resolves'],
    ['GitLab legacy issue URL', 'closes https://gitlab.example.com/grp/sub/app/issues/7', 'closes'],
  ];
  for (const [label, text, word] of cases) {
    it(`${label}: \`${text}\``, () => {
      expect(quoteClosingReferences(text)).toContain(`${word}${M}`);
      // Idempotent, and the text reads the same once the mark is taken out.
      expect(quoteClosingReferences(quoteClosingReferences(text))).toBe(quoteClosingReferences(text));
      expect(quoteClosingReferences(text).split(M).join('')).toBe(text);
    });
  }

  it("GitHub's forms are marked as before, and prose with no reference is left alone", () => {
    expect(quoteClosingReferences('Fixes #3, closes owner/repo#4, resolves https://github.com/o/r/issues/5')).toBe(`Fixes${M} #3, closes${M} owner/repo#4, resolves${M} https://github.com/o/r/issues/5`);
    for (const text of ['we implement the export', 'implements a/b/c', 'fixes https://gitlab.example.com/grp/app/-/merge_requests/3', 'closes https://example.com/-/issues', 'fixes https://example.com:8443/', 'closes https://ghe.example.com/o/r/pull/5']) expect(quoteClosingReferences(text)).toBe(text);
  });
});

describe('crew#2011 P4: two key families never share one key (409 tracker_key_ambiguous)', () => {
  function registry(): McpRegistryFile {
    const file = JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'registry-main-2547289d.json'), 'utf8')) as { servers: Array<Record<string, unknown>> };
    const jira = file.servers.find((s) => s['name'] === 'jira')!;
    const id = trackerIdOf(String(jira['id']), SITE, 'SQR');
    jira['trackers'] = [{ id, tenant: SITE, tenantLabel: null, siteHost: null, key: 'SQR', label: 'SQR', links: [{ id: trackerLinkIdOf(id, { kind: 'project', id: P }), target: { kind: 'project', id: P }, linkedAt: stamp, linkedBy: 'local' }] }];
    file.servers.push({
      ...jira,
      id: GL,
      name: 'gl',
      pm: { system: 'gitlab' },
      tools: [],
      trackers: [],
    });
    return file as unknown as McpRegistryFile;
  }

  it('a key-family tracker with a key another family links to the same project is refused; elsewhere, or another key, links', async () => {
    let file = registry();
    const app = Fastify({ logger: false });
    registerTrackerRoutes(app, {
      store: { read: async () => file, mutate: async (fn: (f: McpRegistryFile) => unknown) => fn(file) } as never,
      pm: { personCall: async () => ({ ok: false, code: 'x', reason: 'x' }), personOp: async () => ({ ok: false, code: 'x', reason: 'x' }), vendorRead: async () => ({ ok: false, code: 'x', reason: 'x' }), trackerSet: async () => [] } as never,
      projects: { get: async (id: string) => ({ id, name: id, status: 'active' }), repos: async () => [], ofRepo: async () => [], allRepos: async () => ['r'] },
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
    } as never);
    await app.ready();
    const link = (key: string, target: { kind: 'project' | 'repo'; id: string }) => app.inject({ method: 'POST', url: '/api/v1/tracker-links', payload: { source: 'gl', tenant: 'gl.example', key, target } });
    const same = await link('SQR', { kind: 'project', id: P });
    expect(same.statusCode, same.body).toBe(409);
    expect(same.json()).toEqual({ code: 'tracker_key_ambiguous', error: "jira already links SQR to this project, so a reference like SQR-1 would name an issue of both: gl cannot link SQR here" });
    expect(file.servers.find((s) => s.name === 'gl')!.trackers ?? []).toEqual([]);
    expect((await link('OTHER', { kind: 'project', id: P })).statusCode).toBe(201);
    expect((await link('SQR', { kind: 'project', id: 'proj_q' })).statusCode).toBe(201);
    await app.close();
    file = registry();
  });

  it('the refusal is decided on the registry inside the locked write, and allows the same system and another target (review round 1)', async () => {
    // What the route reads before the lock has no Jira link; the write sees one (a link that landed in between).
    const stale = registry();
    stale.servers.find((s) => s.name === 'jira')!.trackers = [];
    let file = registry();
    // A second source of the same system, in both reads.
    for (const f of [stale, file]) f.servers.push({ ...f.servers.find((s) => s.name === 'gl')!, id: '11111111-0000-4000-8000-00000000f005', name: 'gl2' });
    let mutated = 0;
    const app = Fastify({ logger: false });
    registerTrackerRoutes(app, {
      store: { read: async () => stale, mutate: async (fn: (f: McpRegistryFile) => unknown) => { mutated++; return fn(file); } } as never,
      pm: { personCall: async () => ({ ok: false, code: 'x', reason: 'x' }), personOp: async () => ({ ok: false, code: 'x', reason: 'x' }), vendorRead: async () => ({ ok: false, code: 'x', reason: 'x' }), trackerSet: async () => [] } as never,
      projects: { get: async (id: string) => ({ id, name: id, status: 'active' }), repos: async () => [], ofRepo: async () => [], allRepos: async () => ['r'] },
      audit: { record: () => undefined },
      actorOf: () => ({ id: 'local', kind: 'human', trust: 'admin' }),
    } as never);
    await app.ready();
    const link = (source: string, key: string, target: { kind: 'project' | 'repo'; id: string }) => app.inject({ method: 'POST', url: '/api/v1/tracker-links', payload: { source, tenant: 'gl.example', key, target } });
    const raced = await link('gl', 'SQR', { kind: 'project', id: P });
    expect([raced.statusCode, raced.json().code, mutated]).toEqual([409, 'tracker_key_ambiguous', 1]);
    // Another target kind (the run's repo) is not this project: it links, and launch reports the pair as ambiguous.
    expect((await link('gl', 'SQR', { kind: 'repo', id: 'r' })).statusCode).toBe(201);
    // The same system twice is not two families: gl2 links what gl links.
    expect((await link('gl', 'KAN', { kind: 'project', id: 'proj_q' })).statusCode).toBe(201);
    expect((await link('gl2', 'KAN', { kind: 'project', id: 'proj_q' })).statusCode).toBe(201);
    await app.close();
    file = registry();
  });

  it('a launch reads a key across every key family: two families linking SQR is ambiguous, never a guess', () => {
    const entries = pmEntriesOf(registry());
    expect([...pmRegistered(entries).jiraKeys]).toEqual(['SQR']);
    // Every key-family tracker's key is a reference key (so `KAN-1` is read), not Jira's alone.
    const glEntries = pmEntriesOf({ ...registry(), servers: registry().servers.map((s) => (s.name === 'gl' ? { ...s, trackers: [{ id: trackerIdOf(GL, 'gl.example', 'KAN'), tenant: 'gl.example', tenantLabel: null, siteHost: null, key: 'KAN', label: 'KAN', links: [] }] } : s)) } as McpRegistryFile);
    expect([...pmRegistered(glEntries).jiraKeys].sort()).toEqual(['KAN', 'SQR']);
    const row = (system: 'jira' | 'gitlab', source: string): TrackerSetEntry => ({ sourceId: source, source, system, trackerId: `t-${system}`, tenant: system === 'jira' ? SITE : 'gl.example', tenantLabel: null, siteHost: null, key: 'SQR', label: 'SQR', via: [{ kind: 'project' }] });
    const cands = candidatesFor({ system: 'jira', ref: 'SQR-1', key: 'SQR', number: 1, source: null }, [row('jira', 'jira'), row('gitlab', 'gl')], null);
    expect(cands.map((c) => c.system)).toEqual(['jira', 'gitlab']);
  });

  it('a launch with only a key-family source other than Jira reads its key and records a closing address (review round 1)', async () => {
    const asked: string[] = [];
    const pm = {
      systems: new Set(['gitlab']),
      jiraKeys: pmRegistered(pmEntriesOf({ ...registry(), servers: registry().servers.filter((s) => s.name === 'gl').map((s) => ({ ...s, trackers: [{ id: trackerIdOf(GL, 'gl.example', 'KAN'), tenant: 'gl.example', tenantLabel: null, siteHost: null, key: 'KAN', label: 'KAN', links: [] }] })) } as McpRegistryFile)).jiraKeys,
      read: async (refs: readonly PmRef[]) => refs.map((r) => { asked.push(r.ref); return { issue: { ref: r.ref, resolved: true, title: 't' }, text: `### ${r.ref}: t`, address: { trackerId: 't-gl', source: 'gl', system: 'gitlab' as const, ref: r.ref, asked: r.ref } }; }),
    };
    const out = await resolveLinkedIssues('Fix KAN-7 now', undefined, 'r', async () => { throw new Error('gh is never asked'); }, [], pm);
    expect(asked).toEqual(['KAN-7']);
    expect(out.addresses).toEqual([{ trackerId: 't-gl', source: 'gl', system: 'gitlab', ref: 'KAN-7', asked: 'KAN-7', closing: true }]);
    // Closing comes from the profile's declared title key, not from the key syntax (review round 2): a key-family
    // profile whose PR title does not name the issue does not claim to close it.
    const link = PROFILES.find((x) => x.system === 'gitlab')!.link as { titleKey: boolean };
    link.titleKey = false;
    try {
      const plain = await resolveLinkedIssues('Compare KAN-7', undefined, 'r', async () => { throw new Error('gh is never asked'); }, [], pm);
      expect(plain.addresses?.map((a) => a.closing)).toEqual([false]);
    } finally {
      link.titleKey = true;
    }
  });

  it('a key qualified by a dotted tenant is read whole, never as a source named after its last label (review round 1)', () => {
    expect(jiraRefs('see gl@gl.example:KAN-7', new Set(['KAN']))).toEqual([{ system: 'jira', ref: 'gl@gl.example:KAN-7', key: 'KAN', number: 7, source: 'gl', tenant: 'gl.example' }]);
    // A tenant past the 64-character bound is no reference at all, never `com:KAN-7` (review round 2).
    expect(jiraRefs(`gl@${'a'.repeat(60)}.example.com:KAN-7`, new Set(['KAN']))).toEqual([]);
    expect(jiraRefs('gl.example.com:KAN-7 and x.KAN-8', new Set(['KAN']))).toEqual([]);
  });

  it('the reference the picker and the action list hand out names that tracker alone when another key-family tracker shares its key (review round 2)', () => {
    const row = (system: 'jira' | 'gitlab', source: string, tenant: string, key: string): TrackerSetEntry => ({ sourceId: source, source, system, trackerId: `t-${source}-${key}`, tenant, tenantLabel: null, siteHost: null, key, label: key, via: [{ kind: 'project' }] });
    const set = [row('jira', 'jira', SITE, 'SQR'), row('gitlab', 'gl', 'gl.example', 'SQR'), row('gitlab', 'gl', 'gl.example', 'KAN'), row('gitlab', 'gl2', 'gl.example', 'KAN'), row('gitlab', 'gl', 'gl.example', 'ONE')];
    const keys = new Set(set.map((t) => t.key));
    for (const t of set) {
      const ref = takenRef(t, set, `${t.key}-3`);
      if (t.key === 'ONE') expect(ref).toBe('ONE-3');
      const parsed = jiraRefs(ref, keys);
      expect([ref, parsed.length]).toEqual([ref, 1]);
      expect([ref, candidatesFor(parsed[0]!, set, null).map((c) => c.trackerId)]).toEqual([ref, [t.trackerId]]);
    }
  });
});
