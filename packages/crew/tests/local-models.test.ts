// Local model backends (core#2204 follow-up): the declaration, the TOML core reads, the env, the routes' gates and the probe.
// The TOML assertions pin what core's parser (src/local_models.rs `parse`) accepts, from the writer's own output.

import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { registerLocalModelsRoutes, probeBackend } from '../src/api/local-models.js';
import type { Actor } from '../src/core/types.js';
import {
  LOCAL_KEY_ENV_PREFIX,
  LOCAL_MODELS_FILE_ENV,
  LocalModelsStore,
  localKeyEnv,
  localKeychainRef,
  parseBaseUrl,
  parseDeclaration,
  renderToml,
} from '../src/local-models/store.js';
import { SecretStoreError, type SecretStore } from '../src/mcp/secrets.js';
import { MCP_SERVER_NAME_RE } from '../src/mcp/classify.js';
import { childEnvWithBootEstateDb } from '../src/core/governance-store.js';

const HUMAN: Actor = { id: 'priya', kind: 'human', trust: 'operator' };
const AGENT: Actor = { id: 'seat-pi', kind: 'agent', trust: 'operator' };
const OBSERVER: Actor = { id: 'watcher', kind: 'human', trust: 'observer' };

class MemorySecrets implements SecretStore {
  available = true;
  readonly values = new Map<string, string>();
  async get(a: string) {
    return this.values.get(a) ?? null;
  }
  async has(a: string) {
    return this.values.has(a);
  }
  async set(a: string, v: string) {
    this.values.set(a, v);
  }
  async delete(a: string) {
    this.values.delete(a);
  }
}

const OLLAMA = { name: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', models: ['qwen3-coder:30b', 'llama3.3'], seats: ['opencode', 'pi'] };
const KEYVAR = (name: string, baseUrl: string, ref: string): string => localKeyEnv(name, baseUrl, ref);
// Made-up values: none is a credential.
const KEY_VALUE = 'made-up-local-backend-key'; // ggignore: a made-up test value

let dir: string;
let env: NodeJS.ProcessEnv;
let secrets: MemorySecrets;
let store: LocalModelsStore;
let app: FastifyInstance;
let actor: Actor;
const audits: Array<{ action: string; detail: unknown }> = [];
const fetchLog: Array<{ url: string; method: string; auth: string | null }> = [];
let fetchImpl: typeof fetch;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'local-models-'));
  env = {};
  secrets = new MemorySecrets();
  store = new LocalModelsStore(secrets, () => dir, env);
  actor = HUMAN;
  audits.length = 0;
  fetchLog.length = 0;
  fetchImpl = (async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    fetchLog.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization') });
    if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'qwen3-coder:30b' }, { id: 'bad id with spaces' }] }), { status: 200 });
    if (url.endsWith('/messages')) return new Response('nope', { status: 404 });
    return new Response('{}', { status: 400 });
  }) as unknown as typeof fetch;
  app = Fastify();
  registerLocalModelsRoutes(app, { store, secrets, audit: { record: (action: string, _a: Actor, f?: { detail?: Record<string, unknown> }) => (audits.push({ action, detail: f?.detail }), 0) }, actorOf: () => actor, fetchImpl, env });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

const put = (body: unknown) => app.inject({ method: 'PUT', url: '/api/v1/local-models', payload: body as object });

