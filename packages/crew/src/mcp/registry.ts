/**
 * The MCP tools registry (DES-MCP-TOOLS-001 §5, §8; slice S2): register upstream MCP servers,
 * keep their tool lists honest, and hold their secrets out of every response.
 *
 * - **Preview, then save.** `preview` probes the server and answers its tools with their classes
 *   and a `previewHash` over the exact config and tool schemas it saw. `save` takes ONLY that hash
 *   and registers what the preview showed. A save without a hash, or with one this daemon did not
 *   issue (or issued more than {@link PREVIEW_TTL_MS} ago), is refused, so nothing is registered
 *   that the operator did not see.
 * - **Tool diff.** `test` probes a registered server again and records the difference. A tool
 *   whose schema hash changed, and a tool the server added, is `unregistered` (D-5 denies it)
 *   until it is previewed and saved again. A tool the server dropped is `gone`: kept, never
 *   deleted, so old call records still resolve. Health turns `failing` after 3 consecutive
 *   failed probes.
 * - **Secrets.** Only a reference is stored. A value is resolved just for the probe and scrubbed
 *   from its result (`probe.ts`).
 *
 * (DES-KNOWLEDGE-DATA-001 §5, the ONE registry) Every entry has an immutable `id`. A Postgres source
 * is stored as Toolbox's own source document (`kind: 'toolbox-source'`), and {@link configOf} is the
 * read-path projection that gives every consumer the K1 `kind: 'sql'` config it always read. A K1
 * record is mapped on read, as descriptor version 1, only when the mapping keeps its descriptor hash;
 * a save writes version 2. Each tool carries a reviewed disclosure class. Answers have a full view
 * (human operators) and an agent-safe projection ({@link agentServerView}). Every write keeps the
 * generation it replaces; {@link McpRegistry.restore} brings one back and fails closed.
 */

import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { join } from 'node:path';

import type {
  AddressConfirmationDetail,
  McpAuthConfig,
  McpAuthState,
  McpDiscoveredServer,
  McpGhCliState,
  McpPreviewResponse,
  McpRestEgress,
  McpRestMapping,
  McpServer,
  McpServersResponse,
  McpServerTestResponse,
  McpTool,
  McpToolAnnotations,
  McpToolClass,
  McpToolDiff,
  McpToolStatus,
  McpUpstreamKind,
  McpServerAgentView,
  McpRegistryRestoreResponse,
  TrackerLink,
} from '../core/types.js';
import { agentAccessOf, effectiveDisclosure, effectiveReadAccepted, hasPmMarker, legacyEntryId, PM_SYSTEMS_REGISTERED, pmOf, type PmSystem, proposedDisclosure, type ToolboxSourceEntry, type ToolDisclosure, type ToolDisclosureClass, trackersOf } from '../knowledge/registry/entry.js';
import { bindingFor, bindingInForce, bindingOnSave, profileFor } from '../knowledge/trackers/bindings.js';
import { PROJECTION_UNKNOWN, type TrackerProjectionLookup, trackerLinkViews } from '../knowledge/trackers/view.js';
import { checkSourceDocument, DeploymentPolicyError, policyVersionOf } from '../knowledge/registry/policy.js';
import { canonicalJson, deriveToolClass, effectiveToolClass, APPS_SERVER, ESTATE_SERVER, type HashedRestTarget, type HashedToolShape, MCP_SERVER_NAME_RE, mcpSubject, parseMcpSubject, sha256Hex, toolSchemaHash } from './classify.js';
import { envFingerprint } from './env.js';
import type { McpUpstreamConfig, ProbedTool, ProbeResult, Prober } from './probe.js';
import { type EstateTombstone, GENERATIONS_KEPT, type McpRegistryFile, type McpRegistryStore, type McpServerRecord, type McpToolRecord } from './registry-store.js';
import { restTarget } from './rest.js';
import { type AddressPolicy, addressPolicyOf, classifyAddress, type DialOptions, exactRangesFor, NO_CONFIRMATION } from '../sources/dialer.js';
import { CREW_SOURCE, type SourceDescription, sourceDescriptorHash, sqlFromToolboxEntry, toolboxEntryFromSql } from '../sources/kinds.js';
import { SourceCatalogStore, type StoredDescription } from '../sources/store.js';
import { ghAccountState } from '../core/deliver-credentials.js';
import { injectedSecret } from './inject.js';
import { checkRestReachable } from './rest.js';
import { McpOAuth, mcpOAuthErrorOf, parseOAuthStored } from './oauth.js';
import { ghCliErrorOf, type GhRunner, KEYCHAIN_SERVICE, keychainRef, parseSecretRef, resolveSecret, secretIsSet, type SecretStore } from './secrets.js';

/** How long a preview can be saved. */
export const PREVIEW_TTL_MS = 15 * 60 * 1000;
/** At most this many previews are held; the oldest is dropped first. */
const PREVIEW_CACHE_MAX = 64;
/** Consecutive failed probes before a server's health reads `failing`. */
export const HEALTH_FAILING_AFTER = 3;

/** A refusal the routes map to a status code. */
/** The fields a refusal carries beside its words: an address to confirm, or (crew#1514) a rename's apps or subjects. */
export type McpRegistryErrorDetail = AddressConfirmationDetail & { apps?: Array<{ slug: string; name: string }>; subjects?: string[]; rules?: string[] };

export class McpRegistryError extends Error {
  constructor(
    // 500: the registry and the OS secret store disagree and crew could not reconcile them
    // (crew#719, `secret_orphaned`) — the message names what was left behind.
    readonly status: 400 | 403 | 404 | 409 | 500 | 501 | 502 | 503,
    readonly code: string,
    message: string,
    /** (DES-APPS-001 §5.2) Fuller words that hold a source's own text: answered to a HUMAN only. */
    readonly humanMessage?: string,
    readonly detail: McpRegistryErrorDetail = {},
  ) {
    super(message);
  }
}

/** What the registry holds for one brokered call's subject. */
export interface McpCallTarget {
  config: McpUpstreamConfig;
  /** A `rest` tool's request mapping (slice S5a); `null` for an MCP server's tool. */
  rest: McpRestMapping | null;
  annotations: McpToolAnnotations | null;
  classOverride: McpToolClass | null;
  /** The tool's saved schema hash (`null`: never registered, or no such tool). */
  schemaHash: string | null;
  /** (DES-KNOWLEDGE-DATA-001 §7.1) The tool's disclosure class in force; `null` = none reviewed (unavailable to agents). */
  disclosure: ToolDisclosureClass | null;
  /** The registry entry's immutable id. */
  id: string;
  registered: boolean;
  /**
   * (G2) The tool is a `rest` tool saved before its hash covered the server's target (or whose
   * target was changed outside a save): refused until the operator previews and saves it again.
   */
  resaveRequired: boolean;
  /** (DES-PM-001 §3) The server is a PM entry: its calls are the data gate's, never the plain upstream path. */
  pm?: boolean;
}

/** A registered, enabled tool, as the tool list judges it (`callableTools`). */
export interface McpCallableTool {
  server: string;
  /** The registry entry's immutable id. */
  id: string;
  tool: string;
  kind: McpUpstreamKind;
  /** (DES-KNOWLEDGE-DATA-001 §7.1) The tool's disclosure class in force; `null` = none reviewed. */
  disclosure: ToolDisclosureClass | null;
  annotations: McpToolAnnotations | null;
  classOverride: McpToolClass | null;
  description: string | null;
  inputSchema: Record<string, unknown> | null;
}

/** A kept generation read, normalized and validated once ({@link McpRegistry.planRestore}). */
export interface RestorePlan {
  readonly generation: number;
  /**
   * The generation's servers, validated, with every source's switches already off. Their `enabled` is still the
   * generation's: the commit ({@link McpRegistry.restore}) disables a server whose secret does not resolve then.
   */
  readonly servers: readonly McpServerRecord[];
  readonly queryReset: readonly string[];
  readonly writesReset: readonly string[];
}

interface HeldPreview {
  config: McpUpstreamConfig;
  tools: Array<ProbedTool & { schemaHash: string }>;
  expiresAt: number;
  /**
   * (crew#719) The secret this preview was PROBED with, held in memory for the preview's TTL and
   * committed to the OS store by `save`, beside the registry row. `null` = the caller staged none
   * (an unauthenticated server, an `env:` reference, or a re-save of a secret already stored).
   *
   * It is never written to the registry file, answered by a route, logged or audited — the same
   * rule as every other secret value in this module. A preview that expires takes it with it.
   */
  secret: string | null;
  /** (G2) A `rest` preview's egress; `null` for an MCP server. */
  egress: McpRestEgress | null;
  /** (DES-APPS-001 §5.1) A `sql`/`graphql` preview's describe; `null` otherwise. */
  source: SourceDescription | null;
  /**
   * (crew#2047) The saved entry this preview was taken against: its immutable `id` and its `updatedAt` (which every
   * operator edit moves; a health test does not), or `null` when nothing was saved under the name. A save refuses
   * (409 `server_changed`) once the entry differs, so a replayed config never lands over a newer save.
   */
  base: SavedRevision | null;
}

/** (crew#2047) The revision of a saved entry a preview was taken against. */
interface SavedRevision {
  id: string;
  updatedAt: string;
}

const revisionOf = (s: McpServerRecord | undefined): SavedRevision | null => (s === undefined ? null : { id: entryId(s), updatedAt: s.updatedAt });

const sameRevision = (a: SavedRevision | null, b: SavedRevision | null): boolean => (a === null || b === null ? a === b : a.id === b.id && a.updatedAt === b.updatedAt);

/** (crew#2047) Whether the entry saved under `held`'s name is no longer the one its preview was taken against. */
function movedSince(held: HeldPreview, servers: readonly McpServerRecord[]): boolean {
  return !sameRevision(revisionOf(servers.find((s) => s.name === held.config.name)), held.base);
}

const serverChanged = (name: string): McpRegistryError =>
  new McpRegistryError(409, 'server_changed', `${name} was saved, added or removed since this preview: preview it again, then save`);

const previewStale = (): McpRegistryError => new McpRegistryError(409, 'preview_stale', 'that previewHash is unknown or expired: preview the server again, then save');

export interface McpRegistryDeps {
  store: McpRegistryStore;
  secrets: SecretStore;
  probe: Prober;
  discover: (managed: ReadonlySet<string>) => McpDiscoveredServer[];
  /** Where `sql`/`graphql` sources' descriptions live; default beside the registry file. */
  catalogs?: SourceCatalogStore;
  /**
   * (DES-KNOWLEDGE-DATA-001 §6.3) The Toolbox runtime's probe of a `runtime: 'toolbox'` source (B2's supervisor).
   * Absent = this daemon has no Toolbox runtime: such a preview is a 501 `runtime_unavailable`.
   */
  toolboxProbe?: Prober;
  /** (crew#2238) Test connection's check that a `rest` base URL answers; default: the dialer. A seam for tests. */
  reachRest?: (config: McpUpstreamConfig, secret: string | null) => Promise<{ ok: true; note?: string } | { ok: false; error: string }>;
  /** The gh runner behind a `gh-cli:<login>` reference; default: the real `gh`. */
  gh?: GhRunner;
  /** gh's availability and accounts for the human listing; default: a bounded, memoised status probe. */
  ghState?: () => Promise<McpGhCliState>;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** (DES-MCP-OAUTH) The dial options a sign-in and a refresh use; default: the system resolver. A seam for tests. */
  oauthDial?: DialOptions;
}

export class McpRegistry {
  private readonly previews = new Map<string, HeldPreview>();
  /**
   * (crew#2047) The key a staged secret is digested under for its preview's hash. It lives in memory only, so the
   * public `previewHash` binds the secret without carrying a digest anyone could test a guessed secret against.
   */
  private readonly stagedKey = randomBytes(32);
  /** (crew#2047) Per server name: the tail of the keychain-writing work queued by {@link serial}. */
  private readonly serialTails = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  readonly catalogs: SourceCatalogStore;
  /**
   * (crew#1328 item 3) A restored registry generation changes a source's projection key (its descriptor and allowed
   * views) with no catalog written, so `catalogs.onWritten` does not fire. Every source a restore commits is named
   * here once it has landed, and the daemon queues a re-projection of its structure into estate, so a source whose
   * stored catalog matches the restored descriptor does not wait for the next describe or boot (one whose catalog
   * belongs to a later descriptor still needs a describe). A listener's failure never fails the restore.
   */
  onSourceChanged: ((name: string) => void) | null = null;
  /** (crew#1906) A PM entry was renamed: its trackers' projection names the old source until it is reconciled. */
  onTrackersChanged: (() => void) | null = null;
  /** (DES-PM-001 §3.4) Whether estate holds each tracker's links yet; the daemon points it at the tracker projector. */
  trackerProjection: TrackerProjectionLookup = PROJECTION_UNKNOWN;
  /** (DES-PM-001 §3.4) Called once a restore has landed (the daemon points it at the tracker projector). */
  onRestored: (() => void) | undefined;
  /**
   * (crew#1328, crew#1354) Called once a removal or a restore that dropped records has landed, with the estate source
   * ids it tombstoned ({@link estateSourceIds}); the daemon has their writers erase them. Never throws in.
   */
  onTombstoned: ((targets: EstateTarget[]) => void) | undefined;

  /**
   * (DES-MCP-OAUTH) Sign-ins to remote MCP servers: the one instance the registry and the PM gate share, so a refresh's
   * token cache and its keychain-account lock are one: every write of a keychain item here takes `oauth.withAccount`.
   */
  readonly oauth: McpOAuth;

  constructor(private readonly deps: McpRegistryDeps) {
    this.now = deps.now ?? Date.now;
    this.env = deps.env ?? process.env;
    this.oauth = new McpOAuth({ secrets: deps.secrets, now: this.now, ...(deps.oauthDial !== undefined ? { dial: deps.oauthDial } : {}) });
    // Beside the registry file; a store without a directory (a test double) gets the default place.
    const dir = (deps.store as { directory?: unknown }).directory;
    this.catalogs = deps.catalogs ?? new SourceCatalogStore(typeof dir === 'string' ? join(dir, 'catalogs') : undefined);
  }

  get secretStoreAvailable(): boolean {
    return this.deps.secrets.available;
  }

  async list(): Promise<McpServersResponse> {
    const file = await this.readFile();
    const servers = await Promise.all(file.servers.map((s) => this.view(s)));
    const discovered = this.deps.discover(new Set(file.servers.map((s) => s.name)));
    // The listing never reads a token: only whether gh is there and who is signed in.
    const ghCli = await (this.deps.ghState ?? ghAccountState)().catch((): McpGhCliState => ({ available: false, accounts: [], active: null }));
    return { servers, discovered, ghCli };
  }

  /**
   * (DES-KNOWLEDGE-DATA-001 §5.2, crew#1310) The agent-safe view: name, kind, switch, health state, the tools with
   * their classes, and a source's see/query switches. No host, port, database, login, url, command, path, address,
   * secret reference or descriptor.
   */
  async listForAgents(): Promise<{ servers: McpServerAgentView[] }> {
    const file = await this.readFile();
    return { servers: (await Promise.all(file.servers.map((s) => this.view(s)))).map(agentServerView) };
  }

  /** The kept generations of the registry, newest first (DES-KNOWLEDGE-DATA-001 §5.5). */
  async generations(): Promise<{ current: number; generations: Array<{ generation: number; savedAt: string }> }> {
    const file = await this.readFile();
    return { current: file.generation ?? 0, generations: await this.deps.store.generations() };
  }

  async get(name: string): Promise<McpServer> {
    const file = await this.readFile();
    return this.view(this.find(file.servers, name));
  }

