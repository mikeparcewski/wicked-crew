/**
 * Upstream secrets for MCP servers (DES-MCP-TOOLS-001 §5, D-2). Secrets stay in the broker.
 *
 * - The registry stores a REFERENCE only: `keychain:wicked-mcp/<account>` (the OS keychain, written
 *   by `PUT /mcp/servers/:name/secret`) or `env:<NAME>` (a variable of the daemon's own env).
 * - A value is resolved only at the moment crew itself talks to the upstream (a probe here; the
 *   broker's call path later), injected into that upstream's env or header, and scrubbed out of
 *   whatever comes back (`scrubSecrets`). No route answers it and nothing logs or writes it.
 * - macOS writes through `security -i`, with the command on STDIN, so the value is never in an
 *   argv that another process of the same user (a worker) could read with `ps`. Linux uses
 *   `secret-tool store`, which reads the value from stdin. Other platforms have no store: the
 *   secret route answers 501, and `env:` references still work.
 */

import { execFile, spawn } from 'node:child_process';

import { isGitHubLogin, parseGhAuthStatusLogins } from '../core/deliver.js';
import { ghChildEnv } from '../core/deliver-credentials.js';
import { childEnvWithBootEstateDb } from '../core/governance-store.js';
import { storedFormOf } from './inject.js';

export const KEYCHAIN_SERVICE = 'wicked-mcp';
const KEYCHAIN_PREFIX = `keychain:${KEYCHAIN_SERVICE}/`;
const ENV_PREFIX = 'env:';
const GH_CLI_PREFIX = 'gh-cli:';
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ACCOUNT_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/** What replaces a secret value anywhere it would have left the broker. */
export const SECRET_REDACTION = '[redacted:secret]';

export type SecretRef = { kind: 'keychain'; account: string } | { kind: 'env'; name: string } | { kind: 'gh-cli'; account: string };

export function keychainRef(account: string): string {
  return `${KEYCHAIN_PREFIX}${account}`;
}

/** Parse a stored reference; `null` = not a reference this broker understands. */
export function parseSecretRef(ref: string): SecretRef | null {
  if (ref.startsWith(KEYCHAIN_PREFIX)) {
    const account = ref.slice(KEYCHAIN_PREFIX.length);
    return ACCOUNT_RE.test(account) ? { kind: 'keychain', account } : null;
  }
  if (ref.startsWith(ENV_PREFIX)) {
    const name = ref.slice(ENV_PREFIX.length);
    return ENV_NAME_RE.test(name) ? { kind: 'env', name } : null;
  }
  if (ref.startsWith(GH_CLI_PREFIX)) {
    const account = ref.slice(GH_CLI_PREFIX.length);
    return isGitHubLogin(account) ? { kind: 'gh-cli', account } : null;
  }
  return null;
}

// ── The GitHub CLI's sign-in (`gh-cli:<login>`) ──────────────────────────────────────────────

export type GhCliErrorCode = 'gh_not_installed' | 'gh_signed_out' | 'gh_token_unavailable';

