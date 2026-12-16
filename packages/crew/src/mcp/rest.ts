/**
 * REST upstreams (DES-MCP-TOOLS-001 §2, §5, invariant I6; slice S5a): a plain HTTP API wrapped as
 * brokered tools, one tool per chosen OpenAPI 3 operation.
 *
 * - **Import.** The OpenAPI document is fetched from `openapiUrl` (bounded in time and size; the
 *   server's auth header rides along only when the document is on the API's own origin) or taken as
 *   pasted. Local `$ref`s are resolved (a cycle becomes `{}`); an external `$ref` is not followed.
 *   Each operation becomes a tool whose input schema is its path, query and header parameters and
 *   its JSON body, and whose class comes from its method: `GET`/`HEAD`/`OPTIONS` read, `POST`
 *   write, `PUT`/`PATCH`/`DELETE` destructive (the broker's classification, §4.2).
 * - **Mapping, an allowlist.** A tool carries its {@link McpRestMapping}: which argument fills
 *   which path variable, query parameter, header or body key. An argument no map names is DROPPED,
 *   never sent; its name is disclosed in the result's `_meta["wicked/rest"].droppedArgs`.
 * - **Host pin (I6).** Every request is built on the server's base URL and checked before it is
 *   sent: its scheme, host and port must be the base URL's and its path must stay under the base
 *   path. A request that would leave, and a redirect to another host, are refused with
 *   {@link RestBoundaryError}, which the broker records as a `guard_error`. Redirects are never
 *   followed. The auth header can't be set or overridden by an argument.
 *
 * Ideas only from ContextForge (`openapi_service.py`, `tool_service.py`); no code is copied.
 */

import { isIP } from 'node:net';

import { parse as parseYaml } from 'yaml';

import type { McpRestEgress, McpRestMapping, McpToolAnnotations } from '../core/types.js';
import { addressPolicyOf, boundFetch, checkScheme, classifyAddress, DialRedirectRefusedError, DialRefusedError, type DialFetch, type DialTarget, resolveTarget, type Resolver, systemResolver } from '../sources/dialer.js';
import type { UpstreamToolResult } from './invoke.js';
import type { HashedRestTarget } from './classify.js';
import type { McpUpstreamConfig, ProbedTool, ProbeResult } from './probe.js';
import { scrubSecrets } from './secrets.js';
import { UpstreamCallError } from './upstream-error.js';

export const REST_SPEC_TIMEOUT_MS = 10_000;
/** How long the base URL gets to answer the reachability check of a `rest` probe. */
export const REST_REACH_TIMEOUT_MS = 8_000;
/** The largest OpenAPI document crew reads (fetched or pasted). */
export const REST_SPEC_MAX_BYTES = 1024 * 1024;
/** The largest response body handed back; the rest is cut and disclosed as `truncated`. */
export const REST_RESPONSE_MAX_BYTES = 1024 * 1024;
export const REST_DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TOOLS = 512;
const MAX_REF_DEPTH = 32;
const TOOL_NAME_MAX = 64;

const METHODS = ['get', 'head', 'options', 'post', 'put', 'patch', 'delete'] as const;
type Method = McpRestMapping['method'];

/**
 * Headers an argument may never set: the ones that route or authenticate the request, and the
 * hop-by-hop ones. The server's own auth header is added to this per server.
 */
const FORBIDDEN_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
]);

/** A request that would leave the API's pinned base URL (I6). Never retried; recorded as `guard_error`. */
export class RestBoundaryError extends UpstreamCallError {
  constructor(message: string) {
    super('boundary', false, message);
  }
}

/** A tool probed from an OpenAPI document: an MCP tool shape plus its request mapping. */
export type RestProbedTool = ProbedTool & { rest: McpRestMapping };

// ── The base URL ────────────────────────────────────────────────────────────────────────────

/** Parse a base URL: http(s), no credentials, no query or fragment. `null` = not acceptable. */
export function parseBaseUrl(raw: string | null): URL | null {
  if (raw === null) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return null;
  return u;
}

function basePath(base: URL): string {
  return base.pathname.replace(/\/+$/, '');
}

/**
 * (G2, DES-data-connectors §3) What a `rest` server's calls go to, and so what its tools' hash
 * covers (`toolSchemaHash`): the base URL's origin and path, and the header its secret rides in
 * (lowercased; header names are case-insensitive). `null` = no valid base URL (never callable).
 */