  /**
   * Probe `config` and hold exactly what it showed, for `save` (crew#719: with `stagedSecret`, the
   * secret this server's own keychain reference will hold — probed with now, written only when the
   * save commits, so the OS store and the registry row land together or not at all).
   */
  async preview(config: McpUpstreamConfig, stagedSecret: string | null = null, signin: string | null = null): Promise<McpPreviewResponse> {
    if (config.name === APPS_SERVER) {
      throw new McpRegistryError(400, 'reserved_name', `"${APPS_SERVER}" is reserved: mcp:apps/<tool> is crew's own Apps self-check; choose another name`);
    }
    if (config.name === ESTATE_SERVER) {
      throw new McpRegistryError(400, 'reserved_name', `"${ESTATE_SERVER}" is reserved: mcp:${ESTATE_SERVER}/<tool> is the broker's estate relay (the seat's own estate), never a registered server; choose another name`);
    }
    if ((config.kind === 'sql' || config.kind === 'graphql' || config.kind === 'toolbox-source') && config.name === CREW_SOURCE) {
      throw new McpRegistryError(400, 'reserved_name', `"${CREW_SOURCE}" is the built-in crew source; choose another name`);
    }
    // (crew#1514) A name a live entry was renamed away from is retired: refused here, and again inside the save.
    const registered = (await this.readFile()).servers;
    const retiring = retiredBy(registered, config.name);
    if (retiring !== undefined) throw retiredName(config.name, retiring);
    // (DES-KNOWLEDGE-DATA-001 §5.1) A database source is saved as its Toolbox document, checked against the
    // deployment policy here (the preview) and again when the write lands.
    config = this.forSave(config);
    if (config.auth !== null && parseSecretRef(config.auth.ref)?.kind === 'gh-cli' && !(config.pm?.system === 'github' && (config.kind === 'mcp-http' || config.kind === 'mcp-stdio'))) {
      throw new McpRegistryError(400, 'gh_cli_not_allowed', 'a gh-cli credential is for a GitHub project-management source (kind mcp-http or mcp-stdio, pm.system github) only');
    }
    checkOAuthConfig(config);
    if (config.auth?.oauth === true) {
      // A sign-in is the entry's own: its keychain item, under the account it was saved under (crew#1514), never another's.
      const own = registered.find((x) => x.name === config.name);
      const ref = keychainRef(own !== undefined ? ownAccount(own) : config.name);
      if (config.auth.ref !== ref) throw new McpRegistryError(400, 'oauth_not_allowed', `a sign-in is kept in this server's own keychain entry, so auth.ref must be ${ref}`);
    }
    // A sign-in's kept form comes from a finished sign-in only, never from a typed secret (which could carry any token).
    if (config.auth?.oauth === true && stagedSecret !== null) throw new McpRegistryError(400, 'oauth_not_allowed', 'a sign-in is staged with `signin` (a finished sign-in), not typed as a secret');
    if (signin !== null) {
      if (config.auth?.oauth !== true) throw new McpRegistryError(400, 'oauth_not_allowed', 'a sign-in is staged for a server whose auth is a sign-in (auth.oauth true)');
      if (!this.deps.secrets.available) throw new McpRegistryError(501, 'secret_store_unavailable', 'this platform has no OS secret store to keep a sign-in in');
      // Taken once: the sign-in's stored form is this preview's staged secret from here, committed by save as one is.
      stagedSecret = takeSignIn(this.oauth, signin, config.name, config.url ?? '', signInScopes(config.pm?.system ?? null));
    }
    if (stagedSecret !== null) {
      if (!this.deps.secrets.available) {
        throw new McpRegistryError(501, 'secret_store_unavailable', 'this platform has no OS secret store; reference a daemon env variable instead (auth.ref "env:<NAME>")');
      }
      // (crew#1514) A renamed entry's own entry keeps the account it was saved under (`keychainAccount`).
      const own = registered.find((x) => x.name === config.name);
      const account = own !== undefined ? ownAccount(own) : config.name;
      if (config.auth === null || config.auth.ref !== keychainRef(account)) {
        throw new McpRegistryError(400, 'secret_not_staged_here', `a staged secret is stored as this server's own keychain entry, so auth.ref must be ${keychainRef(account)}`);
      }
      // The reference is answered back and audited, so a value it contains would be echoed there.
      if (config.auth.ref.includes(stagedSecret)) {
        throw new McpRegistryError(400, 'secret_in_ref', 'the secret must not appear in its own reference; choose a different value');
      }
    }
    // (crew#2047) The saved entry this preview is taken against, read BEFORE the probe: a save that lands while the probe
    // runs is not adopted as this preview's base (the preview is refused below instead).
    const base = revisionOf(registered.find((x) => x.name === config.name));
    const result = await this.probe(config, stagedSecret);
    if ('missingSecret' in result) throw new McpRegistryError(409, 'secret_missing', result.error);
    if (!result.ok) {
      const what = config.kind === 'rest' ? 'the OpenAPI document could not be imported' : 'the server did not answer tools/list';
      // (DES-APPS-001 §5.2) The dialer refused the connection: a 409 naming why (an unconfirmed range
      // to confirm, an always-refused address, plaintext), not an upstream failure.
      const human = result.sourceDetail !== undefined ? `${what}: ${result.sourceDetail}` : undefined;
      if (result.refusal !== undefined) throw new McpRegistryError(409, result.refusal, `${what}: ${result.error}`, human, result.detail);
      throw new McpRegistryError(502, 'probe_failed', `${what}: ${result.error}`, human);
    }
    const tools = result.tools.map((t) => ({ ...t, schemaHash: hashOf(config, t) }));
    const existing = (await this.readFile()).servers.find((s) => s.name === config.name);
    if (!sameRevision(revisionOf(existing), base)) throw serverChanged(config.name);
    const expiresAt = this.now() + PREVIEW_TTL_MS;
    // (G2) A mismatch with the spec's `servers`, or a private address, needs the operator to name
    // the origin at save, unless an earlier save of this server already confirmed that origin.
    const egress: McpRestEgress | null =
      config.kind !== 'rest' || result.egress === undefined ? null : { ...result.egress, confirmRequired: egressRefusal(result.egress, null, existing) !== null };
    if (config.kind === 'rest' && egress === null) throw new McpRegistryError(502, 'probe_failed', 'the rest probe did not report where its calls go');
    const source = result.source ?? null;
    if ((config.kind === 'sql' || config.kind === 'graphql') && source === null) throw new McpRegistryError(502, 'probe_failed', 'the source probe did not describe the source');
    // (crew#2047) The hash binds everything the save commits: the config, the tool schemas, a rest server's egress, a
    // source's description, the staged secret (keyed digest) and the saved entry it was taken against. Two previews that
    // differ in any of them are two previews, so `hold` only ever replaces an identical one; an identical preview keeps
    // its hash.
    const secret = stagedSecret === null ? null : createHmac('sha256', this.stagedKey).update(stagedSecret).digest('hex');
    const previewHash = sha256Hex(canonicalJson({ config, tools: tools.map((t) => [t.name, t.schemaHash]), egress, source, secret, base }));
    this.hold(previewHash, { config, tools, expiresAt, secret: stagedSecret, egress, source, base });
    const was = (name: string): McpToolRecord | undefined => existing?.tools.find((p) => p.name === name);
    // The override a save keeps: only while the tool's schema is unchanged (as `save` decides).
    const survivingOverride = (t: { name: string; schemaHash: string }): McpToolClass | null => {
      const w = was(t.name);
      return w !== undefined && w.schemaHash === t.schemaHash ? w.classOverride : null;
    };
    // (DES-KNOWLEDGE-DATA-001 §5.1) The disclosure class a save gives each tool when the body names none.
    const reviewed = (t: { name: string; schemaHash: string }): ToolDisclosureClass | null => disclosureOnSave(t, was(t.name), undefined, config.kind, config.pm?.system ?? null)?.class ?? null;
    return {
      previewHash,
      expiresAt: new Date(expiresAt).toISOString(),
      server: configView(config),
      serverInfo: result.serverInfo,
      tools: tools.map((t) => ({
        name: t.name,
        subject: mcpSubject(config.name, t.name),
        description: t.description,
        annotations: t.annotations,
        inputSchema: t.inputSchema,
        class: effectiveToolClass(deriveToolClass(t.annotations), survivingOverride(t)),
        classOverride: survivingOverride(t),
        schemaHash: t.schemaHash,
        enabledOnSave: enabledOnSave(was(t.name), t),
        disclosure: reviewed(t),
        readAccepted: effectiveReadAccepted({ schemaHash: t.schemaHash, readAccepted: was(t.name)?.readAccepted ?? null }),
        ...(config.pm != null ? { binding: bindingOnSave(config.pm.system, t) === null ? null : { policy: bindingOnSave(config.pm.system, t)!.policy } } : {}),
        ...(config.kind === 'rest' ? { rest: t.rest ?? null } : {}),
      })),
      diff: existing === undefined ? null : diffTools(existing.tools, tools),
      ...(result.skipped !== undefined && result.skipped.length > 0 ? { skipped: result.skipped } : {}),
      ...(egress !== null ? { egress } : {}),
      ...(source !== null ? { source: { catalog: source.catalog, ...(source.privileges !== undefined ? { privileges: source.privileges } : {}) } } : {}),
    };
  }

  /**
   * Register exactly what a preview showed. Saving over an existing name re-registers it: every
   * tool of the preview becomes `registered`, a tool it no longer lists becomes `gone`, and a class
   * override survives only while the schema is unchanged.
   *
   * (G1, DES-data-connectors §3) A tool's `enabled` switch is {@link enabledOnSave}: a `write` or
   * `destructive` tool that is new, or whose schema changed, is registered DISABLED. `enabledWrites`
   * is the operator's per-tool grant (the preview's write checkbox): each name must be a write or
   * destructive tool of this preview, and is registered enabled. The route allows a grant from a
   * human operator only and audits it. A grant enables a tool; `MCP-FIRST-USE` still asks on its
   * first call.
   *
   * (G2) `allowOrigin` is the operator naming the exact origin a `rest` server's calls go to. It is
   * required when the preview's `egress.confirmRequired` (see {@link checkEgress}) and remembered
   * on the record, so a re-save over the same origin does not ask again.
   *
   * (DES-KNOWLEDGE-DATA-001 §5.1) `disclosures` is the operator's review of each tool's disclosure class (human
   * operator only, like a write grant). A tool it does not name keeps its class while its schema is unchanged;
   * a tool of crew's own Toolbox configuration gets crew's class; any other tool has none until reviewed.
   * `acceptedReads` records the human operator's Apps read acceptances, bound to each previewed schema.
   */
  async save(previewHash: string | undefined, enabledWrites: readonly string[] = [], allowOrigin: string | null = null, disclosures: Readonly<Record<string, ToolDisclosureClass>> = {}, acceptedReads: readonly string[] = []): Promise<McpServer> {
    if (previewHash === undefined) {
      throw new McpRegistryError(409, 'preview_required', 'saving a server needs the previewHash of a preview of it: POST /mcp/servers/preview first');
    }
    // (crew#2047) One save, re-key or removal of a server at a time: a save refused after its secret was staged puts the
    // prior value back, and nothing else may write that keychain entry in between.
    const name = this.previews.get(previewHash)?.config.name;
    return name === undefined ? this.saveHeld(previewHash, enabledWrites, allowOrigin, disclosures, acceptedReads) : this.serial(name, () => this.saveHeld(previewHash, enabledWrites, allowOrigin, disclosures, acceptedReads));
  }

