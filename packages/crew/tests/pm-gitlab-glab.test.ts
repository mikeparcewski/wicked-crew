// SPDX-License-Identifier: MIT
// Operator order 2026-12-05: a GitLab tracker source reads through glab's own sign-in, the credential GitLab delivery
// already uses, instead of GitLab's MCP server and a hand-built fine-grained token. The source is the reserved
// `mcp-stdio` command `wicked-crew-gitlab --hostname <host>`, answered by crew's in-process server
// (src/knowledge/trackers/gitlab-glab.ts) through the ONE upstream transport (`transportFor`), so the registry's probe
// and save and the data gate run unchanged.
//
// The route under test is the product's own: McpRegistry.preview/save over `probeMcpServer`, then the PM gate's
// `vendorRead`/`personCall` over `invokeMcpTool`, with the real `runGlab` running a stub `glab`
// (fixtures/glab-stub/glab-tracker.mjs) that answers with what GitLab.com answered the server's own queries
// (fixtures/pm/gitlab/glab/*.json, recorded 2026-12-05 through `glab api`, values swapped for synthetic ones).

import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { defaultGlabExec } from '../src/core/deliver.js';
import { glabSignedIn } from '../src/core/deliver-credentials.js';
import { glabChildEnv, holdsCredential, maskCredentials, maskKnownCredentials } from '../src/core/glab-env.js';

import { deriveToolClass } from '../src/mcp/classify.js';
import { invokeMcpTool } from '../src/mcp/invoke.js';
import { probeMcpServer, transportFor, type McpUpstreamConfig } from '../src/mcp/probe.js';
import { McpRegistry } from '../src/mcp/registry.js';
import { McpRegistryStore } from '../src/mcp/registry-store.js';
import type { SecretStore } from '../src/mcp/secrets.js';
import { bindingFor, launchTenantOf, profileFor, tenantHostOf } from '../src/knowledge/trackers/bindings.js';
import type { LinkedTracker, PickerIo, PersonRead } from '../src/knowledge/trackers/binding-kit.js';
import { PmGate } from '../src/knowledge/trackers/gate-pm.js';
import { gitlabGlabTransport, runGlab, type GlabRun } from '../src/knowledge/trackers/gitlab-glab.js';
import { GITLAB_GLAB_COMMAND, gitlabGlabEntry, gitlabGlabHost, gitlabTokenPrefixes } from '../src/knowledge/trackers/profiles/gitlab.js';
import type { PmEntry } from '../src/knowledge/trackers/set.js';
import { removeScratch } from './setup/scratch.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const STUB = join(HERE, 'fixtures', 'glab-stub', 'glab-tracker.mjs');
const FIXTURES = join(HERE, 'fixtures', 'pm', 'gitlab', 'glab');
const HOST = 'gitlab.com';
const KEY = 'acme-group/sub/tracker';
const SUB: LinkedTracker = { trackerId: 'trk_sub', tenant: HOST, key: KEY };
const config = (args: string[] = ['--hostname', HOST]): McpUpstreamConfig => ({ name: 'gitlab', kind: 'mcp-stdio', command: GITLAB_GLAB_COMMAND, args, url: null, auth: null, pm: { system: 'gitlab' } });
const sha = (v: string): string => createHash('sha256').update(v).digest('hex');
// Made-up values in the daemon's environment that must never reach glab (names only are recorded).
const LEAKS = { GITLAB_TOKEN: 'made-up-forge-value', GH_TOKEN: 'made-up-gh-value', AWS_SECRET_ACCESS_KEY: 'made-up-cloud-value', GLAB_DEBUG_HTTP: '1' };

let base: string;
let bin: string;
let record: string;
const saved: Record<string, string | undefined> = {};
/**
 * The `glab` on PATH: the stub, with its own settings written into the shim (crew hands glab an allowlisted environment,
 * so a setting in the test's environment would never reach it, which is the point). `knobs`: GL_TRACKER_SIGNED_OUT,
 * GL_TRACKER_USER_ID.
 */
const shim = (knobs: Record<string, string> = {}): void => {
  const set = { GL_TRACKER_RECORD: record, GL_TRACKER_FIXTURES: FIXTURES, GL_TRACKER_WATCH: [...Object.keys(LEAKS), 'HTTPS_PROXY', 'HOME'].join(','), ...knobs };
  writeFileSync(join(bin, 'glab'), `#!/bin/sh\n${Object.entries(set).map(([k, v]) => `export ${k}='${v}'\n`).join('')}exec '${process.execPath}' '${STUB}' "$@"\n`);
  chmodSync(join(bin, 'glab'), 0o755);
};
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'crew-gitlab-glab-'));
  bin = join(base, 'bin');
  mkdirSync(bin);
  record = join(base, 'calls.jsonl');
  for (const k of ['PATH', 'HTTPS_PROXY', ...Object.keys(LEAKS)]) saved[k] = process.env[k];
  process.env['PATH'] = `${bin}:${process.env['PATH'] ?? ''}`;
  process.env['HTTPS_PROXY'] = 'http://proxy.example:3128';
  Object.assign(process.env, LEAKS);
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  removeScratch(base);
});
beforeEach(() => {
  writeFileSync(record, '');
  rmSync(`${record}.events`, { force: true });
  shim();
});
/** What the stub saw: argv, stdin, and which watched names were set in its environment. */
const calls = (): Array<{ args: string[]; stdin: string; env: string[] }> => readFileSync(record, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as { args: string[]; stdin: string; env: string[] });

