/**
 * Keep the active worker's actual behavior separate from login on this machine.
 * Only the engine decides what to install, signs off on an exact image, and
 * checks it again before use. A roster read never runs a CLI or waits on npm.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { SeatCompatibility } from '../core/types.js';
import { execCapped } from '../core/exec.js';
import { isContainerSeatFloor } from './seat-container-login.js';

export const CHECKED_WORKERS = ['claude', 'codex', 'pi', 'opencode', 'copilot'] as const;
type Worker = typeof CHECKED_WORKERS[number];
type Action = 'inspect' | 'check' | 'update';
type Run = (worker: Worker, action: Action, signal: AbortSignal) => Promise<string>;
const MINUTE = 60_000;
const UPDATE_INTERVAL = 60 * MINUTE;
const RETRY_INTERVAL = 15 * MINUTE;
const PROOF_AGE = 24 * 60 * MINUTE;

const blank = (): SeatCompatibility => ({
  status: 'checking', busy: true, version: null, checked_at: null, checks: [], reason: null,
  update: 'unknown', latest: null, update_at: null, update_error: null,
});

function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function version(v: unknown): string | null {
  return typeof v === 'string' && /^\d{1,10}\.\d{1,10}\.\d{1,10}$/.test(v) ? v : null;
}

function instant(seconds: unknown, now: number): number | null {
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1) return null;
  const ms = seconds * 1000;
  return ms <= now + 1000 && now - ms < PROOF_AGE ? ms : null;
}

function reason(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' && !/[\x00-\x1F\u007F]/.test(v) ? v.trim().slice(0, 320) : null;
}

/** Accept only the single result requested. No stderr, package log or raw container output is a status. */
export function workerReport(raw: string, key: Worker, now: number): SeatCompatibility | null {
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!record(data) || !Array.isArray(data.seats) || data.seats.length !== 1) return null;
  const row: unknown = data.seats[0];
  if (!record(row) || row.cli !== key || typeof row.managed !== 'boolean') return null;
  const t = instant(row.checked_at, now);
  if (t === null) return null;
  const result = blank();
  result.busy = false;
  result.checked_at = new Date(t).toISOString();
  if (row.status === 'supported') {
    const proof = row.worker;
    if (!record(proof) || proof.cli !== key || !Array.isArray(proof.checks)
        || typeof proof.image_id !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(proof.image_id)
        || typeof proof.contract !== 'string' || !/^[0-9a-f]{64}$/.test(proof.contract)) return null;
    const tested = instant(proof.checked_at, now);
    const build = version(proof.version);
    const checks: unknown[] = proof.checks;
    if (build === null || tested === null || tested > t || checks.length > 40 ||
        !checks.every((c): c is string => typeof c === 'string' && /^[a-zA-Z0-9 _-]{1,80}$/.test(c))) return null;
    // Rust checks the complete contract. Reject truncated results at the wire boundary too.
    const required = ['binary identity', 'headless options', ...(key === 'opencode'
      ? ['run_completed', 'session_continuity', 'permission_deny_blocks_tool', 'mcp_governance_exact_admit']
      : ['local response', 'stdin follow-up', 'conversation context'])];
    if (key === 'claude') required.push('gate failure blocks writes', 'permitted write');
    if (!required.every((c) => checks.includes(c))) return null;
    result.status = 'supported';
    result.checked_at = new Date(tested).toISOString();
    result.version = build;
    result.checks = checks;
  } else if (row.status === 'failed' || row.status === 'missing' || row.status === 'unchecked') {
    result.status = row.status;
    result.reason = reason(row.reason);
  } else return null;
  if (row.update === 'operator' && !row.managed) result.update = 'operator';
  else if (row.update === 'current' && row.managed && result.version !== null && row.latest === result.version) {
    result.update = 'current';
  } else if (row.update === 'failed' && row.managed) {
    result.update = 'failed';
    result.update_error = reason(row.update_error) ?? 'Could not verify the latest release.';
  } else if (row.update !== undefined) return null;
  if (result.update !== 'unknown') {
    result.update_at = new Date(t).toISOString();
    result.latest = version(row.latest);
  }
  return result;
}

function readVia(exe: string, env: NodeJS.ProcessEnv): Run {
  return async (key, mode, signal) => {
    try {
      return (await execCapped(exe, ['seat-image', mode, '--json', key], {
        env, signal, timeout: mode === 'inspect' ? 18_000 : 20 * MINUTE, maxBuffer: 256 * 1024,
      })).stdout;
    } catch (err) {
      // Exit 1 includes useful statuses (e.g. a refused candidate plus the still healthy active worker).
      if (record(err) && err.code === 1 && typeof err.stdout === 'string') return err.stdout;
      throw err;
    }
  };
}

export interface WorkerChecks {
  read(key: string): SeatCompatibility | undefined;
  refresh(): boolean;
  running(): boolean;
  onRuntimeReady?(): void;
}

/** The timer inspects local image IDs. Updates run at boot, hourly, on change and on request.
 * Limit concurrent archive transfers and collapse repeated requests from multiple tabs. */
export class SeatCompatibilityChecks implements WorkerChecks {
  private readonly rows = new Map<Worker, SeatCompatibility>();
  private readonly stop = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private task: Promise<void> | undefined;
  private manual = false;

  constructor(
    private readonly run: Run, private readonly offline = false, private readonly now = Date.now,
    private readonly connected: () => boolean = () => true,
  ) {}

  onRuntimeReady(): void { void this.poll(); }

  start(): void {
    if (this.timer || this.stop.signal.aborted) return;
    this.timer = setInterval(() => { void this.poll(); }, MINUTE);
    this.timer.unref();
    void this.poll();
  }

