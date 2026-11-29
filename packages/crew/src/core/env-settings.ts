// Advanced settings (crew#2013, DES-2013): the settings the engine and the daemon read as
// environment variables, saved in settings.json and exported by the daemon.
//
// One mechanism, the one `worker_config_root` → `WICKED_WORKER_HOME` and the council settings
// already used: the daemon exports each saved value at boot and after every `PUT /settings`, and
// the reader (the in-process engine, or crew itself) reads the variable where it uses it, so a
// change applies from the next helper start, turn, check or delivery.
//
// Two rules hold for every entry:
// - The host environment wins. A variable this module did not write is a pin: it is never
//   overwritten or deleted, the key is reported by `pinnedEnvSettings`, and the route refuses a
//   `PUT` naming it (409). That also covers a variable set after boot by something else in the
//   process, because "written by us" is tracked per variable, not snapshotted once.
// - Default means DELETE. No entry ever writes `''`: the engine reads the inherit variable as on
//   when it holds any value at all (wicked-apps-core spawn.rs `inherits_operator_config`), and an
//   empty `WICKED_SEAT_EGRESS_HOSTS` as "no egress" (seat_gateway.rs).

import { isLoopbackHost, TRAILER_LINE } from './deliver-text.js';
import { COUNCIL_SIZE_MAX, COUNCIL_SIZE_MIN, COUNCIL_STAGGER_MAX_MS } from './council-settings.js';

/** The settings keys exported as environment variables (api-types `EnvSettingKey`). */
export type EnvSettingKey =
  | 'inheritOperatorCliConfig'
  | 'councilSize'
  | 'councilSpawnStaggerMs'
  | 'unitTimeoutSecs'
  | 'askTimeoutSecs'
  | 'deliverChecksTimeoutSecs'
  | 'deliverChecksPollSecs'
  | 'chatTurnSecs'
  | 'seatMemory'
  | 'floorMemory'
  | 'checkCacheRepoCapGb'
  | 'checkCacheTotalCapGb'
  | 'floorMinFreeGb'
  | 'completedWorktreeKeepDays'
  | 'seatNetwork'
  | 'seatEgressHosts'
  | 'deliverTrailers'
  | 'publicOrigin'
  | 'runLearnings';

/** A pinned setting as `GET /settings.environment` reports it (api-types `EnvSettingPin`). */
export interface EnvSettingPin {
  env: string[];
  value: string;
}

type Settings = Partial<Record<EnvSettingKey, unknown>>;

/** A validator: `null` when `v` is acceptable, else the 400 message naming the key. */
type Check = (v: unknown) => string | null;

const int = (key: string, min: number, max: number, note = ''): Check => (v) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max
    ? null
    : `${key} must be an integer between ${min} and ${max}${note}`;

/** `<n>m` / `<n>g`, whole numbers, within [minMb, maxMb] megabytes. */
const size = (key: string, minMb: number, maxMb: number): Check => (v) => {
  const bad = `${key} must be a size like 4g or 4096m, between ${minMb / 1024}g and ${maxMb / 1024}g`;
  if (typeof v !== 'string') return bad;
  const m = /^([1-9][0-9]{0,5})([mg])$/.exec(v);
  if (m === null) return bad;
  const mb = Number(m[1]) * (m[2] === 'g' ? 1024 : 1);
  return mb >= minMb && mb <= maxMb ? null : bad;
};

const oneOf = (key: string, values: readonly string[]): Check => (v) =>
  typeof v === 'string' && values.includes(v) ? null : `${key} must be one of ${values.map((x) => `'${x}'`).join(', ')}`;

/** A lowercase host name, or `*.` + one (a suffix the gateway matches). */
const HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const EGRESS_HOSTS_MAX = 100;
export const TRAILERS_MAX = 10;
export const TRAILER_MAX_CHARS = 200;
/** A control character (C0, DEL) anywhere in a value. */
const CONTROL = /[\u0000-\u001f\u007f]/;