describe('the entry: a reserved command crew answers itself, started for one host', () => {
  /** A GitLab source saved before this change: GitLab's MCP server over http, with a token. */
  const OLD_HTTP = { kind: 'mcp-http', url: 'https://gitlab.com/api/v4/mcp', command: null, args: [] };

  it('names its host only as exactly `wicked-crew-gitlab --hostname <host>`', () => {
    expect(gitlabGlabHost(config())).toBe(HOST);
    expect(gitlabGlabHost(config(['--hostname', 'gitlab.example.org']))).toBe('gitlab.example.org');
    for (const args of [[], ['--hostname'], ['--hostname', 'GitLab.com'], ['--hostname', 'gitlab.com:8443'], ['--hostname', HOST, '--x'], [HOST]]) expect(gitlabGlabHost(config(args)), JSON.stringify(args)).toBeNull();
    expect(gitlabGlabHost({ ...config(), command: 'glab' })).toBeNull();
    expect(gitlabGlabHost(OLD_HTTP)).toBeNull();
  });

  it('the profile proves its tenant from those start arguments: the old MCP-token http entry proves none', () => {
    expect(profileFor('gitlab')?.tenant.proof).toBe('launch');
    expect(launchTenantOf(config(), 'gitlab')).toBe(HOST);
    expect(launchTenantOf(OLD_HTTP, 'gitlab')).toBeNull();
    expect(tenantHostOf('gitlab')).toBeNull();
    expect(tenantHostOf('github')).toBe('github.com');
    const p = bindingFor('gitlab', 'get_work_item')!.bindArgs({ project_id: KEY, work_item_iid: 42 }, [SUB]);
    if (!p.ok) throw new Error(p.reason);
    const answer = { content: [{ type: 'text', text: JSON.stringify({ webUrl: `https://gitlab.com/${KEY}/-/work_items/42`, iid: '42' }) }] };
    expect(bindingFor('gitlab', 'get_work_item')!.project(answer, p, { launchTenant: null })).toMatchObject({ ok: false, code: 'outside_linked_set' });
  });

  it('transportFor never starts a program by that name, and refuses any other arguments', async () => {
    const { transport } = transportFor(config(), null);
    expect(transport.constructor.name).toBe('InMemoryTransport');
    await transport.close();
    expect(() => transportFor(config(['--hostname', HOST, '--evil']), null)).toThrow(/takes --hostname <host>, then optionally --token-prefix <prefix>/);
    expect(() => transportFor(config(['--hostname', HOST, '--token-prefix', '-x']), null)).toThrow(/takes --hostname <host>/);
    // xreview: the registry's own transport carries the prefix to the server: a comment holding such a token is refused.
    const named = new Client({ name: 'test', version: '1' });
    await named.connect(transportFor(config(['--hostname', HOST, '--token-prefix', 'acme-']), null).transport);
    try {
      const r = await named.callTool({ name: 'save_note', arguments: { project_id: KEY, work_item_iid: 42, body: `pasted acme-${'Q9x'.repeat(7)}` } }); // made-up value
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain('credential-shaped value');
    } finally {
      await named.close();
    }
  });

  it("glab's environment is an allowlist: no forge token, cloud key or debug switch of the daemon reaches it", () => {
    const env = glabChildEnv({ ...LEAKS, HOME: '/home/x', PATH: '/bin', HTTPS_PROXY: 'http://p:1', XDG_CONFIG_HOME: '/cfg', EXTRA: 'y' });
    expect(env).toMatchObject({ HOME: '/home/x', PATH: '/bin', HTTPS_PROXY: 'http://p:1', XDG_CONFIG_HOME: '/cfg' });
    for (const k of [...Object.keys(LEAKS), 'EXTRA']) expect(env, k).not.toHaveProperty(k);
  });
});

describe("every glab crew runs gets the allowlist: the tracker, the access check and the sign-in probe", () => {
  it('the access check’s glab (defaultGlabExec) and the sign-in probe (glabSignedIn) see only HOME and the proxy', async () => {
    expect(await defaultGlabExec(['api', '--hostname', HOST, 'user'], { cwd: base, timeoutMs: 10_000 })).toMatchObject({ code: 0 });
    expect(await glabSignedIn(HOST)).toBe(true);
    const seen = calls();
    expect(seen.map((c) => c.args[0])).toEqual(['api', 'auth']);
    for (const c of seen) expect(c.env.sort()).toEqual(['HOME', 'HTTPS_PROXY']);
  });

  it('glab exiting before it reads a long body is a failed run, never an unhandled EPIPE', async () => {
    writeFileSync(join(bin, 'glab'), '#!/bin/sh\nexit 3\n');
    chmodSync(join(bin, 'glab'), 0o755);
    const out = await runGlab(['api', '--hostname', HOST, 'graphql', '--input', '-'], 'x'.repeat(4 * 1024 * 1024), 10_000);
    expect(out.code).not.toBe(0);
    await new Promise((r) => setTimeout(r, 100)); // a stream error would surface here as an unhandled error
  });
});

describe("GitLab's words never carry a credential", () => {
  it('masks GitLab and GitHub tokens, headers and long runs, and keeps ordinary words', () => {
    // Made-up values only. ggignore: none of these is a real credential.
    const cases: Array<[string, string]> = [
      [`401 glpat-${'a1B2c3D4e5'.repeat(2)}`, '401 […]'],
      [`bad glpat-${'k9'.repeat(6)}.01.${'z8'.repeat(5)}`, 'bad […]'],
      [`Authorization: Bearer ${'q7'.repeat(10)}`, 'Authorization: […]'],
      [`PRIVATE-TOKEN: ${'w6'.repeat(10)}`, 'PRIVATE-TOKEN: […]'],
      [`Basic ${'dXNlcjpwYXNz'}=`, 'Basic […]'],
      [`ghp_${'R5'.repeat(18)}`, '[…]'],
      [`${'Zm9vYmFy/+'.repeat(4)}`, '[…]'],
    ];
    for (const [raw, masked] of cases) expect(maskCredentials(raw), raw.slice(0, 12)).toBe(masked);
    for (const kept of ['No token provided', 'glab-tracker failed', 'Basic authentication failed', '404 Project Not Found', 'acme-group/sub/tracker']) expect(maskCredentials(kept)).toBe(kept);
  });

  /** One tool call to the in-process server, with glab answering `stdout`. */
  const callWith = async (stdout: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: unknown }> => {
    const run: GlabRun = async () => ({ code: 0, stderr: '', stdout });
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(gitlabGlabTransport(HOST, run));
    try {
      const r = await client.callTool({ name, arguments: args });
      return { isError: r.isError === true, body: JSON.parse((r.content as Array<{ text: string }>)[0]!.text) };
    } finally {
      await client.close();
    }
  };

  it('a GraphQL refusal (HTTP 200 with errors), whole or partial, is an error in masked words, never an empty or partial answer', async () => {
    expect(await callWith(JSON.stringify({ data: { projects: null }, errors: [{ message: `denied for glpat-${'m3'.repeat(10)}` }] }), 'list_projects', {}))
      .toEqual({ isError: true, body: { status: 502, message: 'denied for […]' } });
    expect(await callWith(JSON.stringify({ data: { project: { workItems: null } }, errors: [{ message: 'Query complexity exceeded' }] }), 'list_work_items', { project_id: KEY }))
      .toEqual({ isError: true, body: { status: 502, message: 'Query complexity exceeded' } });
    const item = JSON.parse(readFileSync(join(FIXTURES, 'get_work_item.json'), 'utf8')) as { data: unknown };
    expect(await callWith(JSON.stringify({ ...item, errors: [{ message: 'Notes resolver failed', path: ['project', 'workItems', 'nodes', 0, 'widgets'] }] }), 'get_work_item', { project_id: KEY, work_item_iid: 42, include: ['notes'] }))
      .toEqual({ isError: true, body: { status: 502, message: 'Notes resolver failed' } });
  });

  it('a successful answer masks a known credential format in issue text, and keeps ordinary text such as a commit SHA', async () => {
    const item = JSON.parse(readFileSync(join(FIXTURES, 'get_work_item.json'), 'utf8')) as { data: { project: { workItems: { nodes: Array<Record<string, unknown>> } } } };
    const sha40 = 'a'.repeat(20) + '0123456789abcdef0123';
    // crew#2083: an opaque GitLab OAuth token (64 hex, no prefix) too. Made-up values.
    item.data.project.workItems.nodes[0]!['description'] = `pasted glpat-${'n4'.repeat(10)} by mistake, and ${'9c'.repeat(32)}; fixed in ${sha40}`;
    const r = await callWith(JSON.stringify(item), 'get_work_item', { project_id: KEY, work_item_iid: 42 });
    expect(r.isError).toBe(false);
    expect((r.body as Record<string, unknown>)['description']).toBe(`pasted […] by mistake, and […]; fixed in ${sha40}`);
  });
});

