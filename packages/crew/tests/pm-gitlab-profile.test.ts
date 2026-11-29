// SPDX-License-Identifier: MIT
// crew#2011 G1 (DES-2011 §7.1): GitLab issues as a PM profile, on GitLab's own MCP server (`https://<host>/api/v4/mcp`).
// The tenant is the host and the entry's own server proves it (`ProjectOpts.tenantHost`, set by the gate); the tracker
// key is the project's full path with its subgroups; an item is admitted only by its own webUrl.
//
// REPLACE-WITH-CAPTURE: the answers below follow GitLab's GraphQL WorkItem field names. They are replaced by the
// answers captured from a live GitLab.com project through crew's own route (the MCP inspector on the registered
// source, lanes/tracker-ado/scripts/gitlab_capture.py) before this PR is READY.

import { describe, expect, it } from 'vitest';

import { bindingFor, profileFor, tenantHostOf } from '../src/knowledge/trackers/bindings.js';
import type { LinkedTracker, Prepared, ProjectOpts } from '../src/knowledge/trackers/binding-kit.js';
import { gitlabProjectKey, gitlabUrlIdentity } from '../src/knowledge/trackers/profiles/gitlab.js';

const HOST = 'gitlab.com';
const SUB: LinkedTracker = { trackerId: 'trk_sub', tenant: HOST, key: 'made-up-group/sub/tracker' };
const OTHER_HOST: LinkedTracker = { trackerId: 'trk_self', tenant: 'gitlab.example.org', key: 'made-up-group/sub/tracker' };
const PROVEN: ProjectOpts = { vendorBindsTenant: false, soleSite: null, tenantHost: HOST };
const text = (payload: unknown): Record<string, unknown> => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] });

// REPLACE-WITH-CAPTURE
const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  iid: '7',
  title: 'Made-up issue',
  state: 'OPEN',
  webUrl: 'https://gitlab.com/made-up-group/sub/tracker/-/issues/7',
  description: 'Made-up body',
  author: { username: 'made-up-author' },
  labels: { nodes: [{ title: 'made-up-label' }] },
  assignees: { nodes: [{ username: 'made-up-assignee' }] },
  createdAt: '2026-11-29T00:00:00Z',
  updatedAt: '2026-11-29T00:00:00Z',
  closedAt: null,
  notes: { nodes: [{ body: 'first', author: { username: 'a' }, createdAt: '2026-11-29T00:00:00Z', system: false }, { body: 'changed the label', system: true }, { body: 'second', author: { username: 'b' }, createdAt: '2026-11-29T00:01:00Z', system: false }] },
  ...over,
});

const get = bindingFor('gitlab', 'get_work_item')!;
const list = bindingFor('gitlab', 'list_work_items')!;
const prep = (b: typeof get, args: Record<string, unknown>, linked: readonly LinkedTracker[] = [SUB]): Extract<Prepared, { ok: true }> => {
  const p = b.bindArgs(args, linked);
  if (!p.ok) throw new Error(`${p.code}: ${p.reason}`);
  return p;
};

