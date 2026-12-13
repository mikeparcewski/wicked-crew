/**
 * Local model backends (core#2204 follow-up; DES c-localcfg §1): the operator's OpenAI-compatible model servers (Ollama,
 * LM Studio, vLLM, a llama.cpp server, litellm) that governed seats reach as gateway routes, declared in Settings
 * instead of a hand-placed file.
 *
 * The canonical declaration is `<state home>/mcp/local-models/declaration.json` (the one fenced, registered state
 * subtree this feature hangs off, so no new top-level state entry). From it crew RENDERS the TOML core reads each
 * time it provisions its gateway (`<same dir>/local-models.toml`, mode 0600, written to a temp name and renamed, so
 * core never reads half a file) and exports `WICKED_LOCAL_MODELS_FILE` like every other advanced setting
 * (core `src/local_models.rs` is the reader and stays the authority: it re-validates every rule below).
 *
 * A key is a REFERENCE: `env:NAME` or the OS keychain (`keychain:wicked-mcp/localmodel-<name>`, set through
 * `PUT /local-models/:name/secret`). The value is resolved here at export time into the daemon env variable
 * `WICKED_LOCAL_KEY_<NAME>`, which the TOML names as `key_env`; the value is in no file, no API answer, no audit
 * entry and no log.
 *
 * The host environment wins: a `WICKED_LOCAL_MODELS_FILE` this module did not write is a pin (the same rule as
 * env-settings.ts), reported by {@link pinnedLocalModelsFile}; the routes refuse writes while it holds.
 */

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { mcpStateDir } from '../mcp/registry-store.js';
import { keychainRef, parseSecretRef, resolveSecret, type SecretStore } from '../mcp/secrets.js';

export const LOCAL_MODELS_FILE_ENV = 'WICKED_LOCAL_MODELS_FILE';
export const LOCAL_KEY_ENV_PREFIX = 'WICKED_LOCAL_KEY_';
/** The CLIs a backend may be enabled for here. The engine admits each one only with its own live proof (core `LOCAL_ROUTE_SEATS`); a CLI it has not admitted reads `cli_not_admitted` in its status. */
export const LOCAL_MODEL_SEATS = ['opencode', 'pi', 'codex', 'claude'] as const;
export type LocalModelSeat = (typeof LOCAL_MODEL_SEATS)[number];
export const LOCAL_MODEL_WIRES = ['chat', 'responses', 'messages'] as const;
/** The wire each CLI speaks to a local backend (core `local_models::wire_needed`): a backend must offer it to serve the CLI. */
export const LOCAL_SEAT_WIRE: Record<(typeof LOCAL_MODEL_SEATS)[number], (typeof LOCAL_MODEL_WIRES)[number]> = { opencode: 'chat', pi: 'chat', codex: 'responses', claude: 'messages' };
export const MAX_BACKENDS = 16;

/** Host aliases the gateway resolves to the daemon's host (core `seat_gateway::HOST_ALIASES`). */
const HOST_ALIASES = ['host.lima.internal', 'host.docker.internal', 'host.containers.internal', 'host.rancher-desktop.internal'];
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,128}$/;
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Field names that can only hold a credential (core `INLINE_KEY_FIELDS`), compared lowercased with `_` and `-` removed. */
const INLINE_KEY_FIELDS = new Set(['key', 'apikey', 'token', 'accesstoken', 'secret', 'password', 'passwd', 'bearer', 'authorization', 'auth', 'credential', 'credentials']);

export interface LocalBackend {
  name: string;
  baseUrl: string;
  models: string[];
  /** A secret REFERENCE (`env:NAME` or this backend's keychain entry); never a value. */
  key?: { ref: string };
  seats: LocalModelSeat[];
  wires: Array<(typeof LOCAL_MODEL_WIRES)[number]>;
}

export interface LocalModelsDeclaration {
  backends: LocalBackend[];
  /** `<cli>` → `<backend>/<model>`. */
  defaults: Partial<Record<LocalModelSeat, string>>;
}

export const EMPTY_DECLARATION: LocalModelsDeclaration = { backends: [], defaults: {} };

