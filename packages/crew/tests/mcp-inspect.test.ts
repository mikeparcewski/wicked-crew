// The MCP inspector bridge (DES-MCP-INSPECTOR-001 §3): real stdio sessions against a tiny fixture
// server, through the routes, with the human-only rule, the method allowlist, the log long-poll,
// secret scrubbing, server-request refusal, timeouts, the session cap and close.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { TerminalAccess } from '../src/api/auth.js';
import type { McpInspectLogResponse, McpInspectRpcResponse, McpInspectStartResponse } from '../src/core/types.js';
import { type ConnectSpec, openTransport, registerMcpInspectRoutes, type InspectRegistry, type TransportOpener } from '../src/mcp-inspect/routes.js';
import { commandName, heldTail, InspectSessions, MAX_SESSIONS } from '../src/mcp-inspect/session.js';
import type { McpToolAnnotations, McpToolClass } from '../src/core/types.js';
import type { McpUpstreamConfig } from '../src/mcp/probe.js';

const SERVER = join(import.meta.dirname, 'fixtures', 'mcp', 'inspect-server.mjs');
const HUMAN = { 'x-actor': 'human:operator' };
const AGENT = { 'x-actor': 'agent:operator' };
const OBSERVER = { 'x-actor': 'human:observer' };
const TOKEN = 'tok-1234567890-secret';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

async function harness(opts: { terminals?: TerminalAccess; registry?: InspectRegistry; callTimeoutMs?: number; open?: TransportOpener } = {}) {
  const app = Fastify({ logger: false });
  app.decorateRequest('actor', null as unknown as never);
  app.addHook('onRequest', async (req) => {
    const h = req.headers['x-actor'];
    if (typeof h === 'string') {
      const [kind, trust] = h.split(':');
      (req as unknown as { actor: unknown }).actor = { id: `${kind}-1`, kind, trust };
    }
  });
  const sessions = new InspectSessions();
  registerMcpInspectRoutes(app, { sessions, terminals: opts.terminals ?? new TerminalAccess('operator'), ...(opts.registry !== undefined ? { registry: opts.registry } : {}), ...(opts.callTimeoutMs !== undefined ? { callTimeoutMs: opts.callTimeoutMs } : {}), ...(opts.open !== undefined ? { open: opts.open } : {}) });
  await app.ready();
  apps.push(app);
  const start = async (target: unknown, headers = HUMAN) => app.inject({ method: 'POST', url: '/api/v1/mcp-inspect/sessions', headers, payload: { target } });
  const rpc = async (id: string, method: string, params?: unknown, headers = HUMAN) =>
    app.inject({ method: 'POST', url: `/api/v1/mcp-inspect/sessions/${id}/rpc`, headers, payload: { method, ...(params !== undefined ? { params } : {}) } });
  const log = async (id: string, after = 0, wait = 0, headers = HUMAN) => app.inject({ method: 'GET', url: `/api/v1/mcp-inspect/sessions/${id}/log?after=${after}&wait=${wait}`, headers });
  return { app, sessions, start, rpc, log };
}

const stdio = (env?: Record<string, string>) => ({ command: process.execPath, args: [SERVER], ...(env !== undefined ? { env } : {}) });

describe('a typed command is a program of the caller\'s choosing on the daemon host, so it follows the terminal rule', () => {
  const ADMIN = { 'x-actor': 'human:admin' };
  it('by default a human operator is refused before anything starts; an admin is not', async () => {
    let opened = 0;
    const open: TransportOpener = (spec) => { opened++; return openTransport(spec); };
    const h = await harness({ terminals: new TerminalAccess(), open });
    const r = await h.start({ command: '/bin/sh', args: ['-c', 'echo leaked >&2'] });
    expect(r.statusCode, r.body).toBe(403);
    expect(r.json()).toMatchObject({ code: 'terminal_admin_only', error: expect.stringMatching(/admin/) });
    expect(opened).toBe(0);
    expect((await h.start(stdio(), ADMIN)).statusCode).toBe(201);
    expect(opened).toBe(1);
  });

  it('a registered server and a URL stay a human operator\'s', async () => {
    const config = { name: 'fx', kind: 'mcp-stdio', url: null, command: process.execPath, args: [SERVER], env: {}, auth: null } as unknown as McpUpstreamConfig;
    const registry: InspectRegistry = {
      inspectTarget: async () => config, callSecret: async () => ({ secret: null, missing: false }), resolveCall: async () => null,
    };
    const h = await harness({ terminals: new TerminalAccess(), registry });
    const named = await h.start({ server: 'fx' });
    expect(named.statusCode, named.body).toBe(201);
    expect((named.json() as McpInspectStartResponse).session.state).toBe('ready');
    // Nothing listens there: the session is made and says it failed, so the rule did not refuse it.
    expect((await h.start({ url: 'http://127.0.0.1:9/mcp' })).statusCode).toBe(201);
  });
});