describe('the registry probes and saves it like any MCP source (no token, no secret)', () => {
  it('lists the profile’s tools; the reads are reads, the writes register switched off until a person grants them', async () => {
    const dir = join(base, `reg-${Date.now()}`);
    const secrets = { available: true, has: async () => false, get: async () => null, set: async () => undefined, delete: async () => undefined } as unknown as SecretStore;
    const registry = new McpRegistry({ store: new McpRegistryStore(join(dir, 'mcp')), secrets, probe: probeMcpServer, discover: () => [], now: () => Date.parse('2026-12-05T17:00:00Z') });
    const preview = await registry.preview(config());
    const gl = profileFor('gitlab')!;
    const named = new Set([gl.tools.read.tool, gl.tools.search.tool, gl.tools.account!.tool, gl.tools.comment.tool, gl.tools.transition.tool, ...gl.picker.tools]);
    expect(new Set(preview.tools.map((t) => t.name))).toEqual(named);
    for (const t of preview.tools) expect([t.name, t.class]).toEqual([t.name, ['save_note', 'save_work_item'].includes(t.name) ? 'write' : 'read']);
    const s = await registry.save(preview.previewHash);
    expect(s.tools.filter((t) => t.enabled).map((t) => t.name).sort()).toEqual(['get_project', 'get_user', 'get_work_item', 'list_projects', 'list_work_items']);
    expect(s.tools.find((t) => t.name === 'get_work_item')?.binding).toMatchObject({ policy: 'gitlab/get_work_item@2' });
    // tools/list ran in process: glab was asked only whether it is signed in (exit status).
    expect(calls().map((c) => c.args)).toEqual([['auth', 'status', '--hostname', HOST]]);
    expect(deriveToolClass(preview.tools.find((t) => t.name === 'save_note')!.annotations)).toBe('write');
  });

  it('crew#2083: a source naming its instance token prefix is saved with it, and the access check reads it from the saved record', async () => {
    const dir = join(base, `reg-prefix-${Date.now()}`);
    const store = new McpRegistryStore(join(dir, 'mcp'));
    const secrets = { available: true, has: async () => false, get: async () => null, set: async () => undefined, delete: async () => undefined } as unknown as SecretStore;
    const registry = new McpRegistry({ store, secrets, probe: probeMcpServer, discover: () => [], now: () => Date.parse('2026-12-05T17:00:00Z') });
    await registry.save((await registry.preview(config(['--hostname', HOST, '--token-prefix', 'acme-']))).previewHash);
    const servers = (await store.read()).servers;
    expect(servers.map((x) => x.args)).toEqual([['--hostname', HOST, '--token-prefix', 'acme-']]);
    expect(gitlabTokenPrefixes(servers)).toEqual(['acme-']);
    expect(gitlabTokenPrefixes([config()])).toEqual([]);
  });

  it("glab signed out: the Test fails with the one command to run, and nothing is saved", async () => {
    shim({ GL_TRACKER_SIGNED_OUT: '1' });
    const secrets = { available: true, has: async () => false, get: async () => null, set: async () => undefined, delete: async () => undefined } as unknown as SecretStore;
    const registry = new McpRegistry({ store: new McpRegistryStore(join(base, `reg-out-${Date.now()}`, 'mcp')), secrets, probe: probeMcpServer, discover: () => [], now: () => Date.parse('2026-12-05T17:00:00Z') });
    await expect(registry.preview(config())).rejects.toThrow(`glab is not signed in to ${HOST} on the computer crew runs on: run glab auth login --hostname ${HOST} --web --setup-git-credential-helper`);
  });
});

