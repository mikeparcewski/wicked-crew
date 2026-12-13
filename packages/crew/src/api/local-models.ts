/**
 * The `/api/v1/local-models` routes (core#2204 follow-up; DES c-localcfg §1): the operator's local model servers,
 * declared in Settings instead of a hand-placed file (`local-models/store.ts`).
 *
 *   GET    /local-models              the declaration (a key as `{ref, set}`, never a value), the seats and wires a backend
 *                                     may name, and `pinned` when the host environment already sets WICKED_LOCAL_MODELS_FILE
 *   PUT    /local-models              replace the whole declaration `{backends, defaults?}` (never merged). HUMAN OPERATOR only
 *   PUT    /local-models/:name/secret `{value}` → the OS keychain, the backend's own entry; answers `{ref, set: true}`. Human operator only
 *   DELETE /local-models/:name        remove the backend and its keychain entry. Human operator only
 *   POST   /local-models/test         `{baseUrl, key?}` or `{name}`: probe a server from the daemon host (models, wires, latency)
 *
 * Declaring a loopback or private address is an address grant (the class of `address.allow` on an MCP server), so every
 * write is a human operator's (403 `local_models_human_only` for any other actor). A key is named by reference or set
 * through the secret route; a body that carries one inline is refused whole (400 `inline_key`, naming the field and never
 * the value). Every change is audited by names and URL, never a value.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { Actor } from '../core/types.js';
import { API_PREFIX } from './api-prefix.js';
import type { AuditLog } from './audit.js';
import { trustAtLeast } from './auth.js';
import { SecretStoreError, parseSecretRef, resolveSecret, type SecretStore } from '../mcp/secrets.js';
import {
  LOCAL_MODEL_SEATS,
  LOCAL_MODEL_WIRES,
  localKeyAccount,
  localKeychainRef,
  parseBaseUrl,
  parseDeclaration,
  pinnedLocalModelsFile,
  CorruptDeclarationError,
  type LocalModelsDeclaration,
  type LocalModelsStore,
  type Problem,
} from '../local-models/store.js';

const V = API_PREFIX;

export interface LocalModelsRouteDeps {
  store: LocalModelsStore;
  secrets: SecretStore;
  audit: Pick<AuditLog, 'record'>;
  actorOf: (req: FastifyRequest) => Actor;
  /** The probe's `fetch`; tests inject a stub. */
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

const mayWrite = (actor: Actor): boolean => actor.kind === 'human' && trustAtLeast(actor, 'operator');

function humanOnly(reply: FastifyReply, actor: Actor): FastifyReply {
  return reply.code(403).send({
    error: `only a human operator can change the local models (declaring a local address is an address grant); you are ${actor.kind}/${actor.trust}`,
    code: 'local_models_human_only',
  });
}

function problems(reply: FastifyReply, list: Problem[]): FastifyReply {
  const inline = list.find((p) => p.code === 'inline_key');
  return reply.code(400).send({
    error: list.map((p) => `${p.field}: ${p.message}`).join('; '),
    ...(inline !== undefined ? { code: 'inline_key' } : {}),
    problems: list.map((p) => ({ field: p.field, message: p.message })),
  });
}

/** One deadline for the whole probe (four requests share it). */
const PROBE_TIMEOUT_MS = 8000;
const PROBE_MAX_BYTES = 256 * 1024;

export interface ProbeResult {
  ok: boolean;
  /** `reached` | `unreachable` | `untestable` (an in-cluster service the daemon host cannot dial: the gateway reaches it). */
  reach: 'reached' | 'unreachable' | 'untestable';
  status: number | null;
  latencyMs: number | null;
  models: string[];
  /** Wires the server answers: an empty-body POST that is 400/422 means the route exists, 404/405 that it does not. */
  wires: Array<'chat' | 'responses' | 'messages'>;
  error: string | null;
}