describe('the MCP inspector bridge', () => {
  it('connects over stdio, runs the handshake, lists, calls, reads, gets, and logs every message with timings', async () => {
    const h = await harness();
    const res = await h.start(stdio());
    expect(res.statusCode, res.body).toBe(201);
    const { session } = res.json() as McpInspectStartResponse;
    expect(session.state).toBe('ready');
    expect(session.initialize).toMatchObject({ serverInfo: { name: 'inspect-fixture', version: '1.2.3' }, capabilities: { tools: {} }, instructions: 'a fixture' });
    expect(session.target).toMatchObject({ kind: 'stdio', name: 'inspect-server.mjs', envNames: [] });
    expect(session.target.label).toContain('inspect-server.mjs');

    const listed = (await h.rpc(session.id, 'tools/list')).json() as McpInspectRpcResponse;
    expect((listed.response.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(['echo', 'boom', 'whoami', 'slow']);
    const echoed = await h.rpc(session.id, 'tools/call', { name: 'echo', arguments: { text: 'hi there' } });
    expect(echoed.statusCode).toBe(200);
    const echo = echoed.json() as McpInspectRpcResponse;
    expect(echo.response.result).toEqual({ content: [{ type: 'text', text: 'hi there' }] });
    expect(echo.ms).toBeGreaterThanOrEqual(0);
    const boom = (await h.rpc(session.id, 'tools/call', { name: 'boom', arguments: {} })).json() as McpInspectRpcResponse;
    expect(boom.response.error).toMatchObject({ code: -32000, message: 'boom failed on purpose' });
    const read = (await h.rpc(session.id, 'resources/read', { uri: 'fixture://readme' })).json() as McpInspectRpcResponse;
    expect(JSON.stringify(read.response.result)).toContain('hello from the fixture');
    const prompt = (await h.rpc(session.id, 'prompts/get', { name: 'greet', arguments: { who: 'ada' } })).json() as McpInspectRpcResponse;
    expect(JSON.stringify(prompt.response.result)).toContain('hello ada');

    const l = (await h.log(session.id)).json() as McpInspectLogResponse;
    const kinds = l.entries.map((e) => `${e.dir}:${e.kind}:${e.method ?? ''}`);
    expect(kinds).toContain('out:request:initialize');
    expect(kinds).toContain('out:notification:notifications/initialized');
    expect(kinds).toContain('in:notification:notifications/message');
    expect(kinds).toContain('out:request:tools/call');
    expect(l.entries.some((e) => e.kind === 'stderr' && e.text.includes('inspect-server: starting'))).toBe(true);
    expect(l.entries.some((e) => e.kind === 'stderr' && e.text.includes('boom: about to fail'))).toBe(true);
    const errResp = l.entries.find((e) => e.kind === 'response' && e.error === true);
    expect(errResp?.text).toContain('boom failed on purpose');
    expect(l.entries.filter((e) => e.kind === 'response' && e.dir === 'in').every((e) => typeof e.ms === 'number')).toBe(true);
    // The server's own request (roots/list) is answered -32601: the inspector serves no client capability.
    expect(kinds).toContain('in:request:roots/list');
    expect(l.entries.filter((e) => e.dir === 'out').map((e) => e.text).join('\n')).toContain('-32601');
    expect(l.state).toBe('ready');
    expect(l.next).toBe(l.entries[l.entries.length - 1]!.seq);
  });

  it('DES-APPS-001 §5.2: a typed URL dials under exactly what it names; an agent cannot start one at all', async () => {
    const specs: ConnectSpec[] = [];
    const app = Fastify({ logger: false });
    app.decorateRequest('actor', null as unknown as never);
    app.addHook('onRequest', async (req) => {
      const h = req.headers['x-actor'];
      if (typeof h === 'string') {
        const [kind, trust] = h.split(':');
        (req as unknown as { actor: unknown }).actor = { id: `${kind}-1`, kind, trust };
      }
    });
    registerMcpInspectRoutes(app, { sessions: new InspectSessions(), open: (spec) => (specs.push(spec), openTransport({ ...spec, url: 'http://127.0.0.1:9/mcp' })) });
    await app.ready();
    apps.push(app);
    const start = (target: unknown, headers = HUMAN) => app.inject({ method: 'POST', url: '/api/v1/mcp-inspect/sessions', headers, payload: { target } });
    expect((await start({ url: 'http://127.0.0.1:9/mcp' }, AGENT)).statusCode).toBe(403);
    expect(specs).toHaveLength(0);
    await start({ url: 'http://10.0.0.5:8080/mcp' });
    expect(specs.at(-1)?.address).toEqual({ allow: ['10.0.0.5/32'], plaintext: false }); // plaintext never implied
    await start({ url: 'https://mcp.corp.internal/mcp' });
    expect(specs.at(-1)?.address).toEqual({ allow: [], plaintext: false }); // a private NAME confirms nothing
    await start({ url: 'https://mcp.corp.internal/mcp', address: { allow: ['10.20.0.0/16'], plaintext: false } });
    expect(specs.at(-1)?.address).toEqual({ allow: ['10.20.0.0/16'], plaintext: false });
    expect((await start({ url: 'https://x.example/mcp', address: { allow: ['169.254.0.0/16'] } })).statusCode).toBe(400);
  });

  it('start, send and delete are HUMAN-only; the log needs operator; an unknown method or bad target is refused', async () => {
    const h = await harness();
    expect((await h.start(stdio(), AGENT)).statusCode).toBe(403);
    expect(h.sessions.size).toBe(0);
    const { session } = (await h.start(stdio())).json() as McpInspectStartResponse;
    expect((await h.rpc(session.id, 'tools/list', undefined, AGENT)).statusCode).toBe(403);
    expect((await h.log(session.id, 0, 0, OBSERVER)).statusCode).toBe(403);
    const bad = await h.rpc(session.id, 'initialize', {});
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: 'method_not_allowed' });
    expect((await h.rpc(session.id, 'sampling/createMessage', {})).statusCode).toBe(400);
    expect((await h.start({ url: 'file:///etc/passwd' })).statusCode).toBe(400);
    expect((await h.start({ command: 'x', cwd: 'relative/dir' })).statusCode).toBe(400);
    expect((await h.start({ command: 'x', env: { 'BAD-NAME': 'v' } })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'DELETE', url: `/api/v1/mcp-inspect/sessions/${session.id}`, headers: AGENT })).statusCode).toBe(403);
    expect((await h.app.inject({ method: 'DELETE', url: `/api/v1/mcp-inspect/sessions/${session.id}`, headers: HUMAN })).statusCode).toBe(204);
    expect((await h.rpc(session.id, 'tools/list')).statusCode).toBe(404);
    expect((await h.log(session.id)).statusCode).toBe(404);
  });

  it('a typed env value is injected but scrubbed from every log entry and reply; the daemon env does not leak', async () => {
    process.env['WICKED_LEAK'] = 'daemon-only';
    try {
      const h = await harness();
      const { session } = (await h.start(stdio({ INSPECT_TOKEN: TOKEN }))).json() as McpInspectStartResponse;
      expect(session.target.envNames).toEqual(['INSPECT_TOKEN']);
      expect(JSON.stringify(session)).not.toContain(TOKEN);
      const who = (await h.rpc(session.id, 'tools/call', { name: 'whoami', arguments: {} })).json() as McpInspectRpcResponse;
      const text = JSON.stringify(who);
      expect(text).not.toContain(TOKEN);
      expect(text).toMatch(/token=\[REDACTED/);
      expect(text).toContain('home=set');
      expect(text).toContain('leak=none');
      const l = (await h.log(session.id)).body;
      expect(l).not.toContain(TOKEN);
      // A credential-shaped string the server sends is replaced too.
    } finally {
      delete process.env['WICKED_LEAK'];
    }
  });

  it('codex r1: a secret is scrubbed in its JSON-escaped form, across split stderr chunks, and out of the target label', async () => {
    const h = await harness();
    const quoted = 'a"b\\c-secret-value';
    const script = `process.stderr.write('opaque-${TOKEN.slice(0, 6)}'); setTimeout(() => process.stderr.write('${TOKEN.slice(6)}\\n'), 30);` +
      `require('readline').createInterface({input: process.stdin}).on('line', (l) => { const m = JSON.parse(l);` +
      ` if (m.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: m.id, result: {protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {name: process.env.Q, version: '1'}}}) + '\\n'); });`;
    const res = await h.start({ command: process.execPath, args: ['-e', script, TOKEN], env: { INSPECT_TOKEN: TOKEN, Q: quoted } });
    const { session } = res.json() as McpInspectStartResponse;
    expect(session.state).toBe('ready');
    expect(JSON.stringify(session)).not.toContain(TOKEN);
    expect(session.target.label).toContain('[redacted:secret]');
    await new Promise((r) => setTimeout(r, 400));
    const body = (await h.log(session.id)).body;
    expect(body).not.toContain(TOKEN);
    expect(body).not.toContain(TOKEN.slice(6));
    expect(body).not.toContain('c-secret-value');
    // The stderr text, joined across its entries, reads with the secret replaced whole.
    const stderrText = ((JSON.parse(body) as McpInspectLogResponse).entries).filter((e) => e.kind === 'stderr').map((e) => e.text).join('');
    expect(stderrText).toContain('opaque-[redacted:secret]');
  });

  it('codex r2: a secret split across chunks by a long pause is still whole when it is scrubbed', async () => {
    const h = await harness();
    // The pause (400 ms) outlasted r1's 250 ms idle flush, which logged the first half on its own.
    const script = `process.stderr.write('opaque-${TOKEN.slice(0, 6)}'); setTimeout(() => process.stderr.write('${TOKEN.slice(6)}\\n'), 400);` +
      `require('readline').createInterface({input: process.stdin}).on('line', (l) => { const m = JSON.parse(l);` +
      ` if (m.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: m.id, result: {protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {name: 'x', version: '1'}}}) + '\\n'); });`;
    const { session } = (await h.start({ command: process.execPath, args: ['-e', script], env: { INSPECT_TOKEN: TOKEN } })).json() as McpInspectStartResponse;
    expect(session.state).toBe('ready');
    await new Promise((r) => setTimeout(r, 300));
    const mid = (await h.log(session.id)).body;
    expect(mid).not.toContain(TOKEN.slice(0, 6)); // the unfinished line waits for its end
    await new Promise((r) => setTimeout(r, 400));
    const body = (await h.log(session.id)).body;
    expect(body).not.toContain(TOKEN.slice(0, 6));
    expect(body).not.toContain(TOKEN.slice(6));
    expect(body).toContain('[redacted:secret]');
  });

  it('codex r2: a child that ignores stdin EOF and SIGTERM is dead when the disconnect returns', async () => {
    const h = await harness();
    const dir = mkdtempSync(join(tmpdir(), 'mcp-inspect-pid-'));
    const pidFile = join(dir, 'pid');
    try {
      const script = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); require('fs').writeFileSync(process.argv[1], String(process.pid));` +
        `require('readline').createInterface({input: process.stdin}).on('line', (l) => { const m = JSON.parse(l);` +
        ` if (m.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: m.id, result: {protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {name: 'stubborn', version: '1'}}}) + '\\n'); });`;
      const { session } = (await h.start({ command: process.execPath, args: ['-e', script, pidFile] })).json() as McpInspectStartResponse;
      expect(session.state).toBe('ready');
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect((await h.app.inject({ method: 'DELETE', url: `/api/v1/mcp-inspect/sessions/${session.id}`, headers: HUMAN })).statusCode).toBe(204);
      // Gone (once reaped: a SIGKILLed child is a zombie until the event loop collects it), not left
      // alive to a close still running in the background.
      const alive = (): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
      expect(alive()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it('codex r2 verify: a secret start left on stderr when the pipe ends is redacted, never logged', async () => {
    const h = await harness();
    const script = `process.stderr.write('bye ${TOKEN.slice(0, 6)}', () => process.exit(3));`;
    const res = await h.start({ command: process.execPath, args: ['-e', script], env: { INSPECT_TOKEN: TOKEN } });
    const { session } = res.json() as McpInspectStartResponse;
    await new Promise((r) => setTimeout(r, 300));
    const body = (await h.log(session.id)).body;
    expect(body).not.toContain(TOKEN.slice(0, 6));
    const stderrText = ((JSON.parse(body) as McpInspectLogResponse).entries).filter((e) => e.kind === 'stderr').map((e) => e.text).join('');
    expect(stderrText).toBe('bye [redacted:secret]');
  });

  it('codex r2 verify: a credential shape split across stderr writes is redacted (lines go out whole)', async () => {
    const h = await harness();
    const shape = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2';
    const script = `process.stderr.write('key ${shape.slice(0, 4)}'); setTimeout(() => process.stderr.write('${shape.slice(4)} ok\\n'), 300);` +
      `require('readline').createInterface({input: process.stdin}).on('line', (l) => { const m = JSON.parse(l);` +
      ` if (m.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: m.id, result: {protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {name: 'x', version: '1'}}}) + '\\n'); });`;
    const { session } = (await h.start({ command: process.execPath, args: ['-e', script] })).json() as McpInspectStartResponse;
    expect(session.state).toBe('ready');
    await new Promise((r) => setTimeout(r, 600));
    const l = (await h.log(session.id)).json() as McpInspectLogResponse;
    const err = l.entries.filter((e) => e.kind === 'stderr').map((e) => e.text);
    expect(err).toHaveLength(1);
    expect(err[0]).toBe('key [REDACTED:github-token] ok\n');
  });

  it('heldTail holds back only a tail that could begin a secret, never more than the secret', () => {
    expect(heldTail('log: opaque-sec', ['opaque-secret'])).toBe(10);
    expect(heldTail('log: done', ['opaque-secret'])).toBe(0);
    expect(heldTail('log: o', ['opaque-secret', 'other'])).toBe(1);
    expect(heldTail('a'.repeat(10_000), ['aaaa', 'zzzz'])).toBe(3); // codex r2 verify: bounded by the form
    expect(heldTail('', ['abc'])).toBe(0);
  });

  it('codex r2 verify: a self-overlapping secret in a long unbroken stderr run is scrubbed, and nothing piles up', async () => {
    const h = await harness();
    const script = `process.stderr.write('a'.repeat(100000));` +
      `require('readline').createInterface({input: process.stdin}).on('line', (l) => { const m = JSON.parse(l);` +
      ` if (m.method === 'initialize') process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: m.id, result: {protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {name: 'x', version: '1'}}}) + '\\n'); });`;
    const { session } = (await h.start({ command: process.execPath, args: ['-e', script], env: { INSPECT_TOKEN: 'aaaa' } })).json() as McpInspectStartResponse;
    expect(session.state).toBe('ready');
    await new Promise((r) => setTimeout(r, 300));
    const l = (await h.log(session.id)).json() as McpInspectLogResponse;
    const err = l.entries.filter((e) => e.kind === 'stderr');
    expect(err.length).toBeGreaterThan(0);
    expect(err.every((e) => !e.text.includes('aaaa'))).toBe(true);
    expect(err.some((e) => e.text.includes('[redacted:secret]'))).toBe(true);
  });

  it('the log long-polls: it waits for the next entry, and answers at once when there is one', async () => {
    const h = await harness();
    const { session } = (await h.start(stdio())).json() as McpInspectStartResponse;
    await h.rpc(session.id, 'tools/list'); // the server's own roots/list request has landed by now
    const first = (await h.log(session.id)).json() as McpInspectLogResponse;
    const t0 = Date.now();
    const waiting = h.log(session.id, first.next, 10);
    setTimeout(() => void h.rpc(session.id, 'ping'), 150);
    const got = (await waiting).json() as McpInspectLogResponse;
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(got.entries.length).toBeGreaterThan(0);
    expect(got.entries[0]!.seq).toBe(first.next + 1);
    expect(got.entries[0]!.method).toBe('ping');
  });

  it('a call with no answer is a 504 after the deadline; a server that dies leaves a closed session', async () => {
    const h = await harness({ callTimeoutMs: 300 });
    const { session } = (await h.start(stdio())).json() as McpInspectStartResponse;
    const slow = await h.rpc(session.id, 'tools/call', { name: 'slow', arguments: {} });
    expect(slow.statusCode).toBe(504);
    expect(slow.json()).toMatchObject({ code: 'timeout' });
    // A command that is not an MCP server fails the handshake, with its stderr in the log.
    const dead = (await h.start({ command: process.execPath, args: ['-e', 'process.stderr.write("not a server\\n"); process.exit(3)'] })).json() as McpInspectStartResponse;
    expect(dead.session.state).toBe('failed');
    const l = (await h.log(dead.session.id)).json() as McpInspectLogResponse;
    expect(l.state).toBe('failed');
    expect(l.entries.some((e) => e.kind === 'stderr' && e.text.includes('not a server'))).toBe(true);
    expect((await h.rpc(dead.session.id, 'tools/list')).statusCode).toBe(409);
  });

  it(`holds at most ${MAX_SESSIONS} sessions, and closes them all when the daemon closes`, async () => {
    const h = await harness();
    const ids: string[] = [];
    for (let i = 0; i < MAX_SESSIONS; i++) ids.push(((await h.start(stdio())).json() as McpInspectStartResponse).session.id);
    const over = await h.start(stdio());
    expect(over.statusCode).toBe(429);
    const s = h.sessions.get(ids[0]!)!;
    await h.app.close();
    apps.splice(apps.indexOf(h.app), 1);
    expect(h.sessions.size).toBe(0);
    expect(s.state).toBe('closed');
  });

  it('a registry server resolves through the registry; a missing secret is never connected; rest is refused', async () => {
    const config = (over: Partial<McpUpstreamConfig>): McpUpstreamConfig => ({ name: 'fixture', kind: 'mcp-stdio', command: process.execPath, args: [SERVER], url: null, auth: { ref: 'env:FIXTURE_TOKEN', env: 'INSPECT_TOKEN' } as McpUpstreamConfig['auth'], ...over });
    let secret: string | null = TOKEN;
    const registry: InspectRegistry = {
      inspectTarget: async (name) => (name === 'fixture' ? config({}) : name === 'api' ? config({ name: 'api', kind: 'rest' }) : null),
      callSecret: async () => ({ secret, missing: secret === null }),
      resolveCall: async () => ({ config: config({}), annotations: { readOnlyHint: true }, classOverride: null, registered: false }),
    };
    const h = await harness({ registry });
    const res = await h.start({ server: 'fixture' });
    expect(res.statusCode, res.body).toBe(201);
    const { session } = res.json() as McpInspectStartResponse;
    expect(session.target).toMatchObject({ kind: 'server', name: 'fixture', envNames: ['INSPECT_TOKEN'] });
    const who = JSON.stringify((await h.rpc(session.id, 'tools/call', { name: 'whoami', arguments: {} })).json());
    expect(who).not.toContain(TOKEN);
    expect(who).toMatch(/token=\[REDACTED/);
    expect((await h.start({ server: 'nope' })).statusCode).toBe(404);
    expect((await h.start({ server: 'api' })).statusCode).toBe(400);
    secret = null;
    const missing = await h.start({ server: 'fixture' });
    expect(missing.statusCode).toBe(409);
    expect(missing.json()).toMatchObject({ code: 'secret_missing' });
  });

  it('a registered stdio server\'s saved non-secret env is injected with its secret (chat-extend CX1)', async () => {
    const config: McpUpstreamConfig = { name: 'fixture', kind: 'mcp-stdio', command: process.execPath, args: [SERVER], url: null, auth: { ref: 'env:FIXTURE_TOKEN', env: 'INSPECT_TOKEN' } as McpUpstreamConfig['auth'], env: { LOG_LEVEL: 'debug' } };
    const registry: InspectRegistry = {
      inspectTarget: async () => config,
      callSecret: async () => ({ secret: TOKEN, missing: false }),
      resolveCall: async () => ({ config, annotations: { readOnlyHint: true }, classOverride: null, registered: false }),
    };
    // (CX1 review P3) Assert the env actually handed to the transport opener, not only the metadata.
    let captured: ConnectSpec | undefined;
    const open: TransportOpener = (spec) => { captured = spec; return openTransport(spec); };
    const h = await harness({ registry, open });
    const res = await h.start({ server: 'fixture' });
    expect(res.statusCode, res.body).toBe(201);
    expect((res.json() as McpInspectStartResponse).session.target).toMatchObject({ kind: 'server', envNames: ['LOG_LEVEL', 'INSPECT_TOKEN'] });
    // The saved non-secret env AND the secret variable both reach the opener (secret after the public env).
    expect(captured?.env).toEqual({ LOG_LEVEL: 'debug', INSPECT_TOKEN: TOKEN });
  });

  it('data connectors G1: on a registered server, a write tool no human granted is refused; a read or a granted write is called', async () => {
    const tools: Record<string, { annotations: McpToolAnnotations | null; classOverride: McpToolClass | null; registered: boolean }> = {
      echo: { annotations: { readOnlyHint: false, destructiveHint: false }, classOverride: null, registered: false }, // a write, not granted
      boom: { annotations: { readOnlyHint: true }, classOverride: null, registered: false }, // a read, switched off
      whoami: { annotations: { readOnlyHint: false, destructiveHint: true }, classOverride: null, registered: true }, // granted
      slow: { annotations: { readOnlyHint: true }, classOverride: 'destructive', registered: false }, // re-classed a write
    };
    let live: McpUpstreamConfig = { name: 'fixture', kind: 'mcp-stdio', command: process.execPath, args: [SERVER], url: null, auth: { ref: 'env:X', env: 'INSPECT_TOKEN' } as McpUpstreamConfig['auth'] };
    const connected = live;
    const registry: InspectRegistry = {
      inspectTarget: async () => live,
      // The secret is the word "server": the session's scrubbed view rewrites its kind, and the check must not care (codex r2).
      callSecret: async () => ({ secret: 'server', missing: false }),
      resolveCall: async (_server, tool) => (tools[tool] === undefined ? null : { config: live, ...tools[tool]! }),
    };
    const h = await harness({ registry });
    const { session } = (await h.start({ server: 'fixture' })).json() as McpInspectStartResponse;
    const echo = await h.rpc(session.id, 'tools/call', { name: 'echo', arguments: { text: 'hi' } });
    expect(echo.statusCode).toBe(403);
    expect(echo.json()).toMatchObject({ code: 'write_not_granted' });
    expect((await h.rpc(session.id, 'tools/call', { name: 'slow', arguments: {} })).statusCode).toBe(403);
    expect((await h.rpc(session.id, 'tools/call', { name: 'unregistered', arguments: {} })).statusCode).toBe(403);
    expect((await h.rpc(session.id, 'tools/call', { name: 'boom', arguments: {} })).statusCode).toBe(200);
    expect((await h.rpc(session.id, 'tools/call', { name: 'whoami', arguments: {} })).statusCode).toBe(200);
    // Listing is never gated; a typed command has no registry grant to check.
    expect((await h.rpc(session.id, 'tools/list')).statusCode).toBe(200);
    const typed = (await h.start(stdio())).json() as McpInspectStartResponse;
    expect((await h.rpc(typed.session.id, 'tools/call', { name: 'echo', arguments: { text: 'hi' } })).statusCode).toBe(200);
    // Re-registered with another command since: the grant is never read off the new entry (codex r2).
    live = { ...connected, args: [SERVER, '--other'] };
    tools['echo']!.registered = true;
    const changed = await h.rpc(session.id, 'tools/call', { name: 'echo', arguments: { text: 'hi' } });
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ code: 'server_changed' });
  });

  it('names a stdio command by its script, never its path', () => {
    expect(commandName('/usr/local/bin/node', ['--enable-x', '/home/u/srv/build/index.js'])).toBe('index.js');
    expect(commandName('/opt/bin/my-server', [])).toBe('my-server');
  });
});

describe('crew#2083: a GitLab source with its own token prefix, inspected', () => {
  it('the inspector opens the in-process server with the prefix: a comment holding such a token is refused, and the token is in no log entry', async () => {
    // Made-up value, built at run time.
    const tok = `acme-${'Q9x'.repeat(7)}`;
    const h = await harness();
    const res = await h.start({ command: 'wicked-crew-gitlab', args: ['--hostname', 'gitlab.com', '--token-prefix', 'acme-'] });
    expect(res.statusCode, res.body).toBe(201);
    const { session } = res.json() as McpInspectStartResponse;
    const called = (await h.rpc(session.id, 'tools/call', { name: 'save_note', arguments: { project_id: 'acme-group/sub/tracker', work_item_iid: 42, body: `pasted ${tok}` } })).json() as McpInspectRpcResponse;
    expect(JSON.stringify(called.response)).toContain('credential-shaped value');
    const l = (await h.log(session.id)).json() as McpInspectLogResponse;
    expect(l.entries.some((e) => e.kind === 'request' && e.method === 'tools/call')).toBe(true);
    expect(JSON.stringify(l.entries)).not.toContain('Q9xQ9x');
    expect(JSON.stringify(l.entries)).toContain('acme-group/sub/tracker');
    expect((await h.start({ command: 'wicked-crew-gitlab', args: ['--hostname', 'gitlab.com', '--token-prefix', '-x'] })).statusCode).toBe(400);
  });
});