  private async saveHeld(previewHash: string, enabledWrites: readonly string[], allowOrigin: string | null, disclosures: Readonly<Record<string, ToolDisclosureClass>>, acceptedReads: readonly string[]): Promise<McpServer> {
    const held = this.previews.get(previewHash);
    if (held === undefined || held.expiresAt <= this.now()) {
      this.previews.delete(previewHash);
      throw previewStale();
    }
    // A wrong grant is refused before the preview is spent, so the operator can correct it and save again.
    await this.checkWriteGrants(previewHash, enabledWrites);
    await this.checkEgress(previewHash, allowOrigin);
    this.checkDisclosures(previewHash, disclosures);
    await this.checkAcceptedReads(previewHash, acceptedReads);
    const granted = new Set(enabledWrites);
    const accepted = new Set(acceptedReads);
    this.previews.delete(previewHash);
    const stamp = new Date(this.now()).toISOString();
    // (crew#719) The staged secret and the registry row commit TOGETHER. Studio used to write the
    // keychain itself and then save, so a failure between the two left a keychain entry with no
    // server — invisible, because nothing can enumerate the entries of a keychain service — or a
    // server whose secret never landed. The write happens here, inside the save, and a save that
    // then fails puts the entry back exactly as it was; the only residue left is one this call
    // NAMES.
    //
    // The PRIOR value is read first (review of PR #724, HIGH). A re-key of a registered server
    // whose registry write then failed used to leave the NEW secret behind under an unchanged row:
    // the credential its running calls use had silently changed, which is a worse outcome than the
    // orphan this was written to prevent. `null` = no prior value, and then the rollback deletes.
    // (DES-PM-001 §3) A save that would drop or change a PM source's marker is refused BEFORE any credential is
    // written (the mutation refuses it again, under the store's chain, for a marker set meanwhile).
    const current = (await this.readFile()).servers;
    const existing = current.find((s) => s.name === held.config.name);
    // (crew#1514) Judged BEFORE any credential is written: a preview held across a rename can't save over the retired
    // name, nor write the keychain account the renamed entry still uses.
    const retiring = retiredBy(current, held.config.name);
    if (retiring !== undefined) throw retiredName(held.config.name, retiring);
    // (crew#2047) Refused before any credential is written; the mutation refuses it again under the store's chain.
    if (movedSince(held, current)) throw serverChanged(held.config.name);
    const account = held.secret === null ? held.config.name : stagedAccount(held.config, existing);
    const existingPm = existing === undefined ? null : pmOf(existing);
    if (existingPm !== null && (held.config.pm == null || held.config.pm.system !== existingPm.system)) {
      throw new McpRegistryError(409, 'pm_marker_fixed', `${held.config.name} is registered as a ${existingPm.system} project-management source; save it with pm.system "${existingPm.system}", or remove it and register it again`);
    }
    const prior = held.secret === null ? null : await this.deps.secrets.get(account);
    // (DES-MCP-OAUTH) A staged sign-in that renewed since its preview is committed as it is now.
    if (held.secret !== null && held.config.auth?.oauth === true) held.secret = this.oauth.current(held.secret);
    const secret = held.secret;
    if (secret !== null) await this.oauth.withAccount(account, () => this.deps.secrets.set(account, secret));
    // (crew#1328 item 3) A save that changes a source's allowed views with no new description changes its projection key
    // with no catalog written: it is named once the write lands, so its structure is projected again now.
    let viewsChanged = false;
    const saved = await this.restoreSecretOnFailure(account, held.secret !== null, prior, () => this.mutate(async (file) => {
      const prior = file.servers.find((s) => s.name === held.config.name);
      const retiredNow = retiredBy(file.servers, held.config.name);
      if (retiredNow !== undefined) throw retiredName(held.config.name, retiredNow);
      if (movedSince(held, file.servers)) throw serverChanged(held.config.name);
      // (DES-PM-001 §3) A PM entry stays the PM system it was registered as: a re-save that drops the marker, or
      // names another system, would hand its tools to the plain path (or its links to another vendor).
      const priorPm = prior === undefined ? null : pmOf(prior);
      if (priorPm !== null && (held.config.pm == null || held.config.pm.system !== priorPm.system)) {
        throw new McpRegistryError(409, 'pm_marker_fixed', `${held.config.name} is registered as a ${priorPm.system} project-management source; save it with pm.system "${priorPm.system}", or remove it and register it again`);
      }
      // (G2) Re-judged against the record as it is NOW, inside the write: a confirmation the
      // preview inherited from a server since removed or re-pointed does not carry over.
      if (held.egress !== null) {
        const refusal = egressRefusal(held.egress, allowOrigin, prior);
        if (refusal !== null) throw refusal;
      }
      const tools: McpToolRecord[] = held.tools.map((t) => {
        const was = prior?.tools.find((p) => p.name === t.name);
        return {
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          outputSchema: t.outputSchema,
          annotations: t.annotations,
          classOverride: was !== undefined && was.schemaHash === t.schemaHash ? was.classOverride : null,
          enabled: granted.has(t.name) || enabledOnSave(was, t),
          schemaHash: t.schemaHash,
          observedSchemaHash: t.schemaHash,
          present: true,
          ...(t.rest != null ? { rest: t.rest } : {}),
          disclosure: disclosureOnSave(t, was, disclosures[t.name], held.config.kind, held.config.pm?.system ?? null),
          readAccepted: accepted.has(t.name) ? { schemaHash: t.schemaHash } : was?.readAccepted?.schemaHash === t.schemaHash ? was.readAccepted : null,
          // (DES-PM-001 §3) A PM tool's binding: crew's current policy, bound to the schema this save registers.
          ...(held.config.pm != null ? { binding: bindingOnSave(held.config.pm.system, t) } : {}),
        };
      });
      for (const old of prior?.tools ?? []) {
        if (!tools.some((t) => t.name === old.name)) tools.push({ ...old, present: false });
      }
      const origin = held.egress?.origin ?? null;
      // The confirmed origin is kept while the server still goes there: named now, or by an earlier save.
      const allowedOrigin = origin !== null && (allowOrigin === origin || prior?.allowedOrigin === origin) ? origin : null;
      const { address, sql, viewsAllowed, entry, id: _unsavedId, pm: heldPm, ...config } = held.config;
      void _unsavedId;
      // (DES-KNOWLEDGE-DATA-001 §5.1) A database source is stored as its Toolbox document (no `sql`): the read
      // path projects it. A re-save keeps the entry's id; a new name gets a new one.
      const stored: Partial<McpServerRecord> =
        entry != null
          ? { kind: 'toolbox-source', toolbox: entry.toolbox, runtime: entry.runtime, tls: entry.tls, descriptorVersion: entry.descriptorVersion, policyVersion: entry.policyVersion }
          : sql != null
            ? { sql }
            : {};
      const record: McpServerRecord = {
        id: prior?.id ?? randomUUID(),
        ...config,
        ...stored,
        ...(address != null ? { address } : {}),
        ...(heldPm != null ? { pm: { system: heldPm.system } } : {}),
        ...(viewsAllowed != null ? { viewsAllowed } : {}),
        ...(allowedOrigin !== null ? { allowedOrigin } : {}),
        enabled: prior?.enabled ?? true,
        health: { state: 'ok', consecutiveFailures: 0, checkedAt: stamp, lastError: null },
        registeredAt: prior?.registeredAt ?? stamp,
        updatedAt: this.nextStamp(prior?.updatedAt),
        tools,
        // (crew#1514) A re-save keeps the names it retired and its keychain account (its own account for as long as it
        // lives, whatever its reference names now: a re-save back to keychain:wicked-mcp/<account> owns it again).
        ...(prior?.formerNames !== undefined && prior.formerNames.length > 0 ? { formerNames: [...prior.formerNames] } : {}),
        ...(prior?.keychainAccount !== undefined ? { keychainAccount: prior.keychainAccount } : {}),
      };
      // (DES-APPS-001 §7.4, DES-KNOWLEDGE-DATA-001 §5.4) Allow writes is off on every new Postgres source, and
      // "query" on every new source. A re-save keeps each only while the descriptor is unchanged, and a K1
      // entry's first save writes descriptor version 2, which is a change (grants bind to the descriptor anyway).
      const sameDescriptor = prior !== undefined && isSourceRecord(prior) && isSourceRecord(record) && sourceDescriptorHash(configOf(prior)) === sourceDescriptorHash(configOf(record));
      if (isPostgresRecord(record)) record.allowWrites = prior !== undefined && prior.allowWrites === true && isPostgresRecord(prior) && sameDescriptor;
      if (prior !== undefined && prior.agents !== undefined && isSourceRecord(prior) && isSourceRecord(record)) {
        const was = agentAccessOf(prior);
        record.agents = { ...was, query: was.query && sameDescriptor };
      }
      // (DES-PM-001 §3) A PM entry under the source safeguards: a re-save keeps its switches and its links, and turns
      // "query" off when its execution descriptor changed (no issue is read until a person turns it on again).
      if (prior !== undefined && priorPm !== null) {
        const samePm = pmDescriptorHash(configOf(prior)) === pmDescriptorHash(configOf(record));
        if (prior.agents !== undefined) {
          const was = agentAccessOf(prior);
          record.agents = { ...was, query: was.query && samePm };
        }
        if (prior.trackers !== undefined) record.trackers = structuredClone(prior.trackers);
        if (prior.retired !== undefined) record.retired = structuredClone(prior.retired);
      }
      file.servers = [...file.servers.filter((s) => s.name !== record.name), record];
      // The description lands INSIDE the record's own write (the store serializes mutations), so a
      // record and its description can never be paired with another save's.
      if (held.source !== null) await this.catalogs.write(record.name, { ...held.source, descriptorHash: sourceDescriptorHash(configOf(record)) });
      const viewsOf = (r: McpServerRecord | undefined): string => JSON.stringify([...new Set(r?.viewsAllowed ?? [])].sort());
      viewsChanged = held.source === null && prior !== undefined && isSourceRecord(record) && viewsOf(prior) !== viewsOf(record);
      return record;
    }));
    // (DES-MCP-OAUTH) A sign-in this save replaced is over: a refresh still running for it answers nothing.
    const replaced = prior === null || prior === held.secret ? null : parseOAuthStored(prior);
    if (replaced !== null && replaced.grant !== parseOAuthStored(held.secret ?? '')?.grant) this.oauth.end(replaced.grant);
    if (viewsChanged) this.sourceChanged(saved.name);
    return this.view(saved);
  }

  private tombstoned(targets: EstateTarget[]): void {
    if (targets.length === 0) return;
    try {
      this.onTombstoned?.(targets);
    } catch {
      // the listener's own failure; the tombstones are in the registry and the next reconcile sends them
    }
  }

  private trackersChanged(): void {
    try {
      this.onTrackersChanged?.();
    } catch {
      // the projector's failure is its own; the rename has landed
    }
  }

  private sourceChanged(name: string): void {
    try {
      this.onSourceChanged?.(name);
    } catch {
      // a listener's failure is its own (the projector logs); the registry write has landed
    }
  }

  /**
   * Run `commit`; if it throws and this save had written the OS secret store, put the entry back
   * exactly as it was — deleted when there was no `prior` value, restored to `prior` when there
   * was (crew#719, review of PR #724). Either way the registry row and the credential it
   * references end up as they were before the save.
   *
   * A rollback that ALSO fails is reported rather than swallowed: the operator is told what was
   * left behind and under which account, because nothing else can find a keychain entry for them.
   */
  private async restoreSecretOnFailure<T>(name: string, wrote: boolean, prior: string | null, commit: () => Promise<T>): Promise<T> {
    try {
      return await commit();
    } catch (err) {
      if (!wrote) throw err;
      try {
        // A sign-in renewed since `prior` was read (its refresh token rotated) is restored as it is now, not as read.
        await this.oauth.withAccount(name, () => (prior === null ? this.deps.secrets.delete(name) : this.deps.secrets.set(name, this.oauth.current(prior))));
      } catch (rollback) {
        const why = err instanceof Error ? err.message : String(err);
        const also = rollback instanceof Error ? rollback.message : String(rollback);
        const left = prior === null
          ? 'its secret could not be taken back out'
          : 'the secret it replaced could not be put back, so the entry now holds the value this save staged';
        throw new McpRegistryError(
          500,
          'secret_orphaned',
          `${name} was not registered (${why}) and ${left} (${also}); fix the "${KEYCHAIN_SERVICE}" keychain entry for account "${name}" by hand`,
        );
      }
      throw err;
    }
  }

  /**
   * (crew#2047) Refuse (409 `server_changed`) a save whose preview was taken against another revision of the saved
   * entry: saved again, added or removed since. The route calls this inside the server's lock, before it withdraws any
   * approval, so a refused save changes nothing; `save` checks again before the keychain write and inside the write.
   * A preview that is unknown, expired or already spent (another save of the same hash got the lock first) is 409
   * `preview_stale`, and a name retired by a rename is crew#1514's 409 `retired_name`, here too.
   */
  async checkBase(previewHash: string): Promise<void> {
    const held = this.previews.get(previewHash);
    if (held === undefined || held.expiresAt <= this.now()) throw previewStale();
    const servers = (await this.readFile()).servers;
    const retiring = retiredBy(servers, held.config.name);
    if (retiring !== undefined) throw retiredName(held.config.name, retiring);
    if (movedSince(held, servers)) throw serverChanged(held.config.name);
  }

  /**
   * (G1) Refuse an `enabledWrites` list that does not fit the held preview: a name it does not list
   * (400 `unknown_tool`), or a tool that would not be a write once saved (400 `not_a_write_tool`) —
   * by its annotations, or by a class override that survives the save (schema unchanged). The route
   * calls this before it withdraws any approval, so a refused grant changes nothing. An unknown or
   * expired preview is left for `save` to refuse.
   */
  async checkWriteGrants(previewHash: string, enabledWrites: readonly string[]): Promise<void> {
    if (enabledWrites.length === 0) return;
    const held = this.previews.get(previewHash);
    if (held === undefined || held.expiresAt <= this.now()) return;
    const prior = (await this.readFile()).servers.find((s) => s.name === held.config.name);
    for (const name of enabledWrites) {
      const t = held.tools.find((x) => x.name === name);
      if (t === undefined) throw new McpRegistryError(400, 'unknown_tool', `enabledWrites names ${name}, which this preview does not list`);
      const was = prior?.tools.find((p) => p.name === name);
      const override = was !== undefined && was.schemaHash === t.schemaHash ? was.classOverride : null;
      if (!isWriteGrant(t.annotations, override)) {
        throw new McpRegistryError(400, 'not_a_write_tool', `enabledWrites names ${name}, a read tool; read tools are enabled on save without a grant`);
      }
    }
  }

  /**
   * (G2, DES-data-connectors §3) Refuse a save whose egress the operator has not confirmed: when
   * the held preview's `egress.confirmRequired` (the base URL matches none of the spec's `servers`;
   * a loopback/private host is the dialer's, confirmed as `address.allow`), `allowOrigin` must be exactly `egress.origin`
   * (409 `egress_unconfirmed`). An `allowOrigin` that names another origin is refused the same way
   * even when no confirmation is needed, and one for a server that is not `rest` is a 400
   * `egress_not_rest`. Like {@link checkWriteGrants} it changes nothing, so the route calls it
   * before any approval is withdrawn; `save` judges it again inside its write. An unknown or
   * expired preview is left for `save` to refuse.
   */
  async checkEgress(previewHash: string, allowOrigin: string | null): Promise<void> {
    const held = this.previews.get(previewHash);
    if (held === undefined || held.expiresAt <= this.now()) return;
    if (held.egress === null) {
      if (allowOrigin !== null) throw new McpRegistryError(400, 'egress_not_rest', 'allowOrigin is for a rest server');
      return;
    }
    const prior = (await this.readFile()).servers.find((s) => s.name === held.config.name);
    const refusal = egressRefusal(held.egress, allowOrigin, prior);
    if (refusal !== null) throw refusal;
  }

  /**
   * (DES-KNOWLEDGE-DATA-001 §5.1) Refuse a `disclosures` review that does not fit the held preview: a tool it
   * does not list (400 `unknown_tool`). Changes nothing. An unknown or expired preview is left for `save`.
   */
  checkDisclosures(previewHash: string, disclosures: Readonly<Record<string, ToolDisclosureClass>>): void {
    const held = this.previews.get(previewHash);
    if (held === undefined || held.expiresAt <= this.now()) return;
    for (const name of Object.keys(disclosures)) {
      if (!held.tools.some((t) => t.name === name)) throw new McpRegistryError(400, 'unknown_tool', `disclosures names ${name}, which this preview does not list`);
    }
  }

  /** Refuse acceptances outside the preview's effective reads before any approval is withdrawn or saved. */
  async checkAcceptedReads(previewHash: string, acceptedReads: readonly string[]): Promise<void> {
    const held = this.previews.get(previewHash);
    if (held === undefined || held.expiresAt <= this.now() || acceptedReads.length === 0) return;
    const prior = (await this.readFile()).servers.find((s) => s.name === held.config.name);
    for (const name of acceptedReads) {
      const t = held.tools.find((t) => t.name === name);
      const was = prior?.tools.find((t) => t.name === name);
      const override = t !== undefined && was?.schemaHash === t.schemaHash ? was.classOverride : null;
      if (t === undefined || effectiveToolClass(deriveToolClass(t.annotations), override) !== 'read') {
        throw new McpRegistryError(409, 'not_a_read', `${name} is not a read tool of this preview`);
      }
    }
  }

  /**
   * (G2) Whether every saved tool of the `rest` server `name` has a hash that covers the server's
   * target. `false` for a registration saved before G2 (or whose url or auth header changed outside
   * a save): its approvals never covered the target, so a re-save withdraws them all. `true` for an
   * unknown server and for an MCP server.
   */
  async targetBound(name: string): Promise<boolean> {
    const s = (await this.readFile()).servers.find((x) => x.name === name);
    return s === undefined || s.tools.every((t) => targetBound(s, t));
  }

  /** What a held preview would register, including a copy of env so callers cannot change its approved values. */
  peekPreview(previewHash: string): { name: string; kind: McpUpstreamConfig['kind']; env?: Record<string, string>; tools: Array<{ name: string; schemaHash: string }>; egress: McpRestEgress | null; target: HashedRestTarget | null; address: AddressPolicy | null; pm: { system: PmSystem } | null } | null {
    const held = this.previews.get(previewHash);
    if (held === undefined || held.expiresAt <= this.now()) return null;
    return {
      kind: held.config.kind,
      ...(held.config.env !== undefined ? { env: { ...held.config.env } } : {}),
      pm: held.config.pm ?? null,
      address: held.config.address ?? null,
      name: held.config.name,
      tools: held.tools.map((t) => ({ name: t.name, schemaHash: t.schemaHash })),
      egress: held.egress,
      target: held.config.kind === 'rest' ? restTarget(held.config) : null,
    };
  }

  async setServerEnabled(name: string, enabled: boolean): Promise<McpServer> {
    const rec = await this.mutate((file) => {
      const s = this.find(file.servers, name);
      s.enabled = enabled;
      s.updatedAt = this.nextStamp(s.updatedAt);
      return s;
    });
    return this.view(rec);
  }

  /**
   * (crew#1514) What {@link rename} would refuse now (the names, the entry, the new name taken or retired by another
   * entry), checked before the caller moves any rule: a refused rename never lends another entry's rules to a live
   * destination, even for a moment. {@link rename} checks again inside its write.
   */
  async checkRename(from: string, to: string): Promise<void> {
    renameNameRefusal(from, to);
    this.renameRefusal((await this.readFile()).servers, from, to);
  }