/** Fixed sentences only: a server's own body is never echoed (it can hold anything, including the key sent to it). */
export async function probeBackend(baseUrl: string, key: string | null, fetchImpl: typeof fetch = fetch): Promise<ProbeResult> {
  const target = parseBaseUrl(baseUrl);
  const none = { status: null, latencyMs: null, models: [], wires: [] as ProbeResult['wires'] };
  if (typeof target === 'string') return { ok: false, reach: 'unreachable', ...none, error: target };
  if (target.kind === 'service') {
    return { ok: false, reach: 'untestable', ...none, error: 'an in-cluster service cannot be dialled from the daemon host; the gateway reaches it, and its status shows after the next seat starts' };
  }
  const base = `http://127.0.0.1:${target.port}/v1`; // every host alias and loopback spelling means this host
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(key !== null ? { authorization: `Bearer ${key}` } : {}) };
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const call = async (method: string, path: string, body?: string): Promise<{ status: number; text: string }> => {
    const res = await fetchImpl(`${base}${path}`, { method, headers, redirect: 'manual', signal, ...(body !== undefined ? { body } : {}) });
    const reader = res.body?.getReader();
    let text = '';
    let size = 0;
    if (reader !== undefined) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > PROBE_MAX_BYTES) {
          await reader.cancel();
          break;
        }
        text += new TextDecoder().decode(value);
      }
    }
    return { status: res.status, text };
  };
  const t0 = Date.now();
  let listed: { status: number; text: string };
  try {
    listed = await call('GET', '/models');
  } catch {
    return { ok: false, reach: 'unreachable', ...none, error: 'the server did not answer on this machine (is it running, and is the port right?)' };
  }
  const latencyMs = Date.now() - t0;
  if (listed.status >= 300 && listed.status < 400) return { ok: false, reach: 'reached', status: listed.status, latencyMs, models: [], wires: [], error: 'the server redirected; redirects are not followed' };
  if (listed.status === 401 || listed.status === 403) return { ok: false, reach: 'reached', status: listed.status, latencyMs, models: [], wires: [], error: 'the server refused the key (or wants one): set the backend\'s key' };
  if (listed.status !== 200) return { ok: false, reach: 'reached', status: listed.status, latencyMs, models: [], wires: [], error: `GET /v1/models answered ${listed.status}` };
  const models: string[] = [];
  try {
    const data = (JSON.parse(listed.text) as { data?: unknown }).data;
    if (!Array.isArray(data)) throw new Error('not a model list');
    // A server's own words never carry the key back: an id that holds it is dropped.
    for (const m of data as Array<{ id?: unknown }>) {
      if (typeof m?.id === 'string' && /^[A-Za-z0-9._:/@+-]{1,128}$/.test(m.id) && !(key !== null && key !== '' && m.id.includes(key))) models.push(m.id);
    }
  } catch {
    return { ok: false, reach: 'reached', status: 200, latencyMs, models: [], wires: [], error: 'GET /v1/models did not answer an OpenAI model list' };
  }
  const wires: ProbeResult['wires'] = [];
  for (const [wire, path] of [['chat', '/chat/completions'], ['responses', '/responses'], ['messages', '/messages']] as const) {
    try {
      const r = await call('POST', path, '{}');
      if (r.status === 400 || r.status === 422 || r.status === 200) wires.push(wire);
    } catch {
      /* the route is simply not offered */
    }
  }
  return { ok: true, reach: 'reached', status: 200, latencyMs, models: models.slice(0, 200), wires, error: null };
}