export function restTarget(config: Pick<McpUpstreamConfig, 'url' | 'auth'>): HashedRestTarget | null {
  const base = parseBaseUrl(config.url);
  if (base === null) return null;
  return { origin: base.origin, basePath: basePath(base), authHeader: config.auth?.header?.toLowerCase() ?? null };
}

// ── Egress: the base URL against the spec's `servers` (G2); addresses are the dialer's ────────

/**
 * Whether an IP literal is NOT a global unicast address: loopback, private, or one the dialer always
 * refuses (link-local, CGNAT, "this network", NAT64, …). An IPv4-mapped IPv6 address
 * (`::ffff:127.0.0.1`) is judged as its IPv4 address. Not an IP → `false`. Informational since the
 * dialer (`sources/dialer.ts`) judges every connection itself.
 */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip.replace(/^\[|\]$/g, '')) === 0) return false;
  return classifyAddress(ip).cls !== 'global';
}

/** Resolves a hostname to its addresses; `[]` when it does not resolve. Injectable for tests. */
export type RestLookup = Resolver;

export const dnsLookup: RestLookup = systemResolver;

/**
 * The spec's `servers`, each resolved to an absolute URL: `{variable}`s take their `default`, and a
 * relative URL resolves against the document's own URL (OpenAPI 3 §4.8.5). A server that can't be
 * resolved (a variable with no default, a relative URL in a pasted document) is not checkable and
 * is left out. No `servers` means `[{url: "/"}]`, as the spec defines.
 */
export function specServers(doc: Record<string, unknown>, specUrl: string | null): URL[] {
  const raw = Array.isArray(doc['servers']) && doc['servers'].length > 0 ? (doc['servers'] as unknown[]) : [{ url: '/' }];
  const out: URL[] = [];
  for (const s of raw) {
    if (s === null || typeof s !== 'object' || Array.isArray(s)) continue;
    const entry = s as Record<string, unknown>;
    if (typeof entry['url'] !== 'string') continue;
    const vars = entry['variables'] !== null && typeof entry['variables'] === 'object' ? (entry['variables'] as Record<string, unknown>) : {};
    let unresolved = false;
    const filled = entry['url'].replace(/\{([^{}]+)\}/g, (_m, name: string) => {
      const v = vars[name];
      const dflt = v !== null && typeof v === 'object' ? (v as Record<string, unknown>)['default'] : undefined;
      if (typeof dflt !== 'string') {
        unresolved = true;
        return '';
      }
      return dflt;
    });
    if (unresolved) continue;
    let u: URL;
    try {
      u = specUrl === null ? new URL(filled) : new URL(filled, specUrl);
    } catch {
      continue;
    }
    if (u.protocol === 'https:' || u.protocol === 'http:') out.push(u);
  }
  return out;
}

/** What the probe finds of a `rest` server's egress (G2); the registry adds `confirmRequired`. */
export type RestEgress = Omit<McpRestEgress, 'confirmRequired'>;

/**
 * Check `base` against the spec's `servers`. `target` is the base host as the dialer resolved and
 * checked it (DES-APPS-001 §5.2): an address it refuses never reaches here, so `privateAddress` only
 * reports a loopback or private range the person confirmed, and `resolved` is always `true`.
 */
export function restEgress(base: URL, doc: Record<string, unknown>, specUrl: string | null, target: Pick<DialTarget, 'cls'> & { addresses?: DialTarget['addresses'] }): RestEgress {
  const servers = specServers(doc, specUrl);
  const path = basePath(base);
  const matches = servers.some((s) => {
    const prefix = basePath(s);
    return s.origin === base.origin && (prefix === '' || path === prefix || path.startsWith(`${prefix}/`));
  });
  // Any checked address, not just the first: a call may fall back to any of them.
  const privateAddress = (target.addresses ?? [target]).some((a) => a.cls !== 'global');
  return { origin: base.origin, basePath: path, servers: servers.map((s) => s.href), matches, privateAddress, resolved: true };
}

/**
 * The request URL for `pathTemplate` filled with `values`, pinned to `base`: the same origin, and a
 * path under the base path. Anything else is a {@link RestBoundaryError}.
 */
