/**
 * GET /api/v1/diagnostics — the daemon's self-knowledge surface.
 *
 * The operator question this answers is "is ACP really working across the CLIs, and what is this
 * daemon actually running?" — an answer that previously lived only in raw NDJSON under
 * `<state-home>/core.db.events/` and in whatever `--version` the operator remembered to run.
 * Everything here is READ-ONLY and derived from records the daemon already owns:
 *
 *   - component versions (crew's package.json; the bundled studio's shipped manifest; the
 *     installed wicked-core-ts; engine binaries crew already knows how to invoke)
 *   - store files with sizes (core.db + its sidecars, the durable events dir as a total)
 *   - a bounded tail of the daemon's own error-level log lines (an in-process ring — see
 *     {@link ErrorRing}; empty on a daemon that has logged no errors, never invented)
 *   - the ACP fold: acpSessionStarted / acpFallback per cliKey from the durable run event logs
 *
 * The honesty rule is the wire contract's: a field the daemon cannot answer is `null` (or an
 * empty collection) — NEVER fabricated. A missing studio bundle is `null`, an unprobeable
 * binary is `null`, a machine with no event logs folds to `{}`.
 */

import { accessSync, constants as fsConstants, createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';

import { CoreAdapter } from '../core/adapter.js';
import { execCapped } from '../core/exec.js';
import { estateExe } from '../projects/graph.js';
import { stateHomeOfDb } from '../projects/state-home.js';
import { SEAT_VERSION_KEEP_MS, SEAT_VERSION_RETRY_MS } from './seat-version.js';

// ── ACP fold ─────────────────────────────────────────────────────────────────

/** Per-CLI ACP health, folded from the durable run event logs. Mirrors the wire contract's
 *  `AcpCliDiagnostics` (wicked-crew-api-types). */
export interface AcpCliFold {
  sessionsStarted: number;
  fallbacks: number;
  fallbackKinds: Record<string, number>;
  lastStartedTs: number | null;
  lastFallbackTs: number | null;
  /** The seat's ACP version pin, probed now (core#581) — present only for a pinned seat. */
  versionPin?: SeatVersionPin;
}

/** Bounds on the fold's work — the events dir grows one file per run forever, and this fold
 *  runs inside a request handler, so both dimensions are capped. At the caps this is still
 *  hundreds of runs' worth of history; past them the answer is the bounded subset (newest
 *  files first), which stays honest for "is ACP working" — the recent record is what matters. */
const ACP_FOLD_MAX_FILES = 512;
const ACP_FOLD_MAX_LINE_BYTES = 1024 * 1024;

/**
 * Fold `acpSessionStarted` / `acpFallback` events per cliKey from `<dir>/*.ndjson`.
 *
 * Stream-parsed (readline over a file stream — never a whole-file read into memory), with a
 * cheap substring pre-filter so the JSON parser only ever runs on candidate lines. A missing
 * dir, an unreadable file, or a malformed line each degrade to "contributes nothing" — the
 * fold is a diagnosis surface and must not itself become a failure mode.
 */
export async function foldAcpEvents(eventsDir: string): Promise<Record<string, AcpCliFold>> {
  const byCli: Record<string, AcpCliFold> = {};
  let names: string[];
  try {
    names = await fsp.readdir(eventsDir);
  } catch {
    return byCli; // no events dir yet — nothing recorded, honestly empty
  }
  let files = names.filter((n) => n.endsWith('.ndjson'));
  if (files.length > ACP_FOLD_MAX_FILES) {
    // Newest runs first when the cap bites: mtime is one stat per file, paid only past the cap.
    const stamped = await Promise.all(
      files.map(async (n) => {
        try {
          const st = await fsp.stat(join(eventsDir, n));
          return { n, mtime: st.mtimeMs };
        } catch {
          return { n, mtime: 0 };
        }
      }),
    );
    files = stamped
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, ACP_FOLD_MAX_FILES)
      .map((s) => s.n);
  }
  for (const name of files) {
    await foldOneFile(join(eventsDir, name), byCli);
  }
  return byCli;
}