const checks: Record<EnvSettingKey, Check> = {
  inheritOperatorCliConfig: (v) => (typeof v === 'boolean' ? null : 'inheritOperatorCliConfig must be true or false'),
  councilSize: int('councilSize', COUNCIL_SIZE_MIN, COUNCIL_SIZE_MAX),
  councilSpawnStaggerMs: int('councilSpawnStaggerMs', 0, COUNCIL_STAGGER_MAX_MS),
  unitTimeoutSecs: int('unitTimeoutSecs', 300, 86_400),
  askTimeoutSecs: int('askTimeoutSecs', 10, 3600),
  deliverChecksTimeoutSecs: int('deliverChecksTimeoutSecs', 60, 14_400),
  deliverChecksPollSecs: int('deliverChecksPollSecs', 5, 300),
  chatTurnSecs: int('chatTurnSecs', 60, 3600),
  seatMemory: size('seatMemory', 1024, 64 * 1024),
  floorMemory: size('floorMemory', 2048, 64 * 1024),
  checkCacheRepoCapGb: int('checkCacheRepoCapGb', 1, 1000),
  checkCacheTotalCapGb: int('checkCacheTotalCapGb', 1, 2000),
  floorMinFreeGb: int('floorMinFreeGb', 1, 500, ' (0 would turn the disk guard off)'),
  completedWorktreeKeepDays: int('completedWorktreeKeepDays', 0, 365, ' (0 = removed when the job finishes)'),
  seatNetwork: oneOf('seatNetwork', ['open', 'allowlist', 'none']),
  seatEgressHosts: (v) =>
    Array.isArray(v) && v.length <= EGRESS_HOSTS_MAX && v.every((h) => typeof h === 'string' && h.length <= 253 && HOST.test(h))
      ? null
      : `seatEgressHosts must be a list of at most ${EGRESS_HOSTS_MAX} lowercase host names (a leading *. matches a suffix)`,
  deliverTrailers: (v) =>
    Array.isArray(v) &&
    v.length <= TRAILERS_MAX &&
    v.every((t) => typeof t === 'string' && t.length <= TRAILER_MAX_CHARS && !CONTROL.test(t) && TRAILER_LINE.test(t))
      ? null
      : `deliverTrailers must be at most ${TRAILERS_MAX} lines, each "Token: value" (e.g. Co-Authored-By: Name <address>), at most ${TRAILER_MAX_CHARS} characters`,
  publicOrigin: (v) => (typeof v === 'string' && isPublicOrigin(v) ? null : 'publicOrigin must be an http(s) origin with no path, such as https://studio.example.com, and not a loopback address'),
  runLearnings: oneOf('runLearnings', ['off', 'extract', 'distill']),
};

/** A host name: dot-separated labels of `[a-z0-9-]`, no empty label, no leading or trailing hyphen or dot. */
const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * An http(s) ORIGIN a person outside this machine can open: scheme, a host name (no IP literal in
 * brackets, no trailing dot) and an optional port, nothing else. `new URL` alone accepts `'` in a
 * host, and the origin reaches a PR body and the deliver script's single-quoted text (deliver-text.ts
 * `runUrlFor`). Loopback spellings are refused by the same check `runUrlFor` uses.
 */
function isPublicOrigin(v: string): boolean {
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.origin !== v) return false;
  if (!HOST_NAME.test(url.hostname)) return false;
  return !isLoopbackHost(url.hostname);
}

/** Every key this module owns, in table order. */
export const ENV_SETTING_KEYS = Object.keys(checks) as EnvSettingKey[];

export function isEnvSettingKey(k: string): k is EnvSettingKey {
  return Object.hasOwn(checks, k);
}

