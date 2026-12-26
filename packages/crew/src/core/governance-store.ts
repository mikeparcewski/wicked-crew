/**
 * WHERE THE GOVERNANCE STORE LIVES — and where its dead letters go (crew#495, acceptance
 * finding F-022). One pure resolution the CLI, the adapter, the diagnostics route and the tests
 * share, in the shape of `interactive/bus-location.ts`.
 *
 * # The defect
 *
 * The engine's emit seam (`wicked-apps-core::emit::emit_event`) publishes every cross-product
 * `wicked.*` event — the conformance claims and decisions the acceptance gate reads back
 * (`wicked.crew.governance.conformance_recorded`), phase transitions, the steering-rule lifecycle
 * (`wicked.estate.rule.ingested` / `.retired`), council traffic — as an EVENT node on the shared
 * estate store named by `WICKED_ESTATE_DB`. `serve` never set that variable, so on EVERY default
 * install EVERY such event dead-lettered: appended to an NDJSON outbox under the operator's HOME
 * (`~/.something-wicked/wicked-apps/emit-outbox.ndjson`), shared by every daemon on the host, with
 * no timestamp, no origin, and nothing on `/diagnostics` or the console to say so — 3,400+ entries
 * on one host while the home board asserted "Governed 100%".
 *
 * # Resolution, in order
 *
 *  1. `--governance-db` / `WICKED_CREW_GOVERNANCE_DB` — the operator's explicit choice;
 *  2. an inherited `WICKED_ESTATE_DB` — the engine's own variable, honoured as-is (pointing several
 *     daemons, or the estate MCP, at ONE shared store is exactly what it exists for);
 *  3. `<core db>.governance/governance.db` — a SIDECAR of the core db, the default. Why a sidecar
 *     and not `<state home>/governance.db`: wicked-core embeds crew's state-home registry
 *     (`tests/fixtures/state-home-subtrees.json`, core `src/state_home.rs`) as the worker Read
 *     fence and REFUSES every launch that meets a top-level entry the registry does not classify.
 *     The registry's `core.db` entry is a PREFIX claim (`file-with-sidecars`) that already covers a
 *     `core.db.governance/` directory, exactly as it covers core's own `core.db.events/` and crew's
 *     `core.db.bus/` (F-043). A new top-level name would need a byte-identical registry change in
 *     BOTH repos and a core release before one governed run could start beside it; the sidecar
 *     needs neither, and `GET /diagnostics.stores` lists it for free. The prefix claim is spelled
 *     for the DEFAULT basename: a `--db` named anything but `core.db` already puts the db itself,
 *     its `-wal`/`-shm`, core's own `<db>.events/` and crew's `<db>.bus/` outside the registry —
 *     this sidecar is no different, so a daemon that hosts governed runs keeps the default
 *     basename (the same residual `interactive/bus-location.ts` documents).
 *
 * Why NOT the core db itself: the single-writer actor holds `core.db` open, and the emit seam opens
 * its OWN connection per emit — pointing it at `core.db` would put a second writer on the actor's
 * store, the one race the single-writer design exists to rule out.
 *
 * # The dead-letter outbox
 *
 * When the store cannot be written (unopenable path, a write error) the engine spools the event to
 * the NDJSON outbox named by `WICKED_APPS_EMIT_DEADLETTER`. An explicit value in the daemon's
 * environment is honoured — it is the engine's own override, and the hermetic test harness relies
 * on it (`tests/setup/hermetic-home.ts`); otherwise the outbox is `<core db>.governance/
 * emit-outbox.ndjson` — under the state home, never under HOME, never shared by two daemons —
 * whichever store won. `GET /diagnostics` folds it (`governance.deadletters`) and raises a
 * `governance.deadletter` finding whenever it holds an entry; `wicked-crew governance replay`
 * drains it back into the store.
 *
 * # Why exporting `WICKED_ESTATE_DB` process-wide is safe
 *
 * The napi engine runs in this process and reads the variable at emit time, so `process.env` is
 * the only channel. The ONLY in-process reader is the emit seam — the actor opens its store by the
 * explicit `--db` path, every governance binding takes its path as an argument. Governed workers
 * never inherit it: core strips it from every spawn (`spawn.rs` `hardened()`, FINDING-067) and
 * re-points a worker's estate channel at the repo's OWN graph (`execute_wrapped.rs`). Crew's own
 * children that would resolve a store from it get the BOOT-TIME value back
 * ({@link childEnvWithBootEstateDb}) — the operator's instruction, not the daemon's sidecar.
 */

