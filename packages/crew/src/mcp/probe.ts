/**
 * Probe an upstream MCP server: connect, `initialize`, page through `tools/list`, disconnect
 * (DES-MCP-TOOLS-001 §8 `POST /mcp/servers/preview` and `/test`).
 *
 * - Bounded: the whole probe has one budget ({@link MCP_PROBE_TIMEOUT_MS}, 45 s). A stdio server
 *   gets all of it to answer `initialize` (a first start right after `npm ci` can take well over
 *   10 s on a loaded host, j6-cert 2026-10-27); an http server that is not listening yet is tried
 *   again with a bounded backoff inside the same budget. A server that never answers is closed and
 *   the probe fails with words that name the server's start, never a seat or a CLI (crew B6).
 * - Hardened env for stdio: the SDK's safe inherited set (HOME, LOGNAME, PATH, SHELL, TERM, USER on
 *   POSIX) plus, when the server has auth, the ONE variable the secret is injected into. Nothing
 *   else of the daemon's env (tokens, `WICKED_*`) reaches the upstream.
 * - Scrubbed: the resolved secret is removed from everything the probe returns — tool
 *   descriptions and schemas, server info, and an error's message and stderr tail — so an
 *   upstream that echoes its credential cannot carry it into a response (D-2).
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

import type { AddressConfirmationDetail, McpAuthConfig, McpRestMapping, McpToolAnnotations, McpUpstreamKind } from '../core/types.js';
import type { PmMarker, ToolboxSourceEntry } from '../knowledge/registry/entry.js';
import { addressPolicyOf, type AddressPolicy, boundFetch, type DialOptions, DialRedirectRefusedError, DialRefusedError, type DialRefusalCode } from '../sources/dialer.js';
import { SourceQueryError } from '../sources/drivers/types.js';
import { gitlabGlabTransport } from '../knowledge/trackers/gitlab-glab.js';
import { GITLAB_GLAB_COMMAND, gitlabGlabEntry } from '../knowledge/trackers/profiles/gitlab.js';
import { describeSource, type SourceDescription, type SqlSourceConfig } from '../sources/kinds.js';
import { probeRestServer, type RestEgress } from './rest.js';
import { scrubSecrets } from './secrets.js';
import { UpstreamCallError } from './upstream-error.js';

export const MCP_RESPONSE_MAX_BYTES = 10 * 1024 * 1024;

// crew#1297: one trip per connection, before an SDK close or parser error can hide the cause.
class ResponseBound {
  tripped = false;
  readonly error = new UpstreamCallError('too_large', false, "the server's answer passed crew's 10 MiB read bound; crew stopped reading it");
  private reject!: (err: UpstreamCallError) => void;
  readonly promise = new Promise<never>((_, reject) => { this.reject = reject; });

  constructor() {
    // A transport can trip between racers; keep the original promise rejecting for its consumers.
    void this.promise.catch(() => undefined);
  }

  trip(): void {
    if (this.tripped) return;
    this.tripped = true;
    this.reject(this.error);
  }
}

export const MCP_PROBE_TIMEOUT_MS = 45_000;
/** The waits between http connection attempts while the server is not listening yet. */
export const MCP_PROBE_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000, 8_000, 8_000];
const STDERR_TAIL_BYTES = 2048;
const MAX_TOOLS = 512;
const MAX_PAGES = 32;

/** What crew needs to reach an upstream. Secret values are passed separately, never stored here. */
export interface McpUpstreamConfig {
  name: string;
  kind: McpUpstreamKind;
  command: string | null;
  args: string[];
  url: string | null;
  auth: McpAuthConfig | null;
  /** (chat-extend CX1) `mcp-stdio` only: non-secret env, validated by `validateServerEnv`; injected after the SDK safe env, before the secret. */
  env?: Record<string, string>;
  /** `rest` only (slice S5a): where the OpenAPI document is fetched from. */
  openapiUrl?: string | null;
  /** `rest` only: the OpenAPI document as pasted (instead of `openapiUrl`). */
  openapi?: Record<string, unknown> | null;
  /** `rest` only: the operations to wrap; `null`/absent = all. */
  operations?: string[] | null;
  /**
   * (DES-APPS-001 §5.2) The loopback/private ranges the person confirmed for this server, and
   * whether plaintext is accepted on them. Every connection to an `mcp-http` or `rest` server goes
   * through the dialer under it; absent = global unicast over TLS only. Not for `mcp-stdio`.
   */
  address?: AddressPolicy | null;
  /** (DES-APPS-001 §5.1) `sql` only: driver and connection settings (no secret; the password is `auth.ref`). */
  sql?: SqlSourceConfig | null;
  /** (DES-APPS-001 §5.3) `sql` only: views (and materialized views) a read may name, `schema.view`. */
  viewsAllowed?: string[] | null;
  /** (DES-KNOWLEDGE-DATA-001 §5.1) The registry entry's immutable id; absent for a config not yet saved. */
  id?: string;
  /**
   * (DES-KNOWLEDGE-DATA-001 §5.1, §5.4) A database source's stored form: Toolbox's source document, its runtime,
   * TLS choice and descriptor version. A native-runtime entry ALSO carries the K1 projection (`kind: 'sql'`,
   * `sql`), which is what every existing consumer reads.
   */
  entry?: ToolboxSourceEntry | null;
  /** (DES-PM-001 §3) `mcp-http` / `mcp-stdio` only: a project-management system's own MCP server. */
  pm?: PmMarker | null;
}