  close(): void {
    clearInterval(this.timer);
    this.stop.abort();
  }

  read(key: string): SeatCompatibility | undefined {
    if (!CHECKED_WORKERS.some((w) => w === key)) return undefined;
    const row = this.rows.get(key as Worker) ?? blank();
    if (row.status === 'supported' && row.checked_at && this.now() - Date.parse(row.checked_at) >= PROOF_AGE) {
      return { ...row, status: 'unchecked', reason: 'The compatibility check expired.', checks: [], version: null };
    }
    return { ...row, busy: row.busy || this.manual, checks: [...row.checks] };
  }

  running(): boolean {
    return this.manual || [...this.rows.values()].some((row) => row.busy);
  }

  refresh(): boolean {
    if (this.stop.signal.aborted || this.running()) return false;
    this.manual = true;
    // A cheap inspection may already be in progress. Queue behind it, never run a second updater.
    if (!this.task) void this.poll();
    return true;
  }

  poll(): Promise<void> {
    if (this.stop.signal.aborted) return Promise.resolve();
    this.task ??= this.sweep().finally(() => {
      this.task = undefined;
      if (this.manual && !this.stop.signal.aborted) void this.poll();
    });
    return this.task;
  }

  private async sweep(): Promise<void> {
    const force = this.manual;
    this.manual = false;
    // The admin setup context is never a worker. Do not fetch packages or
    // build five images on first use. A deliberate manual check remains available.
    if (!force && !this.connected()) {
      for (const key of CHECKED_WORKERS) {
        this.rows.set(key, { ...blank(), status: 'unchecked', busy: false, reason: 'Connect a runtime to start automatic worker checks.' });
      }
      return;
    }
    const todo = [...CHECKED_WORKERS];
    if (force || this.rows.size === 0) {
      for (const key of todo) this.rows.set(key, { ...(this.rows.get(key) ?? blank()), busy: true });
    }
    const next = async (): Promise<void> => {
      while (!this.stop.signal.aborted) {
        const key = todo.shift();
        if (!key) break;
        await this.inspect(key, force);
      }
    };
    await Promise.all([next(), next()]);
  }

  private async invoke(key: Worker, mode: Action): Promise<SeatCompatibility | null> {
    if (this.stop.signal.aborted) return null;
    try { return workerReport(await this.run(key, mode, this.stop.signal), key, this.now()); }
    catch { return null; }
  }

  private async inspect(key: Worker, force: boolean): Promise<void> {
    const previous = this.rows.get(key);
    const local = await this.invoke(key, 'inspect');
    if (!local) {
      this.rows.set(key, { ...blank(), busy: false, status: 'unchecked', reason: 'The worker check did not answer.' });
      return;
    }
    if (previous && (previous.version === local.version || previous.update !== 'current')) {
      Object.assign(local, { update: previous.update, latest: previous.latest, update_at: previous.update_at, update_error: previous.update_error });
    }
    const changed = previous?.status === 'supported' && (previous.version !== local.version || local.status !== 'supported');
    const last = previous?.update_at ? Date.parse(previous.update_at) : 0;
    const retry = previous?.update === 'failed' || previous?.status !== 'supported';
    if (!force && previous && !changed && last && this.now() - last < (retry ? RETRY_INTERVAL : UPDATE_INTERVAL)) {
      // An inspection only knows that a proof is absent. Preserve the specific failure until a new proof arrives.
      this.rows.set(key, previous.status === 'failed' && local.status === 'unchecked' ? previous : local);
      return;
    }
    this.rows.set(key, { ...local, busy: true });
    const updated = this.offline ? local : await this.invoke(key, 'update');
    const effective = updated ?? local;
    if (this.offline || !updated) {
      effective.update = this.offline ? 'offline' : 'failed';
      effective.update_at = new Date(this.now()).toISOString();
      effective.update_error = this.offline ? null : 'Could not check for updates.';
      effective.latest = null;
    }
    const reuse = local.status === 'supported' && local.checked_at === effective.checked_at;
    if ((force && reuse) || (this.offline && local.status === 'unchecked')) {
      const checked = await this.invoke(key, 'check');
      if (checked) {
        this.rows.set(key, { ...checked, update: effective.update, update_at: effective.update_at,
          latest: effective.latest, update_error: effective.update_error });
        return;
      }
      this.rows.set(key, { ...effective, status: 'unchecked', version: null, checks: [], reason: 'The worker check did not answer.' });
      return;
    }
    this.rows.set(key, effective);
  }
}

// Match Core's explicit worker override or a published profile credential.
// Do not count KUBECONFIG, setup-only files or a staged credential.
export function workerConfigured(env: NodeJS.ProcessEnv, stateHome: string): boolean {
  if (env['WICKED_K8S_CONTEXT']?.trim() || env['WICKED_K8S_KUBECONFIG']?.trim()) return true;
  try {
    const config = lstatSync(join(stateHome, 'k8s', 'kubeconfig'));
    return config.isFile() && config.size > 0;
  } catch { return false; }
}

export function workerChecksFor(env: NodeJS.ProcessEnv, stateHome: string): SeatCompatibilityChecks | null {
  const exe = env['WICKED_CORE_EXE'];
  if (!exe || !isContainerSeatFloor(env) || env['VITEST'] !== undefined || env['NODE_ENV'] === 'test') return null;
  return new SeatCompatibilityChecks(readVia(exe, env), env['WICKED_SEAT_NETWORK']?.trim() === 'none', Date.now,
    () => workerConfigured(env, stateHome));
}