import { LOCAL_KEY_ENV_PREFIX } from './child-env.js';
import { readGitUrl, withoutCredentials } from './git-remote.js';
import { mkdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';

import { defaultStateHome } from '../projects/state-home.js';
import { withoutAdoCredential } from './ado-env.js';

/** The `serve` / `governance` flag naming the store explicitly. */
export const GOVERNANCE_DB_FLAG = '--governance-db';
/** The crew-side env override — the flag's environment spelling. */
export const GOVERNANCE_DB_ENV = 'WICKED_CREW_GOVERNANCE_DB';
/** The ENGINE's variable: the shared estate store `wicked-apps-core::emit::emit_event` writes to
 *  (`wicked_apps_core::ESTATE_DB_ENV`). Exported by the daemon; never typed out elsewhere. */
export const ESTATE_DB_ENGINE_ENV = 'WICKED_ESTATE_DB';
/** The ENGINE's dead-letter outbox override (`wicked_apps_core::emit::DEADLETTER_ENV`). */
export const EMIT_DEADLETTER_ENGINE_ENV = 'WICKED_APPS_EMIT_DEADLETTER';
/** The ENGINE's optional origin stamp for spooled entries (`wicked_apps_core::emit::ORIGIN_ENV`,
 *  wicked-core ≥ the release carrying crew#495's companion): copied verbatim onto every
 *  dead-letter record as `origin`, beside the engine's own `ts` (epoch ms) and `pid`. An older
 *  engine ignores it — entries then carry no timestamp, which the fold reports honestly. */
export const EMIT_ORIGIN_ENGINE_ENV = 'WICKED_APPS_EMIT_ORIGIN';

/** The ENGINE's variable naming the team store the audit shipper appends to (`wicked_apps_core::team_records::AUDIT_TEAM_DB_ENV`).
 *  It carries the database credential: this process's environment only (core strips it from every spawn). */
export const AUDIT_TEAM_DB_ENV = 'WICKED_AUDIT_TEAM_DB';

/** (crew#2155) The `<prefix>_audit` spec of the team store, only in the team profile and only for an engine that can append team
 *  records. `null` otherwise: a local daemon is unchanged and no shipper runs. */
export function auditTeamDbSpec(env: NodeJS.ProcessEnv, engineSupportsAppend: boolean): string | null {
  if (!engineSupportsAppend) return null;
  if (envValue(env, 'WICKED_RUNTIME')?.trim().toLowerCase() !== 'team') return null;
  const url = envValue(env, 'WICKED_STORE_URL')?.trim();
  return url === undefined || url === '' ? null : deriveTeamDomainSpec(url, 'audit');
}

/** The ENGINE's variable naming the team store a settled QE ledger lands on (`wicked_apps_core::team_ingest_queue::QE_TEAM_DB_ENV`).
 *  It carries the database credential, so it lives only in this process's environment (core strips it from every spawn). */
export const QE_TEAM_DB_ENV = 'WICKED_QE_TEAM_DB';

/**
 * (crew#2155) The value to export as {@link QE_TEAM_DB_ENV}: the `<prefix>_qe` schema of the team store, only in the team
 * profile and only for an engine that lands settled ledgers by itself. `null` otherwise (a local daemon is unchanged).
 */
export function qeTeamDbSpec(env: NodeJS.ProcessEnv, engineSupportsLiveIngest: boolean): string | null {
  if (!engineSupportsLiveIngest) return null;
  if (envValue(env, 'WICKED_RUNTIME')?.trim().toLowerCase() !== 'team') return null;
  const url = envValue(env, 'WICKED_STORE_URL')?.trim();
  return url === undefined || url === '' ? null : deriveTeamDomainSpec(url, 'qe');
}

/** The sidecar directory's suffix and the two files it holds. */
export const GOVERNANCE_SIDECAR_SUFFIX = '.governance';
export const GOVERNANCE_DB_FILENAME = 'governance.db';
export const EMIT_OUTBOX_FILENAME = 'emit-outbox.ndjson';

/**
 * The value of the engine's store variable when THIS PROCESS booted — the operator's instruction,
 * captured before the daemon exports its own resolution over it. Children that resolve a store from
 * the variable are handed this back ({@link childEnvWithBootEstateDb}).
 */
export const BOOT_ESTATE_DB: string | undefined = process.env[ESTATE_DB_ENGINE_ENV];

/** What decided the store — logged at boot and reported on `/diagnostics` so an operator can see which rule won. */
export type GovernanceStoreSource = 'flag' | 'env-crew' | 'env-estate' | 'team-store' | 'core-db-sidecar';
/** What decided the outbox: the engine's own override in the environment, or the sidecar default. */
export type GovernanceOutboxSource = 'env' | 'core-db-sidecar';

export interface GovernanceStoreLocation {
  /** The estate store the engine's emit seam writes to — exported as `WICKED_ESTATE_DB`. An absolute SQLite path,
   *  `:memory:` (the engine's "no shared store"), or, in the team profile on an engine that can write to Postgres
   *  (crew#2155), a `postgres://...?schema=` spec with the credential in it (the engine reads this process's
   *  environment). Any other URL spec is REFUSED at resolution ({@link GovernanceStoreError}). Never shown as it is:
   *  surfaces print {@link GovernanceStoreLocation.displayPath}. */
  dbPath: string;
  /** What operator-facing surfaces print — the boot log, the readiness line,
   *  `/diagnostics.governance.store.path`, `governance replay` output. Equal to `dbPath` for a path or `:memory:`;
   *  for a Postgres spec the credential and every parameter value but `schema`/`sslmode` are redacted
   *  ({@link redactStoreSpec}). */
  displayPath: string;
  source: GovernanceStoreSource;
  /** The dead-letter outbox — exported as `WICKED_APPS_EMIT_DEADLETTER`. */
  outboxPath: string;
  outboxSource: GovernanceOutboxSource;
  /** `<core db>.governance` — created at boot so the engine's first write never fails on a missing parent. */
  sidecarDir: string;
  /** The daemon's core db, absolute — what `governance replay --db` names to reach the SAME sidecar. */
  coreDbPath: string;
}

export interface GovernanceStoreInput {
  /** `--governance-db` (flag), or undefined. */
  flagDb?: string | undefined;
  /** `WICKED_CREW_GOVERNANCE_DB`, or undefined/empty. */
  envCrewDb?: string | undefined;
  /** An inherited `WICKED_ESTATE_DB`, or undefined/empty. */
  envEstateDb?: string | undefined;
  /** An inherited `WICKED_APPS_EMIT_DEADLETTER`, or undefined/empty. */
  envOutbox?: string | undefined;
  /** The daemon's core db path (`--db`, or the default under the state home). */
  coreDbPath: string;
  /** The daemon's cross-product bus db (`resolveCrewBus().dbPath`) — refused as a governance store too. */
  busDbPath?: string | undefined;
  /** `WICKED_RUNTIME`: `team` puts the daemon in the team profile (crew#2155), where the governance
   *  store is the team's Postgres store and a `postgres://` spec is honoured. */
  runtime?: string | undefined;
  /** `WICKED_STORE_URL`: the team store the default governance store is derived from (crew#2155). */
  teamStoreUrl?: string | undefined;
  /** Whether the linked engine's emit seam can write to Postgres (`CoreAdapter.copyGovernanceEventsSupported()`: the
   *  same engine release carries both). An older engine would dead-letter every event handed a `postgres://` store,
   *  so without this the team profile keeps the SQLite sidecar and an explicit Postgres spec is refused. Default false. */
  teamGovernanceSupported?: boolean | undefined;
}

/** A governance store the engine could not honour — a boot error, not a warning: the alternative is a
 *  daemon that dead-letters 100 % of its governance events (a URL spec on the SQLite-only emit seam)
 *  or a second writer on the actor's `core.db` / the bus db (the race the single-writer design
 *  exists to rule out). Same shape as `interactive/bus-location.ts`'s `CrewBusError`. */
export class GovernanceStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GovernanceStoreError';
  }
}