/** The keys crew#2013 added: every exported key but the council pair, which keeps its own rules. */
export type AdvancedEnvKey = Exclude<EnvSettingKey, 'councilSize' | 'councilSpawnStaggerMs'>;
export const ADVANCED_ENV_KEYS = ENV_SETTING_KEYS.filter(
  (k): k is AdvancedEnvKey => k !== 'councilSize' && k !== 'councilSpawnStaggerMs',
);

export function isAdvancedEnvKey(k: string): k is AdvancedEnvKey {
  return (ADVANCED_ENV_KEYS as string[]).includes(k);
}

/** `null` when `value` is a valid `key`, else the 400 message. `null`/`undefined` are not values. */
export function envSettingProblem(key: EnvSettingKey, value: unknown): string | null {
  return checks[key](value);
}

/** One exported variable: the keys it reads, the variables whose presence pins it, and its value. */
interface Entry {
  keys: EnvSettingKey[];
  env: string;
  pins: string[];
  /** The value to export, or `undefined` = delete. Reads only values that pass their check. */
  encode: (s: Settings) => string | undefined;
}

const valid = (s: Settings, k: EnvSettingKey): unknown => (s[k] !== undefined && s[k] !== null && checks[k](s[k]) === null ? s[k] : undefined);
const num = (k: EnvSettingKey, env: string): Entry => ({ keys: [k], env, pins: [env], encode: (s) => { const v = valid(s, k); return v === undefined ? undefined : String(v); } });
const str = (k: EnvSettingKey, env: string): Entry => ({ keys: [k], env, pins: [env], encode: (s) => valid(s, k) as string | undefined });

export const SEAT_NETWORK_ENV = 'WICKED_SEAT_NETWORK';

const ENTRIES: Entry[] = [
  {
    keys: ['inheritOperatorCliConfig'],
    env: 'WICKED_WORKER_INHERIT_OPERATOR_CONFIG',
    pins: ['WICKED_WORKER_INHERIT_OPERATOR_CONFIG'],
    encode: (s) => (valid(s, 'inheritOperatorCliConfig') === true ? '1' : undefined),
  },
  num('councilSize', 'WICKED_COUNCIL_SIZE'),
  num('councilSpawnStaggerMs', 'WICKED_COUNCIL_SPAWN_STAGGER_MS'),
  num('unitTimeoutSecs', 'WICKED_UNIT_TIMEOUT_SECS'),
  num('askTimeoutSecs', 'WICKED_ASK_TIMEOUT_SECS'),
  num('deliverChecksTimeoutSecs', 'WICKED_DELIVER_CHECKS_TIMEOUT_SECS'),
  num('deliverChecksPollSecs', 'WICKED_DELIVER_CHECKS_POLL_SECS'),
  num('chatTurnSecs', 'WICKED_CHAT_TURN_SECS'),
  str('seatMemory', 'WICKED_SEAT_MEMORY'),
  str('floorMemory', 'WICKED_FLOOR_MEMORY'),
  num('checkCacheRepoCapGb', 'WICKED_REPO_CHECKS_CACHE_CAP_GB'),
  num('checkCacheTotalCapGb', 'WICKED_REPO_CHECKS_TOTAL_CAP_GB'),
  num('floorMinFreeGb', 'WICKED_FLOOR_MIN_FREE_GB'),
  num('completedWorktreeKeepDays', 'WICKED_COMPLETED_WORKTREE_KEEP_DAYS'),
  {
    keys: ['seatNetwork', 'seatEgressHosts'],
    env: 'WICKED_SEAT_EGRESS_HOSTS',
    // The host's own WICKED_SEAT_NETWORK (no network at all) is narrower than anything here: it pins the row too.
    pins: ['WICKED_SEAT_EGRESS_HOSTS', SEAT_NETWORK_ENV],
    encode: (s) => {
      const mode = valid(s, 'seatNetwork');
      if (mode === 'none') return 'none';
      if (mode !== 'allowlist') return undefined; // open (or unset): delete, never ''.
      const hosts = (valid(s, 'seatEgressHosts') as string[] | undefined) ?? [];
      // An allowlist naming nothing reaches nothing: the engine's own reading of an empty list.
      return hosts.length === 0 ? 'none' : hosts.join(',');
    },
  },
  {
    keys: ['deliverTrailers'],
    env: 'WICKED_CREW_DELIVER_TRAILERS',
    pins: ['WICKED_CREW_DELIVER_TRAILERS'],
    encode: (s) => {
      const t = valid(s, 'deliverTrailers') as string[] | undefined;
      return t === undefined || t.length === 0 ? undefined : t.join('\n');
    },
  },
  str('publicOrigin', 'WICKED_CREW_PUBLIC_ORIGIN'),
  str('runLearnings', 'WICKED_CREW_RUN_LEARNINGS'),
];