export interface Problem {
  /** The offending field, by name (a path such as `backends[1].baseUrl`); never a value from the body. */
  field: string;
  message: string;
  code?: 'inline_key';
}

const normField = (f: string): string => f.replace(/[_-]/g, '').toLowerCase();
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The keychain account of a backend's own secret. */
export function localKeyAccount(name: string): string {
  return `localmodel-${name}`;
}
export function localKeychainRef(name: string): string {
  return keychainRef(localKeyAccount(name));
}
/**
 * The daemon env variable a backend's resolved key is exported as (the TOML's `key_env`). The name carries a short digest
 * of the backend's address and key reference, so a change of either is a NEW variable: core, reading the old TOML while
 * crew publishes the new one, never pairs the old address with the new server's key (the old variable stays until the new
 * TOML is published, then goes).
 */
export function localKeyEnv(name: string, baseUrl = '', ref = ''): string {
  const digest = createHash('sha256').update(`${baseUrl}\n${ref}`).digest('hex').slice(0, 8).toUpperCase();
  return `${LOCAL_KEY_ENV_PREFIX}${name.toUpperCase().replace(/-/g, '_')}_${digest}`;
}

/** What a base URL names, by the rules core enforces (`target()` in `src/local_models.rs`): a port on the daemon's host, or an in-cluster service. */
export function parseBaseUrl(url: string): { kind: 'host'; port: number } | { kind: 'service'; host: string; port: number } | string {
  const shape =
    'baseUrl must be http://<host>:<port>/v1, where <host> is 127.0.0.1, localhost or a host alias (a port on the daemon\'s host) or <service>.<namespace>.svc (an in-cluster service)';
  const m = /^http:\/\/([^/]*)(\/.*)?$/.exec(url);
  if (m === null) return shape;
  const [, authority = '', path = ''] = m;
  if (path.replace(/\/+$/, '') !== '/v1') return shape;
  if (authority.includes('@')) return 'baseUrl must not carry credentials; name a key by reference';
  const at = authority.lastIndexOf(':');
  if (at < 0) return shape;
  const port = Number(authority.slice(at + 1));
  if (!/^[0-9]{1,5}$/.test(authority.slice(at + 1)) || port < 1 || port > 65535) return shape;
  const host = authority.slice(0, at).toLowerCase();
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || HOST_ALIASES.includes(host)) return { kind: 'host', port };
  const labels = host.split('.');
  const svc =
    labels.length === 3 && labels[2] === 'svc'
      ? [labels[0]!, labels[1]!]
      : labels.length === 5 && labels[2] === 'svc' && labels[3] === 'cluster' && labels[4] === 'local'
        ? [labels[0]!, labels[1]!]
        : null;
  if (svc !== null && DNS_LABEL.test(svc[0]!) && DNS_LABEL.test(svc[1]!)) return { kind: 'service', host, port };
  return shape;
}

/**
 * Validate a declaration body: the field NAMES of any inline credential refuse the whole body (`inline_key`), and no
 * problem repeats a value (a mistyped body may hold a key where a name belongs). `null` problems = valid.
 */