/**
 * The ONE-LINE FIX for a daemon that resolved no governance store (crew#829): what to restart it
 * with. Said wherever the missing store is reported — the `/diagnostics` finding, the replay route's
 * refusal — instead of a replay recipe: with no store there is nothing to replay into, and a bare
 * `wicked-crew governance replay <outbox>` would target the DEFAULT state home's sidecar
 * (`replayTarget`'s `--db` default), not this daemon's. `wicked-crew serve` resolves the sidecar by
 * itself, so a store-less daemon is an embedded/library boot that passed no location.
 */
export function governanceStoreFix(): string {
  return (
    `fix (one line): restart with \`wicked-crew serve ${GOVERNANCE_DB_FLAG} <durable path>\` — or export ` +
    `${GOVERNANCE_DB_ENV}=<path> — so the engine receives ${ESTATE_DB_ENGINE_ENV}; \`wicked-crew serve --db <core db>\` ` +
    `resolves <core db>${GOVERNANCE_SIDECAR_SUFFIX}/${GOVERNANCE_DB_FILENAME} on its own`
  );
}

/** The sidecar directory the daemon's governance store and outbox live in: `<core db>.governance`. */
export function governanceSidecarDir(coreDbPath: string): string {
  return `${resolve(coreDbPath)}${GOVERNANCE_SIDECAR_SUFFIX}`;
}

/** The default store: `<core db>.governance/governance.db`. */
export function governanceSidecarDb(coreDbPath: string): string {
  return join(governanceSidecarDir(coreDbPath), GOVERNANCE_DB_FILENAME);
}

/** The default outbox: `<core db>.governance/emit-outbox.ndjson`. */
export function governanceSidecarOutbox(coreDbPath: string): string {
  return join(governanceSidecarDir(coreDbPath), EMIT_OUTBOX_FILENAME);
}

/** A URL scheme of two or more characters followed by `://` — `postgres://`, `postgresql://`. A
 *  single letter before `://` is a Windows drive written with forward slashes (`C://tmp/gov.db`),
 *  which is a PATH. */
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]+:\/\//;

/** Whether a store value is a URL spec (`postgres://…`) — something the emit seam cannot open. */
export function isUrlSpec(value: string): boolean {
  return URL_SCHEME_RE.test(value);
}

/** A store spec the engine parses itself rather than a filesystem path — `:memory:`, and nothing
 *  else: the emit seam is SQLite-only, so a URL spec is refused before it gets this far. Left
 *  exactly as written, never resolved, never `mkdir`ed for. */
export function isStoreSpec(value: string): boolean {
  return value === ':memory:';
}

/** DEFENCE IN DEPTH: a value safe to print. A URL's credentials become `***` (`postgres://u:p@h/db` ->
 *  `postgres://***@h/db`) up to the LAST `@` before the query, so a password holding `@` or `/` leaves no tail;
 *  every query parameter but `schema` and `sslmode` keeps its name and loses its value (`password=***`); `:memory:`
 *  and filesystem paths are returned unchanged. It is the ONLY way a store spec is ever shown. */
export function redactStoreSpec(value: string): string {
  if (!isUrlSpec(value)) return value;
  const schemeEnd = value.indexOf('://') + 3;
  // The userinfo runs to the LAST `@` of the whole spec, so a password holding `?`, `/`, `#` or `@` leaves no tail. A `@` that
  // is really inside a query value then over-redacts (the safe direction).
  const at = value.lastIndexOf('@');
  const scheme = value.slice(0, schemeEnd);
  const rest = at < 0 ? value.slice(schemeEnd) : value.slice(at + 1);
  const shownPrefix = at < 0 ? scheme : `${scheme}***@`;
  const q = rest.indexOf('?');
  const head = q < 0 ? rest : rest.slice(0, q);
  const query = q < 0 ? '' : rest.slice(q + 1);
  if (query === '') return `${shownPrefix}${head}`;
  const shownQuery = query
    .split('&')
    .map((param) => {
      const eq = param.indexOf('=');
      const key = eq < 0 ? param : param.slice(0, eq);
      return key === 'schema' || key === 'sslmode' ? param : `${key}=***`;
    })
    .join('&');
  return `${shownPrefix}${head}?${shownQuery}`;
}

function present(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Spell an explicit store absolute AND normalized (`resolve` also folds `..` segments); relative
 *  flags land next to the cwd the operator typed them in, not wherever a later `join` happens to
 *  run. `:memory:` is untouched. */
function absoluteStore(value: string): string {
  return isStoreSpec(value) ? value : resolve(value);
}

/**
 * The CANONICAL spelling of a path that may not exist yet: the real path of its nearest existing
 * ancestor plus the remaining segments — so a symlink to `core.db` (or to its directory) compares
 * equal to `core.db` itself, which `resolve()` alone (lexical `..` folding) cannot see. Fails
 * closed: anything but "does not exist" while walking up is a {@link GovernanceStoreError}.
 */
export function canonicalPath(p: string): string {
  const abs = resolve(p);
  let existing = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(existing);
      return tail.length === 0 ? real : join(real, ...tail);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new GovernanceStoreError(`cannot canonicalize ${abs} to check it against the daemon's own stores: ${(err as Error).message}`);
      }
      const parent = dirname(existing);
      if (parent === existing) return abs; // nothing on the way to the root exists yet
      tail.unshift(basename(existing));
      existing = parent;
    }
  }
}