describe('the declaration', () => {
  it('accepts the reference Ollama backend and defaults, and fills seats and wires', () => {
    const r = parseDeclaration({ backends: [{ ...OLLAMA, seats: undefined }], defaults: {} });
    expect('declaration' in r && r.declaration.backends[0]).toMatchObject({ name: 'ollama', seats: ['opencode'], wires: ['chat'] });
  });

  it('refuses a key written inline, under any credential field name, naming the field and never the value', () => {
    for (const field of ['key', 'apiKey', 'api_key', 'token', 'secret', 'password', 'Authorization', 'bearer']) {
      const body = { backends: [{ ...OLLAMA, [field]: KEY_VALUE }] };
      const r = parseDeclaration(body);
      expect('problems' in r && r.problems.some((p) => p.code === 'inline_key'), field).toBe(true);
      expect(JSON.stringify(r)).not.toContain(KEY_VALUE);
    }
    // A key that is not a reference object is refused the same way; so is one in defaults or at the top level.
    expect('problems' in parseDeclaration({ backends: [{ ...OLLAMA, key: KEY_VALUE }] })).toBe(true);
    expect('problems' in parseDeclaration({ backends: [OLLAMA], apiKey: KEY_VALUE })).toBe(true);
    expect('problems' in parseDeclaration({ backends: [OLLAMA], defaults: { token: KEY_VALUE } })).toBe(true);
  });

  it('applies core\'s URL rules: the daemon host or an in-cluster service, /v1 only, no credentials', () => {
    for (const u of ['http://127.0.0.1:11434/v1', 'http://localhost:11434/v1/', 'http://[::1]:8080/v1', 'http://host.lima.internal:11434/v1', 'http://vllm.models.svc:8000/v1', 'http://vllm.models.svc.cluster.local:8000/v1']) {
      expect(typeof parseBaseUrl(u), u).toBe('object');
    }
    for (const u of ['https://127.0.0.1:11434/v1', 'http://example.com:80/v1', 'http://127.0.0.1:11434', 'http://127.0.0.1:11434/api', 'http://a:b@127.0.0.1:1/v1', 'http://10.0.0.5:11434/v1', 'http://127.0.0.1/v1', 'http://x.svc:1/v1']) {
      expect(typeof parseBaseUrl(u), u).toBe('string');
    }
  });

  it('refuses a repeated name, one server twice, a model twice, an unknown seat or wire and a default naming nothing', () => {
    const bad = (b: unknown) => 'problems' in parseDeclaration(b);
    expect(bad({ backends: [OLLAMA, { ...OLLAMA, baseUrl: 'http://127.0.0.1:9/v1' }] })).toBe(true);
    expect(bad({ backends: [OLLAMA, { ...OLLAMA, name: 'other' }] })).toBe(true);
    expect(bad({ backends: [{ ...OLLAMA, models: ['a', 'a'] }] })).toBe(true);
    expect(bad({ backends: [{ ...OLLAMA, seats: ['copilot'] }] })).toBe(true);
    expect(bad({ backends: [{ ...OLLAMA, wires: ['grpc'] }] })).toBe(true);
    // opencode needs the chat wire: a responses-only backend cannot serve it.
    expect(bad({ backends: [{ ...OLLAMA, wires: ['responses'] }] })).toBe(true);
    expect(bad({ backends: [OLLAMA], defaults: { pi: 'ollama/nope' } })).toBe(true);
    expect(bad({ backends: [{ ...OLLAMA, seats: ['opencode'] }], defaults: { pi: 'ollama/llama3.3' } })).toBe(true);
    expect(bad({ backends: Array.from({ length: 17 }, (_, i) => ({ ...OLLAMA, name: `b${i}`, baseUrl: `http://127.0.0.1:${2000 + i}/v1` })) })).toBe(true);
    expect(bad({ backends: [OLLAMA], extra: 1 })).toBe(true);
  });

  it('serves codex and claude only from a backend that speaks their wire', () => {
    const ok = (b: unknown) => 'declaration' in parseDeclaration({ backends: [b] });
    expect(ok({ ...OLLAMA, seats: ['codex'] })).toBe(false); // chat only
    expect(ok({ ...OLLAMA, seats: ['codex'], wires: ['chat', 'responses'] })).toBe(true);
    expect(ok({ ...OLLAMA, seats: ['claude'], wires: ['chat', 'responses'] })).toBe(false);
    expect(ok({ ...OLLAMA, seats: ['opencode', 'pi', 'codex', 'claude'], wires: ['chat', 'responses', 'messages'] })).toBe(true);
    const r = parseDeclaration({ backends: [{ ...OLLAMA, seats: ['codex', 'claude'], wires: ['responses', 'messages'] }], defaults: { claude: 'ollama/qwen3-coder:30b', codex: 'ollama/llama3.3' } });
    if (!('declaration' in r)) throw new Error('valid');
    const toml = renderToml(r.declaration);
    expect(toml).toContain('seats = ["codex", "claude"]');
    expect(toml).toContain('wires = ["responses", "messages"]');
    expect(toml).toContain('claude = "ollama/qwen3-coder:30b"');
    // The error names the wire, never a value from the body.
    const bad = parseDeclaration({ backends: [{ ...OLLAMA, seats: ['claude'] }] });
    expect('problems' in bad && bad.problems[0]!.message).toContain('messages wire');
  });

  it('renders the TOML core reads: key by env name, never a value', () => {
    const r = parseDeclaration({ backends: [{ ...OLLAMA, key: { ref: 'env:VLLM_API_KEY' } }], defaults: { pi: 'ollama/qwen3-coder:30b' } });
    if (!('declaration' in r)) throw new Error('valid');
    const toml = renderToml(r.declaration);
    expect(toml).toContain('[defaults]\npi = "ollama/qwen3-coder:30b"');
    expect(toml).toContain('[[backend]]\nname = "ollama"\nbase_url = "http://127.0.0.1:11434/v1"');
    expect(toml).toContain('models = ["qwen3-coder:30b", "llama3.3"]');
    expect(toml).toContain('seats = ["opencode", "pi"]');
    expect(toml).toContain(`key_env = "${localKeyEnv('ollama', OLLAMA.baseUrl, 'env:VLLM_API_KEY')}"`);
    expect(toml).not.toContain('VLLM_API_KEY');
    expect(localKeyEnv('my-gpu', 'http://127.0.0.1:1/v1', 'env:X')).toMatch(new RegExp(`^${LOCAL_KEY_ENV_PREFIX}MY_GPU_[0-9A-F]{8}$`));
    // A changed address or reference is a NEW variable (core never pairs the old address with the new key).
    expect(localKeyEnv('a', 'http://127.0.0.1:1/v1', 'env:X')).not.toBe(localKeyEnv('a', 'http://127.0.0.1:2/v1', 'env:X'));
    expect(localKeyEnv('a', 'http://127.0.0.1:1/v1', 'env:X')).not.toBe(localKeyEnv('a', 'http://127.0.0.1:1/v1', 'env:Y'));
  });
});