export function registerLocalModelsRoutes(app: FastifyInstance, deps: LocalModelsRouteDeps): void {
  const env = deps.env ?? process.env;

  const view = async (d: LocalModelsDeclaration): Promise<Record<string, unknown>> => {
    const set = await deps.store.keySet(d);
    return {
      backends: d.backends.map((b) => ({ ...b, ...(b.key !== undefined ? { key: { ref: b.key.ref, set: set[b.name] === true } } : {}) })),
      defaults: d.defaults,
      seats: [...LOCAL_MODEL_SEATS],
      wires: [...LOCAL_MODEL_WIRES],
      pinned: pinnedLocalModelsFile(env),
      secretStore: deps.secrets.available,
    };
  };
  const refuse = (reply: FastifyReply, req: FastifyRequest): FastifyReply | null => {
    const actor = deps.actorOf(req);
    if (!mayWrite(actor)) return humanOnly(reply, actor);
    const pin = pinnedLocalModelsFile(env);
    if (pin !== null) return reply.code(409).send({ error: `${pin.env} is set by the host environment, which wins: unset it to manage local models here`, code: 'pinned', pinned: pin });
    return null;
  };
  const storeError = (reply: FastifyReply, err: unknown): FastifyReply => {
    if (err instanceof SecretStoreError) return reply.code(502).send({ error: err.message, code: 'secret_store_failed' });
    throw err;
  };

  app.get(
    `${V}/local-models`,
    { config: { manifest: { responseType: 'LocalModelsResponse', statusCodes: [200, 503] } } },
    async (_req, reply) => {
      try {
        return await view(await deps.store.load());
      } catch (e) {
        return reply.code(503).send({ error: e instanceof CorruptDeclarationError ? e.message : 'could not read the declaration', code: 'declaration_corrupt' });
      }
    },
  );

  const corrupt = (reply: FastifyReply, e: unknown): FastifyReply | null =>
    e instanceof CorruptDeclarationError ? reply.code(503).send({ error: e.message, code: 'declaration_corrupt' }) : null;

  app.put(
    `${V}/local-models`,
    { config: { manifest: { requestType: 'PutLocalModelsBody', responseType: 'LocalModelsResponse', statusCodes: [200, 400, 403, 409, 502, 503] } } },
    async (req, reply) => {
      const refused = refuse(reply, req);
      if (refused !== null) return refused;
      const parsed = parseDeclaration(req.body);
      if ('problems' in parsed) return problems(reply, parsed.problems);
      try {
        await deps.store.save(parsed.declaration);
      } catch (e) {
        return corrupt(reply, e) ?? storeError(reply, e);
      }
      deps.audit.record('local_models.saved', deps.actorOf(req), {
        detail: { backends: parsed.declaration.backends.map((b) => ({ name: b.name, baseUrl: b.baseUrl, models: b.models.length, seats: b.seats, keyed: b.key !== undefined })), defaults: parsed.declaration.defaults },
      });
      return view(parsed.declaration);
    },
  );

  app.put<{ Params: { name: string }; Body: { value?: unknown } }>(
    `${V}/local-models/:name/secret`,
    { config: { manifest: { requestType: 'PutLocalModelSecretBody', responseType: 'LocalModelSecretResponse', statusCodes: [200, 400, 403, 404, 409, 501, 502, 503] } } },
    async (req, reply) => {
      const refused = refuse(reply, req);
      if (refused !== null) return refused;
      const value = (req.body as { value?: unknown } | null)?.value;
      if (typeof value !== 'string' || value.length < 8 || value.length > 8192 || /[\r\n\0]/.test(value)) return reply.code(400).send({ error: 'value: a secret is one line of 8-8192 characters' });
      if (!deps.secrets.available) return reply.code(501).send({ error: 'this platform has no OS secret store; name the key as env:<NAME> instead', code: 'no_secret_store' });
      const name = req.params.name;
      const ref = localKeychainRef(name);
      // The value must not sit inside the reference that gets persisted beside it.
      if (ref.includes(value)) return reply.code(400).send({ error: 'value: a secret cannot be part of its own reference', code: 'secret_in_ref' });
      try {
        await deps.store.transaction(async (d) => {
          const backend = d.backends.find((b) => b.name === name);
          if (backend === undefined) throw new NotFound();
          // Keep what the keychain held, so a failed publish puts it back.
          const previous = await deps.secrets.get(localKeyAccount(name));
          await deps.secrets.set(localKeyAccount(name), value);
          const next: LocalModelsDeclaration = { ...d, backends: d.backends.map((b) => (b === backend ? { ...b, key: { ref } } : b)) };
          return {
            next,
            result: undefined,
            undo: async () => {
              if (previous === null) await deps.secrets.delete(localKeyAccount(name));
              else await deps.secrets.set(localKeyAccount(name), previous);
            },
          };
        });
      } catch (e) {
        if (e instanceof NotFound) return reply.code(404).send({ error: 'no such backend; save it first', code: 'not_found' });
        return corrupt(reply, e) ?? storeError(reply, e);
      }
      deps.audit.record('local_models.secret_set', deps.actorOf(req), { detail: { name } });
      return { ref, set: true };
    },
  );

  app.delete<{ Params: { name: string } }>(
    `${V}/local-models/:name`,
    { config: { manifest: { responseType: 'LocalModelsResponse', statusCodes: [200, 403, 404, 409, 502, 503] } } },
    async (req, reply) => {
      const refused = refuse(reply, req);
      if (refused !== null) return refused;
      let after: LocalModelsDeclaration | null = null;
      try {
        await deps.store.transaction(async (d) => {
          const gone = d.backends.find((b) => b.name === req.params.name);
          if (gone === undefined) throw new NotFound();
          // The keychain entry first: a failure leaves the backend declared, and the request can be repeated.
          if (deps.secrets.available) await deps.secrets.delete(localKeyAccount(gone.name));
          after = {
            backends: d.backends.filter((b) => b !== gone),
            defaults: Object.fromEntries(Object.entries(d.defaults).filter(([, v]) => !String(v).startsWith(`${gone.name}/`))),
          };
          return { next: after, result: undefined };
        });
      } catch (e) {
        if (e instanceof NotFound) return reply.code(404).send({ error: 'no such backend', code: 'not_found' });
        return corrupt(reply, e) ?? storeError(reply, e);
      }
      deps.audit.record('local_models.removed', deps.actorOf(req), { detail: { name: req.params.name } });
      return view(after ?? { backends: [], defaults: {} });
    },
  );

  // Probing dials the daemon host's own loopback with the backend's key: a human operator's, like the writes.
  app.post<{ Body: { baseUrl?: unknown; name?: unknown } }>(
    `${V}/local-models/test`,
    { config: { manifest: { requestType: 'TestLocalModelBody', responseType: 'TestLocalModelResponse', statusCodes: [200, 400, 403, 503] } } },
    async (req, reply) => {
      const actor = deps.actorOf(req);
      if (!mayWrite(actor)) return humanOnly(reply, actor);
      const body = (req.body ?? {}) as { baseUrl?: unknown; name?: unknown };
      let baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl : null;
      let key: string | null = null;
      let tested: string | null = null;
      if (typeof body.name === 'string') {
        // A saved backend: probe it with its own key (resolved here for this call only, never echoed).
        let d: LocalModelsDeclaration;
        try {
          d = await deps.store.load();
        } catch (e) {
          return corrupt(reply, e) ?? reply.code(503).send({ error: 'could not read the declaration', code: 'declaration_corrupt' });
        }
        const b = d.backends.find((x) => x.name === body.name);
        if (b === undefined) return reply.code(400).send({ error: 'name: no such backend' });
        baseUrl = b.baseUrl;
        tested = b.name;
        if (b.key !== undefined && parseSecretRef(b.key.ref) !== null) {
          try {
            key = await resolveSecret(b.key.ref, deps.secrets, env);
          } catch {
            key = null;
          }
        }
      }
      if (baseUrl === null) return reply.code(400).send({ error: 'baseUrl or name is required' });
      const result = await probeBackend(baseUrl, key, deps.fetchImpl);
      // Audit only what validated: a URL that failed its rules may hold anything (credentials in the authority or query).
      const valid = typeof parseBaseUrl(baseUrl) !== 'string';
      deps.audit.record('local_models.tested', actor, { detail: { ...(tested !== null ? { name: tested } : valid ? { baseUrl } : { baseUrl: 'invalid' }), reach: result.reach, ok: result.ok } });
      return result;
    },
  );
}

class NotFound extends Error {}
