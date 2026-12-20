/**
 * Staged writes (weekly review journey, W5/W6; JOURNEY.md): a person stages ONE write from what they see in an app
 * (a row action's values, text they typed), reads it, and later approves or declines it. Staging sends NOTHING and
 * prepares nothing: it is a durable intent with a digest and a stable idempotency key.
 *
 *  - ONE stage per (scope, app, action, params): staging the same params again returns the same stage. The scope is
 *    the conversation (the chat id until the conversation id of W-PR8 exists) or, with none, the person.
 *  - The KEY is `sha256(person | conversation | app | action | params | attempt)` cut to 32 hex: stable for the stage's whole life, so
 *    every prepare of it sends the same `Idempotency-Key` (apps/actions/card.ts). A declined or superseded stage's
 *    next stage is attempt + 1, a new key: a decline never lets an old key be sent.
 *  - The DIGEST binds the stage to the version, tree and action hash it was staged on. W-PR4's approve re-reads them
 *    at the point of use; a change makes the stage `superseded`, never sent.
 *  - States: `staged -> applying -> applied | needs_reconcile`, `staged -> declined | superseded`. Terminal: applied,
 *    declined, superseded. A stage left `applying` by an earlier process becomes `needs_reconcile` at boot (the call may
 *    or may not have gone out: it is read, never re-sent blindly).
 *  - HUMAN only, the person who staged it (the routes check the actor kind; reads and declines check the viewer).
 *
 * Durable in its own state-home file beside `daemon-apps-actions.json` (same atomic write, same lock pattern). An
 * older daemon never reads it and a daemon without it simply has no stages: no migration of existing files.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import type { Actor, AppAction, AppStageState } from '../../core/types.js';
import type { AuditLog } from '../../api/audit.js';
import { canonicalJson } from '../../mcp/classify.js';
import type { AppExecutor } from '../exec/executor.js';
import type { AppStore } from '../store.js';
import { AppWriteError, type AppWritePath } from './write-path.js';
import { type AppActionStore, writeJsonDurable } from './store.js';
import type { ConversationLineage } from './lineage.js';

export const APPS_STAGES_STATE_FILENAME = 'daemon-apps-stages.json';

export interface StageRecord {
  id: string;
  app: string;
  action: string;
  version: number | null;
  tree: string;
  actionHash: string;
  /** The conversation the person named (a chat id) or null. */
  conversation: string | null;
  /** The lineage root of that conversation when it was staged (older stages: absent = `conversation`). The key is scoped by it. */
  lineageRoot?: string | null;
  /** The actor id that staged it; only they may read, decline or approve it. */
  viewer: string;
  params: Record<string, unknown>;
  paramsSha: string;
  digest: string;
  key: string;
  attempt: number;
  state: AppStageState;
  reason?: string;
  /** The action record of the current approval, when there is one (W-PR4). */
  record?: string;
  result?: unknown;
  /** The separate-seat review of this digest (pre-write), when one was asked for. */
  review?: StageReview;
  /** The preview made the action's grant (none was there): it is withdrawn again if the stage is declined or superseded and no other preview needs it. */
  previewGrant?: boolean;
  /** The prepared request the person was shown (`POST .../preview`): approve must echo its digest and runs THAT record. */
  preview?: { digest: string; card: unknown; expiresAt: number };
  createdAt: number;
  updatedAt: number;
  epoch: string;
}

export type StageReview = import('../../core/types.js').AppStageReview;

interface StateFile {
  version: 1;
  stages: Record<string, StageRecord>;
  /**
   * The highest attempt ever made per (person, conversation, app, action, params). It outlives pruning, so the same write staged
   * again after its old stage was pruned still gets a NEW attempt and so a new key; a key is never reused for another write.
   * One short entry per distinct staged write; never evicted.
   */
  marks?: Record<string, number>;
}

const KEEP_ENDED_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_STAGES = 1_000;
const TERMINAL: ReadonlySet<AppStageState> = new Set<AppStageState>(['applied', 'declined', 'superseded']);
const sha = (v: string): string => createHash('sha256').update(v).digest('hex');

export class AppStageStore {
  readonly epoch = randomBytes(8).toString('hex');
  /** Stages this start found `applying` from an earlier process and made `needs_reconcile`. */
  readonly recoveredAtBoot: StageRecord[] = [];
  private state: StateFile;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    readonly stateFile: string,
    private readonly now: () => number = Date.now,
  ) {
    this.state = this.read();
    let changed = false;
    for (const s of Object.values(this.state.stages)) {
      if (s.state === 'applying' && s.epoch !== this.epoch) {
        s.state = 'needs_reconcile';
        s.reason = 'crew stopped while this was being applied: whether it happened is not known; check the target (nothing is sent again by itself)';
        s.updatedAt = this.now();
        changed = true;
        this.recoveredAtBoot.push(structuredClone(s));
      }
    }
    if (changed) writeJsonDurable(this.stateFile, this.state);
  }

  private read(): StateFile {
    if (!existsSync(this.stateFile)) return { version: 1, stages: {}, marks: {} };
    let parsed: StateFile;
    try {
      parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as StateFile;
    } catch (err) {
      throw new Error(`${this.stateFile} could not be read as a stage store (${err instanceof Error ? err.message : 'unreadable'}); staged writes are off until it is fixed or removed`);
    }
    if (parsed.version !== 1 || typeof parsed.stages !== 'object' || parsed.stages === null) throw new Error(`${this.stateFile} is not a stage store this daemon can read`);
    parsed.marks ??= {};
    return parsed;
  }

  /** Run `fn` under the one lock; a mutation is persisted before it returns, or undone when the write fails. */
  async locked<T>(fn: (tx: StageTx) => T | Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      const before = structuredClone(this.state);
      const tx = new StageTx(this.state, this.now);
      try {
        const out = await fn(tx);
        if (tx.dirty) {
          this.prune();
          writeJsonDurable(this.stateFile, this.state);
        }
        return out;
      } catch (err) {
        this.state = before;
        throw err;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  get(id: string): StageRecord | null {
    const s = Object.hasOwn(this.state.stages, id) ? this.state.stages[id] : undefined;
    return s === undefined ? null : structuredClone(s);
  }

  /** Whether `viewer` has any stage scoped by `root` (its lineage root, or the chat id for a stage made before lineage existed). */
  hasScope(viewer: string, root: string): boolean {
    return Object.values(this.state.stages).some((s) => s.viewer === viewer && (s.lineageRoot ?? s.conversation) === root);
  }

  list(app: string, viewer: string): StageRecord[] {
    return Object.values(this.state.stages)
      .filter((s) => s.app === app && s.viewer === viewer)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => structuredClone(s));
  }

  private prune(): void {
    const t = this.now();
    for (const s of Object.values(this.state.stages)) if (TERMINAL.has(s.state) && t - s.updatedAt > KEEP_ENDED_MS) delete this.state.stages[s.id];
    const left = Object.values(this.state.stages).filter((s) => TERMINAL.has(s.state)).sort((a, b) => a.updatedAt - b.updatedAt);
    while (Object.keys(this.state.stages).length > MAX_STAGES && left.length > 0) delete this.state.stages[left.shift()!.id];
  }
}