function entryFor(byCli: Record<string, AcpCliFold>, cliKey: string): AcpCliFold {
  let e = byCli[cliKey];
  if (e === undefined) {
    e = {
      sessionsStarted: 0,
      fallbacks: 0,
      fallbackKinds: {},
      lastStartedTs: null,
      lastFallbackTs: null,
    };
    byCli[cliKey] = e;
  }
  return e;
}

async function foldOneFile(path: string, byCli: Record<string, AcpCliFold>): Promise<void> {
  let rl: ReturnType<typeof createInterface>;
  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream(path, { encoding: 'utf8' });
    rl = createInterface({ input: stream, crlfDelay: Infinity });
  } catch {
    return; // unreadable file contributes nothing
  }
  try {
    for await (const line of rl) {
      // Substring pre-filter: almost every line in a run log is NOT an ACP event, and
      // JSON.parse on megabytes of narration is exactly the stall this fold must not cause.
      const isStart = line.includes('"acpSessionStarted"');
      const isFallback = !isStart && line.includes('"acpFallback"');
      if (!isStart && !isFallback) continue;
      if (line.length > ACP_FOLD_MAX_LINE_BYTES) continue; // pathological line — skip, don't parse
      let event: { type?: unknown; cliKey?: unknown; ts?: unknown; fallbackKind?: unknown };
      try {
        event = JSON.parse(line) as typeof event;
      } catch {
        continue; // torn tail line of a crashed run — not this surface's problem
      }
      if (typeof event.cliKey !== 'string') continue;
      const ts = typeof event.ts === 'number' ? event.ts : null;
      if (event.type === 'acpSessionStarted') {
        const e = entryFor(byCli, event.cliKey);
        e.sessionsStarted += 1;
        if (ts !== null && (e.lastStartedTs === null || ts > e.lastStartedTs)) {
          e.lastStartedTs = ts;
        }
      } else if (event.type === 'acpFallback') {
        const e = entryFor(byCli, event.cliKey);
        e.fallbacks += 1;
        const kind = typeof event.fallbackKind === 'string' ? event.fallbackKind : 'unknown';
        e.fallbackKinds[kind] = (e.fallbackKinds[kind] ?? 0) + 1;
        if (ts !== null && (e.lastFallbackTs === null || ts > e.lastFallbackTs)) {
          e.lastFallbackTs = ts;
        }
      }
    }
  } catch {
    // A read error mid-stream (file rotated away, disk hiccup): keep what folded so far.
  } finally {
    rl.close();
    stream.destroy();
  }
}

// ── Seat version pins (core#581) ─────────────────────────────────────────────

/**
 * One pinned seat's reading: the build its ACP input-governance admission was proven against
 * (`pinned`, the registry's `acp.verified_version`), what the binary reports now (`observed`),
 * and whether the pin holds. `matched: false` on a seat with `governanceClaimed: true` means the
 * engine fails that seat's governance closed at every spawn. Before this surface it said so only
 * on a governed turn, so a drifted seat looked healthy everywhere an operator looks between runs.
 */
export interface SeatVersionPin {
  cli: string;
  binary: string;
  pinned: string;
  observed: string | null;
  matched: boolean;
  governanceClaimed: boolean;
  disclosure: string | null;
}

/** A probe's reading. `timedOut`: the daemon stopped `--version` at its bound (a slow start on a
 *  loaded host, crew#997). That is no answer at all, not "did not answer": the cache keeps the seat's
 *  last answered reading, or has none, and asks again soon. Never on the wire. */
export type SeatVersionPinProbe = SeatVersionPin & { timedOut?: true };

/** Where readings come from: the probe below, or a test's fixture. */
export type SeatVersionPinSource = () => Promise<SeatVersionPinProbe[]>;

/** The registry fields the probe reads. */
interface PinnedSeat {
  key?: unknown;
  acp?: { binary?: unknown; verified_version?: unknown; acp_input_governance?: unknown } | null;
}

/**
 * Read each pinned seat's `--version` the way the engine's spawn-time check does
 * (`probe_resolved_binary_version`, wicked-core `acp_runner.rs`): stdout then stderr, the pin
 * matches only the FIRST line trimmed, byte for byte; `observed` is the first non-empty line, for
 * a human. A probe that cannot run reads `observed: null`, `matched: false`, as in the engine.
 */
