// SPDX-License-Identifier: MIT
// Operator order 2026-12-05: connect a forge by its own browser sign-in, then a LIVE ACCESS CHECK says in plain words
// what works and what is missing, in the forge's own words (`GET /repos/:id/access-check`, core/deliver-adapters.ts
// `repoAccessCheck`). Reads only: nothing is pushed or opened.
//
// The forge answers are the shapes GitLab.com and GitHub.com answered through glab and gh (2026-12-05): the GitLab
// project read (tests/fixtures/pm/gitlab/glab/get_project.json: `permissions.{project_access,group_access}`, the
// feature access levels, `archived`), glab's 404 (`{"message":"404 Project Not Found"}` on stdout, `glab: 404 Project
// Not Found (HTTP 404)` on stderr), GitHub's repository read (`permissions.{push,...}`, `role_name` null for a
// non-member, `has_issues`, `archived`) and gh's 404 (`{"message":"Not Found",...}`, `gh: Not Found (HTTP 404)`).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { forgeWords, gitlabCredentials, repoAccessCheck, type ViewExecs } from '../src/core/deliver-adapters.js';
import type { DeliverCredentials } from '../src/core/deliver-credentials.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const GL_PROJECT = JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'gitlab', 'glab', 'get_project.json'), 'utf8')) as Record<string, unknown>;
const GL_ORIGIN = 'https://gitlab.com/acme-group/sub/tracker.git';
const GH_ORIGIN = 'git@github.com:acme/widgets.git';
const OK = { code: 0, stderr: '' };
const configured = (provider: DeliverCredentials['provider']): DeliverCredentials => ({ provider, status: 'configured', source: provider === 'gitlab' ? 'glab_login' : 'gh_login', missing: [], message: '' });

type Answers = Record<string, { code: number | null; stdout: string; stderr: string }>;
/** Execs answering each forge path from `answers`; every call is recorded (argv). */
function execs(answers: Answers): ViewExecs & { calls: string[][] } {
  const calls: string[][] = [];
  const answer = async (args: string[]) => {
    calls.push(args);
    const path = args[args.length - 1]!;
    return answers[path] ?? { code: 1, stdout: '{"message":"404 Not Found"}', stderr: 'glab: 404 Not Found (HTTP 404)' };
  };
  return { calls, glab: (args) => answer(args), gh: (args) => answer(args), ado: async () => ({ code: 1, stdout: '', stderr: '' }) };
}
const P = `projects/${encodeURIComponent('acme-group/sub/tracker')}`;
const gitlab = (project: Record<string, unknown>, over: Answers = {}): Answers => ({
  [P]: { ...OK, stdout: JSON.stringify(project) },
  [`${P}/issues?per_page=1`]: { ...OK, stdout: '[]' },
  [`${P}/repository/branches?per_page=1`]: { ...OK, stdout: '[{"name":"main"}]' },
  user: { ...OK, stdout: '{"id":7,"username":"gl-user-a"}' },
  ...over,
});
const rows = (r: Awaited<ReturnType<typeof repoAccessCheck>>) => Object.fromEntries((r.check?.rows ?? []).map((x) => [x.check, [x.ok, x.words]]));

describe('GitLab: the live access check through glab’s sign-in', () => {
  it('an Owner (group access 50, captured) reads issues and the repository, can push a branch and open a merge request', async () => {
    const ex = execs(gitlab(GL_PROJECT));
    const r = await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), ex);
    expect(r).toMatchObject({ provider: 'gitlab', host: 'gitlab.com', signIn: 'glab auth login --hostname gitlab.com --web --setup-git-credential-helper', check: { target: 'acme-group/sub/tracker', account: 'gl-user-a' } });
    expect(rows(r)).toEqual({
      read_issues: [true, 'Reads issues.'],
      read_repository: [true, 'Reads the repository.'],
      push_branch: [true, 'Can push a branch (your role: Owner).'],
      open_change: [true, 'Can open a merge request.'],
    });
    // Reads only, each through glab for the origin's own host.
    expect(ex.calls.every((a) => a[0] === 'api' && a[1] === '--hostname' && a[2] === 'gitlab.com' && a.length === 4)).toBe(true);
  });

  it("a Reporter, a non-member, an archived project and turned-off features say what is missing", async () => {
    const reporter = rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), execs(gitlab({ ...GL_PROJECT, permissions: { project_access: { access_level: 20 }, group_access: null } }))));
    expect(reporter['push_branch']).toEqual([false, 'GitLab: your role on acme-group/sub/tracker is Reporter; pushing a branch needs Developer or above.']);
    expect(reporter['open_change']).toEqual([false, 'Needs a branch it can push first.']);
    const outsider = rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), execs(gitlab({ ...GL_PROJECT, permissions: { project_access: null, group_access: null } }))));
    expect(outsider['push_branch']).toEqual([false, 'GitLab: you are not a member of acme-group/sub/tracker; pushing a branch needs Developer or above.']);
    const archived = rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), execs(gitlab({ ...GL_PROJECT, archived: true }))));
    expect(archived['push_branch']).toEqual([false, 'GitLab: this project is archived, so it is read-only.']);
    const off = rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), execs(gitlab({ ...GL_PROJECT, issues_access_level: 'disabled', merge_requests_access_level: 'disabled' }))));
    expect(off['read_issues']).toEqual([false, 'GitLab: issues are turned off for this project.']);
    expect(off['open_change']).toEqual([false, 'GitLab: merge requests are turned off for this project.']);
  });

  it("a project glab cannot read is said in GitLab's own words", async () => {
    const missing = { code: 1, stdout: '{"message":"404 Project Not Found"}', stderr: 'glab: 404 Project Not Found (HTTP 404)' };
    const r = rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), execs(gitlab(GL_PROJECT, { [P]: missing, [`${P}/issues?per_page=1`]: missing, [`${P}/repository/branches?per_page=1`]: missing }))));
    expect(r).toEqual({
      read_issues: [false, 'GitLab: 404 Project Not Found'],
      read_repository: [false, 'GitLab: 404 Project Not Found'],
      push_branch: [false, 'GitLab: 404 Project Not Found'],
      open_change: [false, 'Needs a branch it can push first.'],
    });
  });

  it('signed out: no rows are run, and the answer is the one browser sign-in command', async () => {
    const ex = execs({});
    const r = await repoAccessCheck(GL_ORIGIN, [], '/tmp', gitlabCredentials(false, 'gitlab.com'), ex);
    expect(r).toMatchObject({ provider: 'gitlab', check: null, signIn: 'glab auth login --hostname gitlab.com --web --setup-git-credential-helper', credentials: { status: 'missing', missing: ['glab auth login --hostname gitlab.com --web --setup-git-credential-helper'] } });
    expect(ex.calls).toEqual([]);
  });
});