export interface ProbedTool {
  name: string;
  description: string | null;
  inputSchema: Record<string, unknown> | null;
  outputSchema: Record<string, unknown> | null;
  annotations: McpToolAnnotations | null;
  /** A `rest` tool's request mapping; absent/`null` for an MCP server's tool. */
  rest?: McpRestMapping | null;
}

export type ProbeResult =
  | {
      ok: true;
      serverInfo: { name: string; version: string } | null;
      tools: ProbedTool[];
      skipped?: string[];
      egress?: RestEgress;
      /** (crew#2238) Said when the host answered but not well (a `rest` base URL that returned HTTP 4xx/5xx). */
      note?: string;
      /** (DES-APPS-001 §5.1) A `sql` or `graphql` source's describe: its catalog, structure only. */
      source?: SourceDescription;
    }
  | {
      ok: false;
      error: string;
      /** (DES-APPS-001 §5.2) The dialer refused the connection: why, so the route can say so as a 409, not a 502. */
      refusal?: DialRefusalCode;
      detail?: AddressConfirmationDetail;
      /**
       * (DES-APPS-001 §5.2) A source's own words (`sql`/`graphql`), scrubbed, for a HUMAN only; `error`
       * then holds only the error class and SQLSTATE, which is what health and every agent see.
       */
      sourceDetail?: string;
    };

export type Prober = (config: McpUpstreamConfig, secret: string | null) => Promise<ProbeResult>;

const ANNOTATION_BOOLEANS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

/** Keep only the annotation fields the spec defines, with the types it defines. */
export function normalizeAnnotations(raw: unknown): McpToolAnnotations | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const out: McpToolAnnotations = {};
  for (const key of ANNOTATION_BOOLEANS) {
    if (typeof src[key] === 'boolean') out[key] = src[key] as boolean;
  }
  if (typeof src['title'] === 'string') out.title = src['title'];
  return Object.keys(out).length === 0 ? null : out;
}

function objectOrNull(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

/**
 * The transport to one upstream, with the hardened env (stdio) or the auth header (http). Shared by
 * the probe and the broker's call path (`invoke.ts`), so both reach an upstream the same way.
 */
export function transportFor(config: McpUpstreamConfig, secret: string | null, dial: DialOptions = {}): { transport: Transport; stderrTail: () => string; bound: ResponseBound } {
  if (config.kind === 'rest') throw new Error('a rest upstream is not an MCP server; it has no MCP transport');
  if (config.kind === 'sql' || config.kind === 'graphql') throw new Error(`a ${config.kind} source is not an MCP server; it has no MCP transport`);
  const bound = new ResponseBound();
  if (config.kind === 'mcp-stdio' && config.command === GITLAB_GLAB_COMMAND) {
    // (operator order 2026-12-05) A GitLab tracker source: crew's own server over glab's sign-in, in this process. The
    // reserved command never starts a program, and no secret or env is handed to it.
    const entry = gitlabGlabEntry(config);
    if (entry === null) throw new Error(`${GITLAB_GLAB_COMMAND} takes --hostname <host>, then optionally --token-prefix <prefix>`);
    return { transport: gitlabGlabTransport(entry.host, undefined, entry.tokenPrefix), stderrTail: () => '', bound };
  }
  if (config.kind === 'mcp-stdio') {
    const env: Record<string, string> = { ...getDefaultEnvironment() };
    Object.assign(env, config.env);
    if (config.auth?.env !== undefined && secret !== null) env[config.auth.env] = secret;
    const transport = new StdioClientTransport({ command: config.command ?? '', args: config.args, env, stderr: 'pipe', maxBufferSize: MCP_RESPONSE_MAX_BYTES });
    transport.onerror = (err) => {
      if (err.message.includes('ReadBuffer exceeded maximum size')) bound.trip();
    };
    let tail = '';
    transport.stderr?.on('data', (chunk: Buffer) => {
      tail = (tail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
    });
    return { transport, stderrTail: () => tail, bound };
  }
  const headers: Record<string, string> = {};
  if (config.auth?.header !== undefined && secret !== null) headers[config.auth.header] = `${config.auth.prefix ?? ''}${secret}`;
  // (DES-APPS-001 §5.2) Every request the SDK makes goes through the ONE dialer under this server's
  // address policy: resolved once, every address checked, pinned, no redirect followed, TLS unless
  // the policy allows plaintext there.
  const upstreamFetch = boundFetch(addressPolicyOf(config), dial);
  const cappedFetch: typeof upstreamFetch = async (input, init) => {
    const response = await upstreamFetch(input, init);
    if (response.body === null) return response;
    let bytes = 0;
    // crew#1297: count the stream before the SDK buffers JSON or SSE, including HTTP error bodies.
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > MCP_RESPONSE_MAX_BYTES) {
          bound.trip();
          controller.error(bound.error);
          return;
        }
        controller.enqueue(chunk);
      },
    }));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  const http = new StreamableHTTPClientTransport(new URL(config.url ?? ''), { requestInit: { headers }, fetch: cappedFetch as typeof fetch });
  // The SDK's own class declares `sessionId?: string` against its `Transport` interface, which
  // `exactOptionalPropertyTypes` refuses; the runtime shapes are the same.
  return { transport: http as unknown as Transport, stderrTail: () => '', bound };
}