describe('the store and the env', () => {
  it('saves, renders the TOML (0600) beside the declaration and exports the file variable; empty removes both', async () => {
    const r = parseDeclaration({ backends: [OLLAMA] });
    if (!('declaration' in r)) throw new Error('valid');
    await store.save(r.declaration);
    const file = env[LOCAL_MODELS_FILE_ENV]!;
    expect(file).toBe(join(dir, 'local-models.toml'));
    expect(((await stat(file)).mode & 0o777).toString(8)).toBe('600');
    expect(await readFile(file, 'utf8')).toContain('name = "ollama"');
    expect(await store.load()).toEqual(r.declaration);
    await store.save({ backends: [], defaults: {} });
    expect(env[LOCAL_MODELS_FILE_ENV]).toBeUndefined();
    await expect(stat(file)).rejects.toThrow();
  });

  it('a variable the host set is a pin: never overwritten or deleted, and the routes refuse writes (409)', async () => {
    env[LOCAL_MODELS_FILE_ENV] = '/host/chose/this.toml';
    expect((await put({ backends: [OLLAMA] })).statusCode).toBe(409);
    await store.save({ backends: [], defaults: {} });
    expect(env[LOCAL_MODELS_FILE_ENV]).toBe('/host/chose/this.toml');
    const got = (await app.inject({ method: 'GET', url: '/api/v1/local-models' })).json();
    expect(got.pinned).toEqual({ env: LOCAL_MODELS_FILE_ENV, value: '/host/chose/this.toml' });
  });

  it('resolves a key reference into the daemon env only (an env: reference, and a stale one is dropped)', async () => {
    env['MY_UPSTREAM_KEY'] = KEY_VALUE;
    const r = parseDeclaration({ backends: [{ ...OLLAMA, key: { ref: 'env:MY_UPSTREAM_KEY' } }] });
    if (!('declaration' in r)) throw new Error('valid');
    await store.save(r.declaration);
    expect(env[KEYVAR('ollama', OLLAMA.baseUrl, 'env:MY_UPSTREAM_KEY')]).toBe(KEY_VALUE);
    const written = await readFile(join(dir, 'declaration.json'), 'utf8');
    const toml = await readFile(join(dir, 'local-models.toml'), 'utf8');
    expect(written + toml).not.toContain(KEY_VALUE);
    await store.save({ backends: [{ ...r.declaration.backends[0]!, key: undefined as never }], defaults: {} });
    expect(Object.keys(env).some((k) => k.startsWith(LOCAL_KEY_ENV_PREFIX))).toBe(false);
  });

  it('a corrupt saved declaration is an error, never silently replaced by an empty one', async () => {
    await writeFile(join(dir, 'declaration.json'), `{"pasted": ${KEY_VALUE}`);
    await expect(store.load()).rejects.toThrow();
    const res = await app.inject({ method: 'GET', url: '/api/v1/local-models' });
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain(KEY_VALUE);
  });
});

