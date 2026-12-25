/**
 * The estate-MCP proposal-queue client (DES-MEM-FACETED-001 §5.0).
 *
 * # Why this exists
 *
 * The proposal queue (`proposal.list` / `proposal.approve` / `proposal.reject`, estate #162) lives
 * ONLY on the estate MCP server — a JSON-RPC 2.0 process that speaks newline-delimited frames over
 * stdio. Crew already reaches estate two other ways, and NEITHER carries these tools: the
 * `wicked-estate` CLI (`projects/graph.ts` — indexing/query subcommands) and the wicked-core napi
 * addon (the run engine). So the queue needs its own small client, and this is it.
 *
 * # The operator posture — NON-`--readonly`
 *
 * This is the OPERATOR surface: it must list, approve, AND reject. `proposal.approve` /
 * `proposal.reject` mutate the active store / decide the queue, which the estate server REFUSES
 * under `--readonly` (a -32601 backstop — see `wicked-estate-mcp/tests/proposals.rs`). So the
 * server is spawned with NO `--readonly` flag. This is the deliberate inverse of the governed
 * WORKER grounding client (DES-GROUNDING-001), which allow-lists the estate MCP `--readonly`
 * precisely so a worker can never mutate the operator's stores.
 *
 * `WICKED_MEMORY_DB` is pinned to the store THIS DAEMON owns — `<state home>/mcp/memory.db` for an
 * isolated state home, and the operator global store (`${WICKED_HOME:-~/.wicked}/memory.db`,
 * matching the server's own default in `wicked-estate-mcp/src/main.rs`) for the default one. See
 * {@link resolveMemoryDbPath}: before F5 it was always the global store, so a throwaway daemon on
 * a free port listed — and could retire — the operator's real memories.
 *
 * # Framing (mirrors `wicked-estate-mcp/src/main.rs`)
 *
 * The server reads one JSON object per line on stdin and writes one response object per line on
 * stdout. A NOTIFICATION (no `id`) produces no output. The handshake is
 * `initialize` (id 1) → `notifications/initialized` → `tools/call` (id 2); the tool result is
 * wrapped in the MCP envelope `{ content: [{ type:'text', text: '<json>' }], isError }`, and a
 * failure is a JSON-RPC `error` object. Spawn-per-call is fine for v1: the queue is an operator
 * action, not a hot path.
 */

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mcpStateDir } from '../mcp/registry-store.js';
import { isDefaultStateHome } from '../projects/state-home.js';
import { childEnvWithBootEstateDb, classifyEstateStore, estateChildEnv, estateRepoKey } from './governance-store.js';
import type { RepoEntry } from './types.js';
import { wickedHome } from './wicked-home.js';

/** The MCP protocol version crew declares in the handshake (the version the estate server speaks). */
export const ESTATE_MCP_PROTOCOL_VERSION = '2024-11-05';

/** JSON-RPC ids for the two request frames (the notification carries none). */
const INITIALIZE_ID = 1;
const TOOLS_CALL_ID = 2;

/** The handshake + call must complete inside this budget or the child is killed and the call fails.
 *  Generous because a cold `wicked-estate-mcp` may open a SQLite store on first use, but finite so
 *  a wedged/absent binary fails loudly instead of hanging the request. */
export const DEFAULT_ESTATE_MCP_TIMEOUT_MS = 30_000;

const CLIENT_NAME = 'wicked-crew';

/** Crew's own version for the handshake `clientInfo`. Read from package.json the same way
 *  `api/routes.ts` reads it (works under both the `src` and compiled `dist` layouts); a read
 *  failure is non-fatal — the server ignores `clientInfo` — so it degrades to a placeholder. */