/** A named refusal of the gh credential. The message carries logins only — never a token or gh's own output. */
export class GhCliError extends Error {
  constructor(
    readonly code: GhCliErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function ghCliErrorOf(err: unknown): GhCliError | null {
  return err instanceof GhCliError ? err : null;
}

export interface GhRan {
  code: number | null;
  stdout: string;
  stderr: string;
  /** gh is not installed (spawn ENOENT). */
  enoent?: boolean;
}

/** Runs `gh <args>`; a seam so tests never need a real gh. */
export type GhRunner = (args: string[]) => Promise<GhRan>;

/** Bounded, no shell. An exported GH_TOKEN / GITHUB_TOKEN is dropped so it can never stand in for the pinned CLI identity. */
export const defaultGhRunner: GhRunner = (args) =>
  new Promise((resolve) => {
    execFile('gh', args, { timeout: 4_000, encoding: 'utf8', env: ghChildEnv(childEnvWithBootEstateDb(process.env)) }, (err, stdout, stderr) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'ENOENT') return resolve({ code: null, stdout: '', stderr: '', enoent: true });
      resolve({ code: err === null ? 0 : typeof code === 'number' ? code : null, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });

/**
 * The pinned account is signed in to gh, or a named refusal. Which account is gh's ACTIVE one does not matter: the
 * token is read with `--user <account>`, so it is always the pinned account's own credential, and gh's
 * machine-wide active account is never read for identity nor switched.
 */
async function requirePinnedGhAccount(account: string, gh: GhRunner): Promise<void> {
  const r = await gh(['auth', 'status', '--hostname', 'github.com']);
  if (r.enoent === true) throw new GhCliError('gh_not_installed', 'the GitHub CLI (gh) is not installed on this machine');
  const logins = parseGhAuthStatusLogins(`${r.stdout}\n${r.stderr}`);
  if (!logins.includes(account)) throw new GhCliError('gh_signed_out', `gh is not signed in to github.com as ${account}; run gh auth login as ${account}`);
}

/** The OS secret store, behind a seam so tests never touch a real keychain. */
export interface SecretStore {
  /** `false` = this platform has no store; the secret route answers 501. */
  readonly available: boolean;
  get(account: string): Promise<string | null>;
  has(account: string): Promise<boolean>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<void>;
}

export class SecretStoreError extends Error {}

/** Resolve a reference to its value, or `null` when it is unset. Never logs the value. */
export async function resolveSecret(ref: string, store: SecretStore, env: NodeJS.ProcessEnv = process.env, gh: GhRunner = defaultGhRunner): Promise<string | null> {
  const parsed = parseSecretRef(ref);
  if (parsed === null) return null;
  if (parsed.kind === 'gh-cli') {
    await requirePinnedGhAccount(parsed.account, gh);
    // The pinned account's own token, whichever account is active; read for this call only: never memoised, never
    // stored (the same command the deliver step uses).
    const r = await gh(['auth', 'token', '--hostname', 'github.com', '--user', parsed.account]);
    const token = r.stdout.trim();
    if (r.code !== 0 || token === '') throw new GhCliError('gh_token_unavailable', `gh holds no token for ${parsed.account}; run gh auth login as ${parsed.account}`);
    return token;
  }
  if (parsed.kind === 'env') {
    const value = env[parsed.name];
    return value === undefined || value === '' ? null : value;
  }
  if (!store.available) return null;
  return store.get(parsed.account);
}

/** Whether a reference resolves to a value, without reading the value where the store allows. */
export async function secretIsSet(ref: string, store: SecretStore, env: NodeJS.ProcessEnv = process.env, gh: GhRunner = defaultGhRunner): Promise<boolean> {
  const parsed = parseSecretRef(ref);
  if (parsed === null) return false;
  if (parsed.kind === 'gh-cli') {
    // Signed in as the pinned account (active or not), from `gh auth status` alone: the token is never read to answer this.
    try {
      await requirePinnedGhAccount(parsed.account, gh);
      return true;
    } catch {
      return false;
    }
  }
  if (parsed.kind === 'env') return (env[parsed.name] ?? '') !== '';
  return store.available ? store.has(parsed.account) : false;
}

// A JSON string may spell any UTF-16 unit as \uXXXX (each hex digit in either case), and a quote, a backslash, a slash
// and five controls as a two-letter escape. Encoders differ in which they use: Python's default json.dumps escapes
// everything outside space..tilde; Go's encoding/json `<`, `>`, `&`, U+2028 and U+2029; others `/` as `\/`.
const SHORT_UNESCAPE: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const HEX4 = /^[0-9a-fA-F]{4}$/;

/**
 * Take `secret` out of `text` where it is spelled with JSON escapes. One forward pass decodes the text unit by unit (a
 * backslash always opens an escape, so `\\u00e9` is a backslash then "u00e9", never "é"), the secret is found in the
 * decoded units, and the source span it came from is replaced. A match never starts or ends inside an escape, and never
 * takes an unescaped `"` (in JSON that is a string's delimiter; a secret's own quote is escaped there), so it never
 * splits an escape or a string delimiter. It is not a JSON parser: a secret that is also a bare value outside a string
 * (a number) is replaced there too, as main's plain pass does. Linear in the text; no regex, so no backtracking.
 */
function scrubEscaped(text: string, secret: string): string {
  if (!text.includes('\\')) return text;
  const units: string[] = [];
  const at: number[] = [];
  for (let i = 0; i < text.length; ) {
    at.push(i);
    if (text[i] === '\\' && i + 1 < text.length) {
      const next = text[i + 1] as string;
      const hex = text.slice(i + 2, i + 6);
      if (next === 'u' && HEX4.test(hex)) {
        units.push(String.fromCharCode(parseInt(hex, 16)));
        i += 6;
        continue;
      }
      const short = SHORT_UNESCAPE[next];
      if (short !== undefined) {
        units.push(short);
        i += 2;
        continue;
      }
    }
    units.push(text[i] as string);
    i += 1;
  }
  at.push(text.length);
  const decoded = units.join(''); // one UTF-16 unit per entry, so decoded index k is unit k
  // quotesBefore[k]: how many units before unit k are an unescaped `"` (a JSON string's own delimiter, never content).
  const quotesBefore = new Uint32Array(units.length + 1);
  for (let k = 0; k < units.length; k++) quotesBefore[k + 1] = (quotesBefore[k] as number) + (text[at[k] as number] === '"' ? 1 : 0);
  let out = '';
  let from = 0;
  for (let k = decoded.indexOf(secret); k !== -1; ) {
    const end = k + secret.length;
    if (quotesBefore[end] !== quotesBefore[k]) {
      k = decoded.indexOf(secret, k + 1);
      continue;
    }
    out += text.slice(from, at[k]) + SECRET_REDACTION;
    from = at[end] as number;
    k = decoded.indexOf(secret, end);
  }
  return out === '' ? text : out + text.slice(from);
}

/**
 * Replace every occurrence of each secret in every string of `value` (object keys included), spelled with JSON escapes
 * (`scrubEscaped`) or as written. Pure: `value` is not mutated. Empty secrets are ignored; longer secrets are replaced
 * first, so a secret that contains another is never left half-exposed.
 */
export function scrubSecrets<T>(value: T, secrets: ReadonlyArray<string>): T {
  // (crew#2011) A value sent as `encode: 'basic-user'` also takes out the stored value inside it: an upstream that
  // decodes the pair can echo it. (crew#2033) Every secret's escaped spellings go first, so a secret that ends in a
  // backslash takes its whole `\\` with it and no secret's plain pass cuts into another's escaped one. The plain pass
  // (main's own) then catches each as written in text that isn't JSON. It is not limited to escape boundaries: text
  // that isn't JSON can hold a backslash before a secret (a Windows path), and a leak outranks a broken escape.
  const inner = secrets.map(storedFormOf).filter((s): s is string => s !== null);
  const live = [...new Set([...secrets, ...inner].filter((s) => s.length > 0))].sort((a, b) => b.length - a.length);
  if (live.length === 0) return value;
  const scrubText = (text: string): string =>
    live.reduce((acc, s) => acc.split(s).join(SECRET_REDACTION), live.reduce((acc, s) => scrubEscaped(acc, s), text));
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return scrubText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, inner] of Object.entries(v as Record<string, unknown>)) out[scrubText(k)] = walk(inner);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

// ── Platform stores ──────────────────────────────────────────────────────────────────────────

interface Ran {
  code: number | null;
  stdout: string;
}

/** Spawn with an optional stdin payload and a hard timeout. Output is returned, never logged. */
function run(cmd: string, args: string[], stdin: string | null, timeoutMs = 10_000): Promise<Ran> {
  return new Promise((resolve, reject) => {
    // crew#495: the daemon's exported governance store never reaches a child crew spawns.
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: childEnvWithBootEstateDb() });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', () => undefined);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new SecretStoreError(`${cmd} could not start: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout });
    });
    child.stdin.end(stdin ?? '');
  });
}