export class StageTx {
  dirty = false;
  constructor(
    private readonly state: StateFile,
    private readonly now: () => number,
  ) {}

  get(id: string): StageRecord | null {
    return Object.hasOwn(this.state.stages, id) ? this.state.stages[id]! : null;
  }

  /** Every stage of one scope, app and action, newest attempt first. */
  of(scope: { app: string; action: string; viewer: string; conversation: string | null; paramsSha: string }): StageRecord[] {
    return Object.values(this.state.stages)
      .filter((s) => s.app === scope.app && s.action === scope.action && s.viewer === scope.viewer && (s.lineageRoot ?? s.conversation) === scope.conversation && s.paramsSha === scope.paramsSha)
      .sort((a, b) => b.attempt - a.attempt);
  }

  /** The highest attempt ever made for this write, pruned stages included. */
  mark(scope: string): number {
    return this.state.marks?.[scope] ?? 0;
  }

  add(s: Omit<StageRecord, 'id'>, markScope: string): StageRecord {
    const rec: StageRecord = { ...s, id: randomUUID() };
    this.state.stages[rec.id] = rec;
    (this.state.marks ??= {})[markScope] = Math.max(this.mark(markScope), rec.attempt);
    this.dirty = true;
    return rec;
  }

  update(s: StageRecord, patch: Partial<StageRecord>): StageRecord {
    Object.assign(s, patch, { updatedAt: this.now() });
    this.dirty = true;
    return s;
  }
}

/** What a stage is bound to: the accepted version, its tree and the action's hash, read now. */
export interface StageBasis {
  version: number | null;
  tree: string;
  actionHash: string;
}

export interface AppStageDeps {
  stages: AppStageStore;
  /** The accepted version's tree and the action's hash (the write path's check that the action exists and was checked). */
  basis: (app: string, action: string, version: number | string) => Promise<StageBasis>;
  audit: Pick<AuditLog, 'record'>;
  /**
   * (W-PR7) Where policy requires it, a separate-seat review of the staged write must PASS before it is applied. `requirement`
   * answers `none` (nothing configured: today's behaviour) or anything else, which is independent (an unreadable answer is
   * independent too). `reviewer` runs the review; absent = no reviewer is wired, so a required review is refused. `authorsOf`
   * names the seats that built the app (parties: never the reviewer); `null` = not known, which fails closed. The reviewing seat and
   * stand-in state come from `receiptOf` (the engine's receipt of the review run), never from the reviewer's own answer.
   */
  review?: { requirement: () => Promise<string>; /** What the packet carries beyond the stage: the person's request and the action's facts, from the accepted turn (allow-list). */ originOf?: (app: string, version: number | null, action: string) => Promise<{ request: string | null; actionFacts: StageReviewInput['actionFacts'] }>; reviewer?: StageReviewer; receiptOf?: (runId: string) => Promise<StageReviewReceipt | null>; authorsOf: (app: string) => string[] | null };
  /** Which chat continues which (per person): a stage is scoped by the lineage root, so a continuing chat answers the same stage. */
  lineage?: Pick<ConversationLineage, 'rootOf'>;
  /** The accepted version the app is at NOW (an approve compares the stage with it, not with the version it was staged on). */
  headVersion?: (app: string) => Promise<number | string>;
  /** Approve and reconcile need the write path and the executor; absent = those routes answer 501. */
  apply?: StageApply;
  now?: () => number;
}

/**
 * What a reviewer reports: ONLY the run it ran as and its verdict. Which seat and model ran, in which context and whether it was a
 * stand-in are read from the engine's own receipt of that run (`StageReviewDeps.receiptOf`), never from this payload.
 */
export interface StageReviewResult {
  verdict: 'pass' | 'fail';
  runId: string;
  reason?: string;
}

/** The engine's record of a review run: who actually ran it. */
export interface StageReviewReceipt {
  seat: string;
  model: string | null;
  modelSource: 'provider_report' | 'explicit_pin' | 'unknown';
  contextKind: 'fresh' | 'packet' | 'session' | 'unknown';
  standIn: boolean;
}

/** The port that runs the review. It is handed the stage's facts only and the seats it must not use; it launches a read-only run. */
export interface StageReviewer {
  review(input: StageReviewInput): Promise<StageReviewResult | { unavailable: string }>;
}

/** The reviewer's packet: an ALLOW-LIST of facts. The person's own request and the named action, never the builder's words. */
export interface StageReviewInput {
  app: string;
  action: string;
  digest: string;
  params: Record<string, unknown>;
  exclude: string[];
  version: number | null;
  /** The person's ORIGINAL request that made this version (bounded, `truncated` when cut); `null` = not on record. */
  request: { text: string; truncated: boolean } | null;
  /** What the named action is, from the accepted version: id, source, the operation it performs, the app's own description. */
  actionFacts: { id: string; source: string; operation: string; viewerClaims?: Record<string, string> } | null;
  /** What the preview resolved the write to (target, every argument and its source); `null` = no preview to read it from. */
  resolved: ResolvedWrite | null;
  /** The preview digest the review attests (what approve can run). */
  basisDigest: string;
}