/**
 * (DES-APPS-001 §5.1) A `sql` or `graphql` source's probe is a DESCRIBE: its structural catalog (and a
 * Postgres login's privilege report). It has no tools. Every string is scrubbed of the secret.
 */
async function probeSourceKind(config: McpUpstreamConfig, secret: string | null, dial: DialOptions): Promise<ProbeResult> {
  // The value as sent and JSON-escaped: a server can echo either in its errors, its stderr or its tool metadata.
  const secrets = secret === null ? [] : [...new Set([secret, JSON.stringify(secret).slice(1, -1)])];
  try {
    const source = await describeSource(config, secret, dial);
    const name = config.kind === 'graphql' ? 'graphql' : (config.sql?.driver ?? 'sql');
    return scrubSecrets({ ok: true as const, serverInfo: { name, version: '' }, tools: [], source }, secrets);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A dialer refusal keeps its code whether it arrives as itself or wrapped by a driver.
    const refusal = err instanceof DialRefusedError ? err.code : ((err as { refusal?: unknown })?.refusal as DialRefusalCode | null | undefined) ?? undefined;
    const coded = refusal !== undefined && refusal !== null ? { refusal, ...((err instanceof DialRefusedError || err instanceof SourceQueryError) ? { detail: err.detail } : {}) } : {};
    // The dialer's own words can carry upstream text (a redirect's Location): the code only, words for a human.
    if (err instanceof DialRefusedError) {
      const where = err instanceof DialRedirectRefusedError && err.location !== null ? ` (to ${err.location})` : '';
      return scrubSecrets({ ok: false as const, error: `the connection was refused (${err.code})`, sourceDetail: `${message}${where}`, ...coded }, secrets);
    }
    // A source's own words (a server error, a GraphQL error) are for a human; everyone else gets the class.
    if (err instanceof SourceQueryError) {
      return scrubSecrets({ ok: false as const, error: `the source answered ${err.errorClass}${err.sqlstate !== null ? ` (SQLSTATE ${err.sqlstate})` : ''}`, sourceDetail: message, ...coded }, secrets);
    }
    // Anything else is crew's own failure while describing; its words may still quote what the source
    // sent, so they too are a human's, and everyone else gets a fixed sentence.
    return scrubSecrets({ ok: false as const, error: 'the source could not be described', sourceDetail: message, ...coded }, secrets);
  }
}

/** The time kept back for a final http attempt when the next backoff step would overrun the budget. */
const PROBE_LAST_ATTEMPT_MS = 250;

