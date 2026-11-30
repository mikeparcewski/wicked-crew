// SPDX-License-Identifier: MIT
// crew#2011 G1 (DES-2011 §7.1): GitLab issues as a PM profile, on GitLab's own MCP server (`https://<host>/api/v4/mcp`).
// The tenant is the host and the entry's own server proves it (`ProjectOpts.tenantHost`, set by the gate); the tracker
// key is the project's full path with its subgroups; an item is admitted only by its own webUrl.
//
// The answers keep the exact shape of GitLab's own, captured live on GitLab.com (2026-11-29) through crew's MCP
// inspector on the registered source, with every value from the capture's private group swapped for a synthetic one
// (group path, account, ids, cursors, text): get_work_item.json, list_work_items.json, get_user.json, get_project.json
// and list_projects.json under tests/fixtures/pm/gitlab/ (each tool result as crew received it), access_denied.json
// (list_work_items refused for a token without Namespace: Read) and tools-list-subset.json (the server's input schemas
// for the tools this profile names). The capture's LABELS widget came back empty (crew#2052: [] with a note that it may be
// hidden), so the one label node below is added by hand.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { accountOf } from '../src/knowledge/trackers/actions.js';
import { bindingFor, profileFor, tenantHostOf } from '../src/knowledge/trackers/bindings.js';
import { type LinkedTracker, type PersonRead, pickerCursor, type PickerIo, type Prepared, type ProjectOpts } from '../src/knowledge/trackers/binding-kit.js';
import { gitlabProjectKey, gitlabUrlIdentity } from '../src/knowledge/trackers/profiles/gitlab.js';
import { decodePickerCursor } from '../src/knowledge/trackers/routes.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pm', 'gitlab');
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as Record<string, unknown>;
const CAPTURED = fixture('get_work_item.json');
const CAPTURED_ITEM = JSON.parse((CAPTURED['content'] as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
const SCHEMAS = new Map((fixture('tools-list-subset.json')['tools'] as Array<{ name: string; inputSchema: { properties: Record<string, { enum?: unknown[] }> } }>).map((t) => [t.name, t.inputSchema]));

const HOST = 'gitlab.com';
const KEY = 'acme-group/sub/tracker';
const SUB: LinkedTracker = { trackerId: 'trk_sub', tenant: HOST, key: KEY };
const OTHER_HOST: LinkedTracker = { trackerId: 'trk_self', tenant: 'gitlab.example.org', key: KEY };
const PROVEN: ProjectOpts = { vendorBindsTenant: false, soleSite: null, tenantHost: HOST };
const text = (payload: unknown): Record<string, unknown> => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
/** The captured work item, with fields changed. */
const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ ...CAPTURED_ITEM, ...over });

const get = bindingFor('gitlab', 'get_work_item')!;
const list = bindingFor('gitlab', 'list_work_items')!;
const prep = (b: typeof get, args: Record<string, unknown>, linked: readonly LinkedTracker[] = [SUB]): Extract<Prepared, { ok: true }> => {
  const p = b.bindArgs(args, linked);
  if (!p.ok) throw new Error(`${p.code}: ${p.reason}`);
  return p;
};

describe('crew#2011 G1: GitLab references keep their subgroups', () => {
  it('a project key is the whole path, lower-cased, with every subgroup', () => {
    expect(gitlabProjectKey('Acme-Group/Sub/Tracker')).toBe('acme-group/sub/tracker');
    expect(gitlabProjectKey('only-one-segment')).toBeNull();
    expect(gitlabProjectKey('g/p.git')).toBeNull();
    expect(gitlabProjectKey('g/../p')).toBeNull();
  });

  it('a work item URL names its host, its whole project path and its iid (never sub/project)', () => {
    expect(gitlabUrlIdentity('https://gitlab.com/acme-group/sub/tracker/-/issues/42')).toEqual({ host: HOST, key: 'acme-group/sub/tracker', iid: 42 });
    expect(gitlabUrlIdentity('https://gitlab.com/acme-group/sub/tracker/-/work_items/42#note_1')).toEqual({ host: HOST, key: 'acme-group/sub/tracker', iid: 42 });
    // A broken %-escape in the path is no work item URL (never a thrown URIError).
    expect(gitlabUrlIdentity('https://gitlab.com/acme%ZZ/tracker/-/issues/1')).toBeNull();
    expect(gitlabUrlIdentity('http://gitlab.com/g/p/-/issues/1')).toBeNull();
    expect(gitlabUrlIdentity('https://user:pw@gitlab.com/g/p/-/issues/1')).toBeNull();
    expect(gitlabUrlIdentity('https://gitlab.com/g/p/-/merge_requests/1')).toBeNull();
  });
});