describe('crew#2011 G1: GitLab references keep their subgroups', () => {
  it('a project key is the whole path, lower-cased, with every subgroup', () => {
    expect(gitlabProjectKey('Made-Up-Group/Sub/Tracker')).toBe('made-up-group/sub/tracker');
    expect(gitlabProjectKey('only-one-segment')).toBeNull();
    expect(gitlabProjectKey('g/p.git')).toBeNull();
    expect(gitlabProjectKey('g/../p')).toBeNull();
  });

  it('a work item URL names its host, its whole project path and its iid (never sub/project)', () => {
    expect(gitlabUrlIdentity('https://gitlab.com/made-up-group/sub/tracker/-/issues/42')).toEqual({ host: HOST, key: 'made-up-group/sub/tracker', iid: 42 });
    expect(gitlabUrlIdentity('https://gitlab.com/made-up-group/sub/tracker/-/work_items/42#note_1')).toEqual({ host: HOST, key: 'made-up-group/sub/tracker', iid: 42 });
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
    const p = prep(get, { project_id: SUB.key, work_item_iid: 7 });
    expect(get.project(text(item()), p, PROVEN)).toMatchObject({ ok: true, items: [{ trackerId: 'trk_sub', ref: 'made-up-group/sub/tracker#7' }] });
    for (const opts of [undefined, {}, { tenantHost: null }, { tenantHost: 'gitlab.example.org' }] as Array<ProjectOpts | undefined>) {
      expect(get.project(text(item()), p, opts)).toMatchObject({ ok: false, code: 'outside_linked_set' });
    }
  });

  it('a self-managed tracker is proven by its own host, never by gitlab.com', () => {
    const p = prep(get, { project_id: OTHER_HOST.key, work_item_iid: 7 }, [OTHER_HOST]);
    const self = item({ webUrl: 'https://gitlab.example.org/made-up-group/sub/tracker/-/issues/7' });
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
    expect(prep(get, { project_id: 'Made-Up-Group/Sub/Tracker', work_item_iid: 7, include: ['notes'], notes_first: 500 }).args).toEqual({ project_id: SUB.key, work_item_iid: 7, include: ['notes'], notes_first: 20 });
    expect(get.bindArgs({ project_id: SUB.key, work_item_iid: 7, include: ['related_merge_requests'] }, [SUB])).toMatchObject({ ok: false, code: 'bad_request' });
    expect(get.bindArgs({ project_id: SUB.key, work_item_iid: 7, include: ['discussions'] }, [SUB])).toMatchObject({ ok: false, code: 'bad_request' });
    expect(get.bindArgs({ project_id: SUB.key, work_item_iid: 7, related_merge_requests_first: 5 }, [SUB])).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('an item from another project or iid is refused; notes keep comments only', () => {
    const p = prep(get, { project_id: SUB.key, work_item_iid: 7, include: ['notes'] });
    const ok = get.project(text(item()), p, PROVEN);
    expect(ok).toMatchObject({ ok: true, items: [{ value: { iid: 7, state: 'open', labels: ['made-up-label'], assignees: ['made-up-assignee'], comments: [{ body: 'first' }, { body: 'second' }] } }] });
    expect(get.project(text(item({ webUrl: 'https://gitlab.com/made-up-group/unlinked/-/issues/7' })), p, PROVEN)).toMatchObject({ ok: false, code: 'outside_linked_set' });
    expect(get.project(text(item({ webUrl: 'https://gitlab.com/made-up-group/sub/tracker/-/issues/8', iid: '8' })), p, PROVEN)).toMatchObject({ ok: false, code: 'outside_linked_set' });
    expect(get.project(text(item({ iid: '9' })), p, PROVEN)).toMatchObject({ ok: false, code: 'outside_linked_set' });
  });
});

describe('crew#2011 G1: list_work_items lists one linked project', () => {
  it('binds project_id, caps first, and admits each item by its own webUrl', () => {
    const p = prep(list, { project_id: SUB.key, first: 500, search: 'made-up', state: 'opened', group_id: undefined });
    expect(p.args).toEqual({ project_id: SUB.key, first: 50, search: 'made-up', state: 'opened' });
    expect(list.bindArgs({ group_id: 'made-up-group' }, [SUB])).toMatchObject({ ok: false, code: 'outside_linked_set' });
    const answer = { nodes: [item(), item({ webUrl: 'https://gitlab.com/made-up-group/unlinked/-/issues/3', iid: '3' }), item({ webUrl: 'https://evil.example/made-up-group/sub/tracker/-/issues/4', iid: '4' })], pageInfo: { hasNextPage: true, endCursor: 'c1' } };
    expect(list.project(text(answer), p, PROVEN)).toMatchObject({ ok: true, items: [{ ref: 'made-up-group/sub/tracker#7' }], next: 'c1' });
    expect(list.project(text({ unexpected: 1 }), p, PROVEN)).toMatchObject({ ok: false, code: 'unknown_shape' });
  });
});

describe("crew#2011 G1: crew's own verbs and the picker", () => {
  const gl = profileFor('gitlab')!;
  const t = { tenant: HOST, key: SUB.key };
  it('names the documented tools, and a transition moves to closed or opened', () => {
    expect(gl.tools).toEqual({ read: { tool: 'get_work_item' }, search: { tool: 'list_work_items' }, account: { tool: 'get_user' }, comment: { tool: 'save_note' }, transition: { tool: 'save_work_item' } });
    expect(gl.issue.key(7, t)).toBe('made-up-group/sub/tracker#7');
    expect(get.bindArgs(gl.issue.readArgs(7, t), [SUB])).toMatchObject({ ok: true });
    expect(list.bindArgs(gl.issue.searchArgs('made-up', t), [SUB])).toMatchObject({ ok: true });
    expect(gl.actions.pickTransition('Done', undefined, { issue: 'x', source: 's' })).toEqual({ ok: true, to: 'closed', category: 'done', id: 'closed' });
    expect(gl.actions.pickTransition('reopen', undefined, { issue: 'x', source: 's' })).toEqual({ ok: true, to: 'opened', category: 'todo', id: 'opened' });
    expect(gl.actions.pickTransition('In review', undefined, { issue: 'x', source: 's' })).toMatchObject({ ok: false, code: 'transition_unavailable' });
    expect(gl.picker.tools).toEqual(['list_projects', 'get_project']);
    expect(gl.picker.validKey('made-up-group/sub/tracker')).toBe(true);
    expect(gl.picker.validKey('made-up-group')).toBe(false);
  });
});