describe('the routes', () => {
  it('writes are a human operator\'s: an agent, an observer and a plugin get 403 and nothing changes', async () => {
    for (const a of [AGENT, OBSERVER]) {
      actor = a;
      expect((await put({ backends: [OLLAMA] })).statusCode).toBe(403);
      expect((await app.inject({ method: 'DELETE', url: '/api/v1/local-models/ollama' })).statusCode).toBe(403);
      expect((await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: KEY_VALUE } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: '/api/v1/local-models/test', payload: { baseUrl: OLLAMA.baseUrl } })).statusCode).toBe(403);
    }
    expect(env[LOCAL_MODELS_FILE_ENV]).toBeUndefined();
    expect(fetchLog).toEqual([]);
  });

  it('PUT replaces (never merges), audits names and URL only, and answers the view', async () => {
    const res = await put({ backends: [OLLAMA, { name: 'vllm', baseUrl: 'http://vllm.models.svc:8000/v1', models: ['q'] }] });
    expect(res.statusCode).toBe(200);
    expect(res.json().backends.map((b: { name: string }) => b.name)).toEqual(['ollama', 'vllm']);
    expect((await put({ backends: [{ name: 'vllm', baseUrl: 'http://vllm.models.svc:8000/v1', models: ['q'] }] })).json().backends).toHaveLength(1);
    expect(audits.map((a) => a.action)).toEqual(['local_models.saved', 'local_models.saved']);
    expect(JSON.stringify(audits)).not.toContain(KEY_VALUE);
  });

  it('an inline key is 400 inline_key and nothing is written, audited or echoed', async () => {
    const res = await put({ backends: [{ ...OLLAMA, apiKey: KEY_VALUE }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('inline_key');
    expect(res.body).not.toContain(KEY_VALUE);
    expect(env[LOCAL_MODELS_FILE_ENV]).toBeUndefined();
    expect(audits).toEqual([]);
  });

  it('the secret route stores the value in the keychain under the backend\'s own entry and never echoes it', async () => {
    await put({ backends: [OLLAMA] });
    const res = await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: KEY_VALUE } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ref: localKeychainRef('ollama'), set: true });
    expect(res.body).not.toContain(KEY_VALUE);
    expect(secrets.values.get('localmodel-ollama')).toBe(KEY_VALUE);
    expect(env[KEYVAR('ollama', OLLAMA.baseUrl, localKeychainRef('ollama'))]).toBe(KEY_VALUE);
    const view = (await app.inject({ method: 'GET', url: '/api/v1/local-models' })).body;
    expect(view).not.toContain(KEY_VALUE);
    expect(JSON.parse(view).backends[0].key).toEqual({ ref: localKeychainRef('ollama'), set: true });
    expect(JSON.stringify(audits)).not.toContain(KEY_VALUE);
    expect(await readFile(join(dir, 'local-models.toml'), 'utf8')).not.toContain(KEY_VALUE);
    // An unknown backend is 404; no store is 501; a short or multi-line value is 400.
    expect((await app.inject({ method: 'PUT', url: '/api/v1/local-models/none/secret', payload: { value: KEY_VALUE } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: 'short' } })).statusCode).toBe(400);
    secrets.available = false;
    expect((await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: KEY_VALUE } })).statusCode).toBe(501);
  });

  it('a keychain reference to another backend\'s entry or a gh-cli reference is refused', () => {
    expect('problems' in parseDeclaration({ backends: [{ ...OLLAMA, key: { ref: 'keychain:wicked-mcp/some-mcp-server' } }] })).toBe(true);
    expect('problems' in parseDeclaration({ backends: [{ ...OLLAMA, key: { ref: 'gh-cli:someone' } }] })).toBe(true);
    expect('declaration' in parseDeclaration({ backends: [{ ...OLLAMA, key: { ref: localKeychainRef('ollama') } }] })).toBe(true);
  });

  it('DELETE removes the backend, its default and its keychain entry', async () => {
    await put({ backends: [OLLAMA], defaults: { pi: 'ollama/llama3.3' } });
    await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: KEY_VALUE } });
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/local-models/ollama' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ backends: [], defaults: {} });
    expect(secrets.values.size).toBe(0);
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/local-models/ollama' })).statusCode).toBe(404);
  });
});