describe("the gate reads issues through glab's sign-in, and every admission rule holds", () => {
  const entry = (tools: string[] = ['get_work_item', 'list_work_items', 'list_projects', 'get_project', 'get_user', 'save_note', 'save_work_item']): PmEntry => ({
    id: 'e-gl', name: 'gitlab', system: 'gitlab', enabled: true, access: { see: true, query: true, projects: [], everyProject: true }, trackers: [],
    record: { ...config(), tools: tools.map((name) => ({ name, present: true })) } as unknown as PmEntry['record'],
  });
  const gate = (identity?: (host: string) => Promise<string | null>): PmGate => new PmGate({
    store: { read: async () => ({ version: 1, servers: [] }) as never },
    secret: async () => null,
    record: { append: async () => undefined },
    audit: { record: () => undefined },
    schedulers: { for: () => ({ admit: async () => ({ done: () => undefined }) }) } as never,
    invoke: invokeMcpTool,
    ...(identity !== undefined ? { glabIdentity: identity } : {}),
  });

  it('get_work_item: one graphql call on stdin, then the item admitted by its own webUrl with labels, assignees and comments', async () => {
    const b = bindingFor('gitlab', 'get_work_item')!;
    const p = b.bindArgs({ project_id: KEY, work_item_iid: 42, include: ['notes'] }, [SUB]);
    if (!p.ok) throw new Error(p.reason);
    const g = gate();
    const r = await g.vendorRead(entry(), 'get_work_item', p.args, 'unit');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [c] = calls();
    expect(c!.args).toEqual(['api', '--hostname', HOST, 'graphql', '--input', '-']);
    expect(JSON.parse(c!.stdin).variables).toEqual({ p: KEY, iid: '42', notes: true, nf: 20, na: null });
    // Only the allowlisted names reached glab: the proxy and HOME, never a token, key or debug switch.
    expect(c!.env.sort()).toEqual(['HOME', 'HTTPS_PROXY']);
    const out = b.project(r.result, p, await g.projectOpts(entry(), r.credential, 'unit'));
    expect(out).toMatchObject({ ok: true, items: [{ trackerId: 'trk_sub', ref: `${KEY}#42`, value: { iid: 42, state: 'open', type: 'Issue', author: 'gl-user-a', assignees: ['gl-user-b'], labels: ['type::bug', 'priority::2', 'sample'], url: `https://gitlab.com/${KEY}/-/work_items/42` } }] });
    const value = (out as { items: Array<{ value: Record<string, unknown> }> }).items[0]!.value;
    expect(value['comments']).toEqual([{ author: expect.any(String), created: expect.any(String), body: 'First sample comment.' }, { author: expect.any(String), created: expect.any(String), body: 'Second sample comment.' }]);
    expect(value).not.toHaveProperty('labelsNote');
    // Another linked host's tracker is never answered from this source.
    const other: LinkedTracker = { trackerId: 'trk_self', tenant: 'gitlab.example.org', key: KEY };
    const po = b.bindArgs({ project_id: KEY, work_item_iid: 42 }, [other]);
    if (!po.ok) throw new Error(po.reason);
    expect(b.project(r.result, po, await g.projectOpts(entry(), r.credential, 'unit'))).toMatchObject({ ok: false, code: 'outside_linked_set' });
  });

  it('list_work_items admits each row by its own webUrl; unknown arguments never reach glab', async () => {
    const b = bindingFor('gitlab', 'list_work_items')!;
    const p = b.bindArgs({ project_id: KEY, search: 'sample', state: 'opened', first: 5 }, [SUB]);
    if (!p.ok) throw new Error(p.reason);
    const r = await gate().vendorRead(entry(), 'list_work_items', p.args, 'unit');
    if (!r.ok) throw new Error(r.reason);
    expect(JSON.parse(calls()[0]!.stdin).variables).toEqual({ p: KEY, first: 5, search: 'sample', state: 'opened', types: null });
    const out = b.project(r.result, p, { launchTenant: HOST });
    expect(out).toMatchObject({ ok: true, next: null });
    expect((out as { items: Array<{ ref: string }> }).items.map((i) => i.ref)).toEqual([`${KEY}#8836`, `${KEY}#8828`]);
    writeFileSync(record, '');
    const bad = await gate().vendorRead(entry(), 'list_work_items', { project_id: KEY, author_username: 'x' }, 'unit');
    expect(bad.ok && JSON.stringify(bad.result)).toContain('author_username is not an argument of this tool');
    expect(calls()).toEqual([]);
  });

  it("glab signed out reads as GitLab's 401, with the sign-in command, never the vendor's other words", async () => {
    shim({ GL_TRACKER_SIGNED_OUT: '1' });
    const b = bindingFor('gitlab', 'get_work_item')!;
    const p = b.bindArgs({ project_id: KEY, work_item_iid: 42 }, [SUB]);
    if (!p.ok) throw new Error(p.reason);
    const r = await gate().vendorRead(entry(), 'get_work_item', p.args, 'unit');
    if (!r.ok) throw new Error(r.reason);
    const out = b.project(r.result, p, { launchTenant: HOST });
    expect(out).toMatchObject({ ok: false, code: 'vendor_error' });
    expect((out as { reason: string }).reason).toContain('(HTTP 401)');
    expect((out as { reason: string }).reason).toContain('glab auth login --hostname <host> --web --setup-git-credential-helper');
    expect((out as { reason: string }).reason).not.toMatch(/fine-grained|MCP resource|Execute permission/);
  });

  it('the picker lists and looks up projects on the host the entry was started for only', async () => {
    const gl = profileFor('gitlab')!;
    const g = gate(async () => `${HOST}:7`);
    const io: PickerIo = {
      source: 'gitlab',
      launchTenant: HOST,
      call: async (tool, args): Promise<PersonRead> => {
        const r = await g.personCall(entry(), tool, args);
        return r.ok ? { ok: true, result: r.result } : r;
      },
      op: async (): Promise<PersonRead> => ({ ok: false, code: 'pm_tool_not_allowed', reason: 'no op' }),
    };
    expect(await gl.picker.list(io, 'track', {}, null)).toEqual({ ok: true, rows: [{ tenant: HOST, key: KEY, label: 'acme-group / sub / tracker' }], next: null });
    expect(await gl.picker.lookup(io, HOST, KEY)).toMatchObject({ ok: true, key: KEY });
    expect(await gl.picker.lookup(io, 'gitlab.example.org', KEY)).toMatchObject({ ok: false, status: 422, code: 'tracker_unknown' });
    expect(await gl.picker.list({ ...io, launchTenant: null }, '', {}, null)).toMatchObject({ ok: false, code: 'tracker_unknown' });
  });
});