export async function probeSeatVersionPins(roster: unknown[], exec: ExecLike): Promise<SeatVersionPinProbe[]> {
  const pinned = (roster as PinnedSeat[]).filter(
    (seat) => typeof seat.acp?.verified_version === 'string' && typeof seat.acp?.binary === 'string',
  );
  return Promise.all(
    pinned.map(async (seat) => {
      const cli = String(seat.key);
      const binary = String(seat.acp?.binary);
      const pin = String(seat.acp?.verified_version);
      const governanceClaimed = seat.acp?.acp_input_governance === true;
      let combined: string | null = null;
      let timedOut = false;
      try {
        const { stdout, stderr } = await exec(binary, ['--version'], { timeout: 10_000 });
        combined = stdout + stderr;
      } catch (err) {
        combined = null;
        // execFile's `timeout` fired and the daemon killed the child (crew#997).
        timedOut = (err as { killed?: unknown }).killed === true;
      }
      const lines = combined === null ? [] : combined.split('\n').map((l) => l.trim());
      const matched = combined !== null && (lines[0] ?? '') === pin;
      const observed = lines.find((l) => l !== '') ?? null;
      const disclosure =
        matched || !governanceClaimed
          ? null
          : `seat '${cli}' is admitted to ACP input governance against the exact build \`${pin}\`, but \`${binary}\` ` +
            (observed === null ? 'did not answer `--version`' : `reports \`${observed}\``) +
            ' — so its governance fails closed and every governed turn on it runs unchecked. Re-prove the ' +
            'installed build and move the pin, or pin the install so it cannot drift.';
      const reading: SeatVersionPinProbe = { cli, binary, pinned: pin, observed, matched, governanceClaimed, disclosure };
      if (timedOut) reading.timedOut = true;
      return reading;
    }),
  );
}

/**
 * The daemon's source: the engine's production roster, probed with {@link execCapped}. `null`
 * under a test runner — a test-built server never spawns CLI children by default (the
 * {@link engineBinaryVersions} rule).
 */