/**
 * What this module last wrote into each env object: variable → value. A variable present with any
 * other value was set by someone else (the host, or a test) and is a pin. Per env object, so a
 * test's own env never shares state with `process.env`. Ownership is given up the moment the value
 * is seen changed or gone, so a pin that later returns to a value this module once wrote stays a pin.
 */
const written = new WeakMap<NodeJS.ProcessEnv, Map<string, string>>();
function writtenIn(env: NodeJS.ProcessEnv): Map<string, string> {
  let m = written.get(env);
  if (m === undefined) {
    m = new Map();
    written.set(env, m);
  }
  return m;
}

function pinnedVars(e: Entry, env: NodeJS.ProcessEnv, mine: Map<string, string>): string[] {
  for (const v of e.pins) if (mine.has(v) && mine.get(v) !== env[v]) mine.delete(v);
  return e.pins.filter((v) => env[v] !== undefined && !mine.has(v));
}

/**
 * Export `settings` into `env` (default: this process, which the in-process engine reads). Called at
 * boot and after every `PUT /settings`. A pinned entry is left exactly as the host set it; an
 * invalid or absent value deletes the variable this module wrote, so the reader's default holds.
 */
export function applyEnvSettings(settings: Settings, env: NodeJS.ProcessEnv = process.env): void {
  const mine = writtenIn(env);
  for (const e of ENTRIES) {
    const pinned = pinnedVars(e, env, mine);
    if (pinned.length > 0) {
      // A pin wins whole: a value this module wrote beside it steps aside (the allowlist it exported
      // before the host's own WICKED_SEAT_NETWORK appeared).
      if (mine.has(e.env)) {
        delete env[e.env];
        mine.delete(e.env);
      }
      continue;
    }
    const value = e.encode(settings);
    if (value === undefined) {
      delete env[e.env];
      mine.delete(e.env);
    } else {
      env[e.env] = value;
      mine.set(e.env, value);
    }
  }
}

/** A pinned value as shown to a person: control characters dropped, at most 200 characters in all. */
function shown(v: string): string {
  const clean = v.replace(/[\u0000-\u001f\u007f]/g, '');
  return clean.length > 200 ? `${clean.slice(0, 199)}…` : clean;
}

/** The keys the host environment pins, for `GET /settings.environment` and the PUT's 409. */
export function pinnedEnvSettings(env: NodeJS.ProcessEnv = process.env): Partial<Record<EnvSettingKey, EnvSettingPin>> {
  const mine = writtenIn(env);
  const out: Partial<Record<EnvSettingKey, EnvSettingPin>> = {};
  for (const e of ENTRIES) {
    const vars = pinnedVars(e, env, mine);
    if (vars.length === 0) continue;
    // The value names each variable when two are set (seat network); one variable shows its value alone.
    const value = shown(vars.length === 1 ? (env[vars[0]!] ?? '') : vars.map((v) => `${v}=${env[v] ?? ''}`).join(', '));
    for (const k of e.keys) out[k] = { env: [...vars], value };
  }
  return out;
}