export function pinnedUrl(base: URL, pathTemplate: string, values: Record<string, string>): URL {
  let missing: string | null = null;
  const filled = pathTemplate.replace(/\{([^{}]+)\}/g, (_m, name: string) => {
    const v = values[name];
    if (v === undefined) {
      missing ??= name;
      return '';
    }
    if (v === '.' || v === '..' || v === '') throw new RestBoundaryError(`the path value for {${name}} (${JSON.stringify(v)}) would move the request off its path`);
    return encodeURIComponent(v);
  });
  if (missing !== null) throw new UpstreamCallError('protocol', false, `the path variable {${missing}} has no value`);
  if (!filled.startsWith('/')) throw new RestBoundaryError(`the path ${JSON.stringify(pathTemplate)} does not start with /`);
  const url = new URL(base.href);
  const prefix = basePath(base);
  url.pathname = `${prefix}${filled}`;
  // The URL parser normalizes `.`/`..` segments and may re-read the path; check what it produced.
  const escape = boundaryEscape(base, url);
  if (escape !== null) throw new RestBoundaryError(escape);
  return url;
}

/** Why `url` is outside `base` (another origin, or a path off the base path); `null` = inside. */
export function boundaryEscape(base: URL, url: URL): string | null {
  if (url.origin !== base.origin) return `the request to ${url.origin} leaves the pinned host ${base.origin}`;
  const prefix = basePath(base);
  if (prefix !== '' && url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
    return `the request path ${url.pathname} leaves the pinned base path ${prefix}`;
  }
  return null;
}

