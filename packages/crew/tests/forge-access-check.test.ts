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

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { registerAuthHooks } from '../src/api/auth.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { GateCache } from '../src/api/gate-cache.js';
import { registerRoutes } from '../src/api/routes.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { Actor } from '../src/core/types.js';

import { forgeWords, gitlabCredentials, repoAccessCheck, type ViewExecs } from '../src/core/deliver-adapters.js';
import type { DeliverCredentials } from '../src/core/deliver-credentials.js';
import { forgeHostsFrom } from '../src/core/providers.js';
import type { McpRegistryStore } from '../src/mcp/registry-store.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const GL_PROJECT = JSON.parse(readFileSync(join(HERE, 'fixtures', 'pm', 'gitlab', 'glab', 'get_project.json'), 'utf8')) as Record<string, unknown>;
const GL_ORIGIN = 'https://gitlab.com/acme-group/sub/tracker.git';
const GH_ORIGIN = 'git@github.com:acme/widgets.git';
const OK = { code: 0, stderr: '' };
const configured = (provider: DeliverCredentials['provider']): DeliverCredentials => ({ provider, status: 'configured', source: provider === 'gitlab' ? 'glab_login' : 'gh_login', missing: [], message: '' });

type Answers = Record<string, { code: number | null; stdout: string; stderr: string }>;
/** Execs answering each forge path from `answers`; every call is recorded (argv, and the options it was given). */
function execs(answers: Answers): ViewExecs & { calls: string[][]; opts: Array<Record<string, unknown>> } {
  const calls: string[][] = [];
  const opts: Array<Record<string, unknown>> = [];
  const answer = async (args: string[], o: Record<string, unknown>) => {
    calls.push(args);
    opts.push(o);
    const path = args[args.length - 1]!;
    return answers[path] ?? { code: 1, stdout: '{"message":"404 Not Found"}', stderr: 'glab: 404 Not Found (HTTP 404)' };
  };
  return { calls, opts, glab: (args, o) => answer(args, o), gh: (args, o) => answer(args, o), ado: async () => ({ code: 1, stdout: '', stderr: '' }) };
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
      push_branch: [true, 'Your role (Owner) can push a branch; protected-branch rules are not checked.'],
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

  it('a read with no answer (timeout, 5xx, network) is not known (ok null), never a refusal; open follows push', async () => {
    const timeout = { code: null, stdout: '', stderr: '' };
    const down = { code: 1, stdout: '{"message":"502 Bad Gateway"}', stderr: 'glab: 502 Bad Gateway (HTTP 502)' };
    const net = { code: 1, stdout: '', stderr: 'glab: Get "https://gitlab.com/api/v4/user": dial tcp: lookup gitlab.com: no such host' };
    const r = rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), execs(gitlab(GL_PROJECT, { [P]: timeout, [`${P}/issues?per_page=1`]: down, [`${P}/repository/branches?per_page=1`]: net }))));
    expect(r).toEqual({
      read_issues: [null, 'Not checked: 502 Bad Gateway'],
      read_repository: [null, 'Not checked: glab: Get "https://gitlab.com/api/v4/user": dial tcp: lookup gitlab.com: no such host'],
      push_branch: [null, 'Not checked: no answer in time'],
      open_change: [null, 'Not known until the push check answers.'],
    });
    const notJson = rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), execs(gitlab(GL_PROJECT, { [P]: { ...OK, stdout: '<html>' } }))));
    expect(notJson['push_branch']).toEqual([null, 'Not known: GitLab did not answer the repository with its permissions.']);
  });

  it('only a forge refusal is a refusal: an SSO page answered with 200, a project with no permissions, a 429 or 408 are not known', async () => {
    const sso = { ...OK, stdout: '<html><body>Sign in to your company</body></html>' };
    const noPerms = { ...GL_PROJECT } as Record<string, unknown>;
    delete noPerms['permissions'];
    const r = rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), execs(gitlab(noPerms, { [`${P}/issues?per_page=1`]: sso, [`${P}/repository/branches?per_page=1`]: { code: 1, stdout: '{"message":"429 Too Many Requests"}', stderr: 'glab: 429 Too Many Requests (HTTP 429)' } }))));
    expect(r).toEqual({
      read_issues: [null, 'Not known: GitLab answered something that is not a list.'],
      read_repository: [null, 'Not checked: 429 Too Many Requests'],
      push_branch: [null, 'Not known: GitLab did not answer the repository with its permissions.'],
      open_change: [null, 'Not known until the push check answers.'],
    });
    const slow = rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), execs(gitlab(GL_PROJECT, { [P]: { code: 1, stdout: '', stderr: 'glab: 408 Request Timeout (HTTP 408)' } }))));
    expect(slow['push_branch']).toEqual([null, 'Not checked: glab: 408 Request Timeout (HTTP 408)']);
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

  it('crew#2083 round 2: a saved GitLab token prefix is masked in GitHub’s words too', async () => {
    const tok = `acme-${'Q9x'.repeat(7)}`; // a made-up value, built at run time
    const ex = execs(github(repo(), { 'repos/acme/widgets/issues?per_page=1': { code: 1, stdout: JSON.stringify({ message: `Forbidden for ${tok}` }), stderr: 'gh: Forbidden (HTTP 403)' } }));
    expect(rows(await repoAccessCheck(GH_ORIGIN, [], '/tmp', configured('github'), ex, ['acme-']))['read_issues']).toEqual([false, 'GitHub: Forbidden for […]']);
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

  it('a repository answer without a boolean permissions.push, or an SSO page for a list, is not known, never a refusal', async () => {
    const r = rows(await repoAccessCheck(GH_ORIGIN, [], '/tmp', configured('github'), execs(github(JSON.stringify({ full_name: 'acme/widgets', archived: false, has_issues: true }), { 'repos/acme/widgets/branches?per_page=1': { ...OK, stdout: '<html>' } }))));
    expect(r).toMatchObject({
      read_repository: [null, 'Not known: GitHub answered something that is not a list.'],
      push_branch: [null, 'Not known: GitHub did not answer the repository with its permissions.'],
      open_change: [null, 'Not known until the push check answers.'],
    });
  });

  it('every read names github.com (an ambient GH_HOST never redirects it); an ssh-over-443 origin is checked too', async () => {
    const ex = execs(github(repo()));
    const r = await repoAccessCheck('ssh://git@ssh.github.com:443/acme/widgets.git', [], '/tmp', configured('github'), ex);
    expect(r.check).toMatchObject({ target: 'acme/widgets' });
    expect(ex.calls.length).toBe(4);
    for (const [i, a] of ex.calls.entries()) {
      expect(a.slice(0, 3)).toEqual(['api', '--hostname', 'github.com']);
      expect(ex.opts[i]!['env']).toEqual({ GH_HOST: 'github.com' });
    }
  });

  it('a declared GitHub Enterprise host: every read goes to it, through its own sign-in alone', async () => {
    const ex = execs(github(repo()));
    const r = await repoAccessCheck('git@ghe.example.com:acme/widgets.git', [{ host: 'ghe.example.com', kind: 'github' }], '/tmp', configured('github'), ex);
    expect(r).toMatchObject({ provider: 'github', host: 'ghe.example.com', signIn: 'gh auth login --hostname ghe.example.com --web', check: { target: 'acme/widgets' } });
    for (const [i, a] of ex.calls.entries()) {
      expect(a.slice(0, 3)).toEqual(['api', '--hostname', 'ghe.example.com']);
      expect(ex.opts[i]!['env']).toEqual({ GH_ENTERPRISE_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '', GH_HOST: 'ghe.example.com' });
    }
  });

  it('write access can push and open a pull request; issues turned off and a 404 say so', async () => {
    expect(rows(await repoAccessCheck(GH_ORIGIN, [], '/tmp', configured('github'), execs(github(repo({ permissions: { push: true, pull: true }, role_name: 'write' }))))))
      .toMatchObject({ push_branch: [true, 'Your role (write) can push a branch; branch protection rules are not checked.'], open_change: [true, 'Can open a pull request.'] });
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
    // Masked before the cut: a credential near the cap never survives in part.
    const long = `${'x '.repeat(110)}glpat-${'A1'.repeat(10)}`;
    expect(forgeWords({ code: 1, stdout: JSON.stringify({ message: long }), stderr: '' })).not.toMatch(/A1A1/);
    // Made-up values. A message that is an object: each string is masked before it is stringified (an escaped newline
    // right before a token would otherwise hide it from the mask).
    const nested = forgeWords({ code: 1, stdout: JSON.stringify({ message: { detail: [`\nglpat-${'b2'.repeat(10)}`, `\tPRIVATE-TOKEN: ${'c3'.repeat(8)}`] } }), stderr: '' });
    expect(nested).not.toMatch(/b2b2|c3c3/);
    expect(forgeWords({ code: 1, stdout: '', stderr: `glab: Get "https://svc:${'p4ss'}w0rd@proxy.example:8080/x?private_token=${'d4'.repeat(10)}&a=1": refused` })).toBe('glab: Get "https://svc:[…]@proxy.example:8080/x?private_token=[…]&a=1": refused');
    expect(forgeWords({ code: 1, stdout: JSON.stringify({ error: { 'PRIVATE-TOKEN': `legacy${'e5'.repeat(6)}` } }), stderr: '' })).not.toMatch(/e5e5/);
    expect(forgeWords({ code: null, stdout: '', stderr: '' })).toBe('no answer in time');
  });

  it("crew#2083: a token with an instance prefix a GitLab source names is masked in the forge's words, before the cut", async () => {
    // Made-up values, built at run time. 26 characters: below the 32-character long-run rule.
    const tok = `acme-${'Q9x'.repeat(7)}`;
    const refusal = { code: 1, stdout: JSON.stringify({ message: `403 Forbidden for ${tok}` }), stderr: 'glab: 403 Forbidden (HTTP 403)' };
    const ex = execs(gitlab(GL_PROJECT, { [`${P}/issues?per_page=1`]: refusal }));
    expect(rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), ex, ['acme-']))['read_issues']).toEqual([false, 'GitLab: 403 Forbidden for […]']);
    expect(rows(await repoAccessCheck(GL_ORIGIN, [], '/tmp', configured('gitlab'), ex))['read_issues']).toEqual([false, `GitLab: 403 Forbidden for ${tok}`]);
    expect(forgeWords({ code: 1, stdout: JSON.stringify({ message: `${'x '.repeat(110)}${tok}` }), stderr: '' }, ['acme-'])).not.toMatch(/Q9x/);
  });

  it('Azure DevOps and an origin with no forge have no check', async () => {
    expect(await repoAccessCheck('https://dev.azure.com/org/proj/_git/repo', [], '/tmp', { provider: 'azure_devops', status: 'configured', source: 'pat', missing: [], message: '' }, execs({}))).toMatchObject({ provider: 'azure_devops', signIn: null, check: null });
    expect(await repoAccessCheck('/srv/git/repo.git', [], '/tmp', null, execs({}))).toEqual({ provider: null, host: null, credentials: null, signIn: null, check: null });
  });
});