const CLIENT_VERSION: string = ((): string => {
  try {
    const raw = readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8');
    return (JSON.parse(raw) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/** A JSON-RPC error surfaced by the estate MCP (or a transport failure reaching it). `code` is the
 *  JSON-RPC error code when the failure came back as a JSON-RPC `error` (e.g. -32602 invalid
 *  params, -32601 method refused under --readonly, -32603 internal), absent for a transport fault. */
export class EstateMcpError extends Error {
  readonly code?: number;
  /** The OS error code (`ENOENT`, `EACCES`, ...) when the server process could not be spawned at all. */
  readonly spawnCode?: string;
  /** The uncapped first line of an isError tool refusal, for internal classification only; display `message`. */
  readonly refusal?: string;
  constructor(message: string, code?: number, spawnCode?: string, refusal?: string) {
    super(message);
    this.name = 'EstateMcpError';
    if (code !== undefined) this.code = code;
    if (spawnCode !== undefined) this.spawnCode = spawnCode;
    if (refusal !== undefined) this.refusal = refusal;
  }
}

/** The server failed to become ready. No store details or stderr are suitable here. */
export class EstateStartupTimeout extends EstateMcpError {}

/** Injectable IO — tests substitute a fake MCP (a spawned node script) for the real `wicked-estate-mcp`. */
export interface EstateMcpIo {
  /** Trusted registry entry for the default spawn only; a custom spawn owns its context.
   * Never tool arguments. Omitted calls use an empty graph. */
  repo?: Pick<RepoEntry, 'id' | 'git_url' | 'code_graph_db'>;
  /** Default spawn only: read existing graph/store files without creating or migrating them. */
  readonly?: boolean;
  /** Spawn the server process (stdio piped). Defaults to `wicked-estate-mcp`, NON-`--readonly`,
   *  with `WICKED_MEMORY_DB` pinned to this daemon's store ({@link resolveMemoryDbPath}). */
  spawn?: () => ChildProcess;
  /** Overall deadline for the handshake + call round-trip. Defaults to {@link DEFAULT_ESTATE_MCP_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Optional cap on waiting for initialize. Never shortens a running tool call. */
  startupTimeoutMs?: number;
}

/** `wicked-estate-mcp`, overridable via `WICKED_ESTATE_MCP_EXE` (mirrors `WICKED_ESTATE_BIN` in
 *  `projects/graph.ts` and `WICKED_CORE_EXE` in the adapter). */
export function estateMcpExe(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['WICKED_ESTATE_MCP_EXE'];
  return override !== undefined && override !== '' ? override : 'wicked-estate-mcp';
}

/** The install pointer shown wherever a missing `wicked-estate-mcp` is reported. Estate is needed to
 *  add a repository (it builds the code map), so the pointer names the one command that installs it. */
export const ESTATE_INSTALL_HINT = 'Install it: npx wicked-installer install wicked-estate (or set WICKED_ESTATE_MCP_EXE).';

/** The prefix of the error a failed `spawn` of the estate MCP carries (see the `error` handler below). */
export const ESTATE_SPAWN_FAILED_PREFIX = 'failed to spawn wicked-estate-mcp:';

/**
 * The memory store this daemon reads and writes.
 *
 * ## F5 (ship-proof C7) — it FOLLOWS `--db`, like every other durable store
 *
 * This resolved from `homedir()` unconditionally, so a brand-new state home on a free port
 * (`--db <scratch>/core.db`) showed **596 of the operator's real memories** on Steering →
 * Memories, and a Retire click there would have erased a row from their store. Every other
 * crew-side durable store resolves through `crewStateHome()` — the crew#330 / #351 / #353 escape,
 * a fourth time, and this one is a DATA-ISOLATION defect rather than stray disk use.
 *
 * The ladder, most specific first:
 *
 *  1. `WICKED_MEMORY_DB` — the explicit instruction wins, as it does at every other store's own
 *     resolution site.
 *  2. An **isolated** state home (anything but the default) gets its OWN store, under the state
 *     home: `<state home>/mcp/memory.db`. This is the fix — a test daemon, a rig, a second port
 *     can no longer see, or retire, a row in the operator's store. `WICKED_HOME` does NOT outrank
 *     it: that variable names the operator's GLOBAL store, not this daemon's.
 *
 *     WHY UNDER `mcp/` AND NOT `<state home>/memory.db`. The top level of the state home is an
 *     EXPLICIT registry (`tests/fixtures/state-home-subtrees.json`, mirrored in
 *     `projects/state-home-registry.ts`) that **wicked-core embeds** to build the worker Read
 *     fence, and `Core::launch_run` REFUSES at intake, naming the entry, when it finds a top-level
 *     entry the registry does not classify. A new top-level `memory.db` would therefore refuse
 *     EVERY governed run on the installed engine until the same entry shipped in a wicked-core
 *     release — strictly worse than the defect, and precisely on the isolated state homes this
 *     fixes. `mcp/` is already a registered, worker-denied subtree owned by crew and is where the
 *     estate MCP's own daemon-side state belongs, so this needs no fence change and is safe on the
 *     engine that is already released. Promoting it to `<state home>/memory.db` is a two-repo
 *     change (one fence change per RC) and deliberately not smuggled in here.
 *  3. The **default** state home (`~/.wicked-crew`) keeps `${WICKED_HOME:-~/.wicked}/memory.db`.
 *     Deliberate: that file is not crew's private store, it is the operator's global one — the
 *     estate MCP's own default (`wicked-estate-mcp/src/main.rs`) and the path garden's `mem`
 *     skills read. Moving the default daemon off it would SPLIT that user's memories from their
 *     own CLI, which is the "must not lose sight of their memories" case. So isolation is keyed on
 *     "is this the default daemon", and the default daemon's store neither moves nor needs copying.
 *
 * ## The migration case, and what was chosen (codex review of this PR, MEDIUM)
 *
 * Arm 3 covers the DEFAULT state home only. An operator who has always run one daemon on a CUSTOM
 * `--db` now lands on arm 2 and sees an empty store where 596 memories used to be. Nothing
 * distinguishes that operator from a throwaway test daemon on a free port — both are `--db
 * <somewhere>` — so there is no signal to adopt the global store on, and adopting it is the defect.
 *
 * The choice: **isolate, and SAY SO.** {@link memoryStoreIsolationNotice} prints one line, once,
 * when this daemon's own store does not exist yet while the operator's global store does — naming
 * both paths and the one-line remedy (`WICKED_MEMORY_DB=<global>`) for an operator who wants the
 * old behaviour. NOT a silent adoption, and not a read-only fallback either: this client is
 * deliberately non-`--readonly` because it must approve and reject proposals, so a read-only
 * degrade would break the queue it exists for.
 *
 * ## Recognising the default home
 *
 * Both sides are compared by REALPATH where the directory exists, falling back to `resolve`:
 * `--db ./.wicked-crew/core.db`, a symlinked home, a differently-cased spelling on a
 * case-insensitive filesystem and a Windows junction all name the default daemon, and a lexical
 * compare would have called them isolated (codex review, MEDIUM).
 */

/** Where {@link resolveMemoryDb} got its answer — `explicit` is the operator's own instruction. */
export type MemoryDbSource = 'explicit' | 'state-home' | 'global';

/** {@link resolveMemoryDbPath} with the reason, for the callers that need to know which arm won. */
export function resolveMemoryDb(env: NodeJS.ProcessEnv = process.env): { path: string; source: MemoryDbSource } {
  const explicit = env['WICKED_MEMORY_DB'];
  if (explicit !== undefined && explicit !== '') return { path: classifyEstateStore(explicit).spec, source: 'explicit' };
  if (!isDefaultStateHome()) return { path: join(mcpStateDir(), 'memory.db'), source: 'state-home' };
  return { path: join(wickedHome(env), 'memory.db'), source: 'global' };
}

/**
 * Always pins WICKED_MEMORY_DB through resolveMemoryDb. Knowledge and xedge inherit explicit
 * non-empty values (normalized for Postgres); otherwise isolated homes use <state home>/mcp/<file>, and the default home
 * keeps estate's default. Empty values on the default home are pinned to ${WICKED_HOME:-~/.wicked}/<file>
 * because estate reads empty as a temporary db. Every crew estate spawn uses this ladder:
 * client, relay, learnings submit and learn scheduler index.
 */
export function estateStoresEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const stores: Record<string, string> = { WICKED_MEMORY_DB: resolveMemoryDbPath(env) };
  for (const [key, file] of [['WICKED_KNOWLEDGE_DB', 'knowledge.db'], ['WICKED_XEDGE_DB', 'xedge.db']] as const) {
    const explicit = env[key];
    if (explicit !== undefined && explicit !== '') {
      const selected = classifyEstateStore(explicit);
      if (selected.postgres) stores[key] = selected.spec;
      continue;
    }
    if (!isDefaultStateHome()) {
      stores[key] = join(mcpStateDir(), file);
    } else if (explicit === '') {
      // Empty values name temporary databases in estate; pin its historical default instead.
      stores[key] = join(wickedHome(env), file);
    }
  }
  return stores;
}

/**
 * {@link estateStoresEnv}, with the parent directory of every path crew DERIVED created first: the server opens the
 * file, and nothing guarantees `<state home>/mcp` exists on a state home that has never held one. An operator-named
 * `WICKED_MEMORY_DB` is not created here (codex review, LOW). A parent that cannot be created is the server's error
 * to report. Every crew estate spawn calls this right before it spawns.
 */
export function ensureEstateStoreDirs(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const stores = estateStoresEnv(env);
  const memoryExplicit = resolveMemoryDb(env).source === 'explicit';
  for (const [key, path] of Object.entries(stores)) {
    if ((key === 'WICKED_MEMORY_DB' && memoryExplicit) || classifyEstateStore(path).postgres) continue;
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch {
      // Left to the server to report with its own message.
    }
  }
  return stores;
}

/**
 * The one line an isolated daemon prints when its OWN memory store does not exist yet while the
 * operator's global store does: the migration case said out loud instead of silently showing an
 * empty Memories page (codex review of this PR, MEDIUM). `null` whenever there is nothing to say —
 * the explicit variable was set, this is the default daemon, this daemon's store already exists,
 * or there is no global store to have been using.
 */
export function memoryStoreIsolationNotice(env: NodeJS.ProcessEnv = process.env): string | null {
  const { path, source } = resolveMemoryDb(env);
  if (source !== 'state-home') return null;
  if (existsSync(path)) return null;
  const global = join(wickedHome(env), 'memory.db');
  if (!existsSync(global)) return null;
  return (
    `wicked-crew: this daemon's memory store is ${path} (its own, derived from --db) and it is empty. ` +
    `A store exists at ${global} — the operator-global one every default daemon and the wicked-garden ` +
    'mem skills use. It is NOT read from here, so no run of this daemon can see or retire those ' +
    `memories. To use it anyway, start the daemon with WICKED_MEMORY_DB=${global}.`
  );
}
/** crew#740: the store this daemon's memory surface reads and writes, on the wire
 *  (`/diagnostics.memoryStore`, `GET /memory`'s `store`) — the isolation notice was stderr-only.
 *  Paths are for the local operator; nothing writes them to GitHub-visible text. */
export function memoryStoreInfo(env: NodeJS.ProcessEnv = process.env): { path: string; source: MemoryDbSource; notice: string | null } {
  const { path, source } = resolveMemoryDb(env);
  const notice = memoryStoreIsolationNotice(env);
  // crew#2153: a Postgres URL carries a password; the wire gets the label, never the URL. Callers that need the
  // real spec (spawning estate) use resolveMemoryDbPath / estateStoresEnv, not this display shape.
  return {
    path: classifyEstateStore(path).postgres ? MEMORY_STORE_POSTGRES_LABEL : path,
    source,
    notice: notice === null ? null : redactPostgresUrls(notice, env),
  };
}

/** What a Postgres memory store is called on the wire and in the UI (same text as the system snapshot). */
export const MEMORY_STORE_POSTGRES_LABEL = 'Postgres (WICKED_MEMORY_DB)';

export function resolveMemoryDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveMemoryDb(env).path;
}

/** The isolation notice is printed ONCE per process — a spawn-per-call client would otherwise
 *  repeat it on every operator click. */
let isolationNoticePrinted = false;

/** The default spawn: `wicked-estate-mcp` with no `--readonly` flag and WICKED_MEMORY_DB pinned
 *  to this daemon's own store (F5 — never the operator's global one from a throwaway state home).
 *  Calls without a registered repo use an empty graph. Neither Crew's auth runtime nor
 *  the daemon's governance store can select its graph. Domain store pins are independent. */
function defaultSpawn(env: NodeJS.ProcessEnv, io: EstateMcpIo): ChildProcess {
  const repo = io.repo;
  if (!isolationNoticePrinted) {
    const notice = memoryStoreIsolationNotice(env);
    if (notice !== null) process.stderr.write(`${notice}\n`);
    isolationNoticePrinted = true;
  }
  const stores = ensureEstateStoreDirs(env);
  const childEnv = { ...estateChildEnv(childEnvWithBootEstateDb(env), repo?.code_graph_db || ':memory:', estateRepoKey(repo?.git_url)), ...stores };
  return nodeSpawn(estateMcpExe(env), [...(io.readonly ? ['--readonly'] : []), ...(childEnv['WICKED_STORE_URL'] ? [] : ['--db', childEnv['WICKED_ESTATE_DB']!])], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
    windowsHide: true,
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Never return configured connection credentials in an Estate failure. Exact configured specs
 * are removed first, including unusual valid URI characters; the fallback also covers driver
 * reformattings and deliberately does not stop at a legal user-info apostrophe. */
export function redactPostgresUrls(s: string, env: NodeJS.ProcessEnv = process.env): string {
  for (const key of ['WICKED_STORE_URL', 'WICKED_ESTATE_DB', 'WICKED_MEMORY_DB', 'WICKED_KNOWLEDGE_DB', 'WICKED_XEDGE_DB']) {
    const spec = env[key];
    if (spec) {
      const selected = classifyEstateStore(spec);
      if (selected.postgres) s = s.split(spec).join('[configured Postgres store]').split(selected.spec).join('[configured Postgres store]');
    }
  }
  return s.replace(/\bpostgres(?:ql)?:\/\/[^\s"<>\\]+/gi, '[configured Postgres store]');
}

/** A single bounded display line that keeps opening context and the terminal store cause. */
export function estateErrorSummary(s: string): string {
  s = redactPostgresUrls(s).replace(/\s+/g, ' ').trim();
  return s.length > 200 ? `${s.slice(0, 80)} … ${s.slice(-117)}` : s;
}

/** Plain-text and structured MCP refusals share the same fallback and full multiline cause. */
export function estateRefusalDetail(text: unknown): string {
  if (typeof text !== 'string') return 'the memory store refused the read';
  let detail = text;
  try {
    const payload: unknown = JSON.parse(text);
    if (isRecord(payload) && typeof payload['message'] === 'string') detail = payload['message'];
  } catch { /* Estate also returns plain text. */ }
  return detail.trim() ? detail : 'the memory store refused the read';
}

/** Build an {@link EstateMcpError} from a JSON-RPC `error` object. */
function estateErrorFrom(err: Record<string, unknown>): EstateMcpError {
  const message =
    typeof err['message'] === 'string' ? estateErrorSummary(err['message']) : 'unknown estate-mcp error';
  return typeof err['code'] === 'number' ? new EstateMcpError(message, err['code']) : new EstateMcpError(message);
}

/** Unwrap the `id:2` response: a JSON-RPC `error` throws; otherwise parse the MCP tool-result
 *  envelope's inner JSON text (`result.content[0].text`) and return it. An `isError:true` envelope
 *  (the R1 convention) is a failure too. */
function unwrapToolResult(msg: Record<string, unknown>, tool: string): unknown {
  if (isRecord(msg['error'])) throw estateErrorFrom(msg['error']);
  const result = msg['result'];
  if (!isRecord(result)) {
    throw new EstateMcpError('estate-mcp returned a response with no result');
  }
  const content = result['content'];
  const first = Array.isArray(content) ? content[0] : undefined;
  if (!isRecord(first) || typeof first['text'] !== 'string') {
    throw new EstateMcpError('estate-mcp tool result had no text content');
  }
  const text = first['text'];
  const firstLine = text.split(/\r?\n/, 1)[0]!;
  // Estate 0.35.3 returns plain text for refusals, including SQLite writer contention (crew#1524).
  if (result['isError'] === true) {
    const detail = estateRefusalDetail(text);
    // Retry classification still reads only the first line; it must not retain credentials.
    throw new EstateMcpError(estateErrorSummary(detail), undefined, undefined, redactPostgresUrls(detail.split(/\r?\n/, 1)[0]!));
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new EstateMcpError(`estate-mcp ${tool} answered text, not JSON: ${estateErrorSummary(firstLine)}`);
  }
}

/**
 * Call one estate MCP tool by name and return its unwrapped result.
 *
 * Generic over the tool name — the proposal queue (`proposal.*`) and the memory-management surface
 * (`memory.recall` / `memory.coverage` / `memory.erase`) both go through here — so a single
 * spawn-per-call `wicked-estate-mcp` client (NON-`--readonly`, `WICKED_MEMORY_DB` pinned) serves
 * every operator-facing estate tool.
 *
 * Spawns the server, performs the handshake, issues the `tools/call`, reads the id-2 response
 * (line-buffered), unwraps the MCP envelope, then closes stdin and kills the child. Throws
 * {@link EstateMcpError} on a JSON-RPC error, a malformed response, an early process exit, a spawn
 * failure, or the timeout.
 */
export async function callEstateTool(
  tool: string,
  args: Record<string, unknown>,
  io: EstateMcpIo = {},
): Promise<unknown> {
  return unwrapToolResult(await callEstateToolRaw(tool, args, io), tool);
}

/**
 * {@link callEstateTool} without the unwrap: the server's whole `id:2` JSON-RPC response, a
 * `result` (the MCP envelope, every content block kept) or an `error`. The estate relay
 * (`mcp/estate-relay.ts`) hands a worker the envelope as the server wrote it, diagnostics block
 * included, the way garden's shim reads it from a local server. Throws {@link EstateMcpError} on a
 * transport fault, a failed handshake, an early exit or the timeout; a JSON-RPC `error` answer is
 * returned, not thrown.
 */
export async function callEstateToolRaw(
  tool: string,
  args: Record<string, unknown>,
  io: EstateMcpIo = {},
): Promise<Record<string, unknown>> {
  const child = (io.spawn ?? (() => defaultSpawn(process.env, io)))();
  const timeoutMs = io.timeoutMs ?? DEFAULT_ESTATE_MCP_TIMEOUT_MS;

  return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let inputError: string | undefined;
    let startup: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(startup);
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      fn();
    };

    const timer = setTimeout(() => {
      finish(() =>
        rejectPromise(new EstateMcpError(`wicked-estate-mcp did not answer ${tool} within ${timeoutMs}ms${stderrBuf.trim() || inputError ? `: ${estateErrorSummary(stderrBuf.trim() || inputError!)}` : ''}`)),
      );
    }, timeoutMs);

    if (io.startupTimeoutMs !== undefined && io.startupTimeoutMs < timeoutMs) {
      startup = setTimeout(() => {
        finish(() => rejectPromise(new EstateStartupTimeout('The Estate server did not finish starting.')));
      }, io.startupTimeoutMs);
    }

    if (child.stdout === null || child.stdin === null) {
      finish(() => rejectPromise(new EstateMcpError('wicked-estate-mcp spawned without stdio pipes')));
      return;
    }
    const stdin = child.stdin;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf('\n');
      while (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        nl = stdoutBuf.indexOf('\n');
        if (line === '') continue;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // non-JSON noise on stdout — ignore, keep scanning for our id
        }
        if (!isRecord(msg)) continue;
        const id = msg['id'];
        if (id === INITIALIZE_ID && isRecord(msg['result'])) clearTimeout(startup);
        if (id === TOOLS_CALL_ID) {
          finish(() => resolvePromise(msg));
          return;
        }
        // A failure of the handshake itself (initialize error, or a parse error with id:null)
        // arrives before the tool result and is fatal — surface it rather than time out.
        if ((id === INITIALIZE_ID || id === null) && isRecord(msg['error'])) {
          finish(() => rejectPromise(estateErrorFrom(msg['error'] as Record<string, unknown>)));
          return;
        }
      }
    });

    if (child.stderr !== null) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c: string) => {
        stderrBuf += c;
      });
    }

    child.on('error', (err) => {
      finish(() => rejectPromise(new EstateMcpError(`${ESTATE_SPAWN_FAILED_PREFIX} ${estateErrorSummary(err.message)}`, undefined, (err as NodeJS.ErrnoException).code)));
    });
    child.on('close', () => {
      finish(() =>
        rejectPromise(
          new EstateMcpError(
            // Keep a real store diagnosis at the start: wrapping an already capped cause
            // makes /system's own cap discard that cause on a second pass.
            stderrBuf.trim() ? estateErrorSummary(stderrBuf) :
              estateErrorSummary(`wicked-estate-mcp exited before answering ${tool}${inputError ? `: ${inputError}` : ''}`),
          ),
        ),
      );
    });

    // A server that exits while its input is still buffered (a large tools/call, a crashed start-up) makes stdin
    // emit EPIPE on its own: without a listener that error is unhandled and takes the daemon down with it.
    stdin.on('error', (err) => {
      // A startup refusal can close stdin before stderr is delivered. Drain until close (or
      // the existing deadline) so EPIPE cannot replace the actual store diagnosis.
      inputError = `stopped reading its input before ${tool} was sent: ${err.message}`;
    });

    // Handshake + call, then EOF so the server drains its buffered lines and exits cleanly.
    const write = (obj: unknown): void => {
      stdin.write(`${JSON.stringify(obj)}\n`);
    };
    write({
      jsonrpc: '2.0',
      id: INITIALIZE_ID,
      method: 'initialize',
      params: {
        protocolVersion: ESTATE_MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
      },
    });
    write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    write({ jsonrpc: '2.0', id: TOOLS_CALL_ID, method: 'tools/call', params: { name: tool, arguments: args } });
    stdin.end();
  });
}