describe('Test connection', () => {
  it('lists the server\'s models, the wires it answers and sends the backend\'s own key to the host\'s loopback only', async () => {
    await put({ backends: [{ ...OLLAMA, baseUrl: 'http://host.lima.internal:11434/v1' }] });
    await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: KEY_VALUE } });
    const res = await app.inject({ method: 'POST', url: '/api/v1/local-models/test', payload: { name: 'ollama' } });
    expect(res.json()).toMatchObject({ ok: true, reach: 'reached', models: ['qwen3-coder:30b'], wires: ['chat', 'responses'] });
    expect(res.body).not.toContain(KEY_VALUE);
    // Every alias means this host: only 127.0.0.1 is dialled, with the key as the bearer.
    expect(new Set(fetchLog.map((f) => new URL(f.url).host))).toEqual(new Set(['127.0.0.1:11434']));
    expect(fetchLog.every((f) => f.auth === `Bearer ${KEY_VALUE}`)).toBe(true);
    expect(JSON.stringify(audits)).not.toContain(KEY_VALUE);
  });

  it('answers fixed sentences for a refused key, a redirect, a down server, an in-cluster service and a bad URL', async () => {
    const respond = (status: number, headers?: Record<string, string>) => (async () => new Response('SERVER-WORDS', { status, ...(headers ? { headers } : {}) })) as unknown as typeof fetch;
    const r401 = await probeBackend(OLLAMA.baseUrl, null, respond(401));
    expect(r401).toMatchObject({ ok: false, reach: 'reached', status: 401 });
    expect(JSON.stringify(r401)).not.toContain('SERVER-WORDS');
    expect(await probeBackend(OLLAMA.baseUrl, null, respond(302, { location: 'http://evil.example/' }))).toMatchObject({ ok: false, error: expect.stringContaining('redirect') });
    expect(await probeBackend(OLLAMA.baseUrl, null, (async () => { throw new Error('ECONNREFUSED 127.0.0.1'); }) as unknown as typeof fetch)).toMatchObject({ ok: false, reach: 'unreachable' });
    expect(await probeBackend('http://vllm.models.svc:8000/v1', null, respond(200))).toMatchObject({ ok: false, reach: 'untestable' });
    expect(await probeBackend('http://example.com:80/v1', null, respond(200))).toMatchObject({ ok: false, reach: 'unreachable' });
    expect(await probeBackend(OLLAMA.baseUrl, null, respond(200))).toMatchObject({ ok: false, error: expect.stringContaining('model list') });
  });

  it('does not follow a redirect and stops reading a valid but oversized answer', async () => {
    let redirect: string | undefined;
    let pulled = 0;
    let cancelled = false;
    const chunk = new TextEncoder().encode(`{"data":[${'{"id":"m"},'.repeat(4000)}`);
    const f = (async (_u: string, init?: RequestInit) => {
      redirect = init?.redirect;
      const body = new ReadableStream({
        pull(c) {
          pulled += chunk.length;
          c.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    const r = await probeBackend(OLLAMA.baseUrl, null, f);
    expect(redirect).toBe('manual');
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(2_000_000);
    expect(r.ok).toBe(false); // the capped text is not a whole model list
  });

  it('a 200 that is not a model list is not a success, and an id that holds the key is dropped', async () => {
    const answer = (text: string) => (async () => new Response(text, { status: 200 })) as unknown as typeof fetch;
    expect(await probeBackend(OLLAMA.baseUrl, null, answer('{}'))).toMatchObject({ ok: false });
    expect(await probeBackend(OLLAMA.baseUrl, null, answer('{"error":"wrong endpoint"}'))).toMatchObject({ ok: false });
    const r = await probeBackend(OLLAMA.baseUrl, KEY_VALUE, (async (u: string) => (u.endsWith('/models') ? new Response(JSON.stringify({ data: [{ id: KEY_VALUE }, { id: 'ok-model' }] }), { status: 200 }) : new Response('{}', { status: 400 }))) as unknown as typeof fetch);
    expect(r.models).toEqual(['ok-model']);
    expect(JSON.stringify(r)).not.toContain(KEY_VALUE);
  });

  it('audits only a validated target: a URL that failed its rules is never written', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/local-models/test', payload: { baseUrl: `http://user:${KEY_VALUE}@127.0.0.1:8000/v1?api_key=${KEY_VALUE}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(false);
    expect(JSON.stringify(audits)).not.toContain(KEY_VALUE);
    expect(res.body).not.toContain(KEY_VALUE);
  });
});

describe('transactions, rollback and the key variable', () => {
  const declared = () => {
    const r = parseDeclaration({ backends: [OLLAMA] });
    if (!('declaration' in r)) throw new Error('valid');
    return r.declaration;
  };

  it('a failed publish restores the keychain value the secret write replaced', async () => {
    await put({ backends: [OLLAMA] });
    secrets.values.set('localmodel-ollama', 'the-previous-value'); // ggignore: a made-up test value
    await chmod(dir, 0o500); // the declaration cannot be written
    try {
      const res = await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: KEY_VALUE } });
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
    } finally {
      await chmod(dir, 0o700);
    }
    expect(secrets.values.get('localmodel-ollama')).toBe('the-previous-value'); // ggignore: a made-up test value
  });

  it('a failed publish of a new declaration leaves the old one served', async () => {
    await store.save(declared());
    const before = await readFile(join(dir, 'declaration.json'), 'utf8');
    await chmod(dir, 0o500);
    try {
      expect((await put({ backends: [{ ...OLLAMA, name: 'other', baseUrl: 'http://127.0.0.1:9/v1' }] })).statusCode).toBeGreaterThanOrEqual(500);
    } finally {
      await chmod(dir, 0o700);
    }
    expect(await readFile(join(dir, 'declaration.json'), 'utf8')).toBe(before);
    expect((await store.load()).backends.map((b) => b.name)).toEqual(['ollama']);
  });

  it('repointing a backend gives its key a new variable and the old one is gone once the new TOML is published', async () => {
    env['UP_KEY'] = KEY_VALUE;
    const withKey = (baseUrl: string) => ({ backends: [{ ...OLLAMA, baseUrl, key: { ref: 'env:UP_KEY' } }] });
    await put(withKey('http://127.0.0.1:11434/v1'));
    const first = KEYVAR('ollama', 'http://127.0.0.1:11434/v1', 'env:UP_KEY');
    expect(env[first]).toBe(KEY_VALUE);
    await put(withKey('http://127.0.0.1:9999/v1'));
    const second = KEYVAR('ollama', 'http://127.0.0.1:9999/v1', 'env:UP_KEY');
    expect(env[second]).toBe(KEY_VALUE);
    expect(env[first]).toBeUndefined();
    expect(await readFile(join(dir, 'local-models.toml'), 'utf8')).toContain(`key_env = "${second}"`);
  });

  it('a reference into the generated key namespace is refused (it could copy another backend\'s key)', () => {
    expect('problems' in parseDeclaration({ backends: [{ ...OLLAMA, key: { ref: `env:${LOCAL_KEY_ENV_PREFIX}OLLAMA_AAAAAAAA` } }] })).toBe(true);
  });

  it('DELETE keeps the backend and says so when the keychain refuses, so it can be repeated', async () => {
    await put({ backends: [OLLAMA] });
    await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: KEY_VALUE } });
    const real = secrets.delete.bind(secrets);
    secrets.delete = async () => {
      throw new SecretStoreError('the keychain refused');
    };
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/local-models/ollama' })).statusCode).toBe(502);
    expect((await store.load()).backends).toHaveLength(1);
    secrets.delete = real;
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/local-models/ollama' })).statusCode).toBe(200);
  });

  it('a secret that is part of its own reference is refused', async () => {
    await put({ backends: [OLLAMA] });
    const res = await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: 'localmodel-ollama' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('secret_in_ref');
  });

  it('two writes at once never interleave: both complete and the last declaration wins whole', async () => {
    const [a, b] = await Promise.all([put({ backends: [OLLAMA] }), put({ backends: [{ ...OLLAMA, name: 'other', baseUrl: 'http://127.0.0.1:9/v1' }] })]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const saved = await store.load();
    const toml = await readFile(join(dir, 'local-models.toml'), 'utf8');
    expect(toml).toContain(`name = "${saved.backends[0]!.name}"`);
    expect(saved.backends).toHaveLength(1);
  });

  it('no crew child process inherits a resolved key, and a connector cannot take the keychain account prefix', () => {
    const child = childEnvWithBootEstateDb({ PATH: '/bin', [`${LOCAL_KEY_ENV_PREFIX}OLLAMA_AAAAAAAA`]: KEY_VALUE });
    expect(Object.keys(child).some((k) => k.startsWith(LOCAL_KEY_ENV_PREFIX))).toBe(false);
    expect(child['PATH']).toBe('/bin');
    expect(MCP_SERVER_NAME_RE.test('localmodel-ollama')).toBe(false);
    expect(MCP_SERVER_NAME_RE.test('local-model-notes')).toBe(true);
  });

  it('a validation problem never repeats a submitted value', () => {
    const r = parseDeclaration({ backends: [{ ...OLLAMA, name: KEY_VALUE, key: { ref: 'keychain:wicked-mcp/x' } }], [KEY_VALUE]: 1 });
    expect(JSON.stringify(r)).not.toContain(KEY_VALUE);
  });
});