  /** The entry `from` names, or the refusal: crew's web source, `to` taken, or `to` retired by another entry. */
  private renameRefusal(servers: McpServerRecord[], from: string, to: string): McpServerRecord {
    const s = this.find(servers, from);
    if (s.kind === 'web') throw new McpRegistryError(409, 'not_renamable', `${from} is crew's built-in web source: its name is fixed`);
    const taken = servers.find((x) => x.name === to);
    if (taken !== undefined) throw new McpRegistryError(409, 'name_taken', `${to} is already a registered ${taken.kind} server; choose another name`);
    const retiring = retiredBy(servers, to);
    if (retiring !== undefined && retiring !== s) throw retiredName(to, retiring);
    return s;
  }

  /**
   * (crew#1514) Rename an entry, keeping everything bound to it: its id, its secret reference (an owned keychain entry
   * stays under the account it was saved as: `keychainAccount`), its tools, switches, grants, agents and links. `from`
   * becomes one of its RETIRED names (`formerNames`): no other entry may take it while this one lives. Its stored
   * description moves with it: copied inside the write, the old file removed once the write has landed (a failed write
   * leaves no copy behind). Held previews of either name are dropped, so none saves over the renamed entry or under
   * the retired name. The caller holds both names' policy locks and moves the rules (`McpPolicies`).
   */
  async rename(from: string, to: string): Promise<McpServer> {
    renameNameRefusal(from, to);
    let copied = false;
    let renamed: McpServerRecord;
    try {
      renamed = await this.mutate(async (file) => {
        const s = this.renameRefusal(file.servers, from, to);
        // The secret is never moved: `auth.ref` is part of the descriptor every grant and lock binds to. The entry's own
        // account stays the name it had (retired with it), so no other entry can ever write it.
        if (s.keychainAccount === undefined) s.keychainAccount = s.name;
        if (s.keychainAccount === to) delete s.keychainAccount;
        const former = [...new Set([...(s.formerNames ?? []).filter((n) => n !== to), from])];
        s.formerNames = former;
        s.name = to;
        s.updatedAt = this.nextStamp(s.updatedAt);
        if (isSourceRecord(s)) {
          const d = await this.catalogs.read(from);
          if (d !== null) {
            await this.catalogs.write(to, d);
            copied = true;
          }
        }
        return s;
      });
    } catch (err) {
      if (copied) await this.catalogs.remove(to).catch(() => undefined);
      throw err;
    }
    if (copied) await this.catalogs.remove(from).catch(() => undefined);
    for (const [hash, held] of this.previews) if (held.config.name === from || held.config.name === to) this.previews.delete(hash);
    if (isSourceRecord(renamed)) this.sourceChanged(to);
    // (crew#1906) A PM entry's trackers are projected under its name: reconcile now, not at the next ten-minute pass.
    if (renamed.pm !== undefined) this.trackersChanged();
    try {
      return await this.view(renamed);
    } catch (err) {
      // The rename has landed: the caller must not undo anything bound to it because its answer could not be built.
      throw new McpRenameCommitted(from, to, err);
    }
  }

  /** Remove a server, and the keychain secret it owns (`keychain:wicked-mcp/<name>`, or its `keychainAccount`). */
  async remove(name: string): Promise<void> {
    return this.serial(name, () => this.removeNow(name));
  }

  private async removeNow(name: string): Promise<void> {
    const { removed, tombstoned } = await this.mutate(async (file) => {
      const s = this.find(file.servers, name);
      file.servers = file.servers.filter((x) => x.name !== name);
      // Inside the mutation, serialized with every save and upload: a source saved under this name
      // next writes its catalog after this deletion, never before it.
      if (isSourceRecord(s)) await this.catalogs.remove(name);
      // (crew#1328, crew#1354) What estate holds of it is erased, in this same write, so a restart never forgets it.
      const ids = estateSourceIds(s);
      addEstateTombstones(file, ids, new Date(this.now()).toISOString());
      return { removed: s, tombstoned: ids };
    });
    this.tombstoned(tombstoned);
    const account = ownAccount(removed);
    // (crew#1514) A renamed entry owns its account for its whole life, whatever its reference names now (re-saved with
    // an env secret, say): the secret under that account goes with it, when there is one.
    const owned = removed.auth?.ref === keychainRef(account)
      || (removed.keychainAccount !== undefined && this.deps.secrets.available && (await this.deps.secrets.has(account).catch(() => false)));
    if (owned && this.deps.secrets.available) {
      // (DES-MCP-OAUTH) A sign-in is revoked at its server first (best effort; the delete below happens either way).
      if (removed.auth?.oauth === true) await this.oauth.signOut(account, addressPolicyOf(configOf(removed))).catch(() => undefined);
      try {
        await this.oauth.withAccount(account, () => this.deps.secrets.delete(account));
        // The stores do not report a failed delete: a sign-in left behind would outlive its entry (and its sign-out route).
        if (removed.auth?.oauth === true && (await this.deps.secrets.has(account))) throw new Error('the keychain item is still there after the delete');
      } catch (err) {
        // (crew#719) The row is already gone, so the secret is now unreachable by any route. Say
        // so — the alternative is a silent orphan in the operator's keychain.
        const why = err instanceof Error ? err.message : String(err);
        throw new McpRegistryError(500, 'secret_orphaned', `${name} was removed but its secret could not be deleted (${why}); remove the "${KEYCHAIN_SERVICE}" keychain entry for account "${account}" by hand`);
      }
    }
  }

  /**
   * Set a tool's switch and/or class override. (G1) A patch that leaves a tool ENABLED and a WRITE
   * (by its own annotations or by its class after the patch) when it was not both before is a write
   * grant: turning a write on, or re-classing an enabled read as a write. It is refused (403
   * `write_grant_human_only`) unless `opts.mayGrantWrite`, which the route sets for a human operator
   * only. Turning a tool off, and enabling a read, need no grant. `grantedWrite` says whether this
   * patch was one, so the route audits exactly the grants.
   */
  async patchTool(
    subject: string,
    patch: { enabled?: boolean | undefined; classOverride?: McpToolClass | null | undefined; disclosure?: ToolDisclosureClass | null | undefined; readAccepted?: boolean | undefined; expectedSchemaHash?: string | undefined },
    opts: { mayGrantWrite?: boolean; mayReviewDisclosure?: boolean; mayAcceptRead?: boolean } = {},
  ): Promise<{ tool: McpTool; grantedWrite: boolean }> {
    const parts = parseMcpSubject(subject);
    if (parts === null) throw new McpRegistryError(404, 'unknown_tool', `no tool ${subject}`);
    const { server, tool, grant } = await this.mutate((file) => {
      const s = this.find(file.servers, parts.server);
      const t = s.tools.find((x) => x.name === parts.tool);
      if (t === undefined) throw new McpRegistryError(404, 'unknown_tool', `no tool ${subject}`);
      // crew#1788: the patch was made against the schema the person saw; another save in between changed it.
      if (patch.expectedSchemaHash !== undefined && t.schemaHash !== patch.expectedSchemaHash) {
        throw new McpRegistryError(409, 'schema_changed', `${subject}'s saved schema changed since it was shown: read the tool again and review the new schema`);
      }
      // (DES-KNOWLEDGE-DATA-001 §5.1) A disclosure class is reviewed by a human operator, against the schema the
      // operator saved; clearing one (the tool is offered to no agent) needs no review.
      if (patch.disclosure != null) {
        if (opts.mayReviewDisclosure !== true) throw new McpRegistryError(403, 'disclosure_review_human_only', `only a human operator reviews what ${subject} discloses`);
        if (t.schemaHash === null || t.schemaHash !== t.observedSchemaHash) throw new McpRegistryError(409, 'not_registered', `${subject}'s schema is not the saved one: preview and save the server again, then review it`);
      }
      if (patch.readAccepted !== undefined) {
        if (opts.mayAcceptRead !== true) throw new McpRegistryError(403, 'read_accept_human_only', `only a human operator accepts or withdraws ${subject} as an Apps read`);
        if (patch.readAccepted) {
          const override = patch.classOverride !== undefined ? patch.classOverride : t.classOverride;
          if (effectiveToolClass(deriveToolClass(t.annotations), override) !== 'read') throw new McpRegistryError(409, 'not_a_read', `${subject} is not a read tool`);
          if (t.schemaHash === null || t.schemaHash !== t.observedSchemaHash) throw new McpRegistryError(409, 'not_registered', `${subject}'s schema is not the saved one: preview and save the server again, then accept it`);
        }
      }
      const before = t.enabled && isWriteGrant(t.annotations, t.classOverride);
      const enabled = patch.enabled ?? t.enabled;
      const override = patch.classOverride !== undefined ? patch.classOverride : t.classOverride;
      const grant = !before && enabled && isWriteGrant(t.annotations, override);
      if (grant && opts.mayGrantWrite !== true) {
        throw new McpRegistryError(403, 'write_grant_human_only', `${subject} would be an enabled write tool: only a human operator can grant that`);
      }
      t.enabled = enabled;
      t.classOverride = override;
      if (patch.disclosure !== undefined) t.disclosure = patch.disclosure === null || t.schemaHash === null ? null : { class: patch.disclosure, schemaHash: t.schemaHash };
      if (patch.readAccepted !== undefined) t.readAccepted = patch.readAccepted && t.schemaHash !== null ? { schemaHash: t.schemaHash } : null;
      s.updatedAt = this.nextStamp(s.updatedAt);
      return { server: s, tool: t, grant };
    });
    return { tool: toolView(server, tool), grantedWrite: grant };
  }

  /** Probe a registered server again: record its health and its tool diff. */
  async test(name: string): Promise<McpServerTestResponse> {
    const current = this.find((await this.readFile()).servers, name);
    const config = configOf(current);
    const result = await this.probe(config, null, true);
    const stamp = new Date(this.now()).toISOString();
    let diff: McpToolDiff | null = null;
    const rec = await this.mutate((file) => {
      const s = this.find(file.servers, name);
      // A save with a different config landed while the probe ran: the result describes a server
      // that is no longer registered, so it is not applied to the new one.
      if (canonicalJson(configOf(s)) !== canonicalJson(config)) {
        throw new McpRegistryError(409, 'server_changed', `${name} was saved again while it was being tested; test it again`);
      }
      if (!result.ok) {
        const failures = s.health.consecutiveFailures + 1;
        const state = failures >= HEALTH_FAILING_AFTER ? 'failing' : s.health.state;
        s.health = { state, consecutiveFailures: failures, checkedAt: stamp, lastError: result.error };
        return s;
      }
      const probed = result.tools.map((t) => ({ ...t, schemaHash: hashOf(config, t) }));
      diff = diffTools(s.tools, probed);
      for (const t of s.tools) {
        const now = probed.find((p) => p.name === t.name);
        t.present = now !== undefined;
        if (now !== undefined) t.observedSchemaHash = now.schemaHash;
        // The mapping a REST call is made with stays the SAVED one: a changed mapping is a changed
        // schema hash, so the tool is unregistered (D-5) until it is previewed and saved again.
      }
      for (const p of probed) {
        if (s.tools.some((t) => t.name === p.name)) continue;
        s.tools.push({
          name: p.name,
          description: p.description,
          inputSchema: p.inputSchema,
          outputSchema: p.outputSchema,
          annotations: p.annotations,
          classOverride: null,
          // G1: a tool the server added is shown with the switch a save would give it.
          enabled: enabledOnSave(undefined, p),
          schemaHash: null,
          observedSchemaHash: p.schemaHash,
          present: true,
          ...(p.rest != null ? { rest: p.rest } : {}),
        });
      }
      // A host that answered with an error status is reachable: `ok`, with what it answered kept visible.
      s.health = { state: 'ok', consecutiveFailures: 0, checkedAt: stamp, lastError: result.note ?? null };
      return s;
    });
    return { ok: result.ok, error: result.ok ? null : result.error, diff, server: await this.view(rec) };
  }

  /** Write a server's secret to the OS store; answers the reference to put in its `auth.ref`. */
  async setSecret(name: string, value: string): Promise<string> {
    return this.serial(name, () => this.setSecretNow(name, value));
  }

  private async setSecretNow(name: string, value: string): Promise<string> {
    if (!this.deps.secrets.available) {
      throw new McpRegistryError(501, 'secret_store_unavailable', 'this platform has no OS secret store; reference a daemon env variable instead (auth.ref "env:<NAME>")');
    }
    // (crew#719) RE-KEY ONLY. A secret written for a name no registered server references is an
    // orphan nothing can find again — a keychain service's entries cannot be enumerated — and it
    // was the first half of the non-atomic add: secret, then save, with a window between them.
    // A NEW server's secret is staged with its preview and committed by `save`.
    // The route answers and audits the reference, so a value it contains would be echoed there (checked before the
    // lookup, as ever, and again for a renamed entry's own account below).
    const inRef = (r: string): void => {
      if (r.includes(value)) throw new McpRegistryError(400, 'secret_in_ref', 'the secret must not appear in its own reference; choose a different value');
    };
    inRef(keychainRef(name));
    const server = this.find((await this.readFile()).servers, name);
    // (crew#1514) A renamed entry keeps the account it was saved under.
    const account = ownAccount(server);
    const ref = keychainRef(account);
    inRef(ref);
    if (server.auth?.ref !== ref) {
      // The stored reference is a connection field: it is not echoed (an agent-kind caller reads errors too).
      throw new McpRegistryError(400, 'secret_not_referenced', `${name} does not reference ${ref}, so a secret stored there would be unreachable; stage it with the preview instead`);
    }
    // (DES-MCP-OAUTH) A signed-in entry's item holds its sign-in: a typed value would replace it with something crew
    // cannot send.
    if (server.auth?.oauth === true) throw new McpRegistryError(409, 'oauth_signed_in', `${name} signs in; sign in again instead of typing a secret`);
    // (crew#2047) A re-key is an edit of the entry: it moves the revision first, so a preview taken before it (one that
    // staged another secret, or was probed with the old one) cannot save over the new secret.
    await this.mutate((file) => {
      const s = file.servers.find((x) => x.name === name);
      if (s !== undefined) s.updatedAt = this.nextStamp(s.updatedAt);
    });
    await this.oauth.withAccount(account, () => this.deps.secrets.set(account, value));
    return ref;
  }

  /**
   * The broker's resolution of one subject (§6 step 2). `null` = no server of that name. A server
   * that is disabled, a tool that is disabled, `gone`, never saved, or whose schema changed since it
   * was saved reads `registered: false`, which the engine denies (D-5).
   */
  async resolveCall(server: string, tool: string): Promise<McpCallTarget | null> {
    const s = (await this.readFile()).servers.find((x) => x.name === server);
    if (s === undefined) return null;
    const t = s.tools.find((x) => x.name === tool);
    return {
      config: configOf(s),
      rest: t?.rest ?? null,
      annotations: t?.annotations ?? null,
      classOverride: t?.classOverride ?? null,
      schemaHash: t?.schemaHash ?? null,
      disclosure: t === undefined ? null : effectiveDisclosure(t),
      id: entryId(s),
      registered: s.enabled && t !== undefined && t.enabled && statusOf(s, t) === 'registered',
      resaveRequired: t !== undefined && !targetBound(s, t),
      ...(hasPmMarker(s) ? { pm: true } : {}),
    };
  }