describe('GitHub: the same check through gh’s sign-in', () => {
  const repo = (over: Record<string, unknown> = {}) => JSON.stringify({ full_name: 'acme/widgets', archived: false, has_issues: true, permissions: { admin: false, maintain: false, pull: true, push: false, triage: false }, role_name: null, ...over });
  const github = (r: string, over: Answers = {}): Answers => ({
    'repos/acme/widgets': { ...OK, stdout: r },
    'repos/acme/widgets/issues?per_page=1': { ...OK, stdout: '[]' },
    'repos/acme/widgets/branches?per_page=1': { ...OK, stdout: '[]' },
    user: { ...OK, stdout: '{"login":"gh-user"}' },
    ...over,
  });

  it('read-only access (captured shape: push false, role_name null) reads but cannot push or open a pull request', async () => {
    const r = await repoAccessCheck(GH_ORIGIN, [], '/tmp', configured('github'), execs(github(repo())));
    expect(r).toMatchObject({ provider: 'github', host: 'github.com', signIn: 'gh auth login --hostname github.com --web', check: { target: 'acme/widgets', account: 'gh-user' } });
    expect(rows(r)).toEqual({
      read_issues: [true, 'Reads issues.'],
      read_repository: [true, 'Reads the repository.'],
      push_branch: [false, 'GitHub: your role on acme/widgets is read; pushing a branch needs write or above.'],
      open_change: [false, 'Needs a branch it can push first.'],
    });
  });

  it('write access can push and open a pull request; issues turned off and a 404 say so', async () => {
    expect(rows(await repoAccessCheck(GH_ORIGIN, [], '/tmp', configured('github'), execs(github(repo({ permissions: { push: true, pull: true }, role_name: 'write' }))))))
      .toMatchObject({ push_branch: [true, 'Can push a branch (your role: write).'], open_change: [true, 'Can open a pull request.'] });
    expect(rows(await repoAccessCheck(GH_ORIGIN, [], '/tmp', configured('github'), execs(github(repo({ has_issues: false }))))))
      .toMatchObject({ read_issues: [false, 'GitHub: issues are turned off for this repository.'] });
    const nf = { code: 1, stdout: '{"message":"Not Found","documentation_url":"https://docs.github.com/rest/repos/repos#get-a-repository","status":"404"}', stderr: 'gh: Not Found (HTTP 404)' };
    expect(rows(await repoAccessCheck(GH_ORIGIN, [], '/tmp', configured('github'), execs(github(repo(), { 'repos/acme/widgets': nf })))))
      .toMatchObject({ push_branch: [false, 'GitHub: Not Found'] });
  });
});

describe('the forge’s words are one line, capped, and keep no credential-shaped run', () => {
  it('reads JSON message first, else the first stderr line', () => {
    expect(forgeWords({ code: 1, stdout: '{"message":"403 Forbidden"}', stderr: 'glab: 403 Forbidden (HTTP 403)' })).toBe('403 Forbidden');
    expect(forgeWords({ code: 1, stdout: '', stderr: '\nglab: something failed\nmore' })).toBe('glab: something failed');
    expect(forgeWords({ code: 1, stdout: '{"message":"bad token glpat-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"}', stderr: '' })).toBe('bad token […]'); // ggignore: a made-up value
    expect(forgeWords({ code: null, stdout: '', stderr: '' })).toBe('no answer in time');
  });

  it('Azure DevOps and an origin with no forge have no check', async () => {
    expect(await repoAccessCheck('https://dev.azure.com/org/proj/_git/repo', [], '/tmp', { provider: 'azure_devops', status: 'configured', source: 'pat', missing: [], message: '' }, execs({}))).toMatchObject({ provider: 'azure_devops', signIn: null, check: null });
    expect(await repoAccessCheck('/srv/git/repo.git', [], '/tmp', null, execs({}))).toEqual({ provider: null, host: null, credentials: null, signIn: null, check: null });
  });
});