// ── The OpenAPI document ────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Resolve a local JSON pointer (`#/components/schemas/X`) in `doc`; `undefined` when absent. */
function pointer(doc: Json, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let cur: unknown = doc;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(cur) && !Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/**
 * `value` with every local `$ref` replaced by what it points to. A `$ref` already being resolved
 * on the current path (a cycle), an unresolvable or external one, and anything deeper than
 * {@link MAX_REF_DEPTH} become `{}` (any value): the schema is a hint to the caller, never a check.
 */
export function derefLocal(doc: Json, value: unknown, seen: ReadonlyArray<string> = [], depth = 0): unknown {
  if (depth > MAX_REF_DEPTH) return {};
  if (Array.isArray(value)) return value.map((v) => derefLocal(doc, v, seen, depth + 1));
  if (!isObj(value)) return value;
  const ref = value['$ref'];
  if (typeof ref === 'string') {
    if (seen.includes(ref)) return {};
    const target = pointer(doc, ref);
    if (target === undefined) return {};
    return derefLocal(doc, target, [...seen, ref], depth + 1);
  }
  const out: Json = {};
  for (const [k, v] of Object.entries(value)) out[k] = derefLocal(doc, v, seen, depth + 1);
  return out;
}

/** Parse an OpenAPI document's text: JSON, else YAML. */
export function parseOpenApiText(text: string): Json {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    try {
      parsed = parseYaml(text, { maxAliasCount: 100 });
    } catch (err) {
      throw new Error(`the OpenAPI document is neither JSON nor YAML: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!isObj(parsed)) throw new Error('the OpenAPI document is not an object');
  return parsed;
}

function toolNameFor(method: string, path: string, operationId: unknown): string {
  const raw = typeof operationId === 'string' && operationId.trim() !== '' ? operationId : `${method}_${path}`;
  const name = raw
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, TOOL_NAME_MAX);
  return name === '' ? method : name;
}

/** The class an HTTP method implies, as annotations (§4.2): the broker decides it, never the carrier. */
export function annotationsForMethod(method: Method): McpToolAnnotations {
  switch (method) {
    case 'GET':
    case 'HEAD':
    case 'OPTIONS':
      return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
    case 'POST':
      return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
    case 'PUT':
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
    case 'PATCH':
    case 'DELETE':
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: method === 'DELETE', openWorldHint: true };
  }
}

interface Param {
  name: string;
  in: 'path' | 'query' | 'header';
  required: boolean;
  schema: unknown;
  description: string | null;
}

function paramsOf(doc: Json, pathItem: Json, op: Json): Param[] {
  const merged = new Map<string, Param>();
  for (const list of [pathItem['parameters'], op['parameters']]) {
    if (!Array.isArray(list)) continue;
    for (const rawParam of list) {
      const p = derefLocal(doc, rawParam);
      if (!isObj(p) || typeof p['name'] !== 'string' || p['name'] === '') continue;
      const where = p['in'];
      if (where !== 'path' && where !== 'query' && where !== 'header') continue; // cookie: never mapped
      // Header names are case-insensitive: `X-Trace` and `x-trace` are one header, one argument.
      merged.set(`${where}:${where === 'header' ? p['name'].toLowerCase() : p['name']}`, {
        name: p['name'],
        in: where,
        required: where === 'path' || p['required'] === true,
        schema: isObj(p['schema']) ? p['schema'] : { type: 'string' },
        description: typeof p['description'] === 'string' ? p['description'] : null,
      });
    }
  }
  return [...merged.values()];
}

/** The JSON schema of an operation's JSON request body, `null` when none; `'unsupported'` = a non-JSON body. */
function jsonBodyOf(doc: Json, op: Json): { schema: Json; required: boolean } | null | 'unsupported' {
  const body = derefLocal(doc, op['requestBody']);
  if (!isObj(body)) return null;
  const content = body['content'];
  if (!isObj(content)) return null;
  const key = Object.keys(content).find((k) => /^application\/(?:[\w.+-]+\+)?json\b/i.test(k));
  if (key === undefined) return Object.keys(content).length === 0 ? null : 'unsupported';
  const media = content[key];
  const schema = isObj(media) && isObj(media['schema']) ? media['schema'] : {};
  return { schema, required: body['required'] === true };
}

export interface OpenApiImport {
  serverInfo: { name: string; version: string } | null;
  tools: RestProbedTool[];
  /** Operations that could not be wrapped, with why (a non-JSON body, a name clash past 512 tools). */
  skipped: string[];
}

/**
 * Wrap an OpenAPI 3 document's operations as tools. `operations` (by `operationId` or tool name)
 * picks which; a name that matches no operation is an error, so a typo never silently wraps less.
 */
export function importOpenApi(
  doc: Json,
  opts: { authHeader?: string | undefined; operations?: ReadonlyArray<string> | null; timeoutMs?: number } = {},
): OpenApiImport {
  const version = doc['openapi'];
  if (typeof version !== 'string' || !version.startsWith('3.')) {
    throw new Error('only OpenAPI 3.x documents are supported (the document has no "openapi": "3.x" field)');
  }
  const paths = doc['paths'];
  if (!isObj(paths)) throw new Error('the OpenAPI document has no paths');
  const forbidden = new Set(FORBIDDEN_HEADERS);
  if (opts.authHeader !== undefined) forbidden.add(opts.authHeader.toLowerCase());
  const wanted = opts.operations === undefined || opts.operations === null ? null : new Set(opts.operations);
  const matched = new Set<string>();
  const used = new Set<string>();
  const tools: RestProbedTool[] = [];
  const skipped: string[] = [];

  for (const [path, rawItem] of Object.entries(paths)) {
    const pathItem = derefLocal(doc, rawItem);
    if (!isObj(pathItem) || !path.startsWith('/')) continue;
    for (const m of METHODS) {
      const op = pathItem[m];
      if (!isObj(op)) continue;
      const method = m.toUpperCase() as Method;
      const opId = typeof op['operationId'] === 'string' ? op['operationId'] : null;
      let name = toolNameFor(m, path, opId);
      if (wanted !== null) {
        const hit = [opId, name].find((n): n is string => n !== null && wanted.has(n));
        if (hit === undefined) continue;
        matched.add(hit);
      }
      const label = `${method} ${path}`;
      if (tools.length >= MAX_TOOLS) {
        skipped.push(`${label}: more than ${MAX_TOOLS} operations`);
        continue;
      }
      const body = jsonBodyOf(doc, op);
      if (body === 'unsupported') {
        skipped.push(`${label}: its request body is not JSON`);
        continue;
      }
      for (let n = 2; used.has(name); n++) name = `${toolNameFor(m, path, opId).slice(0, TOOL_NAME_MAX - 4)}_${n}`;

      const properties: Json = {};
      const required: string[] = [];
      const mapping: McpRestMapping = {
        method,
        pathTemplate: path,
        pathMap: {},
        queryMap: {},
        headerMap: {},
        bodyMap: null,
        bodyArg: null,
        argAllowlist: [],
        timeoutMs: opts.timeoutMs ?? REST_DEFAULT_TIMEOUT_MS,
      };
      const argName = (base: string, where: string): string => (base in properties ? `${where}_${base}` : base);
      const templateVars = new Set([...path.matchAll(/\{([^{}]+)\}/g)].map((x) => x[1] as string));
      let unusable: string | null = null;
      for (const p of paramsOf(doc, pathItem, op)) {
        if (p.in === 'header' && forbidden.has(p.name.toLowerCase())) continue; // never argument-settable
        if (p.in === 'path' && !templateVars.has(p.name)) continue;
        const arg = argName(p.name, p.in);
        if (arg in properties) continue;
        properties[arg] = derefLocal(doc, p.description === null ? p.schema : { ...(p.schema as Json), description: p.description });
        if (p.required) required.push(arg);
        if (p.in === 'path') mapping.pathMap[arg] = p.name;
        else if (p.in === 'query') mapping.queryMap[arg] = p.name;
        else mapping.headerMap[arg] = p.name;
      }
      for (const v of templateVars) {
        if (!Object.values(mapping.pathMap).includes(v)) {
          // A path variable no parameter declares still has to be filled: it becomes a string argument.
          const arg = argName(v, 'path');
          if (arg in properties) {
            unusable = `its path variable {${v}} clashes with another argument`;
            break;
          }
          properties[arg] = { type: 'string' };
          required.push(arg);
          mapping.pathMap[arg] = v;
        }
      }
      if (unusable !== null) {
        skipped.push(`${label}: ${unusable}`);
        continue;
      }
      if (body !== null) {
        const schema = derefLocal(doc, body.schema) as Json;
        const props = isObj(schema['properties']) ? (schema['properties'] as Json) : null;
        const fieldsFit = schema['type'] === 'object' && props !== null && Object.keys(props).length > 0 && Object.keys(props).every((k) => !(k in properties));
        if (fieldsFit && props !== null) {
          mapping.bodyMap = {};
          const bodyRequired = Array.isArray(schema['required']) ? (schema['required'] as unknown[]).filter((x): x is string => typeof x === 'string') : [];
          for (const [k, s] of Object.entries(props)) {
            properties[k] = s;
            mapping.bodyMap[k] = k;
            if (body.required && bodyRequired.includes(k)) required.push(k);
          }
        } else {
          const arg = argName('body', 'request');
          properties[arg] = schema;
          mapping.bodyArg = arg;
          if (body.required) required.push(arg);
        }
      }
      mapping.argAllowlist = Object.keys(properties).sort();
      const summary = typeof op['summary'] === 'string' ? op['summary'] : typeof op['description'] === 'string' ? op['description'] : '';
      const description = `${summary.trim().slice(0, 1024)}${summary.trim() === '' ? '' : ' '}(${label})`;
      const annotations: McpToolAnnotations = annotationsForMethod(method);
      if (typeof op['summary'] === 'string' && op['summary'].trim() !== '') annotations.title = op['summary'].trim().slice(0, 200);
      used.add(name);
      tools.push({
        name,
        description,
        inputSchema: { type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false },
        outputSchema: null,
        annotations,
        rest: mapping,
      });
    }
  }
  if (wanted !== null) {
    const unknown = [...wanted].filter((w) => !matched.has(w));
    if (unknown.length > 0) throw new Error(`operations names ${unknown.map((u) => JSON.stringify(u)).join(', ')}, which the OpenAPI document does not have`);
  }
  if (tools.length === 0) throw new Error(skipped.length > 0 ? `no operation could be wrapped: ${skipped.join('; ')}` : 'the OpenAPI document has no operations to wrap');
  const info = doc['info'];
  const serverInfo =
    isObj(info) && typeof info['title'] === 'string' ? { name: info['title'].slice(0, 200), version: typeof info['version'] === 'string' ? info['version'].slice(0, 64) : '' } : null;
  return { serverInfo, tools, skipped };
}

// ── Reading bodies, bounded ─────────────────────────────────────────────────────────────────

async function readCapped(res: Response, max: number): Promise<{ text: string; truncated: boolean }> {
  if (res.body === null) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      chunks.push(value.subarray(0, max - size));
      size = max;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

function authHeaders(config: McpUpstreamConfig, secret: string | null): Record<string, string> {
  if (config.auth?.header === undefined || secret === null) return {};
  return { [config.auth.header]: `${config.auth.prefix ?? ''}${secret}` };
}

// ── The probe ───────────────────────────────────────────────────────────────────────────────

export type RestFetch = DialFetch;

/**
 * How a `rest` server is reached: the dialer (`sources/dialer.ts`) under the server's own address
 * policy, unless a test hands in a `fetch` and a resolver. Production callers pass nothing.
 */
export interface RestDial {
  fetch?: RestFetch;
  resolver?: Resolver;
}

function dialOf(config: McpUpstreamConfig, dial: RestDial): { fetch: RestFetch; resolver: Resolver } {
  const resolver = dial.resolver ?? systemResolver;
  return { fetch: dial.fetch ?? boundFetch(addressPolicyOf(config), { resolver }), resolver };
}

/**
 * The `rest` probe: read the OpenAPI document and wrap its operations. The auth header goes to the
 * document's URL only when it is on the base URL's own origin. Every string returned has the
 * secret scrubbed out.
 *
 * The document's URL is NOT pinned to the base URL, by design: it is the operator's own input at
 * preview time (an API's spec often lives elsewhere, e.g. a docs host), not a worker's call, and it
 * carries no secret off the API's origin. The host pin (I6) is on the tools' calls.
 *
 * (DES-APPS-001 §5.2) Every connection goes through the ONE dialer under the server's address
 * policy: the base URL's host is resolved and checked FIRST (a refused or unconfirmed address
 * fails the probe before anything is fetched), and the document download is itself a dialled
 * request, checked at its own connection and never redirected. This replaces the old
 * fetch-then-check, which downloaded the document before any address was looked at.
 *
 * (G2) It also answers `egress`: the base URL checked against the document's `servers`.
 */
export async function probeRestServer(config: McpUpstreamConfig, secret: string | null, dial: RestDial = {}): Promise<ProbeResult> {
  const secrets = secret === null ? [] : [secret];
  const { fetch: fetchImpl, resolver } = dialOf(config, dial);
  try {
    const base = parseBaseUrl(config.url);
    if (base === null) throw new Error('a rest server needs an http(s) base url with no credentials, query or fragment');
    const target = await resolveTarget(base.hostname, addressPolicyOf(config), resolver);
    // A preview never accepts a base URL every call would refuse (plaintext where TLS is required).
    checkScheme(base, target, addressPolicyOf(config));
    let doc: Json;
    if (config.openapi !== null && config.openapi !== undefined) {
      doc = config.openapi;
    } else if (config.openapiUrl !== null && config.openapiUrl !== undefined) {
      const specUrl = new URL(config.openapiUrl);
      const headers = specUrl.origin === base.origin ? authHeaders(config, secret) : {};
      const res = await fetchImpl(specUrl, { headers: { accept: 'application/json, application/yaml;q=0.9, */*;q=0.5', ...headers }, redirect: 'error', signal: AbortSignal.timeout(REST_SPEC_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`fetching the OpenAPI document answered HTTP ${res.status}`);
      const { text, truncated } = await readCapped(res, REST_SPEC_MAX_BYTES + 1);
      if (truncated || Buffer.byteLength(text, 'utf8') > REST_SPEC_MAX_BYTES) throw new Error(`the OpenAPI document is larger than ${REST_SPEC_MAX_BYTES} bytes`);
      doc = parseOpenApiText(text);
    } else {
      throw new Error('a rest server needs openapiUrl or openapi');
    }
    const imported = importOpenApi(doc, { authHeader: config.auth?.header, operations: config.operations ?? null });
    // Every mapping must build a pinned URL; an operation whose path can't is refused here, not at call time.
    for (const t of imported.tools) {
      const sample = Object.fromEntries(Object.values(t.rest.pathMap).map((v) => [v, 'x']));
      pinnedUrl(base, t.rest.pathTemplate, sample);
    }
    const egress = restEgress(base, doc, config.openapi !== null && config.openapi !== undefined ? null : (config.openapiUrl ?? null), target);
    return scrubSecrets({ ok: true as const, serverInfo: imported.serverInfo, tools: imported.tools, skipped: imported.skipped, egress }, secrets);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return scrubSecrets({ ok: false as const, error: message, ...(err instanceof DialRefusedError ? { refusal: err.code, detail: err.detail } : {}) }, secrets);
  }
}

/**
 * (crew#2238) Test connection's reachability check. A pasted OpenAPI document (or one hosted elsewhere) never
 * touches the base URL, so the probe alone reads a dead host as healthy: ask the base URL, through the dialer.
 * Any HTTP answer, even 4xx/5xx or a refused redirect, means the host is reachable (4xx/5xx comes back as a note);
 * no answer fails with why. A preview stays offline for a pasted document: only the Test button calls this.
 */
export async function checkRestReachable(config: McpUpstreamConfig, secret: string | null, dial: RestDial = {}): Promise<{ ok: true; note?: string } | { ok: false; error: string }> {
  const secrets = secret === null ? [] : [secret];
  const { fetch: fetchImpl } = dialOf(config, dial);
  const fail = (error: string) => scrubSecrets({ ok: false as const, error }, secrets);
  const base = parseBaseUrl(config.url);
  if (base === null) return fail('a rest server needs an http(s) base url with no credentials, query or fragment');
  let res: Response;
  try {
    res = await fetchImpl(base, { headers: { accept: '*/*', ...authHeaders(config, secret) }, redirect: 'manual', signal: AbortSignal.timeout(REST_REACH_TIMEOUT_MS) });
  } catch (err) {
    if (err instanceof DialRedirectRefusedError) return { ok: true }; // it answered, with a redirect
    if (err instanceof UpstreamCallError) return fail(err.message); // an address refusal, or the dialer's own connect error
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') return fail(`${base.host} did not answer within ${Math.round(REST_REACH_TIMEOUT_MS / 1000)} s`);
    return fail(`the API at ${base.host} is not reachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  await res.body?.cancel().catch(() => undefined);
  return res.status >= 400 ? scrubSecrets({ ok: true as const, note: `reachable, but ${base.host} answered HTTP ${res.status}` }, secrets) : { ok: true };
}

// ── The call ────────────────────────────────────────────────────────────────────────────────

function scalar(v: unknown, what: string): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw new UpstreamCallError('protocol', false, `${what} must be a string, number or boolean`);
}

/**
 * Build the one HTTP request a `rest` tool call makes, from the ALLOWLISTED arguments only, pinned
 * to the base URL. Exported so the allowlist and the pin are testable without a network.
 */
export function buildRestRequest(
  config: McpUpstreamConfig,
  secret: string | null,
  mapping: McpRestMapping,
  args: Record<string, unknown>,
): { url: URL; init: { method: string; headers: Record<string, string>; body?: string }; droppedArgs: string[] } {
  const base = parseBaseUrl(config.url);
  if (base === null) throw new RestBoundaryError('the server has no valid base url to pin the request to');
  const allowed = new Set(mapping.argAllowlist);
  const droppedArgs = Object.keys(args).filter((k) => !allowed.has(k)).sort();
  // Only allowlisted arguments are ever read, whatever the maps say (a map is never wider than it).
  const sent: Record<string, unknown> = Object.fromEntries(Object.entries(args).filter(([k]) => allowed.has(k)));
  args = sent;
  const pathValues: Record<string, string> = {};
  for (const [arg, variable] of Object.entries(mapping.pathMap)) {
    if (args[arg] !== undefined) pathValues[variable] = scalar(args[arg], `the path argument ${arg}`);
  }
  const url = pinnedUrl(base, mapping.pathTemplate, pathValues);
  for (const [arg, q] of Object.entries(mapping.queryMap)) {
    const v = args[arg];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const item of v) url.searchParams.append(q, scalar(item, `the query argument ${arg}`));
    else url.searchParams.append(q, scalar(v, `the query argument ${arg}`));
  }
  const forbidden = new Set(FORBIDDEN_HEADERS);
  if (config.auth?.header !== undefined) forbidden.add(config.auth.header.toLowerCase());
  const headers: Record<string, string> = { accept: 'application/json, */*;q=0.5' };
  for (const [arg, h] of Object.entries(mapping.headerMap)) {
    const v = args[arg];
    if (v === undefined || v === null || forbidden.has(h.toLowerCase())) continue;
    const text = scalar(v, `the header argument ${arg}`);
    if (/[\r\n\0]/.test(text)) throw new UpstreamCallError('protocol', false, `the header argument ${arg} must be one line`);
    if (Object.keys(headers).some((k) => k.toLowerCase() === h.toLowerCase())) continue; // one argument per header: the first wins
    headers[h] = text;
  }
  let body: string | undefined;
  if (mapping.bodyArg !== null && args[mapping.bodyArg] !== undefined) {
    body = JSON.stringify(args[mapping.bodyArg]);
  } else if (mapping.bodyMap !== null) {
    const obj: Record<string, unknown> = {};
    for (const [arg, key] of Object.entries(mapping.bodyMap)) if (args[arg] !== undefined) obj[key] = args[arg];
    if (Object.keys(obj).length > 0 || mapping.method === 'POST' || mapping.method === 'PUT' || mapping.method === 'PATCH') body = JSON.stringify(obj);
  }
  if (body !== undefined) headers['content-type'] = 'application/json';
  Object.assign(headers, authHeaders(config, secret));
  return { url, init: { method: mapping.method, headers, ...(body !== undefined ? { body } : {}) }, droppedArgs };
}

/**
 * Call one `rest` tool. Transport failures, 429 and 5xx are retryable {@link UpstreamCallError}s; a
 * redirect is never followed (one to another host is a {@link RestBoundaryError}); any other
 * status is handed back as the tool's own result (`isError` on 4xx). The result is RAW: the broker
 * scrubs it.
 */
export async function invokeRestTool(
  config: McpUpstreamConfig,
  secret: string | null,
  mapping: McpRestMapping,
  args: Record<string, unknown>,
  timeoutMs: number,
  dial: RestDial = {},
  /** (K2b) Called just before the request is handed to the dialer's fetch (see `Invoker`). */
  onDispatch?: () => void,
): Promise<UpstreamToolResult> {
  const { url, init, droppedArgs } = buildRestRequest(config, secret, mapping, args);
  const deadline = Math.max(1, Math.min(timeoutMs, mapping.timeoutMs));
  const { fetch: fetchImpl } = dialOf(config, dial);
  let res: Response;
  try {
    onDispatch?.();
    res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(deadline) });
  } catch (err) {
    // The dialer refuses a redirect before it is followed; it is judged below like one answered.
    if (err instanceof DialRedirectRefusedError) return refuseRedirect(config, url, err.status, err.location);
    // Any other dialer refusal (an address, plaintext) is already a `boundary` error.
    if (err instanceof UpstreamCallError) throw err;
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') throw new UpstreamCallError('timeout', false, `timed out after ${Math.round(deadline / 1000)} s`);
    throw new UpstreamCallError('transport', true, err instanceof Error ? err.message : String(err));
  }
  // The dialer refuses a 3xx itself (above); this covers an injected `fetch` that answers one.
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    return refuseRedirect(config, url, res.status, res.headers.get('location'));
  }
  return readRestResult(res, droppedArgs);
}