describe('crew#2011 G1: the origin proves the tenant (one mechanism, ProjectOpts.tenantHost)', () => {
  it("the host is the https entry URL's for GitLab, and GitHub's constant for GitHub", () => {
    expect(tenantHostOf({ kind: 'mcp-http', url: 'https://gitlab.com/api/v4/mcp' }, 'gitlab')).toBe(HOST);
    expect(tenantHostOf({ kind: 'mcp-http', url: 'https://GitLab.Example.org/api/v4/mcp' }, 'gitlab')).toBe('gitlab.example.org');
    expect(tenantHostOf({ kind: 'mcp-http', url: 'http://gitlab.com/api/v4/mcp' }, 'gitlab')).toBeNull();
    expect(tenantHostOf({ kind: 'mcp-http', url: 'https://u:p@gitlab.com/api/v4/mcp' }, 'gitlab')).toBeNull();
    expect(tenantHostOf({ kind: 'mcp-http', url: 'https://gitlab.com:8443/api/v4/mcp' }, 'gitlab')).toBeNull();
    expect(tenantHostOf({ kind: 'mcp-stdio', url: null }, 'gitlab')).toBeNull();
    expect(tenantHostOf({ kind: 'mcp-stdio', url: null }, 'github')).toBe('github.com');
    expect(tenantHostOf({ kind: 'mcp-http', url: 'https://mcp.atlassian.com/v1/sse' }, 'jira')).toBeNull();
    expect(profileFor('gitlab')?.tenant).toEqual({ proof: 'origin' });
  });

  it("an answer is shown only when the entry's server is the tracker's host", () => {
    const p = prep(get, { project_id: SUB.key, work_item_iid: 1 });
    expect(get.project(text(item()), p, PROVEN)).toMatchObject({ ok: true, items: [{ trackerId: 'trk_sub', ref: `${KEY}#1` }] });
    for (const opts of [undefined, {}, { tenantHost: null }, { tenantHost: 'gitlab.example.org' }] as Array<ProjectOpts | undefined>) {
      expect(get.project(text(item()), p, opts)).toMatchObject({ ok: false, code: 'outside_linked_set' });
    }
  });

  it('a self-managed tracker is proven by its own host, never by gitlab.com', () => {
    const p = prep(get, { project_id: OTHER_HOST.key, work_item_iid: 1 }, [OTHER_HOST]);
    const self = item({ webUrl: 'https://gitlab.example.org/acme-group/sub/tracker/-/work_items/1' });
    expect(get.project(text(self), p, { tenantHost: 'gitlab.example.org' })).toMatchObject({ ok: true });
    expect(get.project(text(self), p, PROVEN)).toMatchObject({ ok: false, code: 'outside_linked_set' });
    expect(get.project(text(item()), p, { tenantHost: 'gitlab.example.org' })).toMatchObject({ ok: false, code: 'outside_linked_set' });
  });
});