export function parseDeclaration(body: unknown): { declaration: LocalModelsDeclaration } | { problems: Problem[] } {
  const problems: Problem[] = [];
  const bad = (field: string, message: string): void => void problems.push({ field, message });
  if (!isRecord(body)) return { problems: [{ field: 'body', message: 'the body must be an object { backends, defaults? }' }] };
  // A key written inline anywhere refuses the whole body, before anything else is read.
  const scan = (v: unknown, path: string): void => {
    if (Array.isArray(v)) v.forEach((x, i) => scan(x, `${path}[${i}]`));
    else if (isRecord(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (INLINE_KEY_FIELDS.has(normField(k))) {
          problems.push({
            field: `${path}.${k.length <= 20 ? k : 'a credential field'}`,
            message: 'a key is named by reference only: {"key": {"ref": "env:NAME"}} or set through PUT /local-models/:name/secret',
            code: 'inline_key',
          });
        } else scan(x, path);
      }
    }
  };
  // `key: {ref}` is the one allowed credential-named field: scan around it.
  const scanBackend = (b: unknown, i: number): void => {
    if (!isRecord(b)) return;
    const { key, ...rest } = b;
    if (key !== undefined && !(isRecord(key) && Object.keys(key).length === 1 && typeof key['ref'] === 'string')) {
      problems.push({ field: `backends[${i}].key`, message: 'key must be {"ref": "env:NAME"} (a reference, never a value)', code: 'inline_key' });
    }
    scan(rest, `backends[${i}]`);
  };
  const { backends, defaults, ...top } = body;
  scan(top, 'body');
  if (isRecord(defaults)) scan(defaults, 'defaults');
  if (Array.isArray(backends)) backends.forEach(scanBackend);
  if (problems.some((p) => p.code === 'inline_key')) return { problems };

  for (const k of Object.keys(top)) bad(k.length <= 20 ? k : 'body', 'is not a setting (allowed: backends, defaults)');
  if (!Array.isArray(backends)) return { problems: [...problems, { field: 'backends', message: 'backends must be a list' }] };
  if (backends.length > MAX_BACKENDS) bad('backends', `at most ${MAX_BACKENDS} backends are served`);
  const out: LocalBackend[] = [];
  const hosts: string[] = [];
  backends.forEach((raw, i) => {
    const at = (f: string): string => `backends[${i}].${f}`;
    if (!isRecord(raw)) return bad(`backends[${i}]`, 'must be an object');
    for (const k of Object.keys(raw)) {
      if (!['name', 'baseUrl', 'models', 'key', 'seats', 'wires'].includes(k)) bad(at('a field'), 'is not a setting (allowed: name, baseUrl, models, key, seats, wires)');
    }
    const name = raw['name'];
    if (typeof name !== 'string' || !NAME_RE.test(name)) bad(at('name'), 'must be 1-31 lowercase letters, digits or "-", starting with a letter or digit');
    else if (out.some((o) => o.name === name)) bad(at('name'), 'repeats another backend\'s name');
    const baseUrl = raw['baseUrl'];
    let server = '';
    if (typeof baseUrl !== 'string') bad(at('baseUrl'), 'is missing');
    else {
      const t = parseBaseUrl(baseUrl);
      if (typeof t === 'string') bad(at('baseUrl'), t);
      else {
        server = t.kind === 'host' ? `host:${t.port}` : `${t.host.split('.').slice(0, 2).join('.')}:${t.port}`;
        if (hosts.includes(server)) bad(at('baseUrl'), 'names a server another backend already declares; declare one server once');
        hosts.push(server);
      }
    }
    const models = raw['models'];
    if (!Array.isArray(models) || models.length === 0 || !models.every((m) => typeof m === 'string' && MODEL_RE.test(m))) bad(at('models'), 'must be a non-empty list of model ids (letters, digits and . _ : - / @ +, at most 128)');
    else if (new Set(models).size !== models.length) bad(at('models'), 'lists a model twice');
    let key: { ref: string } | undefined;
    if (raw['key'] !== undefined) {
      const ref = isRecord(raw['key']) ? (raw['key']['ref'] as string) : '';
      const parsed = typeof ref === 'string' ? parseSecretRef(ref) : null;
      const own = typeof name === 'string' && ref === localKeychainRef(name);
      if (parsed === null || parsed.kind === 'gh-cli' || (parsed.kind === 'keychain' && !own) || (parsed.kind === 'env' && parsed.name.startsWith(LOCAL_KEY_ENV_PREFIX))) bad(at('key'), "ref must be env:<NAME> (not a WICKED_LOCAL_KEY_ variable) or this backend's own keychain entry (keychain:wicked-mcp/localmodel-<name>)");
      else key = { ref };
    }
    const pick = <T extends string>(f: string, allowed: readonly T[], dflt: T[]): T[] => {
      const v = raw[f];
      if (v === undefined) return dflt;
      if (!Array.isArray(v) || v.length === 0 || !v.every((x): x is T => typeof x === 'string' && (allowed as readonly string[]).includes(x)) || new Set(v).size !== v.length) {
        bad(at(f), `must be a non-empty list of: ${allowed.join(', ')}`);
        return dflt;
      }
      return v;
    };
    const seats = pick('seats', LOCAL_MODEL_SEATS, ['opencode']);
    const wires = pick('wires', LOCAL_MODEL_WIRES, ['chat']);
    // A CLI is served only by a backend that speaks its wire (the engine says `wire_missing` otherwise): say so here, at save.
    for (const seat of seats) {
      if (!wires.includes(LOCAL_SEAT_WIRE[seat])) bad(at('seats'), `${seat} needs a backend that speaks the ${LOCAL_SEAT_WIRE[seat]} wire: add it to wires (Test connection lists what the server answers)`);
    }
    if (typeof name === 'string' && typeof baseUrl === 'string' && Array.isArray(models)) {
      out.push({ name, baseUrl, models: models as string[], ...(key !== undefined ? { key } : {}), seats, wires });
    }
  });
  const dflts: LocalModelsDeclaration['defaults'] = {};
  if (defaults !== undefined) {
    if (!isRecord(defaults)) bad('defaults', 'must be an object { <cli>: "<backend>/<model>" }');
    else {
      for (const [cli, v] of Object.entries(defaults)) {
        if (!(LOCAL_MODEL_SEATS as readonly string[]).includes(cli)) bad('defaults', `takes one entry per CLI (one of ${LOCAL_MODEL_SEATS.join(', ')})`);
        else {
          const [b, ...m] = typeof v === 'string' ? v.split('/') : [];
          const model = m.join('/');
          const found = out.find((x) => x.name === b);
          if (found === undefined || !found.models.includes(model) || !found.seats.includes(cli as LocalModelSeat)) bad(`defaults.${cli}`, 'must be "<backend>/<model>" naming a declared model of a backend enabled for that CLI');
          else dflts[cli as LocalModelSeat] = v as string;
        }
      }
    }
  }
  return problems.length > 0 ? { problems } : { declaration: { backends: out, defaults: dflts } };
}