/** A redirect is never followed: off the pin it is a {@link RestBoundaryError}, inside it an http error. */
function refuseRedirect(config: McpUpstreamConfig, url: URL, status: number, location: string | null): never {
  let target: URL | null = null;
  try {
    target = location === null ? null : new URL(location, url);
  } catch {
    target = null;
  }
  const base = parseBaseUrl(config.url);
  const escape = target !== null && base !== null ? boundaryEscape(base, target) : null;
  if (escape !== null) throw new RestBoundaryError(`the API redirected off its pin (${escape}); not followed`);
  throw new UpstreamCallError('http', false, `the API answered HTTP ${status} (a redirect); redirects are not followed`, status);
}

async function readRestResult(res: Response, droppedArgs: string[]): Promise<UpstreamToolResult> {
  if (res.status === 429 || res.status >= 500) {
    await res.body?.cancel().catch(() => undefined);
    throw new UpstreamCallError('http', true, `the API answered HTTP ${res.status}`, res.status);
  }
  let read: { text: string; truncated: boolean };
  try {
    read = await readCapped(res, REST_RESPONSE_MAX_BYTES);
  } catch (err) {
    // The status arrived before the body: an error status is an answer even when its body cannot be read (K2b).
    if (res.status >= 400) throw new UpstreamCallError('http', false, `the API answered HTTP ${res.status} (its body could not be read)`, res.status);
    throw new UpstreamCallError('transport', true, `reading the response failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  let structured: Record<string, unknown> | undefined;
  if (!read.truncated && /json/i.test(res.headers.get('content-type') ?? '')) {
    try {
      const parsed: unknown = JSON.parse(read.text);
      if (isObj(parsed)) structured = parsed;
    } catch {
      structured = undefined;
    }
  }
  return {
    content: [{ type: 'text', text: read.text }],
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    isError: res.status >= 400,
    _meta: { 'wicked/rest': { status: res.status, droppedArgs, truncated: read.truncated } },
  };
}