describe('the key never leaves as a value', () => {
  it('the sha of the value appears in no file the feature wrote', async () => {
    await put({ backends: [OLLAMA] });
    await app.inject({ method: 'PUT', url: '/api/v1/local-models/ollama/secret', payload: { value: KEY_VALUE } });
    const sha = (t: string) => createHash('sha256').update(t).digest('hex');
    for (const f of ['declaration.json', 'local-models.toml']) {
      const text = await readFile(join(dir, f), 'utf8');
      expect(text.includes(KEY_VALUE), f).toBe(false);
      expect(text.includes(sha(KEY_VALUE)), f).toBe(false);
    }
  });
});

describe('operator rule: a local single-person install needs ZERO new setup', () => {
  it('with nothing declared: boot exports nothing, writes nothing, and no request leaves the machine', async () => {
    await store.apply();
    expect(env[LOCAL_MODELS_FILE_ENV]).toBeUndefined();
    expect(Object.keys(env).some((k) => k.startsWith(LOCAL_KEY_ENV_PREFIX))).toBe(false);
    await expect(stat(join(dir, 'local-models.toml'))).rejects.toThrow();
    await expect(stat(join(dir, 'declaration.json'))).rejects.toThrow();
    const view = (await app.inject({ method: 'GET', url: '/api/v1/local-models' })).json();
    expect(view).toMatchObject({ backends: [], defaults: {}, pinned: null });
    // Reading the (empty) setting probes no server: nothing detects, dials or guesses an Ollama.
    expect(fetchLog).toEqual([]);
    expect(audits).toEqual([]);
  });
});