describe("crew#2089: a project whose path starts with the instance's prefix is still listed, linked and read", () => {
  // A mixed-case path segment that starts with the named prefix and has 20 or more characters after it: the shape the
  // instance-prefix mask catches. GitLab validated it as a path, so it is a name, never a credential.
  const PATH2 = 'eng/acme-Customer-Billing-Service2';
  const KEY2 = PATH2.toLowerCase();
  const tok = `acme-${'Q9x'.repeat(7)}`; // made up, built at run time
  /** A captured glab answer with the fixture project's path replaced by PATH2. */
  const answer = (name: string): string => readFileSync(join(FIXTURES, `${name}.json`), 'utf8').replaceAll(KEY, PATH2);
  /** The tracker server started with `--token-prefix acme-`, glab answering each call from `pick`. */
  const io = (pick: (args: string[]) => string, code = 0): PickerIo => ({
    source: 'gitlab',
    launchTenant: HOST,
    call: async (tool, args): Promise<PersonRead> => {
      const client = new Client({ name: 'test', version: '1' });
      await client.connect(gitlabGlabTransport(HOST, async (a) => ({ code, stderr: code === 0 ? '' : 'glab: 404 Not Found (HTTP 404)', stdout: pick([...a]) }), 'acme-'));
      try {
        return { ok: true, result: await client.callTool({ name: tool, arguments: args }) };
      } finally {
        await client.close();
      }
    },
    op: async (): Promise<PersonRead> => ({ ok: false, code: 'pm_tool_not_allowed', reason: 'no op' }),
  });

  it('the picker lists and looks it up on the captured project answers', async () => {
    const gl = profileFor('gitlab')!;
    const pio = io((a) => (a.includes('graphql') ? answer('list_projects') : answer('get_project')));
    expect(await gl.picker.list(pio, '', {}, null)).toMatchObject({ ok: true, rows: [{ tenant: HOST, key: KEY2 }] });
    expect(await gl.picker.lookup(pio, HOST, KEY2)).toMatchObject({ ok: true, key: KEY2 });
  });

  it('a work item in it is admitted by its own webUrl, and a token in its text is still masked', async () => {
    const item = JSON.parse(answer('get_work_item')) as { data: { project: { workItems: { nodes: Array<Record<string, unknown>> } } } };
    item.data.project.workItems.nodes[0]!['description'] = `pasted ${tok} by mistake`;
    const r = await io(() => JSON.stringify(item)).call('get_work_item', { project_id: PATH2, work_item_iid: 42 });
    if (!r.ok) throw new Error(r.reason);
    const b = bindingFor('gitlab', 'get_work_item')!;
    const p = b.bindArgs({ project_id: KEY2, work_item_iid: 42 }, [{ trackerId: 'trk_2', tenant: HOST, key: KEY2 }]);
    if (!p.ok) throw new Error(p.reason);
    const out = b.project(r.result, p, { launchTenant: HOST });
    expect(out).toMatchObject({ ok: true });
    expect(JSON.stringify(out)).toContain('pasted […] by mistake');
    expect(JSON.stringify(out)).not.toContain(tok);
  });

  it('list_work_items: each item in it is admitted by its own webUrl', async () => {
    const r = await io(() => answer('list_work_items')).call('list_work_items', { project_id: PATH2 });
    if (!r.ok) throw new Error(r.reason);
    const b = bindingFor('gitlab', 'list_work_items')!;
    const p = b.bindArgs({ project_id: KEY2 }, [{ trackerId: 'trk_2', tenant: HOST, key: KEY2 }]);
    if (!p.ok) throw new Error(p.reason);
    const out = b.project(r.result, p, { launchTenant: HOST }) as { ok: boolean; items?: unknown[] };
    expect(out).toMatchObject({ ok: true });
    expect(JSON.stringify(out)).toContain(`https://${HOST}/${PATH2}/-/`);
  });

  /** One tool's answer through the server started with `--token-prefix acme-`, glab answering `stdout`. */
  const said = async (tool: string, args: Record<string, unknown>, stdout: string): Promise<unknown> => {
    const r = await io(() => stdout).call(tool, args);
    if (!r.ok) throw new Error(r.reason);
    return JSON.parse((r.result as { content: Array<{ text: string }> }).content[0]!.text);
  };

  it('xreview: only a value of the exact identity shape, at its own place in its own tool answer, keeps the prefix', async () => {
    const node = (over: Record<string, unknown>): string => JSON.stringify({ data: { projects: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'gid://gitlab/Project/1', fullPath: PATH2, name: 'n', nameWithNamespace: 'n', webUrl: `https://${HOST}/${PATH2}`, visibility: 'private', archived: false, ...over }] } } });
    const listed = async (over: Record<string, unknown>): Promise<Record<string, unknown>> => ((await said('list_projects', {}, node(over))) as { nodes: Array<Record<string, unknown>> }).nodes[0]!;
    expect(await listed({})).toMatchObject({ fullPath: PATH2, webUrl: `https://${HOST}/${PATH2}` });
    // Not an identity place: the full mask.
    expect((await listed({ name: tok }))['name']).toBe('[…]');
    expect(JSON.stringify(await listed({ extra: { fullPath: `eng/${tok}`, webUrl: `https://${HOST}/eng/${tok}` }, more: [{ fullPath: `eng/${tok}` }] }))).not.toContain(tok);
    expect(JSON.stringify(await listed({ [tok]: 'v' }))).not.toContain(tok);
    expect(JSON.stringify(await listed({ fullPath: [`eng/${tok}`] }))).not.toContain(tok);
    // An identity place, not the identity's exact shape: the full mask.
    for (const fullPath of [`eng/x ${tok}`, `eng/../${tok}`, `${tok}`, `eng/${tok}\nx`, `eng\\${tok}`]) expect(JSON.stringify(await listed({ fullPath })), fullPath).not.toContain(tok);
    for (const webUrl of [`https://${HOST}/eng/x ${tok}`, `https://${HOST}/eng/p\n${tok}`, `https://${HOST}/eng/p%3Ft=${tok}`, `https://${HOST}/${tok}/../eng/p`, `https://${HOST}/eng/p?t=${tok}`,
      `https://${HOST}/eng/p#${tok}`, `https://u:${tok}@${HOST}/eng/p`, `http://${HOST}/eng/${tok}`, `https://attacker.example/eng/${tok}`, `https://${tok}/eng/p`, `https://${HOST}/${tok}`,
      `https://${HOST}/eng/${tok}/-/work_items/1`]) expect(JSON.stringify(await listed({ webUrl })), webUrl).not.toContain(tok);
    // The built-in shapes are masked at an identity place too.
    const gl = `glpat-${'Q9x'.repeat(7)}`;
    expect(JSON.stringify(await listed({ fullPath: `eng/${gl}`, webUrl: `https://${HOST}/eng/${gl}` }))).not.toContain(gl);
    // get_project: its own places only, and a URL on another host is masked.
    const project = (over: Record<string, unknown>): string => JSON.stringify({ id: 1, path_with_namespace: PATH2, name_with_namespace: `eng / ${tok}`, default_branch: 'main', visibility: 'private', web_url: `https://${HOST}/${PATH2}`, ...over });
    expect(await said('get_project', { project_id: PATH2 }, project({}))).toMatchObject({ path_with_namespace: PATH2, web_url: `https://${HOST}/${PATH2}`, name_with_namespace: 'eng / […]' });
    expect(JSON.stringify(await said('get_project', { project_id: PATH2 }, project({ web_url: `https://attacker.example/eng/${tok}`, path_with_namespace: `eng/x ${tok}` })))).not.toContain(tok);
    // A work item: its own webUrl only, never a nested one or a project URL in its place.
    const item = (top: Record<string, unknown>): string => {
      const v = JSON.parse(answer('get_work_item')) as { data: { project: { workItems: { nodes: Array<Record<string, unknown>> } } } };
      Object.assign(v.data.project.workItems.nodes[0]!, top);
      return JSON.stringify(v);
    };
    const read = async (top: Record<string, unknown>): Promise<string> => JSON.stringify(await said('get_work_item', { project_id: PATH2, work_item_iid: 42 }, item(top)));
    const itemUrl = `https://${HOST}/eng/${tok}/-/work_items/42`;
    expect(await read({ author: { webUrl: itemUrl } })).not.toContain(tok);
    // round 2: a key an object inherits (`constructor`, `toString`, `__proto__`), or an empty key, is no identity place.
    for (const k of ['constructor', 'toString', 'valueOf', '__proto__']) expect(await read({ [k]: itemUrl }), k).not.toContain(tok);
    expect(await read({ '': { webUrl: itemUrl } })).not.toContain(tok);
    expect(await read({ widgets: [{ webUrl: itemUrl }] })).not.toContain(tok);
    expect(await read({ webUrl: `https://${HOST}/eng/${tok}` })).not.toContain(tok);
    expect(await read({ webUrl: `https://${HOST}/${tok}/../eng/p/-/work_items/42` })).not.toContain(tok);
    // list_work_items: each item's own webUrl only.
    const listedItems = async (over: Record<string, unknown>): Promise<string> => {
      const v = JSON.parse(answer('list_work_items')) as { data: { project: { workItems: { nodes: Array<Record<string, unknown>> } } } };
      Object.assign(v.data.project.workItems.nodes[0]!, over);
      return JSON.stringify(await said('list_work_items', { project_id: PATH2 }, JSON.stringify(v)));
    };
    for (const over of [{ author: { webUrl: itemUrl } }, { webUrl: `https://attacker.example/eng/${tok}/-/work_items/42` }, { webUrl: `https://${HOST}/eng/${tok}` }, { constructor: itemUrl }])
      expect(await listedItems(over), JSON.stringify(Object.keys(over))).not.toContain(tok);
    // round 2: an error answer (glab failed, or GraphQL errors) keeps the full mask: GitLab's words stay, the token does not.
    const failed = await io(() => JSON.stringify({ message: `no ${itemUrl}` }), 1).call('get_project', { project_id: PATH2 });
    if (!failed.ok) throw new Error(failed.reason);
    expect(failed.result).toMatchObject({ isError: true });
    expect(JSON.stringify(failed.result)).toContain(`no https://${HOST}/eng/[…]/-/work_items/42`);
    expect(JSON.stringify(failed.result)).not.toContain(tok);
    const refused = await io(() => JSON.stringify({ data: { project: null }, errors: [{ message: `denied ${itemUrl}` }] })).call('get_work_item', { project_id: PATH2, work_item_iid: 42 });
    if (!refused.ok) throw new Error(refused.reason);
    expect(refused.result).toMatchObject({ isError: true });
    expect(JSON.stringify(refused.result)).toContain('denied https://');
    expect(JSON.stringify(refused.result)).not.toContain(tok);
  });
});