export function defaultSeatVersionPinSource(): SeatVersionPinSource | null {
  if (process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test') return null;
  return async () => {
    // A wrapped worker's login helper can have a different version. Do not
    // attach legacy host-pin warnings to worker diagnostics.
    if (process.env['WICKED_CORE_EXE'] && process.env['WICKED_SEAT_FLOOR']?.trim().toLowerCase() === 'container') return [];
    return probeSeatVersionPins(CoreAdapter.roster(), execCapped as ExecLike);
  };
}

/**
 * A TTL cache of the pin readings, shared by `/diagnostics` (which awaits a fresh-enough answer)
 * and the roster (which is synchronous: it reads the last answer and refreshes in the background).
 * Each refresh spawns one bounded `--version` per pinned seat, so it runs at most once per TTL. A
 * failed probe keeps the previous answer; with no source at all every read is `null`.
 *
 * crew#997: a seat whose probe timed out keeps its last answered reading (for at most
 * {@link SEAT_VERSION_KEEP_MS}), or has no reading; a timeout never reads as `matched: false`. A
 * refresh with a timed-out seat is retried after {@link SEAT_VERSION_RETRY_MS}, not a whole TTL.
 */
export class SeatVersionPinCache {
  /** `kept`: the seats whose reading was kept over a timed-out probe (crew#997). */
  private value: { at: number; pins: SeatVersionPin[]; timedOut: boolean; kept: Set<string> } | null = null;
  private inFlight: Promise<SeatVersionPin[] | null> | null = null;
  private failedAt: number | null = null;
  /** When each seat's kept reading was answered (crew#997). */
  private readonly answeredAt = new Map<string, number>();

  constructor(
    private readonly source: SeatVersionPinSource | null = defaultSeatVersionPinSource(),
    private readonly ttlMs: number = 5 * 60_000,
  ) {}

  /** Due a probe: no answer, or the last answer (or the last failed attempt) is a TTL old. */
  private stale(): boolean {
    const now = Date.now();
    if (this.failedAt !== null && now - this.failedAt < this.ttlMs) return false;
    if (this.value === null) return true;
    return now - this.value.at >= (this.value.timedOut ? Math.min(this.ttlMs, SEAT_VERSION_RETRY_MS) : this.ttlMs);
  }

  /** A fresh-enough answer, probing when stale; `null` when there is no source. */
  async get(): Promise<SeatVersionPin[] | null> {
    if (this.source === null) return null;
    if (!this.stale()) return this.served();
    if (this.inFlight !== null) return this.inFlight;
    const source = this.source;
    this.inFlight = source()
      .then((probed) => {
        const at = Date.now();
        const prev = this.value?.pins ?? [];
        const pins: SeatVersionPin[] = [];
        const keptCli = new Set<string>();
        for (const { timedOut, ...reading } of probed) {
          if (timedOut !== true) {
            this.answeredAt.set(reading.cli, at);
            pins.push(reading);
            continue;
          }
          // Only a reading of the same binary against the same pin is kept: a moved pin is news.
          const kept = prev.find((p) => p.cli === reading.cli && p.binary === reading.binary && p.pinned === reading.pinned);
          const answered = this.answeredAt.get(reading.cli);
          if (kept !== undefined && answered !== undefined && at - answered < SEAT_VERSION_KEEP_MS) {
            pins.push(kept);
            keptCli.add(kept.cli);
          }
        }
        this.value = { at, pins, timedOut: probed.some((p) => p.timedOut === true), kept: keptCli };
        this.failedAt = null;
        return this.served();
      })
      .catch(() => {
        // A failed refresh backs off for one TTL too: without this a persistent failure would
        // re-probe on every roster read once the last good answer aged out.
        this.failedAt = Date.now();
        return this.served();
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /** The last answer for `cli`, without waiting; a stale or empty cache starts a refresh. */
  read(cli: string): SeatVersionPin | undefined {
    if (this.source !== null && this.stale()) void this.get();
    return this.served()?.find((p) => p.cli === cli);
  }

  /** The cached readings, less a kept reading past {@link SEAT_VERSION_KEEP_MS} (codex r1 on #997):
   *  the window holds whether or not a probe has landed since. */
  private served(): SeatVersionPin[] | null {
    if (this.value === null) return null;
    const { pins, kept } = this.value;
    if (kept.size === 0) return pins;
    const now = Date.now();
    return pins.filter((p) => !kept.has(p.cli) || now - (this.answeredAt.get(p.cli) ?? 0) < SEAT_VERSION_KEEP_MS);
  }
}

/** The daemon's one pin cache: the roster and `/diagnostics` read the same answer. */
export const seatVersionPins = new SeatVersionPinCache();

/** `byCli` with each pinned seat's reading attached — a pinned seat with no ACP events yet still
 *  lists, with zero counts, so a drifted seat nobody has used is visible too. */
export function withVersionPins(
  byCli: Record<string, AcpCliFold>,
  pins: SeatVersionPin[] | null,
): Record<string, AcpCliFold> {
  if (pins === null || pins.length === 0) return byCli;
  const out: Record<string, AcpCliFold> = { ...byCli };
  for (const pin of pins) {
    const fold = out[pin.cli] ?? {
      sessionsStarted: 0,
      fallbacks: 0,
      fallbackKinds: {},
      lastStartedTs: null,
      lastFallbackTs: null,
    };
    out[pin.cli] = { ...fold, versionPin: pin };
  }
  return out;
}

/**
 * A short-TTL, in-flight-deduplicated cache around {@link foldAcpEvents}. The events dir holds
 * one file per run (139+ observed), so the fold is real IO — briefly caching keeps a dashboard
 * polling /diagnostics from turning the daemon into an NDJSON re-reader, while the TTL keeps
 * the answer honest to within seconds.
 */
export class AcpFoldCache {
  private value: { at: number; byCli: Record<string, AcpCliFold> } | null = null;
  private inFlight: Promise<Record<string, AcpCliFold>> | null = null;

  constructor(
    private readonly ttlMs: number = 15_000,
    /** core#581: each pinned seat's version reading rides its `byCli` entry. */
    private readonly pins: SeatVersionPinCache = seatVersionPins,
  ) {}

  async get(eventsDir: string): Promise<Record<string, AcpCliFold>> {
    const [byCli, pins] = await Promise.all([this.fold(eventsDir), this.pins.get()]);
    return withVersionPins(byCli, pins);
  }

  private async fold(eventsDir: string): Promise<Record<string, AcpCliFold>> {
    const now = Date.now();
    if (this.value !== null && now - this.value.at < this.ttlMs) return this.value.byCli;
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = foldAcpEvents(eventsDir)
      .then((byCli) => {
        this.value = { at: Date.now(), byCli };
        return byCli;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }
}

// ── Recent-error ring ────────────────────────────────────────────────────────

/** One captured error-level log line — the wire contract's `DiagnosticsRecentError`. */
export interface RecentError {
  ts: number;
  source: string;
  line: string;
}

/** Keep captured lines readable, not exhaustive: the tail is a diagnosis pointer, the full
 *  narrative stays wherever the operator ships the daemon's stdout. */
const RING_LINE_MAX_CHARS = 2000;

/**
 * A bounded ring of the daemon's own error-level log lines.
 *
 * Crew has no persistent log file of its own (pino writes to stdout; `daemon-stdout.log` under
 * the state home belongs to whatever launched the daemon) — so the "recent errors" record is
 * an IN-PROCESS ring fed by a tee on the pino stream ({@link teeStreamWithErrorRing}). Empty
 * on a fresh or healthy daemon; capped so it can never grow with uptime.
 */
export class ErrorRing {
  private readonly entries: RecentError[] = [];

  constructor(private readonly cap: number = 20) {}

  push(entry: RecentError): void {
    const line =
      entry.line.length > RING_LINE_MAX_CHARS
        ? `${entry.line.slice(0, RING_LINE_MAX_CHARS)}…`
        : entry.line;
    this.entries.push({ ...entry, line });
    if (this.entries.length > this.cap) this.entries.shift();
  }

  /** Newest first — the wire order. */
  list(): RecentError[] {
    return [...this.entries].reverse();
  }
}

/** Pino numeric levels: 50 = error, 60 = fatal. Anything below stays out of the ring. */
const PINO_ERROR_LEVEL = 50;

/**
 * A pino destination that forwards every line to `out` (stdout in the daemon) and folds
 * error-level lines into `ring`. Passed to Fastify as `logger.stream`, so the ring sees
 * exactly what the daemon logs — no second logging channel to keep in step.
 *
 * The parse is guarded end-to-end: a log line that fails to parse as pino JSON still ships to
 * `out` verbatim, and a throw in the ring can never break logging (which would turn the
 * diagnosis surface into an outage).
 */
export function teeStreamWithErrorRing(
  ring: ErrorRing,
  out: { write(chunk: string): unknown } = process.stdout,
): { write(chunk: string): void } {
  return {
    write(chunk: string): void {
      try {
        out.write(chunk);
      } catch {
        /* a broken stdout must not also kill the ring */
      }
      try {
        // Cheap pre-filter before JSON.parse — most lines are info/debug.
        if (!/"level":\s*(50|60)\b/.test(chunk)) return;
        for (const line of chunk.split('\n')) {
          if (line === '') continue;
          const parsed = JSON.parse(line) as { level?: unknown; time?: unknown; msg?: unknown };
          const level = typeof parsed.level === 'number' ? parsed.level : 0;
          if (level < PINO_ERROR_LEVEL) continue;
          ring.push({
            ts: typeof parsed.time === 'number' ? parsed.time : Date.now(),
            source: 'daemon',
            line: typeof parsed.msg === 'string' ? parsed.msg : line,
          });
        }
      } catch {
        /* an unparseable line is not an error record — skip it */
      }
    },
  };
}

// ── Component versions ───────────────────────────────────────────────────────

/**
 * The bundled studio's version, read from the manifest the bundle ALREADY ships:
 * `testid-inventory.json` carries `studioVersion` (a versioned build artifact, TH-13). No
 * bundle — a headless daemon — is `null`, and so is a bundle predating the inventory.
 */
export function readStudioBundleVersion(studioRoot: string): string | null {
  try {
    const raw = readFileSync(join(studioRoot, 'testid-inventory.json'), 'utf8');
    const parsed = JSON.parse(raw) as { studioVersion?: unknown };
    return typeof parsed.studioVersion === 'string' ? parsed.studioVersion : null;
  } catch {
    return null;
  }
}

/**
 * The installed version of a dependency, or `null`. Walks the resolver's candidate dirs and
 * reads package.json with fs — the same sidestep `apiTypesVersion()` uses, because a
 * types-only exports map (wicked-core-ts included) refuses `require.resolve` on the package
 * root and on `/package.json` alike.
 */
export function installedPackageVersion(name: string): string | null {
  try {
    const require = createRequire(import.meta.url);
    for (const dir of require.resolve.paths(name) ?? []) {
      const pkgPath = join(dir, name, 'package.json');
      if (existsSync(pkgPath)) {
        const version = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown })
          .version;
        return typeof version === 'string' ? version : null;
      }
    }
  } catch {
    /* fall through to null */
  }
  return null;
}

/** First semver-looking token of a `--version` output, else the trimmed first line, else null. */
export function parseVersionOutput(stdout: string): string | null {
  const firstLine = stdout.split('\n', 1)[0]?.trim() ?? '';
  if (firstLine === '') return null;
  const semver = firstLine.match(/\d+\.\d+\.\d+[^\s]*/);
  return semver !== null ? semver[0] : firstLine;
}

type ExecLike = (
  file: string,
  args: string[],
  opts?: { timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * `--version` of the engine binaries crew ALREADY knows how to invoke — never a new path
 * resolution invented for diagnostics:
 *
 *   - `wicked-core`: the standalone engine binary the adapter resolves at construction for the
 *     gate-hook command and publishes as `WICKED_CORE_EXE`. Env unset = crew never resolved
 *     one = `null`.
 *   - `wicked-estate`: the executable the repo/project indexer resolves — `WICKED_ESTATE_BIN`, else
 *     the bare name on PATH (`projects/graph.ts` `estateExe()`), exactly as the graph-view /
 *     blast-radius routes spawn it. crew#804: a bare `probe('wicked-estate')` reported whatever
 *     older build sat first on PATH while the daemon indexed and grounded with the override, so the
 *     one place an operator reads the installed stack lied about estate. Unresolvable = `null`.
 *
 * Under a test runner the probes are SKIPPED (both `null`) unless an exec is injected — the
 * seat-health-probe posture: a test-built server never spawns CLI children by default.
 */
export async function engineBinaryVersions(exec?: ExecLike): Promise<Record<string, string | null>> {
  const underTestRunner =
    process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test';
  if (exec === undefined && underTestRunner) {
    return { 'wicked-core': null, 'wicked-estate': null };
  }
  const run = exec ?? (execCapped as ExecLike);
  const probe = async (file: string): Promise<string | null> => {
    try {
      const { stdout } = await run(file, ['--version'], { timeout: 5_000 });
      return parseVersionOutput(stdout);
    } catch {
      return null;
    }
  };
  const coreExe = process.env['WICKED_CORE_EXE'];
  const [core, estate] = await Promise.all([
    coreExe !== undefined && coreExe !== '' ? probe(coreExe) : Promise.resolve(null),
    probe(estateExe()),
  ]);
  return { 'wicked-core': core, 'wicked-estate': estate };
}

/** Version probes answer the same for the life of a process — cache the first answer. */
export class EngineVersionCache {
  private value: Record<string, string | null> | null = null;
  private inFlight: Promise<Record<string, string | null>> | null = null;

  async get(exec?: ExecLike): Promise<Record<string, string | null>> {
    if (this.value !== null) return this.value;
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = engineBinaryVersions(exec)
      .then((v) => {
        this.value = v;
        return v;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }
}

// ── Floor cache ──────────────────────────────────────────────────────────────

/** `Core.floorCacheUsage` walks the cache, so a diagnostics poll reads a copy up to this old (crew#1147). */
export const FLOOR_CACHE_TTL_MS = 60_000;

/** Show a home path as `~/...` — never the operator's home directory. */
function tildify(value: unknown, home: string): unknown {
  if (typeof value === 'string') {
    return home.length > 1 ? value.split(home).join('~') : value;
  }
  if (Array.isArray(value)) return value.map((v) => tildify(v, home));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, tildify(v, home)]));
  }
  return value;
}

/**
 * `DiagnosticsResponse.floorCache`: the engine's floor-cache usage, parsed, home paths shown as `~/...`,
 * cached for 60 s. `null` on an addon without the static; `{ error }` when the read fails.
 */
export class FloorCacheCache {
  private value: { at: number; usage: Record<string, unknown>; raw: Record<string, unknown> } | null = null;
  private inFlight: Promise<{ usage: Record<string, unknown>; raw: Record<string, unknown> }> | null = null;

  constructor(
    private readonly read: (() => Promise<string>) | null = CoreAdapter.floorCacheReader(),
    private readonly ttlMs: number = FLOOR_CACHE_TTL_MS,
    private readonly home: string = homedir(),
  ) {}

  async get(): Promise<Record<string, unknown> | null> {
    return (await this.both())?.usage ?? null;
  }

  /** (crew#1126) The engine's answer as it gave it, real paths and all: for a caller that reads the disk, never a
   *  response (the tildified copy is lossy: a home of `/home/al` turns `/home/alice` into `~ice`). */
  async getRaw(): Promise<Record<string, unknown> | null> {
    return (await this.both())?.raw ?? null;
  }

  private async both(): Promise<{ usage: Record<string, unknown>; raw: Record<string, unknown> } | null> {
    if (this.read === null) return null;
    if (this.value !== null && Date.now() - this.value.at < this.ttlMs) return this.value;
    if (this.inFlight !== null) return this.inFlight;
    const read = this.read;
    this.inFlight = (async () => {
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(await read()) as Record<string, unknown>;
      } catch (err) {
        raw = { error: err instanceof Error ? err.message : String(err) };
      }
      const usage = tildify(raw, this.home) as Record<string, unknown>;
      this.value = { at: Date.now(), usage, raw };
      return this.value;
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }
}

// ── Store files ──────────────────────────────────────────────────────────────

/** One store file (or dir, sized as a total) — the wire contract's `DiagnosticsStoreFile`. */
export interface StoreFileEntry {
  name: string;
  path: string;
  bytes: number;
}

/** Directory totals stop counting past this many entries — a runaway dir must not turn a
 *  diagnostics GET into a filesystem crawl. The observed events dir is ~139 files. */
const DIR_SIZE_MAX_ENTRIES = 10_000;

async function dirBytes(path: string): Promise<number> {
  let total = 0;
  let seen = 0;
  const stack = [path];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let names: string[];
    try {
      names = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (seen >= DIR_SIZE_MAX_ENTRIES) return total;
      seen += 1;
      const child = join(dir, name);
      try {
        const st = await fsp.stat(child);
        if (st.isDirectory()) stack.push(child);
        else total += st.size;
      } catch {
        /* raced deletion — skip */
      }
    }
  }
  return total;
}

/**
 * The engine's per-repo code graphs live under the state home since wicked-core#406 —
 * `<state home>/repo-graphs/<repo-dir-name>-<12-hex>/estate.db` — and are listed here as one
 * store entry per graph (`repo-graphs/<key>/estate.db`), so the operator can see where every
 * registered repo's graph is and how big it is. The root is spelled from the state home directly
 * (the parent of `--db`, exactly how the engine derives it); crew keeps spelling no graph path of
 * its own beyond this listing. The directory name is the one registered in
 * `tests/fixtures/state-home-subtrees.json` (owner `engine`).
 */
export const REPO_GRAPHS_DIRNAME = 'repo-graphs';

/** The database file every repo graph carries (`<key>/estate.db`). */
const REPO_GRAPH_DB_FILE = 'estate.db';

/**
 * The engine's precedence-1 override for the repo-graph root (`code_graph.rs` ADR): when set, the
 * engine writes every repo graph under it instead of `<state home>/repo-graphs`, so the listing
 * must look there too or it silently omits every graph. Same name the engine reads; an empty value
 * means unset, as in the engine.
 */
export const REPO_GRAPH_ROOT_ENV = 'WICKED_ESTATE_REPO_GRAPH_ROOT';

/**
 * Where this daemon's repo graphs live, spelled with the engine's precedence: the env override
 * when set, else `<state home>/repo-graphs` — the state home through the ONE crew resolver
 * (`stateHomeOfDb`: the parent of the ABSOLUTE `--db`, so a relative `--db ./scratch/core.db`
 * still yields absolute paths that match the engine's canonical spelling). The two remaining
 * engine arms (a thread-bound state home; the default `~/.wicked-crew`) collapse to the same
 * answer here, because the daemon's state home IS the `--db` parent.
 */
export function repoGraphRoot(dbPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env[REPO_GRAPH_ROOT_ENV];
  if (override !== undefined && override !== '') return override;
  return join(stateHomeOfDb(dbPath), REPO_GRAPHS_DIRNAME);
}

/**
 * `core.db` and every sidecar sharing its basename (`core.db-wal`, `core.db.knowledge`,
 * `core.db.mem*`, …), plus the events dir (`core.db.events`) sized as a TOTAL of its
 * contents, followed by one entry per repo graph under `<state home>/repo-graphs/<key>/estate.db`
 * (wicked-core#406 — the store issue #406 asked this surface to list). Paths and sizes only — no
 * file contents ever ride this wire.
 */
export async function listStoreFiles(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<StoreFileEntry[]> {
  const home = stateHomeOfDb(dbPath);
  const base = basename(dbPath);
  let names: string[];
  try {
    names = await fsp.readdir(home);
  } catch {
    // No core-store directory ⇒ zero core entries — but the repo-graph root may live elsewhere
    // (`WICKED_ESTATE_REPO_GRAPH_ROOT`), so the listing continues instead of returning early.
    names = [];
  }
  const matches = names
    .filter((n) => n === base || n.startsWith(`${base}.`) || n.startsWith(`${base}-`))
    .sort();
  const out: StoreFileEntry[] = [];
  for (const name of matches) {
    const path = join(home, name);
    try {
      const st = await fsp.stat(path);
      out.push({ name, path, bytes: st.isDirectory() ? await dirBytes(path) : st.size });
    } catch {
      /* raced deletion — skip */
    }
  }
  out.push(...(await listRepoGraphStores(repoGraphRoot(dbPath, env))));
  return out;
}

/**
 * One entry per `<key>/estate.db` under the repo-graphs root, key-sorted. Only the database
 * itself is listed — its `-wal`/`-shm` siblings are transient and an `estate.db.migrating-*` temp
 * is a copy in flight, neither of which is a store — and a key dir without an `estate.db` (a repo
 * registered but never indexed) is not a store either. A missing root lists nothing.
 */
async function listRepoGraphStores(root: string): Promise<StoreFileEntry[]> {
  let keys: string[];
  try {
    keys = (await fsp.readdir(root)).sort();
  } catch {
    return [];
  }
  const out: StoreFileEntry[] = [];
  for (const key of keys) {
    const path = join(root, key, REPO_GRAPH_DB_FILE);
    try {
      const st = await fsp.stat(path);
      if (!st.isFile()) continue;
      out.push({ name: `${REPO_GRAPHS_DIRNAME}/${key}/${REPO_GRAPH_DB_FILE}`, path, bytes: st.size });
    } catch {
      /* no estate.db under this key (never indexed), or a raced deletion — skip */
    }
  }
  return out;
}

/** Where a core db's durable run event logs live — the engine's `<db>.events/` convention. */
export function eventsDirOf(dbPath: string): string {
  return `${dbPath}.events`;
}

/** A regular file this process may execute (a directory or a non-executable entry named like the
 *  launcher arms nothing). */
function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The OS launcher the engine's repository boundary would arm with on this host (`sandbox-exec` on
 *  macOS, `bwrap` on Linux), found on PATH as an executable file; `null` when none is (crew#742).
 *  Presence only — the engine's own probe decides whether it arms. */
export function hostSandboxLauncher(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const name = platform === 'darwin' ? 'sandbox-exec' : platform === 'linux' ? 'bwrap' : null;
  if (name === null) return null;
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (dir !== '' && isExecutableFile(join(dir, name))) return name;
  }
  return null;
}

/** Where the engine's seat registry reads its user overlay (`wicked-council` `default_user_path`):
 *  `$HOME/.config/wicked-council/clis.toml`. For the local operator only (never GitHub-visible). */
export function seatRosterFile(env: NodeJS.ProcessEnv = process.env): { path: string; present: boolean } | null {
  const home = env['HOME'] ?? env['USERPROFILE'];
  if (home === undefined || home === '') return null;
  const path = join(home, '.config', 'wicked-council', 'clis.toml');
  return { path, present: existsSync(path) };
}