/** The TOML core reads (`src/local_models.rs`), from a VALID declaration. Strings are JSON-escaped, which is valid TOML for the charsets validated above. */
export function renderToml(d: LocalModelsDeclaration): string {
  const q = (s: string): string => JSON.stringify(s);
  const list = (xs: string[]): string => `[${xs.map(q).join(', ')}]`;
  const lines: string[] = ['# Rendered by wicked-crew from the Local models setting. Do not edit: it is rewritten on every change.'];
  const defs = Object.entries(d.defaults);
  if (defs.length > 0) {
    lines.push('', '[defaults]');
    for (const [cli, v] of defs) lines.push(`${cli} = ${q(v as string)}`);
  }
  for (const b of d.backends) {
    lines.push('', '[[backend]]', `name = ${q(b.name)}`, `base_url = ${q(b.baseUrl)}`, `models = ${list(b.models)}`, `seats = ${list(b.seats)}`, `wires = ${list(b.wires)}`);
    if (b.key !== undefined) lines.push(`key_env = ${q(localKeyEnv(b.name, b.baseUrl, b.key.ref))}`);
  }
  return `${lines.join('\n')}\n`;
}

export function localModelsDir(): string {
  return join(mcpStateDir(), 'local-models');
}

/** What this module last wrote into each env object (see env-settings.ts `written`): a variable with any other value is the host's, a pin. */
const written = new WeakMap<NodeJS.ProcessEnv, Map<string, string>>();
const writtenIn = (env: NodeJS.ProcessEnv): Map<string, string> => {
  let m = written.get(env);
  if (m === undefined) written.set(env, (m = new Map()));
  return m;
};

/** The host's own `WICKED_LOCAL_MODELS_FILE` (a value this module did not write), or `null`. */
export function pinnedLocalModelsFile(env: NodeJS.ProcessEnv = process.env): { env: string; value: string } | null {
  const mine = writtenIn(env);
  if (mine.has(LOCAL_MODELS_FILE_ENV) && mine.get(LOCAL_MODELS_FILE_ENV) !== env[LOCAL_MODELS_FILE_ENV]) mine.delete(LOCAL_MODELS_FILE_ENV);
  const v = env[LOCAL_MODELS_FILE_ENV];
  if (v === undefined || mine.has(LOCAL_MODELS_FILE_ENV)) return null;
  return { env: LOCAL_MODELS_FILE_ENV, value: v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) };
}

