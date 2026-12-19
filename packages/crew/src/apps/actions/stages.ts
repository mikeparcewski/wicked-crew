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

import type { Actor, AppStageState } from '../../core/types.js';
import type { AuditLog } from '../../api/audit.js';
import { canonicalJson } from '../../mcp/classify.js';
import { AppWriteError } from './write-path.js';
import { writeJsonDurable } from './store.js';

export const APPS_STAGES_STATE_FILENAME = 'daemon-apps-stages.json';

export interface StageRecord {
  id: string;
  app: string;
  action: string;
  version: number | null;
  tree: string;
  actionHash: string;
  /** The conversation (chat id for now) or null. */
  conversation: string | null;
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
  createdAt: number;
  updatedAt: number;
  epoch: string;
}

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
      .filter((s) => s.app === scope.app && s.action === scope.action && s.viewer === scope.viewer && s.conversation === scope.conversation && s.paramsSha === scope.paramsSha)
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
  now?: () => number;
}

const refuse = (status: number, code: string, message: string): AppWriteError => new AppWriteError(status, code, message);

export const digestOf = (app: string, action: string, basis: StageBasis, params: Record<string, unknown>): string => sha(canonicalJson({ app, action, actionHash: basis.actionHash, tree: basis.tree, params }));
export const keyOf = (scope: string, app: string, action: string, paramsSha: string, attempt: number): string => sha(`${scope}|${app}|${action}|${paramsSha}|${attempt}`).slice(0, 32);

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
    const conversation = input.conversation ?? null;
    // The key is scoped by the AUTHENTICATED person and the conversation they name: a client-supplied conversation alone never
    // decides whose write a key is.
    const scope = `${input.actor.id}|${conversation ?? ''}`;
    const markScope = sha(`${scope}|${app}|${action}|${paramsSha}`);
    const digest = digestOf(app, action, basis, params);
    const out = await this.deps.stages.locked((tx) => {
      const mine = tx.of({ app, action, viewer: input.actor.id, conversation, paramsSha });
      const last = mine[0];
      if (last !== undefined && !(last.state === 'declined' || last.state === 'superseded')) {
        // applied, applying and needs_reconcile are answered as they are: never a second stage, never a second key.
        if (last.state !== 'staged' || last.digest === digest) return { stage: structuredClone(last), created: false, superseded: null as StageRecord | null };
        tx.update(last, { state: 'superseded', reason: 'the app or action changed after it was staged' });
      }
      const attempt = Math.max(last?.attempt ?? 0, tx.mark(markScope)) + 1;
      const rec = tx.add({ app, action, version: basis.version, tree: basis.tree, actionHash: basis.actionHash, conversation, viewer: input.actor.id, params, paramsSha, digest, key: keyOf(scope, app, action, paramsSha, attempt), attempt, state: 'staged', createdAt: this.now(), updatedAt: this.now(), epoch: this.deps.stages.epoch }, markScope);
      return { stage: structuredClone(rec), created: true, superseded: last !== undefined && last.state === 'superseded' ? structuredClone(last) : null };
    });
    if (out.superseded !== null) this.audit('apps.stage.superseded', input.actor, out.superseded);
    if (out.created) this.audit('apps.stage.staged', input.actor, out.stage);
    return { stage: out.stage, created: out.created };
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
    if (first) this.audit('apps.stage.declined', actor, s);
    return s;
  }
}