describe("a person's write is pinned to the account glab is signed in to (codex DES W20)", () => {
  const entry = (): PmEntry => ({
    id: 'e-gl', name: 'gitlab', system: 'gitlab', enabled: true, access: { see: true, query: true, projects: [], everyProject: true }, trackers: [],
    record: { ...config(), tools: [{ name: 'save_note', present: true }, { name: 'save_work_item', present: true }, { name: 'get_user', present: true }] } as unknown as PmEntry['record'],
  });
  const gate = (identity?: (host: string) => Promise<string | null>): PmGate => new PmGate({
    store: { read: async () => ({ version: 1, servers: [] }) as never },
    secret: async () => null,
    record: { append: async () => undefined },
    audit: { record: () => undefined },
    schedulers: { for: () => ({ admit: async () => ({ done: () => undefined }) }) } as never,
    invoke: invokeMcpTool,
    ...(identity !== undefined ? { glabIdentity: identity } : {}),
  });
  const note = { project_id: KEY, work_item_iid: 42, body: 'A comment.' };
  /** glab's account, read in turn: the check, the read right before tools/call, the read right after it. */
  const accounts = (...ids: string[]) => {
    let i = 0;
    return async (): Promise<string | null> => `${HOST}:${ids[Math.min(i++, ids.length - 1)]}`;
  };

  it('crew#2082: glab switched to another account after the check but before the send: nothing is sent', async () => {
    writeFileSync(record, '');
    const r = await gate(accounts('7', '8')).vendorRead(entry(), 'save_note', note, 'person', undefined, sha(`glab:${HOST}:7`));
    expect(r).toMatchObject({ ok: false, code: 'credential_changed' });
    expect((r as { reason: string }).reason).toContain('nothing was sent');
    expect(calls().some((c) => c.args.includes('POST'))).toBe(false);
  });

  it('crew#2082: a comment GitLab recorded as another account is sent_as_other, never sent, even when glab reads back the pinned account (A->B->A)', async () => {
    // glab answers account 7 at every read crew makes; GitLab recorded the comment as 8 (glab switched and back mid-send).
    shim({ GL_TRACKER_ACTOR_ID: '8' });
    writeFileSync(record, '');
    const r = await gate(accounts('7', '7', '7')).vendorRead(entry(), 'save_note', note, 'person', undefined, sha(`glab:${HOST}:7`));
    expect(r).toMatchObject({ ok: false, code: 'sent_as_other' });
    expect((r as { reason: string }).reason).toContain('GitLab recorded save_note');
    expect(calls().some((c) => c.args.includes('POST'))).toBe(true);
    // An answer naming no author is not taken as the pinned account either.
    shim({ GL_TRACKER_ACTOR_ID: 'none' });
    const unnamed = await gate().vendorRead(entry(), 'save_note', note, 'person', undefined, sha(`glab:${HOST}:7`));
    expect(unnamed).toMatchObject({ ok: false, code: 'sent_as_other' });
    expect((unnamed as { reason: string }).reason).toContain('did not prove which account');
    // GitLab recorded the pinned account: sent.
    shim();
    expect(answer(await gate().vendorRead(entry(), 'save_note', note, 'person', undefined, sha(`glab:${HOST}:7`)))).toMatchObject({ acted_as: 7, body: 'A comment.' });
  });

  const move = (state: 'closed' | 'opened') => gate().vendorRead(entry(), 'save_work_item', { project_id: KEY, work_item_iid: 42, state }, 'person', undefined, sha(`glab:${HOST}:7`));
  const fresh = (knobs: Record<string, string> = {}): void => { rmSync(`${record}.events`, { force: true }); writeFileSync(record, ''); shim(knobs); };
  const puts = (): number => calls().filter((c) => c.args.includes('PUT')).length;
  /** The tool's own answer inside a gate result: a refusal answered as `isError` is not a success. */
  const answer = (r: unknown): Record<string, unknown> => {
    const res = (r as { ok: boolean; result?: { isError?: boolean; content?: Array<{ text: string }> } });
    if (!res.ok || res.result?.isError === true) throw new Error(`not a success: ${JSON.stringify(r).slice(0, 300)}`);
    return JSON.parse(res.result!.content![0]!.text) as Record<string, unknown>;
  };

  it('crew#2082: a close or a reopen is checked against its own new state event (newer than the one read before the PUT)', async () => {
    // Seeded: closed, reopened (open). A close GitLab recorded as 8: sent_as_other; as 7: sent.
    fresh({ GL_TRACKER_ACTOR_ID: '8' });
    expect(await move('closed')).toMatchObject({ ok: false, code: 'sent_as_other' });
    expect(puts()).toBe(1);
    fresh();
    expect(answer(await move('closed'))).toMatchObject({ state: 'closed', acted_as: 7 });
    expect(puts()).toBe(1);
    // Seeded: closed, reopened, closed (closed). A reopen: the same.
    fresh({ GL_TRACKER_EVENTS_SEED: '3', GL_TRACKER_ACTOR_ID: '8' });
    expect(await move('opened')).toMatchObject({ ok: false, code: 'sent_as_other' });
    fresh({ GL_TRACKER_EVENTS_SEED: '3' });
    expect(answer(await move('opened'))).toMatchObject({ state: 'opened', acted_as: 7 });
  });

  it('crew#2082: a change that changed nothing is no account’s doing; another change landing meanwhile proves no actor', async () => {
    // Already closed (seed 1) and GitLab keeps the earlier closer: nothing changed, so nothing is refused.
    fresh({ GL_TRACKER_EVENTS_SEED: '1', GL_TRACKER_ACTOR_ID: '8' });
    expect(answer(await move('closed'))).toMatchObject({ unchanged: true, acted_as: null });
    // xreview r2: no new event while the issue was NOT already in that state is the change's event missing from the read
    // (a lagging replica), never "changed nothing".
    fresh({ GL_TRACKER_EVENTS_LAG: '1' });
    expect(await move('closed')).toMatchObject({ ok: false, code: 'sent_as_other' });
    expect(puts()).toBe(1);
    // xreview r2: a change that changed nothing still says when glab's account changed under it.
    fresh({ GL_TRACKER_EVENTS_SEED: '1' });
    expect(await gate(accounts('7', '7', '8')).vendorRead(entry(), 'save_work_item', { project_id: KEY, work_item_iid: 42, state: 'closed' }, 'person', undefined, sha(`glab:${HOST}:7`))).toMatchObject({ ok: false, code: 'credential_changed' });
    // Another client moved it during the PUT: three new events, so which one is this change is not proven.
    fresh({ GL_TRACKER_CONCURRENT: '1' });
    const r = await move('closed');
    expect(r).toMatchObject({ ok: false, code: 'sent_as_other' });
    expect((r as { reason: string }).reason).toContain('did not prove which account');
  });

  it('crew#2082: the state history is read in full, page by page; a history crew cannot read in full sends nothing or proves no actor', async () => {
    // 250 events: three pages, read before and after.
    fresh({ GL_TRACKER_EVENTS_SEED: '250', GL_TRACKER_ACTOR_ID: '8' });
    expect(await move('closed')).toMatchObject({ ok: false, code: 'sent_as_other' });
    expect(calls().some((c) => c.args.some((a) => a.endsWith('per_page=100&page=3')))).toBe(true);
    fresh({ GL_TRACKER_EVENTS_SEED: '250' });
    expect(answer(await move('closed'))).toMatchObject({ acted_as: 7 });
    // 998 events leave room for this change's in the read after it (999 then, all readable).
    fresh({ GL_TRACKER_EVENTS_SEED: '998' });
    expect(answer(await move('closed'))).toMatchObject({ acted_as: 7 });
    // A page that fails before the PUT, or a history with no room left (999 or more): nothing is sent.
    for (const knobs of [{ GL_TRACKER_EVENTS_SEED: '150', GL_TRACKER_EVENTS_FAIL_PAGE: '2' }, { GL_TRACKER_EVENTS_SEED: '999' }, { GL_TRACKER_EVENTS_SEED: '1000' }]) {
      fresh(knobs);
      const r = await move('closed');
      expect(JSON.stringify(r), JSON.stringify(knobs)).toContain('nothing was sent');
      expect(puts(), JSON.stringify(knobs)).toBe(0);
    }
    // The read after the PUT fails: the change was sent, and no actor is proven.
    fresh({ GL_TRACKER_EVENTS_FAIL_AFTER: '1' });
    expect(await move('closed')).toMatchObject({ ok: false, code: 'sent_as_other' });
    expect(puts()).toBe(1);
  });

  it('xreview r2: a history read slower than the pre-write budget sends nothing (the caller would have given up)', async () => {
    fresh({ GL_TRACKER_EVENTS_SEED: '250', GL_TRACKER_EVENTS_DELAY_MS: '3000' });
    const r = await move('closed');
    expect(JSON.stringify(r)).toContain('took too long; nothing was sent');
    expect(puts()).toBe(0);
  }, 30_000);

  it('crew#2082: a read whose account changed while it ran is credential_changed (its answer may be another account’s)', async () => {
    const r = await gate(accounts('7', '7', '8')).vendorRead(entry(), 'get_user', { me: true }, 'person', undefined, sha(`glab:${HOST}:7`));
    expect(r).toMatchObject({ ok: false, code: 'credential_changed' });
    expect((r as { reason: string }).reason).toContain('nothing was written');
  });

  it('crew#2083: a comment holding a value named as a secret, or a token of any GitLab prefix, is refused; identifiers and slugs are posted', async () => {
    // Made-up values, built at run time so no literal looks like a credential.
    const FAKE = 'x7Kq9Zr2'.repeat(3);
    for (const body of [`gitlab_personal_access_token=${FAKE}`, `GITLAB_TOKEN=${FAKE}`, `private_token: "${FAKE}"`, `export API_KEY=${FAKE}`, `ACCESS_TOKEN_FOR_GITLAB=${FAKE}`, `my_gitlab_personal_pat=${FAKE.toLowerCase()}`, `authToken: ${FAKE}`, `job gljsrt-${'Q9'.repeat(10)}`, `ws glwt-${'Q9'.repeat(10)}`]) { // ggignore: made-up values
      writeFileSync(record, '');
      const r = await gate().vendorRead(entry(), 'save_note', { ...note, body }, 'person', undefined, sha(`glab:${HOST}:7`));
      expect(JSON.stringify(r), body).toContain('credential-shaped value');
      expect(calls().some((c) => c.args.includes('POST')), body).toBe(false);
    }
    for (const body of ['On feature-1234-add-login-page and Feature-1234-Add-Login-Page', 'id 550e8400-e29b-41d4-a716-446655440000', `fixed in ${'ab12'.repeat(10)}`, 'see https://gitlab.com/acme/widgets/-/issues/1234?scope=all&state=opened', 'Fixed getApiKeyForUserIdV2, oauth2ClientCredentials and Issue2083RegressionTest', 'path_to_file=/usr/local/bin/something/long', 'branch: feature-1234-add-login-page', 'the token rotation works now; key rotation next', 'version: 0.239.0-rc.12345678']) {
      writeFileSync(record, '');
      expect(answer(await gate().vendorRead(entry(), 'save_note', { ...note, body }, 'person', undefined, sha(`glab:${HOST}:7`))), body).toMatchObject({ acted_as: 7 });
      expect(JSON.parse(calls().find((c) => c.args.includes('POST'))!.stdin), body).toEqual({ body });
    }
  });

  it('the card reads the account (its credential = glab:<host>:<id>); the write sends only while that account is signed in', async () => {
    const card = await gate().vendorRead(entry(), 'get_user', { me: true }, 'person');
    if (!card.ok) throw new Error(card.reason);
    expect(card.credential).toBe(sha(`glab:${HOST}:7`));
    writeFileSync(record, '');
    const sent = await gate().vendorRead(entry(), 'save_note', note, 'person', undefined, card.credential!);
    expect(sent.ok).toBe(true);
    const post = calls().find((c) => c.args.includes('POST'))!;
    expect(post.args).toEqual(['api', '--hostname', HOST, '--method', 'POST', `projects/${encodeURIComponent(KEY)}/issues/42/notes`, '--header', 'Content-Type: application/json', '--input', '-']);
    expect(JSON.parse(post.stdin)).toEqual({ body: 'A comment.' });
  });

  it('glab switched to another account after the card: nothing is sent (credential_changed)', async () => {
    const card = await gate().vendorRead(entry(), 'get_user', { me: true }, 'person');
    if (!card.ok) throw new Error(card.reason);
    shim({ GL_TRACKER_USER_ID: '8' });
    writeFileSync(record, '');
    expect(await gate().vendorRead(entry(), 'save_note', note, 'person', undefined, card.credential!)).toMatchObject({ ok: false, code: 'credential_changed' });
    expect(calls().some((c) => c.args.includes('POST'))).toBe(false);
  });

  it('a comment with a quick action line (/close, /move ...) is refused before glab posts anything', async () => {
    for (const body of ['/close', 'Done.\n/move other/project', 'ok\r\n  /label ~x', '\t/confidential', '\f/close', '\v/close', '\u0000/close', 'a\n\u00a0/close', '\ufeff/close', '\u200b/close']) {
      writeFileSync(record, '');
      const r = await gate().vendorRead(entry(), 'save_note', { ...note, body }, 'person', undefined, sha(`glab:${HOST}:7`));
      expect(JSON.stringify(r), JSON.stringify(body)).toContain('a GitLab quick action');
      expect(calls().some((c) => c.args.includes('POST')), JSON.stringify(body)).toBe(false);
    }
    writeFileSync(record, '');
    expect(await gate().vendorRead(entry(), 'save_note', { ...note, body: 'a path a/b and 1/2 mid-line' }, 'person', undefined, sha(`glab:${HOST}:7`))).toMatchObject({ ok: true });
    expect(calls().some((c) => c.args.includes('POST'))).toBe(true);
  });

  it('glab signed out: nothing is sent, and the refusal names the sign-in command', async () => {
    shim({ GL_TRACKER_SIGNED_OUT: '1' });
    const r = await gate().vendorRead(entry(), 'save_note', note, 'person', undefined, sha(`glab:${HOST}:7`));
    expect(r).toMatchObject({ ok: false, code: 'glab_signed_out' });
    expect((r as { reason: string }).reason).toContain(`glab auth login --hostname ${HOST} --web --setup-git-credential-helper`);
    expect(calls().some((c) => c.args.includes('POST'))).toBe(false);
  });
});