/** One resolved argument of the write as the preview shows it, bounded and safe to put in a review packet. */
export interface ResolvedArg { name: string; from: 'param' | 'viewer' | 'crew' | 'app'; value: string }
/** What the write will do, as the ONE resolution (the preview's card) says: the target and each argument with its source. */
export interface ResolvedWrite { source: string; operation: string; idempotencyKey: 'crew-generated' | 'none'; args: ResolvedArg[]; argsCut: boolean }
const RESOLVED_ARG_MAX = 30;
const RESOLVED_VALUE_MAX = 200;
const SENSITIVE = /pass|pwd|secret|token|key|auth|credential|cookie|bearer/i;
const CLAIMS: ReadonlySet<string> = new Set(['email', 'name', 'id']);

/** A copy of `v` with the value of every sensitive-named property replaced (any depth, bounded): what the packet may show of raw params. */
export function redactSensitive(v: unknown, depth = 0): unknown {
  if (depth > 8) return '[cut]';
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => redactSensitive(x, depth + 1));
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 100).map(([k, x]) => [k, SENSITIVE.test(k) ? '[redacted]' : redactSensitive(x, depth + 1)]));
  return v;
}

/**
 * The preview's digest: over the STABLE executable inputs only (target, every argument by name, source and value; the stage's own
 * idempotency key). A per-preview nonce (a generated uuid, the clock) and the rendered request text that embeds them are left out,
 * so previewing the same stage again gives the same digest, while a changed viewer, target or argument gives another.
 */
export function previewDigestOf(card: unknown): string {
  const c = card as Record<string, unknown> | null;
  if (c === null || typeof c !== 'object') return sha(canonicalJson(card));
  const norm = (list: unknown): unknown =>
    Array.isArray(list) ? list.map((a: { name?: unknown; value?: unknown; from?: unknown; label?: unknown }) => (a.from === 'crew' && !/key/i.test(String(a.label ?? '')) ? { name: a.name, from: a.from, value: '(per-preview)' } : { name: a.name, from: a.from, value: a.value })) : list;
  if (c['kind'] === 'row-write') return sha(canonicalJson({ kind: 'row-write', app: c['app'], action: c['action'], source: c['source'], login: c['login'], verb: c['verb'], table: c['table'], columns: norm(c['columns']), key: norm(c['key']) }));
  return sha(canonicalJson({ kind: c['kind'], app: c['app'], action: c['action'], source: c['source'], sourceKind: c['sourceKind'], operation: c['operation'], args: norm(c['args']) }));
}

/**
 * The packet's view of the preview's card (the same resolution the person is shown and approve runs; never re-derived here).
 * Viewer-derived and crew-generated values are said by their source, not shown; others are cut at {@link RESOLVED_VALUE_MAX};
 * sensitive-looking names are redacted. The app's own description (builder-written) is never read from the card.
 */
export function resolvedWriteOf(card: unknown, viewerClaims?: Record<string, string>): ResolvedWrite | null {
  const c = card as { kind?: string; source?: string; operation?: string; verb?: string; table?: string; args?: unknown[]; columns?: unknown[]; key?: unknown[] } | null;
  if (c === null || typeof c !== 'object') return null;
  const raw = c.kind === 'row-write' ? [...(c.columns ?? []), ...(c.key ?? [])] : (c.args ?? []);
  const operation = c.kind === 'row-write' ? `${c.verb ?? '?'} ${c.table ?? '?'}` : String(c.operation ?? '');
  let keyed = false;
  const args: ResolvedArg[] = [];
  for (const a of raw.slice(0, RESOLVED_ARG_MAX) as Array<{ name?: unknown; value?: unknown; from?: unknown; label?: unknown }>) {
    const name = String(a.name ?? '').slice(0, 80);
    const from = a.from === 'viewer' || a.from === 'crew' || a.from === 'app' ? a.from : 'param';
    let value: string;
    if (from === 'crew') {
      const isKey = /key/i.test(String(a.label ?? ''));
      if (isKey) keyed = true;
      value = isKey ? '(crew-generated idempotency key, present)' : '(generated by crew)';
    } else if (from === 'viewer') {
      // The claim comes from the version's action spec (allow-list), never the viewer's value.
      const claim = viewerClaims?.[name];
      value = claim !== undefined && CLAIMS.has(claim) ? `(the approving viewer's ${claim})` : '(the approving viewer)';
    } else if (SENSITIVE.test(name)) value = '[redacted]';
    else {
      const t = typeof a.value === 'string' ? a.value : JSON.stringify(a.value ?? null);
      value = t.length > RESOLVED_VALUE_MAX ? `${t.slice(0, RESOLVED_VALUE_MAX)} [... cut]` : t;
    }
    args.push({ name, from, value });
  }
  return { source: String(c.source ?? '').slice(0, 120), operation: operation.slice(0, 200), idempotencyKey: keyed ? 'crew-generated' : 'none', args, argsCut: raw.length > RESOLVED_ARG_MAX };
}

/** The packet's facts of an action from the accepted spec: id, source, the operation, and which argument takes which viewer claim (names only). */
export function actionFactsOf(a: AppAction): NonNullable<StageReviewInput['actionFacts']> {
  return { id: a.id, source: a.source, operation: a.kind === 'api' ? (a.call.kind === 'tool' ? `tool ${a.call.tool}` : 'a mutation') : `${a.op} ${a.table}`, ...(a.kind === 'api' ? { viewerClaims: Object.fromEntries(Object.entries(a.args).flatMap(([k, v]) => (v.kind === 'viewer' ? [[k, v.claim]] : []))) } : {}) };
}

/** The most of the person's request a review packet carries (characters). */
export const REVIEW_REQUEST_MAX = 4096;
/** The packet's text of the request: cut at {@link REVIEW_REQUEST_MAX} with the fact said, never silently. */
export function boundedRequest(text: string): { text: string; truncated: boolean } {
  return text.length <= REVIEW_REQUEST_MAX ? { text, truncated: false } : { text: text.slice(0, REVIEW_REQUEST_MAX), truncated: true };
}

