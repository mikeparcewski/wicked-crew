// crew#2011 P4 (DES-2011 §10, §6 IDENTITY REUSE): how a PR names a tracker's issues is the PROFILE's `link`, and two
// reference families never share one key. The registry here holds a fake key-family profile (`gitlab` labels it; its
// keys read `KAN-7`, as Linear's do) beside the real GitHub and Jira ones. RED before P4:
// - deliver-text named Jira's title key and `Tracks:` line itself, so the fake's refs never reached the PR;
// - a fake key-family tracker could be linked beside Jira's with the same key, and a launch read `SQR-1` as Jira's;
// - `fixes a/b/c#1` (a GitLab subgroup path) was read as GitHub's `b/c#1`, and closed that repository's issue.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { CLOSING_REFERENCE_MARKER, composeDeliverText, type DeliverTextFacts, issueRefs, quoteClosingReferences } from '../src/core/deliver-text.js';
import { trackerIdOf, trackerLinkIdOf } from '../src/knowledge/registry/entry.js';
import { candidatesFor, pmRegistered } from '../src/knowledge/trackers/issues.js';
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
  return { ...real, PROFILES: Object.freeze([...real.PROFILES, fake]) };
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
    for (const text of ['we implement the export', 'implements a/b/c', 'fixes https://gitlab.example.com/grp/app/-/merge_requests/3', 'closes https://example.com/-/issues']) expect(quoteClosingReferences(text)).toBe(text);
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
});