/** Knobs of {@link probeMcpServerWithin}; tests shorten them. */
export interface ProbeBudget {
  budgetMs: number;
  retryDelaysMs: readonly number[];
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const DEFAULT_BUDGET: ProbeBudget = {
  budgetMs: MCP_PROBE_TIMEOUT_MS,
  retryDelaysMs: MCP_PROBE_RETRY_DELAYS_MS,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: Date.now,
};

/** A probe attempt that ran out of time, or found nothing listening: the server may still be starting. */
class StillStarting extends Error {}

/** An http connection the server refused or never accepted (not listening yet). */
function notListening(message: string): boolean {
  return /ECONNREFUSED|ECONNRESET|fetch failed|socket hang up|other side closed/i.test(message);
}

/** The probe's words when the budget ran out: the server's start, not a seat or a CLI. */
export function stillStartingMessage(budgetMs: number, kind: McpUpstreamKind): string {
  const s = Math.round(budgetMs / 1000);
  return kind === 'mcp-http'
    ? `the server is still starting: nothing answered MCP initialize at its URL within ${s} s. This is the server's start, not a seat or a CLI: start the server (or wait for it) and probe again`
    : `the server is still starting: no answer to MCP initialize within ${s} s (a first start right after npm ci can be slow). This is the server's start, not a seat or a CLI: probe again, or run its command by hand to see its output`;
}

/** The real prober. Every string it returns has `secret` scrubbed out. */
export const probeMcpServer: Prober = async (config, secret) => probeMcpServerWithin(config, secret, DEFAULT_BUDGET);

export async function probeMcpServerWithin(config: McpUpstreamConfig, secret: string | null, budget: ProbeBudget, dial: DialOptions = {}): Promise<ProbeResult> {
  if (config.kind === 'rest') return probeRestServer(config, secret);
  if (config.kind === 'sql' || config.kind === 'graphql') return probeSourceKind(config, secret, dial);
  // The value as sent and JSON-escaped: a server can echo either in its errors, its stderr or its tool metadata.
  const secrets = secret === null ? [] : [...new Set([secret, JSON.stringify(secret).slice(1, -1)])];
  const end = budget.now() + budget.budgetMs;
  let lastTail = '';
  for (let attempt = 0; ; attempt++) {
    const remaining = end - budget.now();
    const outcome = await probeOnce(config, secret, Math.max(remaining, 1), dial);
    if (outcome.ok) return scrubSecrets(outcome.result, secrets);
    lastTail = outcome.tail;
    const retryable = outcome.stillStarting || (config.kind === 'mcp-http' && notListening(outcome.message));
    const delay = budget.retryDelaysMs[Math.min(attempt, budget.retryDelaysMs.length - 1)] ?? 0;
    // A stdio attempt that timed out has used the whole budget; an http one that found nothing
    // listening waits and tries again until the budget ends — the last wait is cut short so one
    // more attempt still fits (codex/agy review on #1156: a full 8 s step gave up at 39.5 s of 45).
    // Any other failure is the server's own.
    const left = end - budget.now();
    if (retryable && config.kind === 'mcp-http' && left > PROBE_LAST_ATTEMPT_MS) {
      await budget.sleep(Math.min(delay, left - PROBE_LAST_ATTEMPT_MS));
      continue;
    }
    const message = retryable ? stillStartingMessage(budget.budgetMs, config.kind) : outcome.message;
    return scrubSecrets({ ok: false, error: lastTail === '' ? message : `${message}; stderr: ${lastTail}`, ...(outcome.refusal !== undefined ? { refusal: outcome.refusal, ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}) } : {}) }, secrets);
  }
}

type Attempt =
  | { ok: true; result: ProbeResult }
  | { ok: false; message: string; tail: string; stillStarting: boolean; refusal?: DialRefusalCode; detail?: AddressConfirmationDetail };

/** One connect + `tools/list`, within `deadlineMs`. Secrets are scrubbed by the caller. */
async function probeOnce(config: McpUpstreamConfig, secret: string | null, deadlineMs: number, dial: DialOptions): Promise<Attempt> {
  const { transport, stderrTail, bound } = transportFor(config, secret, dial);
  const client = new Client({ name: 'wicked-crew-mcp-probe', version: '1' }, { capabilities: {} });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StillStarting('timed out')), deadlineMs);
  });
  const work = (async (): Promise<ProbeResult> => {
    await client.connect(transport);
    const tools: ProbedTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await client.listTools(cursor === undefined ? {} : { cursor });
      for (const t of res.tools) {
        if (tools.length >= MAX_TOOLS) break;
        tools.push({
          name: t.name,
          description: typeof t.description === 'string' ? t.description : null,
          inputSchema: objectOrNull(t.inputSchema),
          outputSchema: objectOrNull((t as { outputSchema?: unknown }).outputSchema),
          annotations: normalizeAnnotations(t.annotations),
        });
      }
      cursor = res.nextCursor;
      if (cursor === undefined || tools.length >= MAX_TOOLS) break;
    }
    const info = client.getServerVersion();
    return { ok: true, serverInfo: info === undefined ? null : { name: info.name, version: info.version }, tools };
  })();
  try {
    return { ok: true, result: await Promise.race([work, deadline, bound.promise]) };
  } catch (err) {
    work.catch(() => undefined);
    const failure = bound.tripped ? bound.error : err;
    const message = failure instanceof Error ? failure.message : String(failure);
    return { ok: false, message, tail: stderrTail().trim(), stillStarting: failure instanceof StillStarting, ...(err instanceof DialRefusedError ? { refusal: err.code, detail: err.detail } : {}) };
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => undefined);
  }
}