/** What approve and reconcile call. All of it is the existing write path; the stage adds the order and the key. */
export interface StageApply {
  grantOf: (app: string, action: string) => unknown;
  grant: (app: string, action: string, input: { version: number | string; actor: Actor }) => Promise<unknown>;
  prepareWrite: (app: string, action: string, input: { version: number | string; params: Record<string, unknown>; idempotencyKey: string; actor: Actor }) => Promise<{ record: string; card: unknown; expiresAt: number }>;
  run: (app: string, action: string, input: { record: string; actor: Actor }) => Promise<{ state: 'succeeded' | 'failed' | 'unknown'; reason?: string; result?: unknown }>;
  /** End a prepared record's two minutes now (a newer preview replaced it, or its stage ended). */
  dropRecord: (record: string) => Promise<void>;
  /** Withdraw the grant of an action (the person's own act, audited by the write path). */
  revokeGrant: (app: string, action: string, actor: Actor) => Promise<unknown>;
  /** The action record's state (`prepared`, `running`, ...), or null. */
  recordState: (record: string) => string | null;
  /** The action's declared reconcile (query and parameter), or null when it declares none. */
  reconcileOf: (app: string, action: string, version: number | string) => Promise<{ query: string; param: string; field: string } | null>;
  /** One READ of the reconcile query with the key; rows as objects. Throws when the read fails. */
  lookup: (app: string, version: number | string, query: string, param: string, key: string, actor: Actor) => Promise<Array<Record<string, unknown>>>;
}

/** How an approve or a reconcile ended. `unknown` = it may or may not have happened; nothing was sent again. */
export type StageOutcome = 'applied' | 'already_applied' | 'failed' | 'unknown' | 'not_applied';

const refuse = (status: number, code: string, message: string): AppWriteError => new AppWriteError(status, code, message);

export const digestOf = (app: string, action: string, basis: StageBasis, params: Record<string, unknown>): string => sha(canonicalJson({ app, action, actionHash: basis.actionHash, tree: basis.tree, params }));
export const keyOf = (scope: string, app: string, action: string, paramsSha: string, attempt: number): string => sha(`${scope}|${app}|${action}|${paramsSha}|${attempt}`).slice(0, 32);

/**
 * The daemon's reading of `WICKED_APPS_WRITE_REVIEW`: unset or exactly `none` = no review is required (today's behaviour);
 * anything else, including a misspelling, requires an independent review (the stricter reading).
 */
export function writeReviewRequirementFromEnv(env: NodeJS.ProcessEnv): 'none' | 'independent' {
  const v = env['WICKED_APPS_WRITE_REVIEW'];
  return v === undefined || v === 'none' ? 'none' : 'independent';
}

export class AppStageService {
  private readonly now: () => number;
  constructor(private readonly deps: AppStageDeps) {
    this.now = deps.now ?? Date.now;
    for (const s of deps.stages.recoveredAtBoot) this.audit('apps.stage.recovered', { id: 'wicked-crew', kind: 'system', trust: 'admin' }, s, { state: s.state });
  }

  private audit(action: string, actor: Actor, s: StageRecord, extra: Record<string, unknown> = {}): void {
    // Never the params: their digest only.
    this.deps.audit.record(action, actor, { detail: { app: s.app, action: s.action, stage: s.id, attempt: s.attempt, digest: s.digest, ...extra } });
  }

  /**
   * Stage a write. Nothing is sent. The same params in the same scope answer the stage that already exists (and say
   * so: `created: false`); a stage whose tree moved on while it was only staged is superseded and re-staged.
   */
  async stage(app: string, action: string, input: { version: number | string; params?: Record<string, unknown>; conversation?: string | null; actor: Actor }): Promise<{ stage: StageRecord; created: boolean }> {
    const basis = await this.deps.basis(app, action, input.version);
    const params = JSON.parse(canonicalJson(input.params ?? {})) as Record<string, unknown>;
    const paramsSha = sha(canonicalJson(params));
    const named = input.conversation ?? null;
    const digest = digestOf(app, action, basis, params);
    const out = await this.deps.stages.locked((tx) => {
      // The lineage root is resolved HERE, inside the store's lock and in the same synchronous step as the lookup and the write: a
      // link that lands while this call waits for the lock is seen, so one write never gets a stage under the old root.
      const conversation = named === null ? null : (this.deps.lineage?.rootOf(input.actor.id, named) ?? named);
      // The key is scoped by the AUTHENTICATED person and the conversation they name: a client-supplied conversation alone never
      // decides whose write a key is.
      const scope = `${input.actor.id}|${conversation ?? ''}`;
      const markScope = sha(`${scope}|${app}|${action}|${paramsSha}`);
      const mine = tx.of({ app, action, viewer: input.actor.id, conversation, paramsSha });
      const last = mine[0];
      if (last !== undefined && !(last.state === 'declined' || last.state === 'superseded')) {
        // applied, applying and needs_reconcile are answered as they are: never a second stage, never a second key.
        if (last.state !== 'staged' || last.digest === digest) return { stage: structuredClone(last), created: false, superseded: null as StageRecord | null };
        tx.update(last, { state: 'superseded', reason: 'the app or action changed after it was staged' });
      }
      const attempt = Math.max(last?.attempt ?? 0, tx.mark(markScope)) + 1;
      const rec = tx.add({ app, action, version: basis.version, tree: basis.tree, actionHash: basis.actionHash, conversation: named, lineageRoot: conversation, viewer: input.actor.id, params, paramsSha, digest, key: keyOf(scope, app, action, paramsSha, attempt), attempt, state: 'staged', createdAt: this.now(), updatedAt: this.now(), epoch: this.deps.stages.epoch }, markScope);
      return { stage: structuredClone(rec), created: true, superseded: last !== undefined && last.state === 'superseded' ? structuredClone(last) : null };
    });
    if (out.superseded !== null) this.audit('apps.stage.superseded', input.actor, out.superseded);
    if (out.created) this.audit('apps.stage.staged', input.actor, out.stage);
    return { stage: out.stage, created: out.created };
  }