/** Resolve the governance store and its outbox for one daemon — pure, so two `--db` inputs can be compared. */
export function resolveGovernanceStore(input: GovernanceStoreInput): GovernanceStoreLocation {
  const sidecarDir = governanceSidecarDir(input.coreDbPath);
  const envOutbox = present(input.envOutbox);
  const outbox: Pick<GovernanceStoreLocation, 'outboxPath' | 'outboxSource'> =
    envOutbox !== undefined
      ? { outboxPath: resolve(envOutbox), outboxSource: 'env' }
      : { outboxPath: join(sidecarDir, EMIT_OUTBOX_FILENAME), outboxSource: 'core-db-sidecar' };

  const coreDbPath = resolve(input.coreDbPath);
  const busDbPath = present(input.busDbPath) !== undefined ? resolve(input.busDbPath as string) : undefined;
  const at = (dbPath: string, source: GovernanceStoreSource): GovernanceStoreLocation => ({
    dbPath,
    displayPath: redactStoreSpec(dbPath),
    source,
    sidecarDir,
    coreDbPath,
    ...outbox,
  });

  const teamProfile = present(input.runtime)?.toLowerCase() === 'team';
  const team = teamProfile && input.teamGovernanceSupported === true;
  const teamStore = teamStoreOf(present(input.teamStoreUrl));

  /** An explicit store (flag / env) must be one the engine can honour and must not be a store
   *  another writer already owns — refused loudly at boot, never silently dead-lettered. */
  const explicit = (raw: string, source: GovernanceStoreSource, how: string): GovernanceStoreLocation => {
    if (isUrlSpec(raw)) {
      // (crew#2155) The emit seam writes to a Postgres store through the engine's own opener. Only in
      // the team profile, and only a spec this daemon can vouch for: a team store URL with exactly one
      // `schema=` that is not the daemon's own graph schema or a repo graph's.
      const refusal = team
        ? teamGovernanceSpecRefusal(raw, teamStore)
        : teamProfile
          ? 'the linked engine\'s emit seam cannot write to Postgres yet (it would dead-letter every event): upgrade wicked-core-ts'
          : 'a `postgres://` governance store is honoured only in the team profile (WICKED_RUNTIME=team)';
      if (refusal !== null) {
        throw new GovernanceStoreError(
          `${how} names ${redactStoreSpec(raw)}, which cannot be the governance store: ${refusal}. ` +
            'Name a SQLite file (default: <core db>.governance/governance.db), `:memory:`, or in the team profile a ' +
            '`postgres://USER@HOST:PORT/DB?schema=<name>_governance` spec of the team database.',
        );
      }
      return at(raw.trim(), source);
    }
    const dbPath = absoluteStore(raw);
    // Compared CANONICALLY (symlinks resolved), so an alias of the core db or the bus db is caught.
    const canonical = canonicalPath(dbPath);
    if (canonical === canonicalPath(coreDbPath)) {
      throw new GovernanceStoreError(
        `${how} names the daemon's own core db (${coreDbPath}); the single-writer actor holds that store and the emit ` +
          'seam opens its own connection per emit — a second writer there is the race the design rules out. ' +
          'Name a separate SQLite file (default: <core db>.governance/governance.db).',
      );
    }
    if (busDbPath !== undefined && canonical === canonicalPath(busDbPath)) {
      throw new GovernanceStoreError(
        `${how} names the cross-product bus db (${busDbPath}), which wicked-bus owns; name a separate SQLite file ` +
          '(default: <core db>.governance/governance.db).',
      );
    }
    return at(dbPath, source);
  };

  const flagDb = present(input.flagDb);
  if (flagDb !== undefined) return explicit(flagDb, 'flag', GOVERNANCE_DB_FLAG);
  const envCrewDb = present(input.envCrewDb);
  if (envCrewDb !== undefined) return explicit(envCrewDb, 'env-crew', GOVERNANCE_DB_ENV);
  const envEstateDb = present(input.envEstateDb);
  if (envEstateDb !== undefined) return explicit(envEstateDb, 'env-estate', `an inherited ${ESTATE_DB_ENGINE_ENV}`);
  // (crew#2155) The team profile's default: the governance records are the team's, so they live in the
  // team database (a `<prefix>_governance` schema beside the graph's), not on this machine's disk.
  if (team && teamStore !== null) {
    const derived = deriveTeamGovernanceSpec(present(input.teamStoreUrl)!);
    if (derived === null) {
      // Never a silent fall back to this machine's disk: the operator names a store, or fixes the team schema.
      throw new GovernanceStoreError(
        'the team store URL (WICKED_STORE_URL) gives no usable schema to derive the governance store from; name one with `--governance-db postgres://USER@HOST:PORT/DB?schema=<name>_governance`',
      );
    }
    return at(derived, 'team-store');
  }
  return at(join(sidecarDir, GOVERNANCE_DB_FILENAME), 'core-db-sidecar');
}

/** Estate's own rule for a Postgres schema name (`PgSchema::parse`): lowercase letters, digits and `_`, not
 *  starting with a digit, at most 63 bytes, and not the reserved `pg_` prefix. A spec whose schema fails it
 *  boots and then dead-letters every event, so it is refused here. */
export function isValidPgSchema(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 63 &&
    /^[a-z_][a-z0-9_]*$/.test(name) &&
    !name.startsWith('pg_') &&
    // Never Postgres's own shared schemas: the governance store is a schema of its own.
    name !== 'public' &&
    name !== 'information_schema'
  );
}

const GOVERNANCE_SCHEMA_SUFFIX = '_governance';

/** The schema of a team domain store derived from a team store whose own schema is `schema` (crew#2155): the daemon's
 *  schema without its `_store` ending, plus `_<domain>` (`e6pg_store` + `governance` -> `e6pg_governance`, `qe` ->
 *  `e6pg_qe`); no schema -> `wicked_<domain>`. The prefix is cut so the suffix always fits in 63 bytes. `null` when no
 *  valid schema other than the daemon's own can be made. */
export function teamDomainSchema(schema: string | null, domain: string): string | null {
  const suffix = `_${domain}`;
  const stem = schema === null ? 'wicked' : schema.replace(/_?store$/, '') || 'wicked';
  const prefix = stem.slice(0, 63 - suffix.length).replace(/_+$/, '') || 'wicked';
  const derived = `${prefix}${suffix}`;
  return isValidPgSchema(derived) && derived !== schema ? derived : null;
}