  /**
   * Every tool a call could reach right now (slice S4, the shim's `list`): enabled servers, and
   * their enabled tools whose saved schema is the one last seen. Anything else is D-5 and would be
   * refused by the broker, so it is never offered.
   */
  async callableTools(): Promise<McpCallableTool[]> {
    const out: McpCallableTool[] = [];
    for (const s of (await this.readFile()).servers) {
      // (DES-PM-001 §3.1) A PM entry's tools are the gate's to list, bound to the unit's tracker set; never raw.
      // (CS9) The web source's tools are the gate's to list too.
      if (!s.enabled || hasPmMarker(s) || s.kind === 'web') continue;
      for (const t of s.tools) {
        if (!t.enabled || statusOf(s, t) !== 'registered') continue;
        out.push({
          server: s.name,
          id: entryId(s),
          tool: t.name,
          kind: configOf(s).kind,
          disclosure: effectiveDisclosure(t),
          annotations: t.annotations,
          classOverride: t.classOverride,
          description: t.description,
          inputSchema: t.inputSchema,
        });
      }
    }
    return out;
  }

  /**
   * The MCP inspector's resolution of a registered server (DES-MCP-INSPECTOR-001 §3): its config,
   * enabled or not (an operator debugs a server it switched off), or `null` for no such name.
   */
  async inspectTarget(name: string): Promise<McpUpstreamConfig | null> {
    const s = (await this.readFile()).servers.find((x) => x.name === name);
    return s === undefined ? null : configOf(s);
  }

  /** Check for an existing OS credential entry without reading its value. */
  async hasSavedSecret(ref: string): Promise<boolean> {
    return parseSecretRef(ref)?.kind === 'keychain' && secretIsSet(ref, this.deps.secrets);
  }

  /**
   * The secret a call to `config` is made with, resolved at the moment of the call and nowhere
   * else. `missing` = the server names a secret that resolves to nothing: the call is not made
   * unauthenticated.
   */
  async callSecret(config: McpUpstreamConfig): Promise<{ secret: string | null; missing: boolean }> {
    if (config.auth === null) return { secret: null, missing: false };
    const secret = await this.resolve(config.auth.ref);
    // (crew#2011) The value as it is sent (`auth.encode`): the caller injects it and scrubs it, one value for both.
    return { secret: secret === null ? null : await this.sentValue(config, secret, true), missing: secret === null };
  }

  /**
   * The value crew SENDS for a stored one: `auth.encode` applied, or (DES-MCP-OAUTH) for a signed-in server the current
   * access token for the stored sign-in, renewed first when it is about to expire. `persist`: the stored form came from
   * the keychain (a rotated refresh token is written back); a staged sign-in's is kept in memory until Save.
   */
  async sentValue(config: McpUpstreamConfig, stored: string, persist: boolean): Promise<string> {
    if (config.auth?.oauth !== true) {
      // A kept sign-in is never sent as a typed token (it holds the refresh token, for the authorization server only).
      if (parseOAuthStored(stored) !== null) throw new McpRegistryError(409, 'oauth_signed_in', `${config.name}'s keychain entry holds a sign-in, which is sent only as a sign-in (auth.oauth); sign in again, or type a token`);
      return injectedSecret(config.auth, stored);
    }
    const account = parseSecretRef(config.auth.ref);
    if (account?.kind !== 'keychain') throw new McpRegistryError(409, 'oauth_signin_expired', `${config.name}'s sign-in is not kept in the keychain; sign in again`);
    const use = { url: config.url ?? '', scopes: signInScopes(config.pm?.system ?? null) };
    return this.oauth.accessToken(account.account, stored, addressPolicyOf(config), persist, use).catch((err: unknown) => {
      throw oauthRefusal(err, config.name);
    });
  }

  // ── DES-MCP-OAUTH: sign in to a remote MCP server ───────────────────────────────────────

  /**
   * Start a browser sign-in for the `mcp-http` server at `url`, to be saved as `name` (a new entry's preview takes it
   * with `signin`) or for the saved entry `name` (`signInAgain`). The address policy is the saved entry's, else the one
   * the caller confirmed, else nothing confirmed.
   */
  async startSignIn(name: string, url: string, redirectUri: string, address: AddressPolicy | null, system: PmSystem | null): Promise<{ id: string; authorizeUrl: string; host: string }> {
    // Refused before the person signs in for nothing: there would be nowhere to keep it.
    if (!this.deps.secrets.available) throw new McpRegistryError(501, 'secret_store_unavailable', 'this platform has no OS secret store to keep a sign-in in');
    const saved = (await this.readFile()).servers.find((x) => x.name === name);
    if (saved !== undefined && (saved.kind !== 'mcp-http' || saved.url === null || saved.url !== url)) {
      throw new McpRegistryError(409, 'oauth_signin_other', `${name} is saved for another server; sign in to the server it is saved for, or choose another name`);
    }
    const policy = saved !== undefined ? addressPolicyOf(configOf(saved)) : (address ?? NO_CONFIRMATION);
    // A saved entry asks what its own PM system's tools need, whatever the caller named.
    const scopes = signInScopes(saved !== undefined ? (pmOf(saved)?.system ?? null) : system);
    return this.oauth.start({ name, url, redirectUri, policy, ...(scopes !== undefined ? { scopes } : {}) }).catch((err: unknown) => {
      throw oauthRefusal(err);
    });
  }

  /** Sign a saved, signed-in entry in again: the new sign-in replaces the kept one (a new grant: approvals bound to the old one are refused). */
  async signInAgain(name: string, signin: string): Promise<void> {
    return this.serial(name, async () => {
      const s = this.find((await this.readFile()).servers, name);
      const config = configOf(s);
      const account = ownAccount(s);
      if (config.auth?.oauth !== true || config.auth.ref !== keychainRef(account)) throw new McpRegistryError(409, 'oauth_not_signed_in', `${name} does not use a sign-in; save it again with one`);
      if (!this.deps.secrets.available) throw new McpRegistryError(501, 'secret_store_unavailable', 'this platform has no OS secret store');
      const stored = takeSignIn(this.oauth, signin, name, config.url ?? '', signInScopes(config.pm?.system ?? null));
      await this.oauth.withAccount(account, async () => {
        const old = parseOAuthStored((await this.deps.secrets.get(account)) ?? '');
        await this.deps.secrets.set(account, this.oauth.current(stored));
        // The old sign-in is over: a refresh still running for it answers nothing.
        if (old !== null) this.oauth.end(old.grant);
      });
      // A re-key is an edit of the entry (crew#2047): a preview taken before it cannot save over the new sign-in.
      await this.mutate((file) => {
        const x = file.servers.find((y) => y.name === name);
        if (x !== undefined) x.updatedAt = this.nextStamp(x.updatedAt);
      });
    });
  }

  /** Sign a saved entry out: revoke at the server where it offers that, delete the kept sign-in. The entry stays. */
  async signOut(name: string): Promise<{ revoked: boolean }> {
    return this.serial(name, async () => {
      const s = this.find((await this.readFile()).servers, name);
      const config = configOf(s);
      if (config.auth?.oauth !== true) throw new McpRegistryError(409, 'oauth_not_signed_in', `${name} does not use a sign-in`);
      const r = await this.oauth.signOut(ownAccount(s), addressPolicyOf(config)).catch((err: unknown) => {
        throw oauthRefusal(err, name);
      });
      await this.mutate((file) => {
        const x = file.servers.find((y) => y.name === name);
        if (x !== undefined) x.updatedAt = this.nextStamp(x.updatedAt);
      });
      return r;
    });
  }


  // ── Apps data sources (DES-APPS-001 §5, §7.4) ─────────────────────────────────────────────

  /**
   * A `sql` or `graphql` source as the sources routes need it: its config, its Allow writes switch
   * and its stored description (`null` until described). 404 for no such source, 400 for a server
   * that is not one.
   */
  async source(name: string): Promise<{ config: McpUpstreamConfig; allowWrites: boolean; description: StoredDescription | null; descriptorHash: string; enabled: boolean }> {
    const s = this.find((await this.readFile()).servers, name);
    const config = configOf(s);
    if (config.kind !== 'sql' && config.kind !== 'graphql') throw new McpRegistryError(400, 'not_a_source', `${name} is an ${config.kind} server, not a data source`);
    const descriptorHash = sourceDescriptorHash(config);
    const stored = await this.catalogs.read(name);
    // A description taken under another descriptor (a re-save since) is not this source's: not described.
    return { config, allowWrites: s.allowWrites === true, description: stored !== null && stored.descriptorHash === descriptorHash ? stored : null, descriptorHash, enabled: s.enabled };
  }

  /**
   * (DES-APPS-001 §9.4) A REST or MCP server's tool as an Apps query or API action uses it: the server's
   * config and descriptor hash, and the tool's record, with whether the person's saved schema still is the
   * one the server shows (`bound`). The per-tool switch (G1) governs agent runs only, so a tool's `enabled`
   * is not consulted here; a server switched off is. `null` = no such server or tool.
   */
  async appTool(server: string, tool: string): Promise<{ config: McpUpstreamConfig; tool: McpToolRecord; bound: boolean } | null> {
    const s = (await this.readFile()).servers.find((x) => x.name === server);
    if (s === undefined || (s.kind !== 'rest' && s.kind !== 'mcp-http' && s.kind !== 'mcp-stdio')) return null;
    // (DES-PM-001) PM-1 gives Apps no PM entry: its tools are read only through the gate's bindings.
    if (hasPmMarker(s)) return null;
    const t = s.tools.find((x) => x.name === tool);
    if (t === undefined) return null;
    return { config: configOf(s), tool: structuredClone(t), bound: s.enabled && statusOf(s, t) === 'registered' };
  }

  /** (K2b) A server's config and whether it is switched on, from ONE read of the store (no presentation work). */
  async snapshot(name: string): Promise<{ config: McpUpstreamConfig; enabled: boolean } | null> {
    const s = (await this.readFile()).servers.find((x) => x.name === name);
    return s === undefined ? null : { config: configOf(s), enabled: s.enabled };
  }

  /** Store a fresh description of a source (a re-describe), bound to the descriptor it was taken under. */
  async saveDescription(name: string, description: SourceDescription, descriptorHash: string): Promise<void> {
    // Checked and written in the registry's one-at-a-time chain (serialized with every save), so a save that
    // lands while the source was being described always wins. The description lives in the catalog store, not the
    // registry file, so this writes no registry generation (crew#1299 review: the ten-minute re-describe of every
    // used source would otherwise flush the operator's restore points).
    await this.deps.store.inspect(async (raw) => {
      const file = normalizeRegistryFile(raw);
      const s = this.find(file.servers, name);
      if (sourceDescriptorHash(configOf(s)) !== descriptorHash) throw new McpRegistryError(409, 'server_changed', `${name} was saved again while it was being described; describe it again`);
      await this.catalogs.write(name, { ...description, descriptorHash });
    });
  }

  /**
   * (DES-APPS-001 §7.4) Turn a Postgres source's Allow writes switch on or off. The route allows a
   * human operator only and audits it; turning it off withdraws the source's row-write grants (the
   * caller's hook). Answers whether it changed.
   */
  async setAllowWrites(name: string, allowed: boolean): Promise<{ before: boolean; after: boolean; server: McpServer }> {
    const { before, rec } = await this.mutate((file) => {
      const s = this.find(file.servers, name);
      if (!isPostgresRecord(s)) throw new McpRegistryError(400, 'writes_not_supported', `${name} is not a Postgres source: v1 row writes are Postgres only`);
      const was = s.allowWrites === true;
      s.allowWrites = allowed;
      s.updatedAt = this.nextStamp(s.updatedAt);
      return { before: was, rec: s };
    });
    return { before, after: allowed, server: await this.view(rec) };
  }

  /**
   * Register (or replace) an uploaded snapshot as a `sql`/`sqlite` source (DES-APPS-001 §5.1). The
   * upload IS the person's act, so there is no preview; a name held by any other kind is refused.
   */
  async registerSnapshotSource(name: string, digest: string, description: SourceDescription): Promise<McpServer> {
    if (name === APPS_SERVER) throw new McpRegistryError(400, 'reserved_name', `"${APPS_SERVER}" is reserved: mcp:apps/<tool> is crew's own Apps self-check; choose another name`);
    if (name === CREW_SOURCE || name === ESTATE_SERVER) throw new McpRegistryError(400, 'reserved_name', `"${name}" is reserved; choose another name`);
    const stamp = new Date(this.now()).toISOString();
    const rec = await this.mutate(async (file) => {
      const prior = file.servers.find((s) => s.name === name);
      const retiring = retiredBy(file.servers, name);
      if (retiring !== undefined) throw retiredName(name, retiring);
      if (prior !== undefined && !(prior.kind === 'sql' && prior.sql?.driver === 'sqlite')) {
        throw new McpRegistryError(409, 'name_taken', `${name} is already a registered ${prior.kind} server; choose another name`);
      }
      const record: McpServerRecord = {
        id: prior?.id ?? randomUUID(),
        name,
        kind: 'sql',
        command: null,
        args: [],
        url: null,
        auth: null,
        sql: { driver: 'sqlite', snapshot: digest },
        viewsAllowed: [],
        enabled: true,
        health: { state: 'ok', consecutiveFailures: 0, checkedAt: stamp, lastError: null },
        registeredAt: prior?.registeredAt ?? stamp,
        updatedAt: this.nextStamp(prior?.updatedAt),
        tools: [],
        // (crew#1514) A new upload of a renamed source keeps the names it retired.
        ...(prior?.formerNames !== undefined && prior.formerNames.length > 0 ? { formerNames: [...prior.formerNames] } : {}),
        ...(prior?.keychainAccount !== undefined ? { keychainAccount: prior.keychainAccount } : {}),
        // (DES-KNOWLEDGE-DATA-001 §7.1) A new upload of the same name keeps the person's agent switches; "query"
        // only when it is the same snapshot (a new digest is a new descriptor).
        ...(prior?.agents !== undefined ? { agents: { ...agentAccessOf(prior), query: agentAccessOf(prior).query && prior.sql?.snapshot === digest } } : {}),
      };
      file.servers = [...file.servers.filter((s) => s.name !== name), record];
      await this.catalogs.write(name, { ...description, descriptorHash: sourceDescriptorHash(configOf(record)) });
      return record;
    });
    return this.view(rec);
  }

  /**
   * (CS9) The web source's entry, written by its consented install only (`POST /sources/web/install`): `kind: 'web'`,
   * no command, URL, secret or raw tools (its tools are the gate's). A name held by another kind is refused. Every
   * install, a new lock's included, leaves "Agents can query" OFF: the person turns it on again.
   */
  async registerWebSource(name = 'web'): Promise<McpServer> {
    const stamp = new Date(this.now()).toISOString();
    const rec = await this.mutate(async (file) => {
      const prior = file.servers.find((s) => s.name === name);
      const retiring = retiredBy(file.servers, name);
      if (retiring !== undefined) throw retiredName(name, retiring);
      if (prior !== undefined && prior.kind !== 'web') throw new McpRegistryError(409, 'name_taken', `${name} is already a registered ${prior.kind} server; rename or remove it first`);
      const other = file.servers.find((s) => s.kind === 'web' && s.name !== name);
      if (other !== undefined) throw new McpRegistryError(409, 'name_taken', `the web source is already registered as ${other.name}`);
      const record: McpServerRecord = {
        id: prior?.id ?? randomUUID(),
        name,
        kind: 'web',
        command: null,
        args: [],
        url: null,
        auth: null,
        enabled: true,
        health: { state: 'ok', consecutiveFailures: 0, checkedAt: stamp, lastError: null },
        registeredAt: prior?.registeredAt ?? stamp,
        updatedAt: this.nextStamp(prior?.updatedAt),
        tools: [],
        agents: { ...agentAccessOf(prior ?? {}), query: false },
      };
      file.servers = [...file.servers.filter((s) => s.name !== name), record];
      return record;
    });
    return this.view(rec);
  }