  /** Whether `actor` already has stages scoped by `chat` (a lineage link of that chat under another would split them). */
  ownsScope(actor: Actor, chat: string): boolean {
    return this.deps.stages.hasScope(actor.id, chat);
  }

  /** The person's own stage. Anyone else's, or none, is 404. */
  view(app: string, id: string, actor: Actor): StageRecord {
    const s = this.deps.stages.get(id);
    if (s === null || s.app !== app || s.viewer !== actor.id) throw refuse(404, 'unknown_stage', `no stage ${id} of ${app} for you`);
    return s;
  }

  list(app: string, actor: Actor): StageRecord[] {
    return this.deps.stages.list(app, actor.id);
  }

  /** Decline: terminal, no call, audited. Declining again answers the same; any other state is refused as it is. */
  async decline(app: string, id: string, actor: Actor): Promise<StageRecord> {
    this.view(app, id, actor);
    let first = false;
    const s = await this.deps.stages.locked((tx) => {
      const cur = tx.get(id);
      if (cur === null || cur.viewer !== actor.id) throw refuse(404, 'unknown_stage', `no stage ${id} of ${app} for you`);
      if (cur.state === 'declined') return structuredClone(cur);
      if (cur.state !== 'staged') throw refuse(409, 'stage_not_declinable', `stage ${id} is ${cur.state}${cur.state === 'applied' ? ': it already happened' : cur.state === 'applying' || cur.state === 'needs_reconcile' ? ': check the target first (reconcile)' : ''}`);
      first = true;
      return structuredClone(tx.update(cur, { state: 'declined' }));
    });
    if (first) {
      this.audit('apps.stage.declined', actor, s);
      await this.releasePreview(s, actor);
    }
    return s;
  }

  /** The pre-write review requirement now in force, from the SAME policy approve enforces: `none` only when it is explicitly none; unknown, unreadable or anything else is `independent`. */
  async effectiveReviewRequirement(): Promise<'none' | 'independent'> {
    return this.requirement();
  }

  private async requirement(): Promise<'none' | 'independent'> {
    const r = this.deps.review;
    if (r === undefined) return 'none';
    try {
      return (await r.requirement()) === 'none' ? 'none' : 'independent';
    } catch {
      return 'independent';
    }
  }