describe('GET /repos/:id/access-check is a person’s check', () => {
  const TOKENS: Record<string, Actor> = { agent: { id: 'seat-1', kind: 'agent', trust: 'admin' }, person: { id: 'op-1', kind: 'human', trust: 'operator' } };
  const serve = async (ex: ViewExecs) => {
    const app = Fastify({ logger: false });
    registerAuthHooks(app, { mode: 'required', verifiers: [{ name: 'test', verify: async (t) => TOKENS[t] ?? null }], allowedOrigins: null });
    const adapter = { listRepos: async () => [{ id: 'r-local', name: 'local', root_path: '' }], getSettings: async () => ({}), declaredForgeHosts: async () => [] } as unknown as CoreAdapter;
    registerRoutes(app, adapter, new GateCache(), new ElicitationCache(), undefined, undefined, { accessExecs: ex });
    await app.ready();
    return app;
  };

  it('an agent, at any trust, is refused (403 human_only) before any forge read; a person gets the answer; an unknown repo is 404', async () => {
    const ex = execs({});
    const app = await serve(ex);
    try {
      const agent = await app.inject({ method: 'GET', url: '/api/v1/repos/r-local/access-check', headers: { authorization: 'Bearer agent' } });
      expect(agent.statusCode).toBe(403);
      expect(agent.json()).toMatchObject({ code: 'human_only' });
      const person = await app.inject({ method: 'GET', url: '/api/v1/repos/r-local/access-check', headers: { authorization: 'Bearer person' } });
      expect(person.statusCode).toBe(200);
      expect(person.json()).toEqual({ repo: 'r-local', provider: null, host: null, credentials: null, signIn: null, check: null });
      const missing = await app.inject({ method: 'GET', url: '/api/v1/repos/nope/access-check', headers: { authorization: 'Bearer person' } });
      expect(missing.statusCode).toBe(404);
      expect(ex.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('crew#2083: GET /repos/:id/access-check masks the token prefix its saved GitLab sources name', () => {
  // A self-managed host (declared), a repository whose origin is on it, and a glab that says it is signed in (exit 0).
  const SELF = 'gl.prefix-check.example';
  const tok = `acme-${'Q9x'.repeat(7)}`; // a made-up value, built at run time
  const TOKENS: Record<string, Actor> = { person: { id: 'op-1', kind: 'human', trust: 'operator' } };
  let dir = '';
  let path0: string | undefined;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'gl-prefix-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'origin', `https://${SELF}/acme-group/sub/tracker.git`], { cwd: dir });
    mkdirSync(join(dir, 'bin'));
    // It records every call, so the 503 case can show glab was never asked.
    writeFileSync(join(dir, 'bin', 'glab'), `#!/bin/sh\necho "$*" >> '${join(dir, 'glab-calls.log')}'\nexit 0\n`);
    chmodSync(join(dir, 'bin', 'glab'), 0o755);
    path0 = process.env['PATH'];
    process.env['PATH'] = `${join(dir, 'bin')}${delimiter}${path0 ?? ''}`;
  });
  afterAll(() => {
    process.env['PATH'] = path0;
    rmSync(dir, { recursive: true, force: true });
  });
  const declared = forgeHostsFrom([{ host: SELF, kind: 'gitlab' }]);
  const serve = async (ex: ViewExecs, store: Pick<McpRegistryStore, 'read'>) => {
    const app = Fastify({ logger: false });
    registerAuthHooks(app, { mode: 'required', verifiers: [{ name: 'test', verify: async (t) => TOKENS[t] ?? null }], allowedOrigins: null });
    const adapter = { listRepos: async () => [{ id: 'r-gl', name: 'tracker', root_path: dir }], getSettings: async () => ({}), declaredForgeHosts: async () => (declared.ok ? declared.value : []) } as unknown as CoreAdapter;
    registerRoutes(app, adapter, new GateCache(), new ElicitationCache(), undefined, undefined, { accessExecs: ex, mcpRegistryStore: store as McpRegistryStore });
    await app.ready();
    return app;
  };
  // The saved record's start arguments, as the registry stores them (pm-gitlab-glab.test.ts saves one through McpRegistry).
  const saved = { name: 'gitlab', kind: 'mcp-stdio', command: 'wicked-crew-gitlab', args: ['--hostname', SELF, '--token-prefix', 'acme-'], url: null, auth: null };
  const refusal = { code: 1, stdout: JSON.stringify({ message: `403 Forbidden for ${tok}` }), stderr: 'glab: 403 Forbidden (HTTP 403)' };

  it('sources crew cannot read leave the prefix unknown: 503, and no forge read', async () => {
    const ex = execs(gitlab(GL_PROJECT));
    const app = await serve(ex, { read: async () => Promise.reject(new Error('registry.json is not valid JSON')) } as never);
    try {
      rmSync(join(dir, 'glab-calls.log'), { force: true });
      const r = await app.inject({ method: 'GET', url: '/api/v1/repos/r-gl/access-check', headers: { authorization: 'Bearer person' } });
      expect(r.statusCode).toBe(503);
      expect(r.json()).toMatchObject({ error: expect.stringContaining('could not read its data sources') });
      expect(ex.calls).toEqual([]);
      // round 2: not even glab's sign-in is probed (this runs first: the sign-in probe is memoized per host).
      expect(existsSync(join(dir, 'glab-calls.log'))).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('the forge words hide a token with that prefix; without a saved prefix they would not (the disclosed limit)', async () => {
    for (const [servers, words] of [[[saved], 'GitLab: 403 Forbidden for […]'], [[], `GitLab: 403 Forbidden for ${tok}`]] as const) {
      const ex = execs(gitlab(GL_PROJECT, { [`${P}/issues?per_page=1`]: refusal }));
      const app = await serve(ex, { read: async () => ({ version: 1, servers }) } as never);
      try {
        const r = await app.inject({ method: 'GET', url: '/api/v1/repos/r-gl/access-check', headers: { authorization: 'Bearer person' } });
        expect(r.statusCode, r.body).toBe(200);
        expect(rows(r.json())['read_issues']).toEqual([false, words]);
      } finally {
        await app.close();
      }
    }
  });

});