describe("crew#2083: an instance's own token prefix, named by the source", () => {
  // Made-up values, built at run time.
  const tok = `acme-${'Q9x'.repeat(7)}`;

  it('the entry takes --hostname, then optionally one --token-prefix of 2 to 20 token characters', () => {
    expect(gitlabGlabEntry(config())).toEqual({ host: HOST, tokenPrefix: null });
    expect(gitlabGlabEntry(config(['--hostname', HOST, '--token-prefix', 'acme-']))).toEqual({ host: HOST, tokenPrefix: 'acme-' });
    expect(gitlabGlabEntry(config(['--hostname', HOST, '--token-prefix', 'corp.pat_']))).toEqual({ host: HOST, tokenPrefix: 'corp.pat_' });
    for (const args of [['--hostname', HOST, '--token-prefix'], ['--hostname', HOST, '--token-prefix', 'a'], ['--hostname', HOST, '--token-prefix', '-acme'], ['--hostname', HOST, '--token-prefix', 'a b'],
      ['--hostname', HOST, '--token-prefix', 'x'.repeat(21)], ['--hostname', HOST, '--token-prefix', 'acme-', '--x'], ['--token-prefix', 'acme-', '--hostname', HOST]]) expect(gitlabGlabEntry(config(args)), JSON.stringify(args)).toBeNull();
    expect(gitlabGlabHost(config(['--hostname', HOST, '--token-prefix', 'acme-']))).toBe(HOST);
  });

  it('the shared mask catches the named prefix (20+ token characters after it), and only when it is named', () => {
    expect(maskKnownCredentials(`use ${tok} now`, ['acme-'])).toBe('use […] now');
    expect(maskCredentials(`use ${tok} now`, ['acme-'])).toBe('use […] now');
    expect(holdsCredential(`use ${tok} now`, ['acme-'])).toBe(true);
    // Not named: a 26-character value is below the 32-character long-run rule, so it is the disclosed limit.
    expect(maskCredentials(`use ${tok} now`)).toBe(`use ${tok} now`);
    // The prefix alone, with a short tail, or with a lower-case one (a project path, branch or host name), is a name: kept.
    // So is the prefix inside a longer name (`my-acme-…`). xreview: long paths, branches with numbers, the host itself.
    for (const kept of ['acme-group/sub/tracker', 'see acme-widgets', `acme-${'Q'.repeat(19)}`, 'acme-platform-infrastructure/tracker', 'feat/acme-feature-1234-user-authentication',
      'https://acme-gitlab.corp.example.com/g/p', 'my-acme-Customer-Billing-Service2', 'eng/acme-customer-billing-service']) {
      expect(maskKnownCredentials(kept, ['acme-']), kept).toBe(kept);
      expect(holdsCredential(kept, ['acme-']), kept).toBe(false);
    }
    // xreview: Markdown emphasis or a quote around it does not hide it.
    for (const wrapped of [`_${tok}_`, `*${tok}*`, `"${tok}"`, `(${tok})`, `\`${tok}\``]) expect(holdsCredential(wrapped, ['acme-']), wrapped).toBe(true);
    // One mask per prefix, however many sources name it.
    expect(maskKnownCredentials(`use ${tok} now`, ['acme-', 'acme-'])).toBe('use […] now');
    // round 2: one pass over the text. Many candidate starts in one run of token characters, none with a capital after
    // it, took quadratic time with a lookahead per candidate.
    const hostile = '_acme-'.repeat(200_000);
    const began = performance.now();
    expect(maskKnownCredentials(hostile, ['acme-'])).toBe(hostile);
    expect(performance.now() - began).toBeLessThan(1_000);
    // A dot in a prefix is a dot, not any character.
    expect(maskKnownCredentials(`corpXpat_${'Q9x'.repeat(7)}`, ['corp.pat_'])).toBe(`corpXpat_${'Q9x'.repeat(7)}`);
    expect(maskKnownCredentials(`corp.pat_${'Q9x'.repeat(7)}`, ['corp.pat_'])).toBe('[…]');
    // A prefix is plain text, never a regular expression.
    expect(maskKnownCredentials('anything (.*) here', ['(.*)'])).toBe('anything (.*) here');
  });

  /** One call to a server whose entry names `prefix`, with glab answering `stdout`; the glab calls it made. */
  const callNamed = async (prefix: string | null, stdout: string, name: string, args: Record<string, unknown>, code = 0): Promise<{ isError: boolean; body: unknown; ran: string[][] }> => {
    const ran: string[][] = [];
    const run: GlabRun = async (a) => {
      ran.push([...a]);
      return { code, stderr: code === 0 ? '' : 'glab: 403 Forbidden (HTTP 403)', stdout };
    };
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(gitlabGlabTransport(HOST, run, prefix));
    try {
      const r = await client.callTool({ name, arguments: args });
      return { isError: r.isError === true, body: JSON.parse((r.content as Array<{ text: string }>)[0]!.text), ran };
    } finally {
      await client.close();
    }
  };

  it('a comment holding a token with the named prefix is refused before glab runs; without the name it is posted (the disclosed limit)', async () => {
    const body = `the deploy token is ${tok}`;
    const refused = await callNamed('acme-', '{}', 'save_note', { project_id: KEY, work_item_iid: 42, body });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.body)).toContain('credential-shaped value');
    expect(refused.ran).toEqual([]);
    const posted = await callNamed(null, JSON.stringify({ id: 1, body, author: { id: 7, username: 'u' }, noteable_iid: 42 }), 'save_note', { project_id: KEY, work_item_iid: 42, body });
    expect(posted.isError).toBe(false);
    expect(posted.ran.some((a) => a.includes('POST'))).toBe(true);
  });

  it('read answers and GitLab error words mask a token with the named prefix', async () => {
    const item = JSON.parse(readFileSync(join(FIXTURES, 'get_work_item.json'), 'utf8')) as { data: { project: { workItems: { nodes: Array<Record<string, unknown>> } } } };
    item.data.project.workItems.nodes[0]!['description'] = `pasted ${tok} by mistake`;
    const read = await callNamed('acme-', JSON.stringify(item), 'get_work_item', { project_id: KEY, work_item_iid: 42 });
    expect((read.body as Record<string, unknown>)['description']).toBe('pasted […] by mistake');
    const failed = await callNamed('acme-', JSON.stringify({ message: `403 Forbidden for ${tok}` }), 'get_project', { project_id: KEY }, 1);
    expect(failed).toMatchObject({ isError: true, body: { status: 403, message: '403 Forbidden for […]' } });
  });
});