/** {@link teamDomainSchema} for the governance store. */
export function teamGovernanceSchema(schema: string | null): string | null {
  return teamDomainSchema(schema, GOVERNANCE_SCHEMA_SUFFIX.slice(1));
}

/** `raw` (a team store URL, password and all) with its `schema` replaced by the `domain` schema, or `null` when it
 *  does not parse as a team store or no schema can be derived. The credential stays in the URL: it is the engine's own
 *  channel (read in this process, stripped from every spawn) and is redacted at every display. */
export function deriveTeamDomainSpec(raw: string, domain: string): string | null {
  const parsed = parseStoreUrl(raw.trim(), null);
  if (parsed === null) return null;
  const schema = teamDomainSchema(parsed.schema, domain);
  if (schema === null) return null;
  const [head, query] = raw.trim().split('?', 2) as [string, string | undefined];
  const kept = (query ?? '').split('&').filter((p) => p !== '' && !p.startsWith('schema='));
  return `${head}?${[...kept, `schema=${schema}`].join('&')}`;
}

/** {@link deriveTeamDomainSpec} for the governance store. */
export function deriveTeamGovernanceSpec(raw: string): string | null {
  return deriveTeamDomainSpec(raw, 'governance');
}

/** Why `raw` cannot be this team daemon's governance store, or `null` when it can: it must parse as a
 *  team store URL (no unknown parameter, a port, a user), carry exactly one `schema`, and that schema must not
 *  be the daemon's own store schema when both name the same database. */
function teamGovernanceSpecRefusal(raw: string, teamStore: ReturnType<typeof teamStoreOf>): string | null {
  const parsed = parseStoreUrl(raw.trim(), null);
  if (parsed === null) return 'it is not a valid team store URL (`postgres://USER[:PASSWORD]@HOST:PORT/DB?schema=<name>`; only `schema` and `sslmode` parameters)';
  if (parsed.schema === null) return 'it names no `schema` (the governance store needs its own, e.g. `<prefix>_governance`)';
  if (!isValidPgSchema(parsed.schema)) return 'its schema is not a valid Postgres schema name for the store (lowercase letters, digits and `_`, not starting with a digit or `pg_`, at most 63 bytes)';
  // One credential per daemon: it is exported to this process's environment, so a separate one would reach every
  // child that inherits it. The spec carries the team store's password or none.
  if (teamStore !== null && parsed.password !== null && parsed.password !== teamStore.password) {
    return 'it carries a different credential than WICKED_STORE_URL (the governance store uses the daemon\'s own team store credential)';
  }
  // The same database and schema by ANY role or sslmode: the guard is about where the records land, not who writes them.
  if (teamStore !== null && parsed.location === teamStore.location && parsed.schema === teamStore.schema) {
    return `its schema \`${parsed.schema}\` is the daemon's own team store schema; give the governance store a schema of its own`;
  }
  return null;
}

/**
 * Hand the resolved location to the engine: export the two engine variables into `env` and create
 * the sidecar directory (the engine's SQLite open does not create a missing parent, and a spool
 * into a missing directory is a dead letter that itself fails). Called ONCE per daemon, before the
 * engine exists (`CoreAdapter`'s constructor) — the emit seam reads the variables at emit time,
 * so nothing needs a restart. A library boot that never resolves a location exports nothing, and
 * the hermetic test arming stays exactly as it was.
 */
export function applyGovernanceStoreEnv(
  location: GovernanceStoreLocation,
  env: NodeJS.ProcessEnv = process.env,
): void {
  mkdirSync(location.sidecarDir, { recursive: true });
  if (!isStoreSpec(location.dbPath) && !isUrlSpec(location.dbPath)) mkdirSync(dirname(location.dbPath), { recursive: true });
  mkdirSync(dirname(location.outboxPath), { recursive: true });
  env[ESTATE_DB_ENGINE_ENV] = location.dbPath;
  env[EMIT_DEADLETTER_ENGINE_ENV] = location.outboxPath;
}

/**
 * The origin stamp the engine copies onto every dead-letter record — WHICH daemon spooled it, so a
 * record read months later in a drained outbox still says where it came from. Human-readable on
 * purpose; the port is appended once the daemon has bound (the engine reads the variable at emit
 * time, so the update is seen by the next spool).
 */
export function emitOrigin(fields: { version: string; pid: number; coreDbPath: string; port?: number | undefined }): string {
  const port = fields.port !== undefined ? ` port=${fields.port}` : '';
  return `wicked-crew@${fields.version} serve pid=${fields.pid}${port} db=${resolve(fields.coreDbPath)}`;
}

/** Export the origin stamp for the engine. */
export function applyEmitOrigin(origin: string, env: NodeJS.ProcessEnv = process.env): void {
  env[EMIT_ORIGIN_ENGINE_ENV] = origin;
}

/**
 * The environment for EVERY child crew spawns (git, uv, the estate CLI and MCP, the deliver shell,
 * the interactive bridge, the OS opener, `ps`/`lsof`): the daemon's exported governance store is the
 * in-process engine's business and nobody else's. `WICKED_ESTATE_DB` goes back to whatever the
 * process booted with — the operator's explicit store, or nothing (a newer estate binary handed the
 * daemon's `governance.db` as its graph store could migrate the file's schema past what the engine's
 * vendored store opens) — and crew's own override `WICKED_CREW_GOVERNANCE_DB`, needed only at
 * resolution, is dropped outright. The raw Azure DevOps credential is dropped too (crew#1843): only the two children
 * that mint a header ask for it back (`withAdoCredential`). Governed workers are covered separately by core's
 * `hardened()`.
 */