/** Quote one argument for `security -i`'s tokenizer: double quotes, with `\` and `"` escaped. */
function securityQuote(arg: string): string {
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * The longest command line crew hands `security -i`. Its reader splits a longer input line (~4096 bytes) and runs the
 * rest as a NEW command, so the tail of a long value (a token another server minted) would be parsed as a keychain
 * command. A write whose line is longer is refused instead.
 */
export const SECURITY_LINE_MAX_BYTES = 4000;

type Runner = (cmd: string, args: string[], stdin: string | null) => Promise<Ran>;

/** macOS login keychain through `/usr/bin/security`; writes go through `-i` on stdin. */
export class MacKeychainStore implements SecretStore {
  readonly available = true;

  /** `runner`: a seam so tests never touch a real keychain. */
  constructor(private readonly runner: Runner = run) {}

  async get(account: string): Promise<string | null> {
    const r = await this.runner('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], null);
    if (r.code !== 0) return null;
    return r.stdout.replace(/\n$/, '');
  }

  async has(account: string): Promise<boolean> {
    // Without `-w` the value is not printed, and reading attributes needs no keychain prompt.
    const r = await this.runner('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account], null);
    return r.code === 0;
  }

  async set(account: string, value: string): Promise<void> {
    // One command per line: a line break in either would end it there and run the rest as a new one (the routes already
    // refuse them in a typed secret; this is the store's own guard for every writer).
    if (/[\r\n\0]/.test(account) || /[\r\n\0]/.test(value)) throw new SecretStoreError('a keychain value is one line');
    const line = ['add-generic-password', '-U', '-s', securityQuote(KEYCHAIN_SERVICE), '-a', securityQuote(account), '-w', securityQuote(value)].join(' ');
    if (Buffer.byteLength(line, 'utf8') > SECURITY_LINE_MAX_BYTES) throw new SecretStoreError(`the value is too long for the macOS keychain write (${Buffer.byteLength(value, 'utf8')} bytes)`);
    const r = await this.runner('/usr/bin/security', ['-i'], `${line}\n`);
    // `security -i` exits 0 even when a command fails; a failure prints "<command>: returned <n>".
    if (r.code !== 0 || /returned -?\d+/.test(r.stdout)) throw new SecretStoreError('the keychain refused the write');
    if (!(await this.has(account))) throw new SecretStoreError('the keychain write did not take');
  }

  async delete(account: string): Promise<void> {
    await this.runner('/usr/bin/security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account], null);
  }
}

/** Linux Secret Service through `secret-tool` (libsecret); the value goes over stdin. */
export class SecretToolStore implements SecretStore {
  readonly available = true;
  private attrs(account: string): string[] {
    return ['service', KEYCHAIN_SERVICE, 'account', account];
  }

  async get(account: string): Promise<string | null> {
    const r = await run('secret-tool', ['lookup', ...this.attrs(account)], null);
    return r.code === 0 && r.stdout !== '' ? r.stdout.replace(/\n$/, '') : null;
  }

  async has(account: string): Promise<boolean> {
    return (await this.get(account)) !== null;
  }

  async set(account: string, value: string): Promise<void> {
    const r = await run('secret-tool', ['store', `--label=${KEYCHAIN_SERVICE} ${account}`, ...this.attrs(account)], value);
    if (r.code !== 0) throw new SecretStoreError('the secret service refused the write');
  }

  async delete(account: string): Promise<void> {
    await run('secret-tool', ['clear', ...this.attrs(account)], null);
  }
}

class NoSecretStore implements SecretStore {
  readonly available = false;
  async get(): Promise<string | null> {
    return null;
  }
  async has(): Promise<boolean> {
    return false;
  }
  async set(): Promise<void> {
    throw new SecretStoreError('no OS secret store on this platform; use an env: reference');
  }
  async delete(): Promise<void> {}
}

export function platformSecretStore(platform: NodeJS.Platform = process.platform): SecretStore {
  if (platform === 'darwin') return new MacKeychainStore();
  if (platform === 'linux') return new SecretToolStore();
  return new NoSecretStore();
}