describe('crew#2011 G1: get_work_item is bound to one linked project', () => {
  it('url and group_id are refused, and project_id must be linked', () => {
    expect(get.bindArgs({ url: 'https://gitlab.com/g/p/-/issues/1' }, [SUB])).toMatchObject({ ok: false, code: 'bad_request' });
    expect(get.bindArgs({ group_id: 'made-up-group', work_item_iid: 1 }, [SUB])).toMatchObject({ ok: false, code: 'outside_linked_set' });
    expect(get.bindArgs({ project_id: 'made-up-group/unlinked', work_item_iid: 1 }, [SUB])).toMatchObject({ ok: false, code: 'outside_linked_set' });
    expect(get.bindArgs({ project_id: 'sub/tracker', work_item_iid: 1 }, [SUB])).toMatchObject({ ok: false, code: 'outside_linked_set' });
    expect(get.bindArgs({ project_id: SUB.key, work_item_iid: 0 }, [SUB])).toMatchObject({ ok: false, code: 'bad_request' });
    expect(get.bindArgs({ project_id: SUB.key, work_item_iid: 1 }, [SUB, OTHER_HOST])).toMatchObject({ ok: false, code: 'tracker_key_ambiguous' });
  });

  it('include names notes only, capped; other facets and unknown arguments are refused', () => {
    for (const extra of [{ notes_first: 0 }, { notes_first: '5' }, { notes_after: 9 }, { notes_after: 'x'.repeat(201) }, { notes_after: 'c1', include: [] }]) {
      expect(get.bindArgs({ project_id: SUB.key, work_item_iid: 1, include: ['notes'], ...extra }, [SUB]), JSON.stringify(extra)).toMatchObject({ ok: false, code: 'bad_request' });
    }
    expect(prep(get, { project_id: 'Acme-Group/Sub/Tracker', work_item_iid: 1, include: ['notes'], notes_first: 500 }).args).toEqual({ project_id: SUB.key, work_item_iid: 1, include: ['notes'], notes_first: 20 });
    expect(get.bindArgs({ project_id: SUB.key, work_item_iid: 1, include: ['related_merge_requests'] }, [SUB])).toMatchObject({ ok: false, code: 'bad_request' });
    expect(get.bindArgs({ project_id: SUB.key, work_item_iid: 1, include: ['discussions'] }, [SUB])).toMatchObject({ ok: false, code: 'bad_request' });
    expect(get.bindArgs({ project_id: SUB.key, work_item_iid: 1, related_merge_requests_first: 5 }, [SUB])).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('reads the captured answer as GitLab sent it; another project or iid is refused; system notes are not comments', () => {
    const p = prep(get, { project_id: SUB.key, work_item_iid: 1, include: ['notes'] });
    const ok = get.project(CAPTURED, p, PROVEN);
    expect(ok).toMatchObject({ ok: true, items: [{ trackerId: 'trk_sub', ref: `${KEY}#1`, value: { iid: 1, state: 'open', type: 'Issue', title: 'Sample issue for delivery tests', url: `https://gitlab.com/${KEY}/-/work_items/1` } }] });
    const value = (ok as { items: Array<{ value: Record<string, unknown> }> }).items[0]!.value;
    // Three notes: one system note ("assigned to …"), then the two comments.
    expect(value['comments']).toEqual([{ author: 'gl-user-a', created: '2026-11-29T03:04:24Z', body: 'First sample comment.' }, { author: 'gl-user-a', created: '2026-11-29T03:04:25Z', body: 'Second sample comment.' }]);
    // Author and assignees by username; labels by title from the LABELS widget.
    expect(value).toMatchObject({ author: 'gl-user-a', assignees: ['gl-user-a'], body: expect.stringContaining('Neutral sample text') });
    const widgets = (CAPTURED_ITEM['widgets'] as Array<Record<string, unknown>>).map((w) => (w['type'] === 'LABELS' ? { ...w, labels: { nodes: [{ id: 'gid://gitlab/ProjectLabel/1', title: 'sample' }] } } : w));
    const labelled = get.project(text(item({ widgets })), p, PROVEN) as { items: Array<{ value: Record<string, unknown> }> };
    expect(labelled.items[0]!.value['labels']).toEqual(['sample']);
    expect(get.project(text(item({ webUrl: 'https://gitlab.com/acme-group/unlinked/-/work_items/1' })), p, PROVEN)).toMatchObject({ ok: false, code: 'outside_linked_set' });
    expect(get.project(text(item({ webUrl: `https://gitlab.com/${KEY}/-/work_items/8`, iid: '8' })), p, PROVEN)).toMatchObject({ ok: false, code: 'outside_linked_set' });
    expect(get.project(text(item({ iid: '9' })), p, PROVEN)).toMatchObject({ ok: false, code: 'outside_linked_set' });
    expect(get.project(text({ data: 'not a work item' }), p, PROVEN)).toMatchObject({ ok: false, code: 'unknown_shape' });
  });

  it("a refusal for a missing token permission is a vendor error, without GitLab's words (captured)", () => {
    const p = prep(list, { project_id: SUB.key });
    const r = list.project(fixture('access_denied.json'), p, PROVEN);
    expect(r).toMatchObject({ ok: false, code: 'vendor_error' });
    expect(JSON.stringify(r)).not.toContain('Namespace');
  });

  it("every argument object crew sends fits the server's own captured input schema", () => {
    const gl = profileFor('gitlab')!;
    const t = { tenant: HOST, key: KEY };
    const sent: Array<[string, Record<string, unknown>]> = [
      ['get_work_item', prep(get, gl.issue.readArgs(1, t)).args],
      ['list_work_items', prep(list, gl.issue.searchArgs('sample', t)).args],
      ['get_user', { ...gl.tools.account!.fixed }],
      ['save_note', gl.actions.commentArgs(1, t, 'a comment')],
      ['save_work_item', gl.actions.transitionArgs(1, t, 'closed')],
      ['save_work_item', gl.actions.transitionArgs(1, t, 'opened')],
    ];
    for (const [tool, args] of sent) {
      const props = SCHEMAS.get(tool)!.properties;
      for (const [k, v] of Object.entries(args)) {
        expect([tool, k, k in props]).toEqual([tool, k, true]);
        const allowed = props[k]!.enum;
        if (allowed !== undefined) expect(allowed).toContain(v);
      }
    }
  });
});

describe('crew#2011 G1: list_work_items lists one linked project', () => {
  it('binds project_id, caps first, and admits each item by its own webUrl', () => {
    const p = prep(list, { project_id: SUB.key, first: 500, search: 'made-up', state: 'opened', group_id: undefined });
    expect(p.args).toEqual({ project_id: SUB.key, first: 50, search: 'made-up', state: 'opened' });
    expect(list.bindArgs({ group_id: 'made-up-group' }, [SUB])).toMatchObject({ ok: false, code: 'outside_linked_set' });
    // The captured answer as GitLab sent it: one item, no next page.
    expect(list.project(fixture('list_work_items.json'), p, PROVEN)).toMatchObject({ ok: true, items: [{ trackerId: 'trk_sub', ref: `${KEY}#1`, value: { iid: 1, state: 'open', title: 'Sample issue for delivery tests' } }], next: null });
    const captured = JSON.parse((fixture('list_work_items.json')['content'] as Array<{ text: string }>)[0]!.text) as { work_items: Array<Record<string, unknown>> };
    const row = (over: Record<string, unknown>): Record<string, unknown> => ({ ...captured.work_items[0]!, ...over });
    const answer = { work_items: [row({}), row({ webUrl: 'https://gitlab.com/acme-group/unlinked/-/work_items/3', iid: '3' }), row({ webUrl: `https://evil.example/${KEY}/-/work_items/4`, iid: '4' })], pageInfo: { hasNextPage: true, endCursor: 'c1' } };
    // GitLab's cursor is vendor text and is never passed on to an agent (PmReadEnvelope.next), and no `after` is sent.
    expect(list.project(text(answer), p, PROVEN)).toMatchObject({ ok: true, items: [{ ref: `${KEY}#1` }], next: null });
    // Every argument is bound or refused, never dropped: a filter the binding left out would answer as if applied.
    for (const extra of [{ after: 'c0' }, { author_username: 'gl-user-a' }, { label_name: ['sample'] }, { created_after: '2026-11-30' }, { state: 'merged' }, { types: 'ISSUE' }, { search: 7 }, { first: 0 }, { first: '5' }]) {
      expect(list.bindArgs({ project_id: SUB.key, ...extra }, [SUB]), JSON.stringify(extra)).toMatchObject({ ok: false, code: 'bad_request' });
    }
    expect(prep(list, { project_id: SUB.key, types: ['ISSUE'], first: 3 }).args).toEqual({ project_id: SUB.key, first: 3, types: ['ISSUE'] });
    expect(list.project(text({ unexpected: 1 }), p, PROVEN)).toMatchObject({ ok: false, code: 'unknown_shape' });
    expect(list.project(text({ nodes: [row({})] }), p, PROVEN)).toMatchObject({ ok: false, code: 'unknown_shape' });
  });
});

describe('crew#2052: labels GitLab may have hidden are never read as certain', () => {
  // GitLab's MCP server answered the captured item's LABELS widget with `nodes: []` although the issue has a label, with
  // no refusal; a token's grants can hide labels and the answer cannot tell that from "none". The empty list stays what
  // an unlabelled item reads, and the item says it may be hidden.
  it('an empty LABELS widget (captured get_work_item) reads [] with a note that it may be hidden', () => {
    const p = prep(get, { project_id: SUB.key, work_item_iid: 1 });
    const ok = get.project(CAPTURED, p, PROVEN) as { ok: true; items: Array<{ value: Record<string, unknown> }> };
    const value = ok.items[0]!.value;
    expect(value['labels']).toEqual([]);
    expect(value['labelsNote']).toMatch(/cannot tell no labels from hidden ones/);
    // The rest of the item is read as before.
    expect(value).toMatchObject({ author: 'gl-user-a', assignees: ['gl-user-a'], state: 'open' });
  });

  it('a returned label node reads by title, with no note', () => {
    const p = prep(get, { project_id: SUB.key, work_item_iid: 1 });
    const widgets = (CAPTURED_ITEM['widgets'] as Array<Record<string, unknown>>).map((w) => (w['type'] === 'LABELS' ? { ...w, labels: { nodes: [{ id: 'gid://gitlab/ProjectLabel/1', title: 'sample' }] } } : w));
    const value = (get.project(text(item({ widgets })), p, PROVEN) as { items: Array<{ value: Record<string, unknown> }> }).items[0]!.value;
    expect(value['labels']).toEqual(['sample']);
    expect(value).not.toHaveProperty('labelsNote');
  });

  it('a list_work_items row (captured: no widgets at all) reads labels and assignees unknown, not empty', () => {
    const p = prep(list, { project_id: SUB.key });
    const r = list.project(fixture('list_work_items.json'), p, PROVEN) as { ok: true; items: Array<{ value: Record<string, unknown> }> };
    const value = r.items[0]!.value;
    expect(value['labels']).toBeNull();
    expect(value['assignees']).toBeNull();
    expect(value).not.toHaveProperty('labelsNote');
  });
});

describe("crew#2011 G1: crew's own verbs and the picker", () => {
  const gl = profileFor('gitlab')!;
  const t = { tenant: HOST, key: SUB.key };
  it('names the documented tools, and a transition moves to closed or opened', () => {
    expect(gl.tools).toEqual({ read: { tool: 'get_work_item' }, search: { tool: 'list_work_items' }, account: { tool: 'get_user', fixed: { me: true } }, comment: { tool: 'save_note' }, transition: { tool: 'save_work_item' } });
    expect(gl.issue.key(1, t)).toBe(`${KEY}#1`);
    expect(get.bindArgs(gl.issue.readArgs(7, t), [SUB])).toMatchObject({ ok: true });
    expect(list.bindArgs(gl.issue.searchArgs('made-up', t), [SUB])).toMatchObject({ ok: true });
    expect(gl.actions.pickTransition('Done', undefined, { issue: 'x', source: 's' })).toEqual({ ok: true, to: 'closed', category: 'done', id: 'closed' });
    expect(gl.actions.pickTransition('reopen', undefined, { issue: 'x', source: 's' })).toEqual({ ok: true, to: 'opened', category: 'todo', id: 'opened' });
    expect(gl.actions.pickTransition('In review', undefined, { issue: 'x', source: 's' })).toMatchObject({ ok: false, code: 'transition_unavailable' });
    expect(gl.picker.tools).toEqual(['list_projects', 'get_project']);
    expect(gl.picker.validKey('acme-group/sub/tracker')).toBe(true);
    expect(gl.picker.validKey('made-up-group')).toBe(false);
  });
});

describe('crew#2011 G1: the account a card posts as', () => {
  it("reads GitLab's captured get_user answer by username, pinned to its numeric id", () => {
    const me = JSON.parse((fixture('get_user.json')['content'] as Array<{ text: string }>)[0]!.text) as unknown;
    expect(accountOf(me)).toEqual({ identity: 'gl-user-a', principal: '424242' });
    // GitHub and Atlassian keep their own names.
    expect(accountOf({ login: 'pat-bot', id: 7, name: 'Pat' })).toEqual({ identity: 'pat-bot', principal: '7' });
    expect(accountOf({ account_id: 'a-1', name: 'Pat Person' })).toEqual({ identity: 'Pat Person', principal: 'a-1' });
    expect(accountOf(null)).toEqual({ identity: null, principal: null });
  });
});

describe("crew#2011 G1: the picker reads GitLab's captured project answers", () => {
  const gl = profileFor('gitlab')!;
  /** A person's picker io answering each tool with its captured result, or with `over`'s. */
  const io = (over: Record<string, Record<string, unknown>> = {}): PickerIo & { calls: Array<[string, Record<string, unknown>]> } => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    return {
      source: 'gl-src',
      calls,
      call: async (tool, args): Promise<PersonRead> => {
        calls.push([tool, args]);
        return { ok: true, result: over[tool] ?? fixture(`${tool}.json`) };
      },
      op: async (): Promise<PersonRead> => ({ ok: false, code: 'pm_tool_not_allowed', reason: 'no op' }),
    };
  };
  const listAnswer = JSON.parse((fixture('list_projects.json')['content'] as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;

  it('lists the projects of a list_projects page by full path, on the host their own webUrl names', async () => {
    const pio = io();
    const page = await gl.picker.list(pio, '', {}, null);
    expect(page).toEqual({ ok: true, rows: [{ tenant: HOST, key: 'acme-group/unlinked', label: 'unlinked' }, { tenant: HOST, key: KEY, label: 'tracker' }], next: null });
    expect(await gl.picker.list(io(), '', {}, 'gitlab.example.org')).toEqual({ ok: true, rows: [], next: null });
    // A next page follows GitLab's own cursor; the query and the cursor pass as search and after.
    const more = text({ ...listAnswer, pageInfo: { ...(listAnswer['pageInfo'] as object), hasNextPage: true } });
    const p2 = io({ list_projects: more });
    const next = await gl.picker.list(p2, 'track', { after: 'c0' }, null);
    expect(next).toMatchObject({ ok: true, next: pickerCursor({ after: (listAnswer['pageInfo'] as { endCursor: string }).endCursor }) });
    expect(p2.calls).toEqual([['list_projects', { first: 50, search: 'track', after: 'c0' }]]);
    // The picker route takes that cursor back (its decoder knows GitLab's shape) and the next page sends it as after.
    const back = decodePickerCursor((next as { next: string }).next);
    expect(back).toEqual({ after: (listAnswer['pageInfo'] as { endCursor: string }).endCursor });
    const p3 = io();
    await gl.picker.list(p3, '', back!, null);
    expect(p3.calls[0]![1]).toMatchObject({ after: back!['after'] });
    expect(decodePickerCursor(pickerCursor({ after: 'x'.repeat(201) }))).toBeNull();
    expect(decodePickerCursor(pickerCursor({ after: 7 }))).toBeNull();
    // Every argument object fits the server's own captured input schema.
    for (const [tool, args] of [...pio.calls, ...p2.calls]) {
      const props = SCHEMAS.get(tool)!.properties;
      for (const k of Object.keys(args)) expect([tool, k, k in props]).toEqual([tool, k, true]);
    }
  });

  it('looks one project up through get_project; another host or path is refused', async () => {
    const pio = io();
    expect(await gl.picker.lookup(pio, HOST, KEY)).toEqual({ ok: true, key: KEY, label: KEY, tenantLabel: null });
    expect(pio.calls).toEqual([['get_project', { project_id: KEY }]]);
    expect(Object.keys(pio.calls[0]![1]).every((k) => k in SCHEMAS.get('get_project')!.properties)).toBe(true);
    expect(await gl.picker.lookup(io(), 'gitlab.example.org', KEY)).toMatchObject({ ok: false, status: 422, code: 'tracker_unknown' });
    expect(await gl.picker.lookup(io(), HOST, 'acme-group/other')).toMatchObject({ ok: false, status: 422, code: 'tracker_unknown' });
    expect(await gl.picker.lookup(io(), HOST, 'made-up-group')).toMatchObject({ ok: false, status: 422, code: 'tracker_unknown' });
    // Only the canonical lower-case host links: GITLAB.COM would be a second tracker of the same project.
    const upper = io();
    expect(await gl.picker.lookup(upper, 'GITLAB.COM', KEY)).toMatchObject({ ok: false, status: 422, code: 'tracker_unknown' });
    expect(upper.calls).toEqual([]);
    // A path longer than the link API's key bound (201) is no GitLab key, so the picker never offers it.
    const long = `acme-group/${'p'.repeat(190)}`;
    expect(gitlabProjectKey(long)).toBe(long);
    expect(gitlabProjectKey(`${long}x`)).toBeNull();
    const deep = io({ list_projects: text({ ...listAnswer, nodes: [{ fullPath: `${long}x`, name: 'deep', webUrl: `https://gitlab.com/${long}x` }] }) });
    expect(await gl.picker.list(deep, '', {}, null)).toEqual({ ok: true, rows: [], next: null });
  });
});