export function childEnvWithBootEstateDb(
  env: NodeJS.ProcessEnv = process.env,
  bootValue: string | undefined = BOOT_ESTATE_DB,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  // A URL spec carries a database credential: never handed to a child (crew#2155).
  if (bootValue === undefined || isUrlSpec(bootValue)) delete out[ESTATE_DB_ENGINE_ENV];
  else out[ESTATE_DB_ENGINE_ENV] = bootValue;
  delete out[GOVERNANCE_DB_ENV];
  delete out[AUDIT_TEAM_DB_ENV];
  delete out[QE_TEAM_DB_ENV];
  // (core#2204) The keys of the local model servers, resolved into this process for the in-process engine, reach no crew child.
  for (const k of Object.keys(out)) if (k.startsWith(LOCAL_KEY_ENV_PREFIX)) delete out[k];
  // (crew#1843) Nor the daemon's raw Azure DevOps credential: the engine in this process reads it, no crew child does but
  // the two that mint a header from it, and they ask for it back by name (`withAdoCredential`, ado-env.ts).
  return withoutAdoCredential(out);
}

/** The canonical remote key used by Estate's per-repo schema rule, never a daemon-local repo id. */
export function estateRepoKey(remote: string | null | undefined): string | null {
  if (!remote) return null;
  // Git's SSH aliases name the same transport. All other identity decisions use Crew's
  // existing remote rule (including account-relative SCP paths and known-host case folding).
  const raw = withoutCredentials(remote).replace(/^(?:git\+ssh|ssh\+git):/i, 'ssh:');
  const parsed = readGitUrl(raw);
  return parsed.ok ? parsed.key : null;
}

/** Classify and normalize together so a PG pin cannot later be forwarded as a filename.
 * Local filename bytes (including whitespace) remain significant. */
export function classifyEstateStore(spec: string): { spec: string; postgres: boolean } {
  const trimmed = spec.trim();
  const postgres = /^postgres(?:ql)?:\/\//i.test(trimmed);
  return { spec: postgres ? trimmed : spec, postgres };
}

export function isPostgresStore(spec: string): boolean {
  return classifyEstateStore(spec).postgres;
}

function requireLowercasePgScheme(spec: string): void {
  if (!spec.startsWith('postgres://') && !spec.startsWith('postgresql://')) {
    throw new Error('an Estate Postgres store URL must use lowercase postgres:// or postgresql://');
  }
}

/** Like pg_spec.rs query_pairs: decode query keys only, without imposing WHATWG host syntax
 * on libpq's empty-host / multi-host URLs or reserializing the operator's connection options. */
export function hasExplicitPgSchema(spec: string): boolean {
  if (spec.includes('#')) throw new Error('a Postgres store spec cannot carry a # fragment (percent-encode it as %23)');
  const at = spec.indexOf('?');
  return at >= 0 && new URLSearchParams(spec.slice(at + 1)).has('schema');
}

/** Same rule as wicked-estate-store pg_spec.rs PgSchema::for_store(Graph, repo). */
export function estateGraphSpec(spec: string, repoKey?: string | null): string {
  const selected = classifyEstateStore(spec);
  if (!selected.postgres) {
    if (isUrlSpec(spec.trim())) throw new Error('an Estate graph URL must use postgres:// or postgresql://');
    return selected.spec;
  }
  spec = selected.spec;
  requireLowercasePgScheme(spec);
  // Explicit means explicit, including an invalid/duplicate schema for Estate to refuse.
  if (hasExplicitPgSchema(spec)) return spec;
  // Rust str::trim uses Unicode White_Space (includes U+0085; excludes U+FEFF).
  const key = repoKey?.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
  if (!key) throw new Error('a Postgres graph without ?schema= needs a repository with a canonical git remote');
  const hash = createHash('sha1').update(key, 'utf8').digest('hex').slice(0, 8);
  const slug = key.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase().slice(0, 40).replace(/^_+|_+$/g, '');
  const schema = `estate_graph__${slug ? `${slug}_` : ''}${hash}`;
  return `${spec}${spec.includes('?') ? '&' : '?'}schema=${schema}`;
}