/** Writes are serialized on one promise chain: two PUTs never interleave their file and env writes. */
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(f: () => Promise<T>): Promise<T> => {
  const next = chain.then(f, f);
  chain = next.catch(() => undefined);
  return next;
};

async function atomicWrite(path: string, text: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/** The saved declaration cannot be read. The message is fixed: a file's own words can hold a pasted credential. */
/**
 * The local models each CLI is served, as the last read or published declaration says (a process-wide snapshot: one
 * declaration per daemon). The roster reads it synchronously to give a seat standing without a sign-in (crew#2165).
 */
let servedBySeat: ReadonlyMap<string, string[]> = new Map();
let blockedBySeat: ReadonlyMap<string, string[]> = new Map();
/** Whether each declared backend can be used now: it needs no key, or its key resolves. Set where the keys are resolved. */
let usableBackend: ReadonlyMap<string, boolean> = new Map();
function remember(d: LocalModelsDeclaration): void {
  const served = new Map<string, string[]>();
  const blocked = new Map<string, string[]>();
  for (const b of d.backends) {
    // An unkeyed backend is usable; a keyed one only once its key is known to resolve (unknown reads as not yet).
    const ok = b.key === undefined || usableBackend.get(b.name) === true;
    for (const seat of b.seats) {
      if (ok) served.set(seat, [...(served.get(seat) ?? []), ...b.models.map((x) => `local-${b.name}/${x}`)]);
      else blocked.set(seat, [...(blocked.get(seat) ?? []), b.name]);
    }
  }
  servedBySeat = served;
  blockedBySeat = blocked;
}
/** `local-<backend>/<model>` ids a declared local backend that can be used NOW serves to this CLI (empty = none). */
export function localModelsServing(seat: string): string[] {
  return servedBySeat.get(seat) ?? [];
}
/** The declared backends that would serve this CLI but cannot be used (their key does not resolve). */
export function localModelsBlocked(seat: string): string[] {
  return blockedBySeat.get(seat) ?? [];
}
/** Whether the declaration knows `backend` and its key does not resolve (so the engine would skip its route). */
export function localBackendBlocked(backend: string): boolean {
  return [...blockedBySeat.values()].some((names) => names.includes(backend));
}
/** Test seam: forget the snapshot. */
export function forgetLocalModels(): void {
  servedBySeat = new Map();
  blockedBySeat = new Map();
  usableBackend = new Map();
}

export class CorruptDeclarationError extends Error {
  constructor() {
    super('the saved local models declaration is not valid; fix or remove declaration.json');
  }
}

export class LocalModelsStore {
  constructor(
    private readonly secrets: SecretStore,
    private readonly dir: () => string = localModelsDir,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** The saved declaration; empty when none was saved. A file that does not parse is an error (never silently replaced by an empty one). */
  async load(): Promise<LocalModelsDeclaration> {
    let text: string;
    try {
      text = await readFile(join(this.dir(), 'declaration.json'), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        remember({ backends: [], defaults: {} });
        return { backends: [], defaults: {} };
      }
      throw e;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      // A parser's own message can quote the file: fixed words only.
      throw new CorruptDeclarationError();
    }
    const parsed = parseDeclaration(raw);
    if ('problems' in parsed) throw new CorruptDeclarationError();
    remember(parsed.declaration);
    return parsed.declaration;
  }

  /**
   * Run `work` under the one lock every write takes (the declaration file, the keychain, the TOML and the env move
   * together): `work` reads the saved declaration, may change the keychain, and returns the declaration to publish (or
   * `null` to publish nothing). If publishing fails the previous declaration and export are restored, and `work`'s
   * `undo` (a keychain write's rollback) runs, so a failed request leaves what it found.
   */
  transaction<T>(work: (current: LocalModelsDeclaration) => Promise<{ next: LocalModelsDeclaration | null; undo?: () => Promise<void>; result: T }>): Promise<T> {
    return serial(async () => {
      const current = await this.load();
      const out = await work(current);
      if (out.next === null) return out.result;
      try {
        await this.publish(out.next);
      } catch (e) {
        await out.undo?.().catch(() => undefined);
        // Back to what was committed: the old declaration, its TOML and its key variables.
        await this.publish(current).catch(() => undefined);
        throw e;
      }
      return out.result;
    });
  }

  /** Save `d` (replace, never merge), render the TOML and export the env. */
  save(d: LocalModelsDeclaration): Promise<void> {
    return this.transaction(async () => ({ next: d, result: undefined }));
  }

  /** Export the saved declaration (at boot, and after a keychain change that touches no declaration). Serialized. */
  apply(): Promise<void> {
    return serial(async () => this.applyLocked(await this.load()));
  }

  private async publish(d: LocalModelsDeclaration): Promise<void> {
    const dir = this.dir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await atomicWrite(join(dir, 'declaration.json'), `${JSON.stringify(d, null, 2)}\n`);
    remember(d);
    await this.applyLocked(d);
  }

  /**
   * Export `d`. Order matters for the engine reading concurrently (it reads the TOML, then each `key_env` it names): new
   * key variables first (a changed address or reference is a new variable name), then the TOML, then the old variables go.
   */
  private async applyLocked(d: LocalModelsDeclaration): Promise<void> {
    const dir = this.dir();
    const mine = writtenIn(this.env);
    const wanted = new Set<string>();
    const usable = new Map<string, boolean>();
    for (const b of d.backends) {
      if (b.key === undefined) {
        usable.set(b.name, true);
        continue;
      }
      const name = localKeyEnv(b.name, b.baseUrl, b.key.ref);
      wanted.add(name);
      let value: string | null = null;
      try {
        // Resolved against an env without our own generated variables: a reference can never read one.
        value = await resolveSecret(b.key.ref, this.secrets, this.envWithoutGenerated());
      } catch {
        value = null; // a locked keychain: the engine reports `key_missing` for that backend
      }
      if (mine.has(name) && mine.get(name) !== this.env[name]) mine.delete(name);
      if (this.env[name] !== undefined && !mine.has(name)) {
        usable.set(b.name, true); // the host's own variable wins
        continue;
      }
      usable.set(b.name, value !== null && value !== '');
      if (value === null || value === '') {
        delete this.env[name];
        mine.delete(name);
      } else {
        this.env[name] = value;
        mine.set(name, value);
      }
    }
    usableBackend = usable;
    remember(d);
    const dropStale = (): void => {
      for (const name of [...mine.keys()]) {
        if (name.startsWith(LOCAL_KEY_ENV_PREFIX) && !wanted.has(name)) {
          if (this.env[name] === mine.get(name)) delete this.env[name];
          mine.delete(name);
        }
      }
    };
    // The file variable: absent when nothing is declared (core reads unset as none), the host's value wins.
    if (pinnedLocalModelsFile(this.env) !== null) {
      dropStale();
      return;
    }
    if (d.backends.length === 0) {
      delete this.env[LOCAL_MODELS_FILE_ENV];
      mine.delete(LOCAL_MODELS_FILE_ENV);
      await rm(join(dir, 'local-models.toml'), { force: true });
      dropStale();
      return;
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'local-models.toml');
    await atomicWrite(file, renderToml(d));
    this.env[LOCAL_MODELS_FILE_ENV] = file;
    mine.set(LOCAL_MODELS_FILE_ENV, file);
    dropStale();
  }

  /** `env` minus every variable this module generated (never what the host set). */
  private envWithoutGenerated(): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(this.env)) if (!k.startsWith(LOCAL_KEY_ENV_PREFIX) || !writtenIn(this.env).has(k)) out[k] = v;
    return out;
  }

  /** Whether each backend's key reference resolves (booleans only, never a value). */
  async keySet(d: LocalModelsDeclaration): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    for (const b of d.backends) {
      if (b.key === undefined) continue;
      try {
        const v = await resolveSecret(b.key.ref, this.secrets, this.envWithoutGenerated());
        out[b.name] = v !== null && v !== '';
      } catch {
        out[b.name] = false;
      }
    }
    return out;
  }
}