  // ── Generations (DES-KNOWLEDGE-DATA-001 §5.5) ──────────────────────────────────────────────

  /**
   * Read, normalize, VALIDATE and RECONCILE a kept generation, with no side effect on the registry (§5.5): the one
   * snapshot a restore plans its approval withdrawals against and then commits as it is, so a restore refused for
   * any reason withdraws nothing, and a generation pruned meanwhile cannot fail it half-way. 404
   * `unknown_generation` when it is not kept; 409 `generation_unreadable` when it cannot be read, does not parse, or
   * holds a record crew could not have written; 400 with the policy's code when a database source fails the
   * deployment policy (a hand edit).
   *
   * The reconciliation fails closed: "query" and Allow writes come back OFF on every source (a person turns them on
   * again); a missing secret disables its server at the commit ({@link restore}); grants stay bound to their
   * descriptors and are judged where they are used. The secret check reads the value only to compare it with
   * nothing, and drops it at once.
   */
  async planRestore(generation: number): Promise<RestorePlan> {
    let kept: McpRegistryFile | null;
    try {
      kept = await this.deps.store.readGeneration(generation);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new McpRegistryError(409, 'generation_unreadable', `generation ${generation} cannot be read, so it cannot be restored: ${why}`);
    }
    if (kept === null) throw new McpRegistryError(404, 'unknown_generation', `generation ${generation} is not kept (the registry keeps the last ${GENERATIONS_KEPT})`);
    let servers: McpServerRecord[];
    try {
      for (const raw of kept.servers) {
        const problem = recordShapeProblem(raw);
        if (problem !== null) throw new Error(`${String((raw as { name?: unknown }).name)}: ${problem}`);
      }
      servers = structuredClone(normalizeRegistryFile(kept).servers);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new McpRegistryError(409, 'generation_unreadable', `generation ${generation} is not a registry crew can read: ${why}`);
    }
    // (crew#1514) An entry the generation holds under another name than the live one was renamed since: the rules,
    // picks and keychain account follow the live name, so the restore is refused until it is renamed back.
    crossesRename(generation, servers, (await this.readFile()).servers);
    for (const s of servers) {
      if (s.kind !== 'toolbox-source') continue;
      try {
        checkSourceDocument(s.toolbox, { runtime: s.runtime ?? 'native' });
      } catch (err) {
        throw policyRefusal(err);
      }
    }
    const queryReset: string[] = [];
    const writesReset: string[] = [];
    for (const s of servers) {
      if (!isGovernedRecord(s)) continue;
      const a = agentAccessOf(s);
      if (a.query) queryReset.push(s.name);
      if (s.agents !== undefined || a.query) s.agents = { ...a, query: false };
      if (s.allowWrites === true) writesReset.push(s.name);
      if (isPostgresRecord(s)) s.allowWrites = false;
    }
    return Object.freeze({ generation, servers: Object.freeze(servers), queryReset: Object.freeze(queryReset), writesReset: Object.freeze(writesReset) });
  }

  /**
   * Commit a planned restore (§5.5). The route calls it under every affected server's lock, after its approval
   * withdrawals, so the secrets are judged HERE, after any removal of those servers has finished (codex r3): a server
   * whose secret reference does not RESOLVE to a value now comes back DISABLED, `secret_missing`. Nothing here can
   * throw on a planned record, so after the withdrawals only a failing write refuses a restore (the registry is then
   * unchanged and the approvals withdrawn: the safe direction).
   *
   * `expected` is the set of servers the route locked and judged. A server registered after that (it holds no lock of
   * the restore's) is not overwritten: the restore is refused, 409 `registry_busy`, and nothing is written.
   */
  async restore(plan: RestorePlan, expected?: readonly string[]): Promise<McpRegistryRestoreResponse> {
    const servers = structuredClone(plan.servers) as McpServerRecord[];
    const disabled: McpRegistryRestoreResponse['disabled'] = [];
    const stamp = new Date(this.now()).toISOString();
    for (const s of servers) {
      if (s.auth === null || (await this.secretResolves(s.auth))) continue;
      if (s.enabled) disabled.push({ name: s.name, code: 'secret_missing' });
      s.enabled = false;
      s.health = { ...s.health, checkedAt: stamp, lastError: `secret_missing: ${s.auth.ref} resolves to no secret; set it, then switch ${s.name} on` };
      s.updatedAt = stamp;
    }
    const { current, tombstoned } = await this.mutate((file) => {
      // (crew#1514) Again inside the write: a rename that landed after the plan was made is not undone by it.
      crossesRename(plan.generation, servers, file.servers);
      if (expected !== undefined) {
        const late = file.servers.map((s) => s.name).filter((n) => !expected.includes(n));
        if (late.length > 0) throw new McpRegistryError(409, 'registry_busy', `${late.join(', ')} was registered while the restore ran; nothing was restored: try again`);
      }
      // (crew#1328, crew#1354) A source or tracker the restored generation does not hold is erased from estate too; one
      // it brings back is not (its own projection replaces what estate holds).
      const kept = servers.flatMap(estateSourceIds);
      const dropped = file.servers.flatMap(estateSourceIds).filter((t) => !kept.some((k) => k.id === t.id && k.kind === t.kind));
      for (const kind of ['source', 'tracker'] as const) dropEstateTombstones(file, kind, new Set(kept.filter((k) => k.kind === kind).map((k) => k.id)));
      addEstateTombstones(file, dropped, stamp);
      // (crew#2047) Every restored entry gets a fresh revision, later than both the one it replaces and its own: a
      // restore never brings back a revision an outstanding preview was taken against.
      for (const s of servers) s.updatedAt = this.nextStamp(s.updatedAt, file.servers.find((x) => entryId(x) === entryId(s))?.updatedAt);
      file.servers = servers;
      return { current: file.generation ?? 0, tombstoned: dropped };
    });
    this.tombstoned(tombstoned);
    for (const s of servers) if (isSourceRecord(s)) this.sourceChanged(s.name);
    // (DES-PM-001 §3.4) A restored generation brings its tracker links back: the projection reconciles to them.
    this.onRestored?.();
    return { restored: plan.generation, generation: current + 1, servers: servers.length, disabled, queryReset: [...plan.queryReset], writesReset: [...plan.writesReset] };
  }

  /**
   * `resolveSecret` for this registry: a gh refusal (not installed, signed out, no token) is a named 409,
   * so every route that reads a source's secret answers its code instead of a 500.
   */
  private async resolve(ref: string): Promise<string | null> {
    try {
      return await resolveSecret(ref, this.deps.secrets, this.env, this.deps.gh);
    } catch (err) {
      const gh = ghCliErrorOf(err);
      if (gh !== null) throw new McpRegistryError(409, gh.code, gh.message);
      throw err;
    }
  }

  /** Whether a secret reference resolves to a non-empty value now; any error reading it counts as no (fail closed). */
  private async secretResolves(auth: McpAuthConfig): Promise<boolean> {
    try {
      const value = await this.resolve(auth.ref);
      return value !== null && value !== '';
    } catch {
      return false;
    }
  }

  /**
   * A config as a save will store it (DES-KNOWLEDGE-DATA-001 §5.1): a network Postgres source, sent in K1's form
   * or as a Toolbox document, becomes a Toolbox-form entry (descriptor version 2), checked against the deployment
   * policy; a native-runtime entry carries its K1 projection, which is what the probe describes.
   */
  private forSave(config: McpUpstreamConfig): McpUpstreamConfig {
    try {
      if (config.kind === 'sql' && config.sql?.driver === 'postgres') {
        const entry = toolboxEntryFromSql(config, 2);
        return entry === null ? config : { ...config, entry };
      }
      if (config.kind !== 'toolbox-source') return config;
      const raw = config.entry ?? null;
      if (raw === null) throw new McpRegistryError(400, 'bad_toolbox', 'a toolbox-source carries its Toolbox source document');
      const toolbox = checkSourceDocument(raw.toolbox, { runtime: raw.runtime });
      const entry: ToolboxSourceEntry = { toolbox, runtime: raw.runtime, tls: { mode: raw.tls.mode, ca: raw.tls.ca ?? null }, descriptorVersion: 2, policyVersion: policyVersionOf(toolbox.type) };
      if (raw.runtime === 'native') {
        return { ...config, kind: 'sql', sql: sqlFromToolboxEntry(entry), viewsAllowed: config.viewsAllowed ?? [], address: config.address ?? { ...NO_CONFIRMATION, allow: [] }, entry };
      }
      if (this.deps.toolboxProbe === undefined) {
        throw new McpRegistryError(501, 'runtime_unavailable', 'this daemon has no Toolbox runtime yet: save the source with runtime "native" (Postgres)');
      }
      return { ...config, entry };
    } catch (err) {
      throw policyRefusal(err);
    }
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────

  /** The registry as every reader sees it: ids present, K1 Postgres records mapped (DES-KNOWLEDGE-DATA-001 §5.4). */
  private async readFile(): Promise<McpRegistryFile> {
    return normalizeRegistryFile(await this.deps.store.read());
  }

  /**
   * One mutation of the normalized registry. The write persists the normalized form (ids, mapped entries). Every
   * Toolbox document that is new or changed by the mutation is checked against its deployment policy before the
   * write lands, so no path saves one the policy refuses.
   */
  private mutate<T>(fn: (file: McpRegistryFile) => T | Promise<T>): Promise<T> {
    return this.deps.store.mutate(async (file) => {
      normalizeRegistryFile(file);
      // What the policy judges: the document AND the runtime it is judged for.
      const judged = (s: McpServerRecord): string => canonicalJson({ toolbox: s.toolbox ?? null, runtime: s.runtime ?? null, kind: s.kind });
      const before = new Map(file.servers.map((s) => [s.name, judged(s)]));
      const result = await fn(file);
      for (const s of file.servers) {
        if (s.kind !== 'toolbox-source') continue;
        if (before.get(s.name) === judged(s)) continue;
        try {
          checkSourceDocument(s.toolbox, { runtime: s.runtime ?? 'native' });
        } catch (err) {
          throw policyRefusal(err);
        }
      }
      return result;
    });
  }

  /**
   * (crew#2047) An edit's `updatedAt`: now, or 1 ms after the latest of `after` when the clock has not passed it, so
   * every operator edit moves the revision a preview binds (two edits in one millisecond, a clock stepped back).
   */
  private nextStamp(...after: Array<string | undefined>): string {
    let t = this.now();
    for (const a of after) {
      const ms = a === undefined ? Number.NaN : Date.parse(a);
      if (Number.isFinite(ms) && ms >= t) t = ms + 1;
    }
    return new Date(t).toISOString();
  }

  /** (crew#2047) Run `fn` alone for `name`, after every earlier {@link serial} call for it (a failed one included). */
  private serial<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.serialTails.get(name) ?? Promise.resolve()).then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.serialTails.set(name, tail);
    void tail.then(() => {
      if (this.serialTails.get(name) === tail) this.serialTails.delete(name);
    });
    return run;
  }

  private find(servers: McpServerRecord[], name: string): McpServerRecord {
    const s = servers.find((x) => x.name === name);
    if (s === undefined) throw new McpRegistryError(404, 'unknown_server', `no MCP server named ${name}`);
    return s;
  }

  private hold(hash: string, preview: HeldPreview): void {
    const now = this.now();
    for (const [k, v] of this.previews) if (v.expiresAt <= now) this.previews.delete(k);
    this.previews.delete(hash);
    this.previews.set(hash, preview);
    while (this.previews.size > PREVIEW_CACHE_MAX) this.previews.delete(this.previews.keys().next().value as string);
  }

  /**
   * Probe with the server's secret. A server whose `auth` names a secret that resolves to nothing
   * is NOT probed unauthenticated (that would register what an anonymous caller sees): it fails
   * without connecting.
   */
  private async probe(config: McpUpstreamConfig, staged: string | null = null, reach = false): Promise<ProbeResult | { ok: false; error: string; missingSecret: true }> {
    // (DES-KNOWLEDGE-DATA-001 §6.3) A Toolbox-runtime source is probed by the Toolbox runtime, never as a server.
    // (CS9) The web source is no MCP server: its sheet shows its own state.
    if (config.kind === 'web') return { ok: false, error: 'the web source is checked on its own sheet (Settings → Sources → the web source)' };
    const prober = config.kind === 'toolbox-source' ? this.deps.toolboxProbe : this.deps.probe;
    if (prober === undefined) return { ok: false, error: 'this daemon has no Toolbox runtime' };
    // (crew#2238) Test connection also asks a `rest` base URL: its document may never have touched it.
    const run = async (secret: string | null): Promise<ProbeResult> => {
      const r = await prober(config, secret);
      if (!reach || config.kind !== 'rest' || !r.ok) return r;
      const up = await (this.deps.reachRest ?? checkRestReachable)(config, secret);
      return up.ok ? (up.note === undefined ? r : { ...r, note: up.note }) : { ok: false, error: up.error };
    };
    if (config.auth === null) return run(null);
    // (crew#719) A staged secret is probed with instead of being written first. The caller has
    // already checked it belongs to THIS server's keychain reference.
    const secret = staged ?? (await this.resolve(config.auth.ref));
    if (secret === null) {
      return { ok: false, error: `auth.ref ${config.auth.ref} resolves to no secret: set it, then try again`, missingSecret: true };
    }
    // (crew#2011) Probed with the value as it is sent, which the prober also scrubs. (DES-MCP-OAUTH) A signed-in
    // server is probed with its access token; a staged sign-in's is never written back from here.
    return run(await this.sentValue(config, secret, staged === null));
  }

  private async authState(auth: McpAuthConfig | null): Promise<McpAuthState> {
    if (auth === null) return 'none';
    if (parseSecretRef(auth.ref) === null) return 'missing';
    return (await secretIsSet(auth.ref, this.deps.secrets, this.env, this.deps.gh)) ? 'set' : 'missing';
  }

  /** A PM entry's links as the sheet shows them (read-only there; written only through the tracker-links routes). */
  private trackerLinksOf(s: McpServerRecord): TrackerLink[] {
    const pm = pmOf(s);
    return pm === null ? [] : trackerLinkViews({ id: entryId(s), name: s.name, system: pm.system }, trackersOf(s), this.trackerProjection);
  }

  private async view(s: McpServerRecord): Promise<McpServer> {
    const tools = s.tools.map((t) => toolView(s, t));
    const live = tools.filter((t) => t.status !== 'gone');
    const isSource = isSourceRecord(s);
    const pm = pmOf(s);
    return {
      id: entryId(s),
      ...configView(configOf(s)),
      ...(isPostgresRecord(s) ? { allowWrites: s.allowWrites === true } : {}),
      ...(isSource ? { descriptorHash: sourceDescriptorHash(configOf(s)), agents: agentAccessOf(s) } : {}),
      ...(pm !== null ? { agents: agentAccessOf(s), trackers: this.trackerLinksOf(s) } : {}),
      ...(s.formerNames !== undefined && s.formerNames.length > 0 ? { formerNames: [...s.formerNames] } : {}),
      ...(s.keychainAccount !== undefined ? { keychainAccount: s.keychainAccount } : {}),
      authState: await this.authState(s.auth),
      enabled: s.enabled,
      health: s.health,
      registeredAt: s.registeredAt,
      updatedAt: s.updatedAt,
      tools,
      counts: {
        total: live.length,
        enabled: live.filter((t) => t.enabled).length,
        registered: live.filter((t) => t.status === 'registered').length,
        read: live.filter((t) => t.class === 'read').length,
        write: live.filter((t) => t.class === 'write').length,
        destructive: live.filter((t) => t.class === 'destructive').length,
      },
    };
  }
}