/** A URL user (core's `is_url_part(user, "-._~")`): 1+ of these bytes or well-formed `%XX` escapes. */
const URL_USER = /^(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+$/;
/** A URL password (core's `is_url_part(p, "-._~!$&'()*+,;=")`). */
const URL_PASSWORD = /^(?:[A-Za-z0-9._~!$&'()*+,;=-]|%[0-9A-Fa-f]{2})+$/;

/** A part {@link URL_USER} or {@link URL_PASSWORD} accepted, its `%XX` escapes decoded; null when that is not UTF-8 or holds a NUL. */
function percentDecoded(s: string): string | null {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '%') {
      bytes.push(Number.parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(s.charCodeAt(i));
  }
  try {
    const out = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes));
    return out.includes('\0') ? null : out;
  } catch {
    return null;
  }
}

/** The schemas estate names repo code graphs (`PgSchema::for_store(Graph, repo)`). */
const REPO_GRAPH_SCHEMA = /^estate_graph__[a-z0-9_]+$/;
const SSL_MODES = new Set(['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full']);

/**
 * (core#2173) This daemon's team store, read from `WICKED_STORE_URL` exactly as core's `TeamStore::parse` reads it
 * (wicked-apps-core): `postgres://USER[:PASSWORD]@HOST:PORT/DB[?schema=…][&sslmode=…]`. `null` in local mode and
 * for any other Postgres URL (core refuses those whole, and then hands no team graph either). `shownBase` is the URL
 * without its password and without the daemon's own `schema`: the prefix of every repo graph spec core hands out.
 * `identity` is where it connects, spelled one way (crew#2132 review): either scheme, the host in lower case (an IPv6
 * literal canonical), the port as a number and the user decoded, so equivalent spellings of one store compare equal. `password` is decoded and never shown.
 */
export function teamStoreOf(raw: string | undefined): { shownBase: string; identity: string; password: string | null; schema: string | null; location: string } | null {
  // Core's `TeamStore::parse` requires the port, so a daemon URL's effective port is always the one it spells.
  return parseStoreUrl(raw, null);
}

/** {@link teamStoreOf}'s parse. `omittedPort` is the port a URL without one connects to; `null` refuses such a URL. */
function parseStoreUrl(raw: string | undefined, omittedPort: number | null): { shownBase: string; identity: string; password: string | null; schema: string | null; location: string } | null {
  if (raw === undefined) return null;
  const at = raw.indexOf('://');
  const scheme = at < 0 ? '' : raw.slice(0, at);
  if (scheme !== 'postgres' && scheme !== 'postgresql') return null;
  const rest = raw.slice(at + 3);
  const q = rest.indexOf('?');
  const head = q < 0 ? rest : rest.slice(0, q);
  const query = q < 0 ? null : rest.slice(q + 1);
  const userAt = head.indexOf('@');
  if (userAt < 0) return null;
  const userinfo = head.slice(0, userAt);
  const hostPath = head.slice(userAt + 1);
  const colon = userinfo.indexOf(':');
  const user = colon < 0 ? userinfo : userinfo.slice(0, colon);
  const rawPassword = colon < 0 ? null : userinfo.slice(colon + 1);
  if (!URL_USER.test(user) || percentDecoded(user) === null) return null;
  let password: string | null = null;
  if (rawPassword !== null) {
    if (!URL_PASSWORD.test(rawPassword)) return null;
    password = percentDecoded(rawPassword);
    if (password === null) return null;
  }
  const slash = hostPath.indexOf('/');
  if (slash < 0) return null;
  const authority = hostPath.slice(0, slash);
  const db = hostPath.slice(slash + 1);
  const portAt = authority.endsWith(']') ? -1 : authority.lastIndexOf(':');
  if (portAt < 0 && omittedPort === null) return null;
  const host = portAt < 0 ? authority : authority.slice(0, portAt);
  const port = portAt < 0 ? String(omittedPort) : authority.slice(portAt + 1);
  const ipv6 = /^\[[0-9A-Fa-f:.]+\]$/.test(host);
  if (!ipv6 && !/^[A-Za-z0-9.-]+$/.test(host)) return null;
  if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(db)) return null;
  let schema: string | null = null;
  let sslmode: string | null = null;
  for (const param of query === null ? [] : query.split('&')) {
    const eq = param.indexOf('=');
    const key = eq < 0 ? param : param.slice(0, eq);
    const value = eq < 0 ? '' : param.slice(eq + 1);
    if (key === 'schema' && /^[a-z0-9_]+$/.test(value) && schema === null) schema = value;
    else if (key === 'sslmode' && SSL_MODES.has(value) && sslmode === null) sslmode = value;
    else return null;
  }
  if (schema !== null && schema.startsWith('estate_graph__')) return null;
  const tail = `/${db}${sslmode === null ? '' : `?sslmode=${sslmode}`}`;
  // An IPv6 literal in its canonical form (WHATWG URL compresses it), the port as a number: one spelling per place.
  const where = `${ipv6 ? canonicalIpv6(host) : host.toLowerCase()}:${Number(port)}`;
  return { shownBase: `${scheme}://${user}@${authority}${tail}`, identity: `${percentDecoded(user)!}@${where}${tail}`, password, schema, location: `${where}/${db}` };
}

/** `[0:0:0:0:0:0:0:1]` and `[::1]` are one address; a literal URL cannot parse keeps its own (lower-case) text. */
function canonicalIpv6(host: string): string {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return host.toLowerCase();
  }
}

/**
 * (core#2173, D5) The password for an estate child handed the repo graph `spec`: this daemon's team store password,
 * and only when `spec` is one of that store's repo graph handles exactly as core writes them (its credential-free
 * URL, then `schema=estate_graph__…`), so a stale, foreign or edited spec never receives it. `null` otherwise.
 */
export function teamGraphPassword(spec: string, env: NodeJS.ProcessEnv): string | null {
  const team = teamStoreOf(daemonStoreUrl(env));
  if (team === null || team.password === null) return null;
  const prefix = `${team.shownBase}${team.shownBase.includes('?') ? '&' : '?'}schema=`;
  return spec.startsWith(prefix) && REPO_GRAPH_SCHEMA.test(spec.slice(prefix.length)) ? team.password : null;
}

/** Crew's auth runtime is not an Estate store selector. The caller owns the graph explicitly;
 * no-repo callers use :memory:, and domain store pins keep their independent resolutions.
 * (core#2173) A repo graph on this daemon's team store also gets `PGPASSWORD` ({@link teamGraphPassword}): core
 * hands the graph credential-free, and estate reads the password from there.
 * (crew#2132) On a team daemon, a child with any `WICKED_*` Postgres URL off that store gets no `PGPASSWORD` at all:
 * neither the derived one nor one crew inherited, which would otherwise be offered to the foreign host. */
export function estateChildEnv(env: NodeJS.ProcessEnv, graph = ':memory:', repoKey?: string | null): NodeJS.ProcessEnv {
  const out = childEnvWithBootEstateDb(env);
  for (const key of Object.keys(out)) {
    if (['WICKED_RUNTIME', 'WICKED_STORE_URL', ESTATE_DB_ENGINE_ENV].includes(key.toUpperCase())) delete out[key];
    else if (['WICKED_MEMORY_DB', 'WICKED_KNOWLEDGE_DB', 'WICKED_XEDGE_DB'].includes(key.toUpperCase()) && out[key] !== undefined) {
      const selected = classifyEstateStore(out[key]!);
      if (selected.postgres) requireLowercasePgScheme(selected.spec);
      out[key] = selected.spec;
    }
  }
  const spec = estateGraphSpec(graph, repoKey);
  out[ESTATE_DB_ENGINE_ENV] = spec;
  // Temporary compatibility pin: current Estate ignores STORE_URL without team runtime.
  // The identical legacy DB env selects PG (or its explicit refusal), never an empty graph.
  // Remove the legacy PG pin once Estate's independent STORE_URL selector is available.
  if (isPostgresStore(spec)) out['WICKED_STORE_URL'] = spec;
  const team = teamStoreOf(daemonStoreUrl(env));
  if (team === null) return out;
  const foreign = postgresUrlsOffStore(out, team);
  if (foreign.length > 0) {
    const inherited = Object.keys(out).filter((key) => key.toUpperCase() === 'PGPASSWORD');
    for (const key of inherited) delete out[key];
    if (inherited.length > 0) noteInheritedPasswordWithheld(foreign);
    return out;
  }
  const password = teamGraphPassword(spec, env);
  if (password !== null) out['PGPASSWORD'] = password;
  return out;
}