  /**
   * Ask for the separate-seat review of a staged write. HUMAN only (the route), the stage's own person. The review judges the
   * stage's exact digest; a pass counts only from a real seat that is not a party to the app and no stand-in (E3). Anything
   * else is recorded as it is and never satisfies the requirement.
   */
  async requestReview(app: string, id: string, actor: Actor): Promise<StageRecord> {
    const cur = this.view(app, id, actor);
    if (cur.state !== 'staged') throw refuse(409, 'stage_not_reviewable', `stage ${id} is ${cur.state}: only a staged write is reviewed`);
    // A recorded pass is final for its digest: another review neither repeats it nor overwrites it (a changed write is a new
    // stage, a new digest). Failed, unavailable and not-independent records may be replaced by a later review.
    if (cur.review?.state === 'passed' && cur.review.digest === cur.digest && cur.preview !== undefined && cur.review.basisDigest === cur.preview.digest) return cur;
    const r = this.deps.review;
    const at = this.now();
    const authors = r?.authorsOf(app) ?? null;
    const record = async (review: StageReview): Promise<StageRecord> =>
      this.deps.stages.locked((tx) => {
        const c = tx.get(id);
        // Only the digest the review judged: a stage that moved on meanwhile takes no verdict.
        if (c === null || c.state !== 'staged' || c.digest !== review.digest) throw refuse(409, 'stage_stale', 'the stage changed while it was being reviewed: ask again');
        if (c.review?.state === 'passed' && c.review.digest === c.digest && c.review.basisDigest === review.basisDigest) return structuredClone(c); // a pass already recorded for this basis stands
        return structuredClone(tx.update(c, { review }));
      });
    // The review judges what approve can run: the preview's resolved request. A missing or expired preview is made (the same
    // route the person's own preview takes; nothing is sent), and the review attests that preview's digest.
    let basis: StageRecord = cur;
    if (cur.preview === undefined || this.now() >= cur.preview.expiresAt) {
      try {
        basis = await this.preview(app, id, actor);
      } catch (err) {
        basis = cur;
        if (cur.preview === undefined) {
          const why = err instanceof Error ? err.message : 'error';
          return this.deps.stages.locked((tx) => {
            const c = tx.get(id);
            if (c === null || c.state !== 'staged') throw refuse(409, 'stage_stale', 'the stage changed: ask again');
            return structuredClone(tx.update(c, { review: { digest: c.digest, seat: null, model: null, modelSource: 'unknown', contextKind: 'unknown', standIn: false, runId: null, at, state: 'unavailable', evidenceClass: 'none', reason: `the resolved write could not be prepared for review (${why}): nothing was sent` } }));
          });
        }
      }
    }
    const basisDigest = basis.preview?.digest ?? cur.preview?.digest ?? '';
        let resolved: ResolvedWrite | null = null;
    const none = { digest: cur.digest, basisDigest, seat: null, model: null, modelSource: 'unknown' as const, contextKind: 'unknown' as const, standIn: false, runId: null, at };
    const unavailable = (reason: string) => record({ ...none, state: 'unavailable', evidenceClass: 'none', reason });
    if (r?.reviewer === undefined) return unavailable('no reviewer is wired on this daemon: sign in a second helper that did not build this app, or ask your admin to change the requirement');
    // Unknown builders fail closed: without them no seat can be shown not to be a party.
    if (authors === null) return unavailable("this app's builders are not recorded, so no reviewer can be shown to be independent of them: ask your admin");
    let out: StageReviewResult | { unavailable: string };
    try {
      let origin: { request: string | null; actionFacts: StageReviewInput['actionFacts'] } = { request: null, actionFacts: null };
      try {
        origin = (await r.originOf?.(app, cur.version, cur.action)) ?? origin;
      } catch {
        /* unreadable = not on record: the reviewer then cannot pass on "fits the request" */
      }
      resolved = basis.preview === undefined ? null : resolvedWriteOf(basis.preview.card, origin.actionFacts?.viewerClaims);
      out = await r.reviewer.review({ app, action: cur.action, digest: cur.digest, params: cur.params, exclude: authors, version: cur.version, request: origin.request === null ? null : boundedRequest(origin.request), actionFacts: origin.actionFacts, resolved, basisDigest });
    } catch (err) {
      out = { unavailable: `the review could not run (${err instanceof Error ? err.message : 'error'})` };
    }
    if ('unavailable' in out) return unavailable(`${out.unavailable}: sign in a helper that did not build this app and ask again`);
    // Who actually reviewed is the ENGINE's receipt of that run, not the reviewer's word.
    let receipt: StageReviewReceipt | null = null;
    try {
      receipt = r.receiptOf === undefined ? null : await r.receiptOf(out.runId);
    } catch {
      receipt = null;
    }
    if (receipt === null || receipt.seat.trim() === '') return unavailable(`the engine has no receipt for review run ${out.runId}, so who reviewed it is not known: ask again`);
    const base = (x: string): string => x.trim().toLowerCase().split(/[~#]/)[0]!;
    const party = authors.some((x) => base(x) === base(receipt.seat));
    const independent = !receipt.standIn && !party;
    const review: StageReview = {
      digest: cur.digest, basisDigest, seat: receipt.seat.trim(), model: receipt.model, modelSource: receipt.modelSource, contextKind: receipt.contextKind, standIn: receipt.standIn, runId: out.runId, at,
      evidenceClass: independent ? 'E3' : receipt.standIn ? 'E2' : 'none',
      state: !independent ? 'not_independent' : out.verdict === 'pass' ? 'passed' : 'failed',
      ...(!independent ? { reason: receipt.standIn ? 'a stand-in on the same helper checked it: that never satisfies an independent review' : 'a seat that built this app (or another instance of the same helper) checked it: it is a party, not an independent reviewer' } : out.reason !== undefined ? { reason: out.reason } : {}),
    };
    const s = await record(review);
    this.audit('apps.stage.reviewed', actor, s, { review: s.review?.state ?? review.state, seat: review.seat, evidenceClass: review.evidenceClass });
    return s;
  }

  /** The refusal of an approve when this stage holds no passing independent review of its digest (the caller knows the requirement is independent). */
  private reviewWords(s: StageRecord): string | null {
    const v = s.review;
    if (v !== undefined && v.state === 'passed' && v.evidenceClass === 'E3' && !v.standIn && v.digest === s.digest && v.basisDigest !== undefined && v.basisDigest === s.preview?.digest) return null;
    const why = v === undefined ? 'It has not been reviewed yet.' : v.state === 'passed' ? 'Its review does not cover this version.' : v.state === 'failed' ? 'Its reviewer did not pass it.' : v.state === 'not_independent' ? `Its review does not count: ${v.reason ?? 'the reviewer was not independent'}.` : `${v.reason ?? 'No reviewer was available.'}`;
    return `Your organisation requires a reviewer who did not build this app to pass this write before it is applied. ${why} Ask for the review (sign in a helper that did not build the app first if none is available); nothing was sent.`;
  }

  private requireApply(): StageApply {
    if (this.deps.apply === undefined) throw refuse(501, 'not_implemented', 'staged writes cannot be applied on this daemon; nothing happened');
    return this.deps.apply;
  }

  /** The stage's basis against the app as it is NOW: a changed tree or action supersedes a staged write, whatever version it was staged on. */
  private async currentBasisOk(app: string, cur: StageRecord, supersede: (why: string) => Promise<never>): Promise<StageBasis> {
    let basis: StageBasis;
    try {
      const head = this.deps.headVersion === undefined ? (cur.version as number | string) : await this.deps.headVersion(app);
      basis = await this.deps.basis(app, cur.action, head);
    } catch {
      return supersede('the version or action this was staged on is no longer available');
    }
    if (digestOf(app, cur.action, basis, cur.params) !== cur.digest) return supersede('the app or action changed after it was staged');
    return basis;
  }

  /**
   * A stage that ended without being applied (declined, superseded) gives its preview back: the prepared record stops being
   * runnable, and the grant the preview made is withdrawn unless another staged write of the action holds a preview.
   */
  private async releasePreview(s: StageRecord, actor: Actor): Promise<void> {
    const ap = this.deps.apply;
    if (ap === undefined) return;
    try {
      if (s.record !== undefined && ap.recordState(s.record) === 'prepared') await ap.dropRecord(s.record);
      if (s.previewGrant === true) {
        const others = this.deps.stages.list(s.app, s.viewer).some((o) => o.id !== s.id && o.action === s.action && o.state === 'staged' && o.preview !== undefined);
        if (!others) await ap.revokeGrant(s.app, s.action, actor);
      }
    } catch {
      /* the release is housekeeping: the stage is already ended and nothing was sent */
    }
  }

  private supersedeOf(id: string, actor: Actor) {
    return async (why: string): Promise<never> => {
      const ended = await this.deps.stages.locked((tx) => {
        const c = tx.get(id);
        if (c === null || c.state !== 'staged') return null;
        const snap = structuredClone(c);
        tx.update(c, { state: 'superseded', reason: why });
        return snap;
      });
      if (ended !== null) await this.releasePreview(ended, actor);
      throw refuse(409, 'stage_stale', `${why}: stage it again; nothing was sent`);
    };
  }

  /**
   * Show the person the prepared request before they approve: the grant (once per action version, if none), then crew's own
   * `prepare` with the stage's key. The card (method, path, every argument, who) and its digest are kept on the stage; approve
   * must echo that digest and runs that record. Nothing is sent. The record lives two minutes: ask again after that.
   */
  async preview(app: string, id: string, actor: Actor): Promise<StageRecord> {
    const cur = this.view(app, id, actor);
    if (cur.state !== 'staged') throw refuse(409, 'stage_not_previewable', `stage ${id} is ${cur.state}: only a staged write has a preview`);
    const ap = this.requireApply();
    if (cur.version === null) throw refuse(409, 'stage_stale', 'the stage has no accepted version: stage it again');
    const basis = await this.currentBasisOk(app, cur, this.supersedeOf(id, actor));
    // A grant is per action version: one that is missing or was for another version of the action is made again.
    // A second preview replaces the first: the earlier record can no longer be run.
    if (cur.record !== undefined && cur.preview !== undefined && ap.recordState(cur.record) === 'prepared') await ap.dropRecord(cur.record);
    const granted = ap.grantOf(app, cur.action) as { actionHash?: string } | null;
    let madeGrant = false;
    if (granted === null || granted.actionHash !== basis.actionHash) {
      await ap.grant(app, cur.action, { version: cur.version, actor });
      madeGrant = true;
    }
    const p = await ap.prepareWrite(app, cur.action, { version: cur.version, params: cur.params, idempotencyKey: cur.key, actor });
    const digest = previewDigestOf(p.card);
    return this.deps.stages.locked((tx) => {
      const c = tx.get(id);
      if (c === null || c.state !== 'staged' || c.digest !== cur.digest) throw refuse(409, 'stage_stale', 'the stage changed while its preview was made: ask again');
      return structuredClone(tx.update(c, { record: p.record, preview: { digest, card: p.card, expiresAt: p.expiresAt }, ...(madeGrant || c.previewGrant === true ? { previewGrant: true } : {}) }));
    });
  }

  /**
   * Approve = run the record the person was SHOWN (`preview`), exactly once:
   *  1. the person echoes the preview digest; no preview, another digest or an expired one is refused, nothing sent;
   *  2. the stage goes `staged -> applying` under the store's lock and is persisted BEFORE the call, so of two approvals
   *     one wins and the other is `in_flight`;
   *  3. the app as it is NOW (head tree, action hash) and the params are compared with the stage's digest; a re-landed app
   *     supersedes it (`409 stage_stale`, nothing sent);
   *  4. crew's own action record (`prepared -> running`, persisted before the call) and the key at the target do the rest;
   *  5. the outcome is the stage's: succeeded = `applied`; unknown = `needs_reconcile` (never re-sent); failed = back to
   *     `staged` (the target answered an error: nothing happened).
   * The same approval again after any of this answers the prior result or the explicit unknown, never a second call.
   */
  async approve(app: string, id: string, actor: Actor, previewDigest?: string): Promise<{ stage: StageRecord; outcome: StageOutcome; reason?: string; result?: unknown }> {
    const cur = this.view(app, id, actor);
    if (cur.state === 'applied') return { stage: cur, outcome: 'already_applied', result: cur.result };
    if (cur.state === 'needs_reconcile') return { stage: cur, outcome: 'unknown', reason: cur.reason ?? 'the outcome is not known: reconcile it first' };
    if (cur.state === 'applying') throw refuse(409, 'in_flight', `stage ${id} is being applied now`);
    if (cur.state === 'declined' || cur.state === 'superseded') throw refuse(409, `stage_${cur.state}`, `stage ${id} is ${cur.state}: stage it again`);
    const ap = this.requireApply();
    if (cur.version === null) throw refuse(409, 'stage_stale', 'the stage has no accepted version: stage it again');
    if (cur.preview === undefined || previewDigest !== cur.preview.digest) throw refuse(409, 'preview_required', 'approve what you were shown: open the preview of this write first, then approve with its digest; nothing was sent');
    if (this.now() >= cur.preview.expiresAt || cur.record === undefined || ap.recordState(cur.record) !== 'prepared') throw refuse(409, 'preview_expired', 'the preview expired: open it again; nothing was sent');
    const record = cur.record;
    await this.currentBasisOk(app, cur, this.supersedeOf(id, actor));
    // The requirement is read now (the point of use); the review itself is checked INSIDE the lock below, atomic with the move to `applying`.
    const need = await this.requirement();
    // The linearization point of the stage.
    const mine = await this.deps.stages.locked((tx) => {
      const c = tx.get(id);
      if (c === null || c.viewer !== actor.id) throw refuse(404, 'unknown_stage', `no stage ${id} of ${app} for you`);
      if (c.state !== 'staged') return null;
      // What was read before the lock is compared again HERE: a preview made meanwhile (another record, another digest) is not what the person echoed.
      if (c.preview === undefined || c.preview.digest !== previewDigest || c.record !== record) throw refuse(409, 'preview_required', 'the preview changed while you approved: open it again and approve what you are shown; nothing was sent');
      if (need === 'independent') {
        const words = this.reviewWords(c);
        if (words !== null) {
          const v = c.review;
          const stale = v !== undefined && v.state === 'passed' && v.digest === c.digest && v.basisDigest !== c.preview?.digest;
          throw refuse(409, stale ? 'review_stale' : 'independent_review_required', stale ? 'The review passed a different request than the one you are approving (the target, the viewer or a resolved argument changed after it). Ask for the review again; nothing was sent.' : words);
        }
      }
      return structuredClone(tx.update(c, { state: 'applying', epoch: this.deps.stages.epoch }));
    });
    if (mine === null) return this.approve(app, id, actor, previewDigest);
    const back = async (patch: Partial<StageRecord>): Promise<StageRecord> =>
      this.deps.stages.locked((tx) => {
        const c = tx.get(id)!;
        delete c.preview; // a preview is used once: the next approve needs a fresh one
        return structuredClone(tx.update(c, patch));
      });
    this.audit('apps.stage.approved', actor, mine);
    try {
      const out = await ap.run(app, cur.action, { record, actor });
      if (out.state === 'succeeded') {
        const s = await back({ state: 'applied', result: out.result ?? null });
        this.audit('apps.stage.applied', actor, s, { record });
        return { stage: s, outcome: 'applied', result: out.result };
      }
      if (out.state === 'failed') {
        const s = await back({ state: 'staged', reason: out.reason ?? 'the target refused it' });
        return { stage: s, outcome: 'failed', ...(out.reason !== undefined ? { reason: out.reason } : {}) };
      }
      const s = await back({ state: 'needs_reconcile', reason: out.reason ?? 'the target did not answer: whether it happened is not known' });
      this.audit('apps.stage.unknown', actor, s, { record });
      return { stage: s, outcome: 'unknown', reason: s.reason! };
    } catch (err) {
      // Refused BEFORE the call (a revoked grant, an expired record, a changed source): nothing was sent. If the record
      // has moved past `prepared` the call may have gone out, so it is unknown, never retried.
      const st = ap.recordState(record);
      if (st === 'running' || st === 'unknown' || st === 'succeeded') {
        const s = await back({ state: 'needs_reconcile', reason: 'the write may have gone out: whether it happened is not known' });
        this.audit('apps.stage.unknown', actor, s, { record });
        return { stage: s, outcome: 'unknown', reason: s.reason! };
      }
      await back({ state: 'staged' });
      throw err;
    }
  }

  /**
   * Resolve a `needs_reconcile` stage WITHOUT sending anything: read the target by the stage's key through the action's
   * declared reconcile query (found = `applied`, with the row; not found = back to `staged`; the read failing = still
   * `needs_reconcile`), or take the person's own statement (`person`), audited as theirs. An action that declares no
   * reconcile can only be resolved by the person.
   */
  async reconcile(app: string, id: string, actor: Actor, person?: 'applied' | 'not_applied'): Promise<{ stage: StageRecord; outcome: StageOutcome; reason?: string; result?: unknown }> {
    const cur = this.view(app, id, actor);
    if (cur.state !== 'needs_reconcile') throw refuse(409, 'not_reconcilable', `stage ${id} is ${cur.state}: only a stage whose outcome is unknown is reconciled`);
    const ap = this.requireApply();
    const settle = async (found: boolean, result: unknown, how: string): Promise<{ stage: StageRecord; outcome: StageOutcome; result?: unknown }> => {
      const s = await this.deps.stages.locked((tx) => {
        const c = tx.get(id);
        if (c === null || c.state !== 'needs_reconcile') throw refuse(409, 'not_reconcilable', `stage ${id} is no longer waiting for a reconcile`);
        return structuredClone(tx.update(c, found ? { state: 'applied', result, reason: how } : { state: 'staged', reason: how }));
      });
      this.audit(found ? 'apps.stage.applied' : 'apps.stage.reconciled', actor, s, { how });
      return found ? { stage: s, outcome: 'applied', result } : { stage: s, outcome: 'not_applied' };
    };
    if (person !== undefined) return settle(person === 'applied', person === 'applied' ? { attestedBy: actor.id } : undefined, `the person said it ${person === 'applied' ? 'happened' : 'did not happen'}`);
    if (cur.version === null) throw refuse(409, 'stage_stale', 'the stage has no accepted version');
    const decl = await ap.reconcileOf(app, cur.action, cur.version);
    if (decl === null) throw refuse(409, 'no_reconcile', `${cur.action} declares no way to look the write up: check the target yourself and say whether it happened`);
    let rows: Array<Record<string, unknown>>;
    try {
      rows = await ap.lookup(app, cur.version, decl.query, decl.param, cur.key, actor);
    } catch (err) {
      return { stage: cur, outcome: 'unknown', reason: `the target could not be read (${err instanceof Error ? err.message : 'error'}): still not known` };
    }
    // A row counts only if it CARRIES the stage's key in the declared field: a query that ignored the key finds nothing.
    // Rows that carry no key at all cannot show whether the write happened (the query never looked by the key): still unknown.
    if (rows.length > 0 && !rows.some((r) => typeof r[decl.field] === 'string' && r[decl.field] !== '')) {
      return { stage: cur, outcome: 'unknown', reason: `the reconcile query returned rows that carry no idempotency key (column ${decl.field}), so it cannot show whether the write happened: say what happened yourself` };
    }
    const hit = rows.find((r) => r[decl.field] === cur.key);
    if (hit !== undefined) return settle(true, hit, 'found at the target by the stage key');
    // Rows that carry OTHER keys mean the query ignored ours (or a page or limit hid the real row): that is no proof of absence.
    if (rows.length > 0) return { stage: cur, outcome: 'unknown', reason: 'the reconcile query returned rows for other keys and not this one, so it cannot show the write is absent (it may not filter by the key, or a page hid it): say what happened yourself' };
    return settle(false, undefined, 'not found at the target by the stage key');
  }
}

/** The write path, the store and the executor as the stage service's approve and reconcile call them. */
export function stageApplyOver(o: {
  writePath: Pick<AppWritePath, 'getGrant' | 'grant' | 'prepareAction' | 'runAction' | 'revoke'>;
  actions: Pick<AppActionStore, 'record' | 'expire'>;
  store: Pick<AppStore, 'acceptedSpec'>;
  executor?: Pick<AppExecutor, 'invalidate' | 'runQuery'>;
}): StageApply {
  return {
    grantOf: (app, action) => o.writePath.getGrant(app, action),
    grant: (app, action, input) => o.writePath.grant(app, action, input),
    prepareWrite: (app, action, input) => o.writePath.prepareAction(app, action, { version: input.version, params: input.params, idempotencyKey: input.idempotencyKey, actor: input.actor, viaStage: true }),
    run: (app, action, input) => o.writePath.runAction(app, action, { ...input, viaStage: true }),
    recordState: (record) => o.actions.record(record)?.state ?? null,
    dropRecord: (record) => o.actions.expire(record),
    revokeGrant: (app, action, actor) => o.writePath.revoke(app, action, actor),
    reconcileOf: async (app, action, version) => {
      const { spec } = await o.store.acceptedSpec(app, version);
      const a = spec.actions.find((x) => x.id === action);
      return a !== undefined && a.kind === 'api' && a.reconcile !== undefined ? a.reconcile : null;
    },
    lookup: async (app, version, query, param, key, actor) => {
      if (o.executor === undefined) throw new Error('queries do not run on this daemon');
      // A cached answer from before the write would say "not found": the read goes to the target.
      o.executor.invalidate(app);
      const r = await o.executor.runQuery({ app, version, query, params: { [param]: key }, actor });
      return r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c.name, row[i] ?? null])));
    },
  };
}