/**
 * A record as every consumer reads it: the READ-PATH PROJECTION (DES-KNOWLEDGE-DATA-001 §5.4). A native-runtime
 * `toolbox-source` entry answers K1's `kind: 'sql'` config, with `config.sql` synthesised from its Toolbox document,
 * so no consumer sees the new form until it moves onto the gate (M3b); `config.entry` carries the stored form. A
 * `runtime: 'toolbox'` entry keeps `kind: 'toolbox-source'` and has no `sql`: Apps cannot read it in v1 (§6.3).
 */
export function configOf(s: McpServerRecord): McpUpstreamConfig {
  const pm = pmOf(s);
  const base: McpUpstreamConfig = { name: s.name, kind: s.kind, command: s.command, args: s.args, url: s.url, auth: s.auth, ...(s.id !== undefined ? { id: s.id } : {}), ...(pm !== null ? { pm } : {}), ...(s.env !== undefined && Object.keys(s.env).length > 0 ? { env: { ...s.env } } : {}) };
  if (s.kind === 'toolbox-source') {
    const entry = entryOf(s);
    const address = s.address ?? { ...NO_CONFIRMATION, allow: [] };
    if (entry === null) return { ...base, address };
    if (entry.runtime === 'native') return { ...base, kind: 'sql', sql: sqlFromToolboxEntry(entry), viewsAllowed: s.viewsAllowed ?? [], address, entry };
    return { ...base, address, viewsAllowed: s.viewsAllowed ?? [], entry };
  }
  if (s.kind === 'mcp-stdio') return base;
  if (s.kind === 'sql') {
    const sqlite = s.sql?.driver === 'sqlite';
    return { ...base, sql: s.sql ?? null, viewsAllowed: s.viewsAllowed ?? [], ...(sqlite ? {} : { address: s.address ?? { ...NO_CONFIRMATION, allow: [] } }) };
  }
  if (s.kind === 'graphql') return { ...base, address: s.address ?? { ...NO_CONFIRMATION, allow: [] } };
  const address = s.address ?? legacyAddress(s);
  if (s.kind !== 'rest') return { ...base, address };
  return { ...base, openapiUrl: s.openapiUrl ?? null, openapi: s.openapi ?? null, operations: s.operations ?? null, address };
}

/**
 * (DES-APPS-001 §5.2) The confirmation of a record saved before the dialer, which has none. Only
 * what is safe to re-derive: the IP literal, or `localhost`, it was explicitly registered at — an
 * `mcp-http` server's url, or the origin a `rest` server's operator confirmed with G2's
 * `allowOrigin` (before the dialer, the only way a rest server reached a loopback or private host).
 * An IP literal is the exact address (no name to re-resolve); `localhost` is loopback by definition
 * (RFC 6761). A private NAME is not re-derived: its calls are refused, naming the range to confirm,
 * until the server is saved again with one.
 */
export function legacyAddress(s: Pick<McpServerRecord, 'kind' | 'url' | 'allowedOrigin'>): AddressPolicy {
  const raw = s.kind === 'mcp-http' ? s.url : s.kind === 'rest' ? (s.allowedOrigin ?? null) : null;
  const allow = exactRangesFor(raw);
  if (allow.length === 0) return { ...NO_CONFIRMATION, allow: [] };
  // A private IP literal registered over http was registered as plaintext; loopback never needs it.
  const host = new URL(raw as string).hostname.replace(/^\[|\]$/g, '');
  const plaintext = new URL(raw as string).protocol === 'http:' && isIP(host) !== 0 && classifyAddress(host).cls === 'private';
  return { allow, plaintext };
}

interface ConfigView {
  name: string;
  kind: McpUpstreamKind;
  command: string | null;
  args: string[];
  url: string | null;
  auth: McpAuthConfig | null;
  env?: Record<string, string>;
  openapiUrl?: string | null;
  operations?: string[] | null;
  address?: AddressPolicy;
  sql?: { driver: 'postgres' | 'mysql' | 'sqlite'; host: string | null; port: number | null; database: string | null; user: string | null; tls: 'verify-full' | 'disable'; ca: boolean; snapshot: string | null };
  viewsAllowed?: string[];
  runtime?: 'native' | 'toolbox';
  toolbox?: ToolboxSourceEntry['toolbox'];
  descriptorVersion?: 1 | 2;
  policyVersion?: string;
  pm?: { system: PmSystem };
}

/** What a response shows of a config. A pasted OpenAPI document is not echoed back. */
function configView(c: McpUpstreamConfig): ConfigView {
  const view: ConfigView = { name: c.name, kind: c.kind, command: c.command, args: c.args, url: c.url, auth: c.auth };
  if (c.pm != null) view.pm = { system: c.pm.system };
  if (c.env !== undefined && Object.keys(c.env).length > 0) view.env = { ...c.env };
  if (c.kind === 'rest') {
    view.openapiUrl = c.openapiUrl ?? null;
    view.operations = c.operations ?? null;
  }
  if (c.kind !== 'mcp-stdio' && !(c.kind === 'sql' && c.sql?.driver === 'sqlite')) view.address = c.address ?? { ...NO_CONFIRMATION, allow: [] };
  if (c.kind === 'sql' && c.sql != null) {
    view.sql = { driver: c.sql.driver, host: c.sql.host ?? null, port: c.sql.port ?? null, database: c.sql.database ?? null, user: c.sql.user ?? null, tls: c.sql.tls ?? 'verify-full', ca: c.sql.ca != null, snapshot: c.sql.snapshot ?? null };
    view.viewsAllowed = c.viewsAllowed ?? [];
  }
  // (DES-KNOWLEDGE-DATA-001 §5.1) The stored form of a database source: its Toolbox document (the password is a
  // placeholder, never a value), runtime and versions. A human operator's view only.
  if (c.entry != null) {
    view.runtime = c.entry.runtime;
    view.toolbox = c.entry.toolbox;
    view.descriptorVersion = c.entry.descriptorVersion;
    view.policyVersion = c.entry.policyVersion;
    if (c.kind === 'toolbox-source') view.viewsAllowed = c.viewsAllowed ?? [];
  }
  return view;
}

/**
 * (G1, DES-data-connectors §3) The switch a save gives a tool when the operator grants nothing:
 * - the schema the operator last saved, unchanged: its switch as they left it;
 * - otherwise a `write` or `destructive` tool (by its own annotations; an override does not survive
 *   a schema change) is DISABLED until the operator grants it, so a grant covers one schema;
 * - otherwise a `read` tool keeps its switch, and a new one is enabled.
 */
export function enabledOnSave(
  was: Pick<McpToolRecord, 'enabled' | 'schemaHash'> | undefined,
  next: { annotations: McpToolAnnotations | null; schemaHash: string },
): boolean {
  if (was !== undefined && was.schemaHash !== null && was.schemaHash === next.schemaHash) return was.enabled;
  if (deriveToolClass(next.annotations) !== 'read') return false;
  return was?.enabled ?? true;
}

/** (G1) Whether enabling a tool with these annotations and class override grants a write. */
export function isWriteGrant(annotations: McpToolAnnotations | null, classOverride: McpToolClass | null): boolean {
  const derived = deriveToolClass(annotations);
  return derived !== 'read' || effectiveToolClass(derived, classOverride) !== 'read';
}

export function toolStatus(t: Pick<McpToolRecord, 'present' | 'schemaHash' | 'observedSchemaHash'>): McpToolStatus {
  if (!t.present) return 'gone';
  return t.schemaHash !== null && t.schemaHash === t.observedSchemaHash ? 'registered' : 'unregistered';
}

/**
 * (G2) Why saving a `rest` preview with this egress is refused, or `null` when it may be saved: an
 * `allowOrigin` naming another origin; or a base URL that matches none of the spec's `servers`, a
 * private host, or one that did not resolve, with neither `allowOrigin` naming the origin nor
 * `prior` (the record as it is now) holding it as confirmed.
 */
function egressRefusal(egress: Omit<McpRestEgress, 'confirmRequired'>, allowOrigin: string | null, prior: Pick<McpServerRecord, 'allowedOrigin'> | undefined): McpRegistryError | null {
  if (allowOrigin !== null && allowOrigin !== egress.origin) {
    return new McpRegistryError(409, 'egress_unconfirmed', `allowOrigin ${JSON.stringify(allowOrigin)} is not this server's origin; to confirm it, name exactly ${egress.origin}`);
  }
  if (allowOrigin !== null || prior?.allowedOrigin === egress.origin) return null;
  // (DES-APPS-001 §5.2) A loopback, private or unresolvable host is the dialer's to judge, at every
  // connection under the server's confirmed ranges; a preview could not have reached here with an
  // unconfirmed one. `allowOrigin` is only the operator accepting a base URL the spec does not list.
  const why = [
    ...(egress.matches ? [] : [egress.servers.length === 0 ? 'the OpenAPI document names no server crew can check it against' : `it matches none of the OpenAPI document's servers (${egress.servers.join(', ')})`]),
  ];
  if (why.length === 0) return null;
  return new McpRegistryError(409, 'egress_unconfirmed', `the calls would go to ${egress.origin}${egress.basePath}, but ${why.join(', and ')}: to use it anyway, save with allowOrigin set to exactly ${egress.origin}`);
}

/** A tool's schema hash: a `rest` tool's also covers its server's target (G2). */
function hashOf(config: Pick<McpUpstreamConfig, 'kind' | 'url' | 'auth'>, t: HashedToolShape): string {
  return toolSchemaHash(t, config.kind === 'rest' ? restTarget(config) : null);
}

/**
 * (G2) Whether a saved `rest` tool's hash covers the target its server's calls go to now. The
 * hash is recomputed from the saved tool and the saved config, so a tool saved before G2 (whose
 * hash has no target), and a record whose url or auth header changed outside a save, read
 * `unregistered` and are denied (D-5) until the operator saves the server again. Nothing re-hashes
 * an existing registration silently.
 */
function targetBound(s: McpServerRecord, t: McpToolRecord): boolean {
  if (s.kind !== 'rest' || t.schemaHash === null) return true;
  return hashOf(s, t) === t.schemaHash;
}

/** {@link toolStatus}, plus (G2) a `rest` tool whose saved hash does not cover its target is `unregistered`. */
function statusOf(s: McpServerRecord, t: McpToolRecord): McpToolStatus {
  const status = toolStatus(t);
  return status === 'registered' && !targetBound(s, t) ? 'unregistered' : status;
}

function toolView(s: McpServerRecord, t: McpToolRecord): McpTool {
  const derivedClass = deriveToolClass(t.annotations);
  const pm = pmOf(s);
  return {
    name: t.name,
    ...(t.rest != null ? { rest: t.rest } : {}),
    subject: mcpSubject(s.name, t.name),
    description: t.description,
    annotations: t.annotations,
    inputSchema: t.inputSchema,
    derivedClass,
    classOverride: t.classOverride,
    class: effectiveToolClass(derivedClass, t.classOverride),
    enabled: t.enabled,
    status: statusOf(s, t),
    schemaHash: t.schemaHash,
    observedSchemaHash: t.observedSchemaHash,
    disclosure: effectiveDisclosure(t),
    readAccepted: effectiveReadAccepted(t),
    ...(pm !== null ? { binding: t.binding == null ? null : { policy: t.binding.policy, schemaHash: t.binding.schemaHash, inForce: bindingInForce(pm.system, t) !== null } } : {}),
  };
}

/** The difference between the registered tools and a probe's (by name, then schema hash). */
export function diffTools(registered: ReadonlyArray<Pick<McpToolRecord, 'name' | 'schemaHash' | 'present'>>, probed: ReadonlyArray<{ name: string; schemaHash: string }>): McpToolDiff {
  const known = registered.filter((t) => t.present);
  const diff: McpToolDiff = { added: [], removed: [], changed: [], unchanged: [] };
  for (const p of probed) {
    const was = known.find((t) => t.name === p.name);
    // A tool that was never registered (added after the last save) is still `added`.
    if (was === undefined || was.schemaHash === null) diff.added.push(p.name);
    else if (was.schemaHash === p.schemaHash) diff.unchanged.push(p.name);
    else diff.changed.push(p.name);
  }
  for (const t of known) if (!probed.some((p) => p.name === t.name)) diff.removed.push(t.name);
  return diff;
}

// ── The one registry's entry (DES-KNOWLEDGE-DATA-001 §5) ─────────────────────────────────────────

/** An estate source id a record's structure lives under, and which projector writes it. */
export type EstateTarget = Pick<EstateTombstone, 'id' | 'kind'>;

/**
 * (crew#1328, crew#1354) The estate source ids a record's structure lives under: a data source's entry id (its
 * projected catalog), and a PM entry's trackers, retired ones included.
 */
export function estateSourceIds(s: McpServerRecord): EstateTarget[] {
  const out: EstateTarget[] = [];
  if (isSourceRecord(s)) out.push({ id: entryId(s), kind: 'source' });
  if (pmOf(s) !== null) {
    for (const t of trackersOf(s)) out.push({ id: t.id, kind: 'tracker' });
    for (const r of s.retired ?? []) out.push({ id: r.id, kind: 'tracker' });
  }
  return out;
}

/**
 * Add `targets` to the registry's tombstones. An id already waiting keeps its tombstone (its writer erases by id, after
 * reading the registry, so one is enough); nothing is ever evicted (codex on #1735: a dropped one is never erased).
 */
export function addEstateTombstones(file: McpRegistryFile, targets: readonly EstateTarget[], at: string): void {
  const list = file.estateTombstones ?? [];
  for (const t of targets) if (!list.some((x) => x.id === t.id && x.kind === t.kind)) list.push({ id: t.id, kind: t.kind, at });
  if (list.length > 0) file.estateTombstones = list;
}

/**
 * Drop the tombstones of `kind` whose id `settled` names (their writer erased them, or the id is live again). Answers
 * whether any was dropped (crew#1740: a writer that drops none writes nothing).
 */
export function dropEstateTombstones(file: McpRegistryFile, kind: EstateTombstone['kind'], settled: ReadonlySet<string>): boolean {
  if (file.estateTombstones === undefined) return false;
  const before = file.estateTombstones.length;
  file.estateTombstones = file.estateTombstones.filter((t) => t.kind !== kind || !settled.has(t.id));
  const changed = file.estateTombstones.length !== before;
  if (file.estateTombstones.length === 0) delete file.estateTombstones;
  return changed;
}

/** A data source of any form: K1 `sql`/`graphql`, or a Toolbox-form database source. */
export function isSourceRecord(s: Pick<McpServerRecord, 'kind'>): boolean {
  return s.kind === 'sql' || s.kind === 'graphql' || s.kind === 'toolbox-source';
}

/** (DES-PM-001 §3) A record under the source safeguards: a data source, or a PM entry (Agents switches, restore resets). */
export function isGovernedRecord(s: Pick<McpServerRecord, 'kind' | 'pm'>): boolean {
  // (CS9) The web source too: a restore turns its "query" off like any source's.
  return isSourceRecord(s) || pmOf(s) !== null || s.kind === 'web';
}

/**
 * (DES-PM-001 §3) A PM entry's execution descriptor: the MCP descriptor Apps already uses (command, arguments, URL),
 * the secret reference's identity and where it is injected, the confirmed ranges and the PM system. A change turns
 * "query" off, as a source's descriptor change does. Never a secret value.
 */