/** The daemon's `WICKED_STORE_URL` in `env`. */
function daemonStoreUrl(env: NodeJS.ProcessEnv): string | undefined {
  return envValue(env, 'WICKED_STORE_URL');
}

/** A variable in `env`. On Windows it is found in any case, as the OS, core and estate find it: a copied environment
 * is a plain object whose keys keep their own spelling (crew#2132 review). */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const exact = env[name];
  if (exact !== undefined || process.platform !== 'win32') return exact;
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/**
 * The port a Postgres URL without one connects to in the child (crew#2137 R-B r1): the child's `PGPORT` when it is a
 * port number, else 5432. Estate connects through SQLx, and sqlx-postgres 0.8.6 starts every URL from
 * `PgConnectOptions::new_without_pgpass()` (`src/options/mod.rs:56-60`: `var("PGPORT")`, parsed as `u16`, else 5432)
 * and overrides the port only when the URL has one (`src/options/parse.rs:9,20-22`), as libpq does.
 */
function omittedPortIn(env: NodeJS.ProcessEnv): number {
  const pgport = envValue(env, 'PGPORT');
  // Rust's `u16::from_str`: ASCII digits with an optional leading `+`, at most 65535.
  if (pgport === undefined || !/^\+?[0-9]+$/.test(pgport)) return 5432;
  const port = Number(pgport);
  return port <= 65535 ? port : 5432;
}

let inheritedPasswordNoted = false;

/** Said once per process, by variable name only (crew#2132): the pins come from the daemon's environment, which does
 * not change, and estate children start on every graph read. */
function noteInheritedPasswordWithheld(foreign: readonly string[]): void {
  if (inheritedPasswordNoted) return;
  inheritedPasswordNoted = true;
  console.warn(
    `[crew] PGPASSWORD is not passed to estate children whose ${foreign.join(', ')} names a Postgres store other than this daemon's team store (WICKED_STORE_URL); give that store its own credential`,
  );
}

/** Test seam: the once-per-process note above. */
export function resetInheritedPasswordNoteForTest(): void {
  inheritedPasswordNoted = false;
}

/**
 * `PGPASSWORD` is a process-wide default: every Postgres connection the child opens without its own password uses it,
 * so a child keeps one only when EVERY Postgres URL in a `WICKED_*` variable of the child (the graph, any domain store
 * pin: the stores estate opens) is on this daemon's own team store (xreview r1, crew#2132). The names of the others: a
 * pin on another store, or one that does not parse. A pin is on the store when it connects to the same place (the
 * same `identity`: an equivalent spelling counts, and a pin without a port connects to {@link omittedPortIn}). A repo graph counts when it is one of that store's repo graph
 * handles as core writes them. Other programs' variables (`DATABASE_URL`) are not estate's and do not count.
 */
function postgresUrlsOffStore(out: NodeJS.ProcessEnv, team: { shownBase: string; identity: string }): string[] {
  const graphPrefix = `${team.shownBase}${team.shownBase.includes('?') ? '&' : '?'}schema=`;
  const omittedPort = omittedPortIn(out);
  return Object.entries(out)
    .filter(([key, value]) => {
      if (value === undefined || !key.toUpperCase().startsWith('WICKED_') || !/^\s*postgres(?:ql)?:/i.test(value)) return false;
      const url = value.trim();
      const onStore = parseStoreUrl(url, omittedPort)?.identity === team.identity || (url.startsWith(graphPrefix) && REPO_GRAPH_SCHEMA.test(url.slice(graphPrefix.length)));
      return !onStore;
    })
    .map(([key]) => key)
    .sort();
}

/**
 * Where a PRE-FIX engine dead-lettered under HOME — `<HOME | USERPROFILE>/.something-wicked/
 * wicked-apps/emit-outbox.ndjson`, the engine's own default (`emit.rs` `deadletter_path()`), spelled
 * here only so the daemon can TELL the operator it exists (a boot warning and a `/diagnostics`
 * finding with the replay command). Crew never writes it. `null` when no home resolves.
 */
export function legacyHomeOutboxPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const home = present(env['HOME']) ?? present(env['USERPROFILE']);
  if (home === undefined) return null;
  return join(home, '.something-wicked', 'wicked-apps', EMIT_OUTBOX_FILENAME);
}

/**
 * Whose dead letters the HOME outbox holds, as far as THIS daemon can tell (F-2R2-006).
 *
 *  - `'own'`  — this daemon runs in the DEFAULT state home of the HOME the outbox was found under
 *               (`<HOME>/.wicked-crew`), so the pre-fix daemons that spooled there were its own
 *               earlier versions: the outbox is its prior outbox, and replaying it into this
 *               daemon's store is the repair.
 *  - `'host'` — this daemon runs in an ISOLATED state home (`--db` elsewhere, a fresh rig, a test
 *               harness). A pre-fix engine wrote under HOME regardless of which daemon it served,
 *               so the file is shared by every daemon on the host and CANNOT be attributed to this
 *               one — it may hold other daemons' dead letters, or (for an isolated daemon that ran
 *               since before the fix) some of its own, and nothing in the file says which (the
 *               post-fix `origin` stamp, `emitOrigin`, would — a fold over it is the follow-up).
 *               Reporting it as a warning with a replay recipe would import a stranger's governance
 *               events into this store; it is reported at info with the read-only inspect recipe.
 *
 * `coreDbPath` `null` (no store resolved) is `'host'`: with no state home there is nothing to
 * attribute the file to. Pure — the HOME is read off the outbox path itself
 * (`<HOME>/.something-wicked/wicked-apps/<file>`), never off the process environment.
 */
export type LegacyOutboxScope = 'own' | 'host';
export function legacyOutboxScope(coreDbPath: string | null, legacyOutboxPath: string): LegacyOutboxScope {
  if (coreDbPath === null) return 'host';
  const home = dirname(dirname(dirname(resolve(legacyOutboxPath))));
  return dirname(resolve(coreDbPath)) === resolve(defaultStateHome(home)) ? 'own' : 'host';
}