export function pmDescriptorHash(c: McpUpstreamConfig): string {
  // (CX1 review) The env key is included ONLY when there is an env, so a PM entry without one keeps exactly its
  // pre-change execution descriptor hash (it does not read as changed, so agent query stays on, on upgrade).
  const fp = envFingerprint(c.env);
  return sha256Hex(canonicalJson({ v: 1, kind: c.kind, command: c.command, args: c.args, url: c.url, auth: c.auth, address: c.address ?? null, pm: c.pm?.system ?? null, ...(fp !== null ? { env: fp } : {}) }));
}

/** A network Postgres source, in either form (the one kind with row writes in v1). */
export function isPostgresRecord(s: McpServerRecord): boolean {
  if (s.kind === 'toolbox-source') return s.toolbox?.type === 'postgres';
  return s.kind === 'sql' && s.sql?.driver === 'postgres';
}

/** (crew#1514) A rename committed, but its answer could not be built (the record is read again by the caller). */
export class McpRenameCommitted extends Error {
  constructor(readonly from: string, readonly to: string, readonly cause: unknown) {
    super(`${from} was renamed to ${to}, but its record could not be read back: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/**
 * (crew#1514) Refuse a restore that would undo a rename (409 `restore_crosses_rename`): an entry the generation holds
 * under another name, or with other retired names or another keychain account, than the live one; or an entry whose
 * name a live entry has retired. The rules, picks and keychain account follow the live names.
 */
function crossesRename(generation: number, kept: readonly McpServerRecord[], live: readonly McpServerRecord[]): void {
  const names = (l: readonly string[] | undefined): string => [...new Set(l ?? [])].sort().join(',');
  const crossed: string[] = [];
  for (const s of kept) {
    const l = live.find((x) => entryId(x) === entryId(s));
    if (l !== undefined && (l.name !== s.name || names(l.formerNames) !== names(s.formerNames) || l.keychainAccount !== s.keychainAccount)) {
      crossed.push(l.name !== s.name ? `${l.name} (was ${s.name})` : `${l.name} (renamed since)`);
      continue;
    }
    const by = live.find((x) => entryId(x) !== entryId(s) && (x.formerNames ?? []).includes(s.name));
    if (by !== undefined) crossed.push(`${s.name} (a name ${by.name} retired)`);
  }
  if (crossed.length > 0) {
    throw new McpRegistryError(409, 'restore_crosses_rename', `generation ${generation} would undo a rename: ${crossed.join(', ')}. A restore keeps every entry's current name, retired names and keychain account, so pick a generation saved since the rename`);
  }
}

/** (crew#1514) The new name's own refusals: its form, crew's reserved names, and no change. */
function renameNameRefusal(from: string, to: string): void {
  if (!MCP_SERVER_NAME_RE.test(to)) throw new McpRegistryError(400, 'bad_name', 'a name is 1-63 of a-z 0-9 _ -, starting with a letter or digit');
  if (to === APPS_SERVER || to === ESTATE_SERVER || to === CREW_SOURCE || to === 'web') {
    throw new McpRegistryError(409, 'reserved_name', `"${to}" is reserved for crew's own ${to === 'web' ? 'web source' : to === CREW_SOURCE ? 'crew source' : `${to} server`}; choose another name`);
  }
  if (from === to) throw new McpRegistryError(409, 'name_unchanged', `${from} already has that name`);
}

/** (crew#1514) The keychain account a record's own secret lives under: the name it was saved as. */
/** (DES-MCP-OAUTH) A sign-in refusal as the registry's own, so every route answers its code. */
function oauthRefusal(err: unknown, name?: string): unknown {
  const o = mcpOAuthErrorOf(err);
  return o === null ? err : new McpRegistryError(o.status, o.code, name === undefined ? o.message : `${name}: ${o.message}`);
}

/** The scopes a sign-in for a PM system asks for: its profile's (`undefined` for a server that is not a PM source). */
function signInScopes(system: PmSystem | null): readonly string[] | undefined {
  return system === null ? undefined : profileFor(system)?.oauthScopes;
}

function takeSignIn(oauth: McpOAuth, id: string, name: string, url: string, scopes: readonly string[] | undefined): string {
  try {
    return oauth.take(id, name, url, scopes);
  } catch (err) {
    throw oauthRefusal(err);
  }
}

/**
 * (DES-MCP-OAUTH) `auth.oauth` is a sign-in kept in the entry's own keychain item and sent as `Authorization: Bearer`,
 * on an `mcp-http` server only.
 */
function checkOAuthConfig(config: McpUpstreamConfig): void {
  if (config.auth?.oauth !== true) return;
  const ref = parseSecretRef(config.auth.ref);
  if (config.kind !== 'mcp-http' || ref?.kind !== 'keychain' || config.auth.header !== 'Authorization' || config.auth.prefix !== 'Bearer ' || config.auth.env !== undefined || config.auth.encode !== undefined) {
    throw new McpRegistryError(400, 'oauth_not_allowed', "a sign-in (auth.oauth) is for an mcp-http server, kept in its own keychain entry and sent as 'Authorization: Bearer '");
  }
}

export function ownAccount(s: Pick<McpServerRecord, 'name' | 'keychainAccount'>): string {
  return s.keychainAccount ?? s.name;
}

/** (crew#1514) The live entry that retired `name` (was renamed away from it), or `undefined`. */
export function retiredBy(servers: readonly McpServerRecord[], name: string): McpServerRecord | undefined {
  return servers.find((s) => s.name !== name && (s.formerNames ?? []).includes(name));
}

function retiredName(name: string, by: Pick<McpServerRecord, 'name'>): McpRegistryError {
  return new McpRegistryError(409, 'name_retired', `${name} was renamed to ${by.name}, so the name stays retired while ${by.name} exists; choose another name, or rename ${by.name} back to ${name}`);
}

/**
 * (crew#1514) The keychain account a held preview's staged secret goes to: the one its reference names, which the
 * preview checked was the server's own. Re-judged at the save against the entry as it is now.
 */
function stagedAccount(config: McpUpstreamConfig, existing: McpServerRecord | undefined): string {
  const parsed = config.auth === null ? null : parseSecretRef(config.auth.ref);
  const account = parsed?.kind === 'keychain' ? parsed.account : null;
  const own = existing !== undefined ? ownAccount(existing) : config.name;
  if (account === null || account !== own) {
    throw new McpRegistryError(409, 'server_changed', `${config.name} changed since it was previewed (its keychain entry is now "${own}"): preview it again, then save`);
  }
  return account;
}

/** A record's id; one read through {@link normalizeRegistryFile} always has it. */
export function entryId(s: Pick<McpServerRecord, 'id' | 'name' | 'registeredAt'>): string {
  return s.id ?? legacyEntryId(s.name, s.registeredAt);
}

/** The stored database-source part of a `toolbox-source` record; `null` when it is incomplete (a hand edit). */
function entryOf(s: McpServerRecord): ToolboxSourceEntry | null {
  if (s.toolbox === undefined || (s.runtime !== 'native' && s.runtime !== 'toolbox') || s.tls === undefined) return null;
  return { toolbox: s.toolbox, runtime: s.runtime, tls: { mode: s.tls.mode, ca: s.tls.ca ?? null }, descriptorVersion: s.descriptorVersion === 2 ? 2 : 1, policyVersion: s.policyVersion ?? policyVersionOf(s.toolbox.type) };
}

/**
 * The registry as every reader sees it, normalized IN PLACE (and answered):
 *
 * - every record has an `id` (a record from before ids gets {@link legacyEntryId}, the same on every read);
 * - a K1 network Postgres `sql` record is mapped to the Toolbox form as descriptor version 1, ONLY when the
 *   projection of the mapped record hashes exactly as the K1 record did (so every lock, grant, Allow writes switch
 *   and stored description bound to it stays valid) and its document passes the deployment policy. Anything
 *   else (a host the policy refuses, a field the projection would not give back) stays in K1's form.
 *
 * Pure and idempotent: the first write after an upgrade persists the mapped form.
 */
export function normalizeRegistryFile(file: McpRegistryFile): McpRegistryFile {
  // Studio required the person's "Accept these as reads" tick before saving these legacy previews.
  // Carry that decision forward once; after the marker, absent fields must never imply acceptance.
  if (file.readAcceptance !== 1) {
    for (const s of file.servers) {
      for (const t of s.tools) {
        t.readAccepted = ['rest', 'mcp-http', 'mcp-stdio'].includes(s.kind) && t.schemaHash !== null && effectiveToolClass(deriveToolClass(t.annotations), t.classOverride) === 'read'
          ? { schemaHash: t.schemaHash } : null;
      }
    }
    file.readAcceptance = 1;
  }
  for (const [i, s] of file.servers.entries()) {
    if (s.id === undefined) s.id = legacyEntryId(s.name, s.registeredAt);
    if (s.kind !== 'sql' || s.sql?.driver !== 'postgres') continue;
    const legacy = configOf(s);
    let entry: ToolboxSourceEntry | null;
    try {
      entry = toolboxEntryFromSql(legacy, 1);
    } catch {
      continue; // the policy refuses the mapped document: the record stays as K1 saved it
    }
    if (entry === null) continue;
    const { sql: _sql, ...rest } = s;
    void _sql;
    const mapped: McpServerRecord = { ...rest, kind: 'toolbox-source', toolbox: entry.toolbox, runtime: 'native', tls: entry.tls, descriptorVersion: 1, policyVersion: entry.policyVersion };
    if (sourceDescriptorHash(configOf(mapped)) !== sourceDescriptorHash(legacy)) continue;
    file.servers[i] = mapped;
  }
  return file;
}

/** A deployment-policy refusal as the routes answer it (400 with the policy's code). */
function policyRefusal(err: unknown): unknown {
  if (err instanceof DeploymentPolicyError) return new McpRegistryError(400, err.code, `the Toolbox source document is refused: ${err.message}`);
  return err;
}

/**
 * The disclosure class a save gives a tool (DES-KNOWLEDGE-DATA-001 §5.1): the operator's review when the body
 * gives one; else the class the tool kept while its schema is the one it was reviewed against; else crew's own
 * class for a tool of crew's Toolbox configuration; else none.
 */
export function disclosureOnSave(
  t: { name: string; schemaHash: string },
  was: Pick<McpToolRecord, 'disclosure'> | undefined,
  reviewed: ToolDisclosureClass | undefined,
  kind: McpUpstreamKind,
  pm: PmSystem | null = null,
): ToolDisclosure | null {
  if (reviewed !== undefined) return { class: reviewed, schemaHash: t.schemaHash };
  const prior = was?.disclosure ?? null;
  if (prior !== null && prior.schemaHash === t.schemaHash) return prior;
  // (DES-PM-001 §3.1) A PM entry's bound read tools are `rows` (issue content); its other tools get no class.
  const bound = pm === null ? null : bindingFor(pm, t.name);
  const proposed = bound !== null ? bound.disclosure : proposedDisclosure(kind, t.name);
  return proposed === null ? null : { class: proposed, schemaHash: t.schemaHash };
}

/**
 * The agent-safe projection of a server (DES-KNOWLEDGE-DATA-001 §5.2, crew#1310): what an agent-kind bearer and
 * the relay may know. Built from the full view, field by field (an allowlist), so a field added to the full view
 * never reaches an agent by default.
 */
export function agentServerView(s: McpServer): McpServerAgentView {
  return {
    id: s.id,
    name: s.name,
    kind: s.kind,
    enabled: s.enabled,
    health: { state: s.health.state },
    // (DES-PM-001 §3.1) A PM source's tools reach an agent only through the gate's scope-aware list: none here.
    tools: s.pm !== undefined ? [] : s.tools.filter((t) => t.status !== 'gone').map((t) => ({ name: t.name, subject: t.subject, class: t.class, disclosure: t.disclosure, enabled: t.enabled, status: t.status })),
    ...(s.agents !== undefined ? { agents: { see: s.agents.see, query: s.agents.query } } : {}),
    ...(s.pm !== undefined ? { pm: { system: s.pm.system } } : {}),
  };
}

const RECORD_KINDS: ReadonlySet<string> = new Set(['mcp-stdio', 'mcp-http', 'rest', 'sql', 'graphql', 'toolbox-source', 'web']);

/**
 * Why a stored record is not one crew could have written (`null`: it is): the fields every reader and a restore
 * use. A restore refuses a generation holding one (409) before anything changes (codex r2).
 */
export function recordShapeProblem(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'not an object';
  const s = raw as Record<string, unknown>;
  const str = (v: unknown): boolean => typeof v === 'string';
  const strOrNull = (v: unknown): boolean => v === null || typeof v === 'string';
  if (!str(s['name']) || !MCP_SERVER_NAME_RE.test(s['name'] as string)) return 'no valid name';
  if (!str(s['kind']) || !RECORD_KINDS.has(s['kind'] as string)) return 'an unknown kind';
  if (!strOrNull(s['command']) || !Array.isArray(s['args']) || !strOrNull(s['url'])) return 'no command, args or url';
  const auth = s['auth'];
  if (auth !== null && (typeof auth !== 'object' || !str((auth as Record<string, unknown>)['ref']))) return 'auth is neither null nor a reference';
  if (typeof s['enabled'] !== 'boolean' || typeof s['health'] !== 'object' || s['health'] === null) return 'no enabled switch or health';
  if (!str(s['registeredAt']) || !str(s['updatedAt'])) return 'no registeredAt or updatedAt';
  if (s['id'] !== undefined && !str(s['id'])) return 'an id that is not a string';
  if (!Array.isArray(s['tools'])) return 'no tools';
  for (const t of s['tools'] as unknown[]) {
    if (typeof t !== 'object' || t === null) return 'a tool that is not an object';
    const r = t as Record<string, unknown>;
    if (!str(r['name']) || !strOrNull(r['schemaHash']) || !str(r['observedSchemaHash']) || typeof r['present'] !== 'boolean' || typeof r['enabled'] !== 'boolean') return `tool ${String(r['name'])} is malformed`;
  }
  if (s['kind'] === 'toolbox-source') {
    const tls = s['tls'] as Record<string, unknown> | undefined;
    if (typeof s['toolbox'] !== 'object' || s['toolbox'] === null || (s['runtime'] !== 'native' && s['runtime'] !== 'toolbox') || typeof tls !== 'object' || tls === null || (tls['mode'] !== 'verify-full' && tls['mode'] !== 'disable')) return 'a database source without its document, runtime or TLS choice';
  }
  if (s['agents'] !== undefined && (typeof s['agents'] !== 'object' || s['agents'] === null)) return 'agents is not an object';
  if (s['pm'] !== undefined && (typeof s['pm'] !== 'object' || s['pm'] === null || (s['kind'] !== 'mcp-http' && s['kind'] !== 'mcp-stdio'))) return 'a pm marker on a server that is not an MCP server';
  // A marker this release cannot read would leave the entry ungoverned: refused as a record crew could not have written.
  if (s['pm'] !== undefined && !(PM_SYSTEMS_REGISTERED as readonly string[]).includes(String((s['pm'] as Record<string, unknown>)['system']))) return 'a pm marker naming a system this release does not govern';
  const authRef = s['auth'] === null || s['auth'] === undefined ? '' : (s['auth'] as Record<string, unknown>)['ref'];
  if (typeof authRef === 'string' && authRef.startsWith('gh-cli:')) {
    const pmSystem = typeof s['pm'] === 'object' && s['pm'] !== null ? (s['pm'] as Record<string, unknown>)['system'] : null;
    if (pmSystem !== 'github') return 'a gh-cli credential on a server that is not a GitHub project-management source';
  }
  if (s['trackers'] !== undefined && !Array.isArray(s['trackers'])) return 'trackers is not a list';
  return null;
}
