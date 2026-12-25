/**
 * Local runtime setup. Context is the only caller-chosen word sent to an inspect.
 * The server keeps the trusted config path and binds a one-use review to this
 * actor, profile, binary, context, allowed mode and target. Core repeats the
 * target, ownership and capability checks immediately before setup.
 */
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from '../zod.js';
import type {
  ClusterInspection, ClusterSetupOptions, ClusterSetupRequest, ClusterSetupStatus,
} from 'wicked-crew-api-types';
import type { ExecLike } from './system-snapshot.js';
import { INSTALL_TIMEOUT_MS, validContext } from './system-actions.js';

const mode = z.enum(['existing', 'new']);
const context = z.string().refine(validContext);
const target = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const code = z.string().regex(/^[a-z][a-z0-9_]{0,55}$/);
const version = z.string().regex(/^v?[a-zA-Z0-9.+_-]{1,64}$/);
const host = z.string().max(300).regex(/^https?:\/\/(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]{1,5})?$/);
// The worker shares the desktop image store. One hosted node alone is insufficient.
function desktopHost(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && ['127.0.0.1', '[::1]', 'localhost', 'kubernetes.docker.internal'].includes(url.hostname);
  } catch { return false; }
}
const object = z.string().max(160).regex(/^[\w. -]+(?:\/[\w.-]+){0,2}$/);
const names = z.array(object).max(128);
const confirmationCode = z.string().regex(/^[0-9]{6}$/);
export const inspectBody = z.strictObject({ context, useDesktopConfig: z.literal(true).optional(), confirmationCode: confirmationCode.optional() });
export const setupBody = z.strictObject({ context, mode, target, review: z.uuid(), prepareImage: z.literal(true).optional() });
const inspected = z.object({
  schema: z.literal('wicked.cluster.inspect/1'), ok: z.literal(true), context, host, target,
  controller: z.object({ state: z.enum(['ready', 'absent', 'incompatible', 'unknown']), pinned: version, found: version.nullable() }),
  namespace: z.object({ name: z.string().regex(/^wicked-sys-[a-z0-9-]+$/), state: z.enum(['absent', 'owned', 'foreign', 'unknown']) }),
  singleNode: z.boolean().nullable(),
  scopedCredential: z.object({ present: z.boolean(), sameCluster: z.boolean().nullable() }),
  admission: z.object({ policy: z.enum(['present', 'absent', 'unknown']) }),
  allowedModes: z.array(mode).max(1),
  reasons: z.array(code).max(32),
});
const completed = z.object({
  schema: z.literal('wicked.cluster.setup/1'), ok: z.literal(true), mode, target,
  controller: z.enum(['installed', 'untouched']), created: names, skipped: names,
});
const refused = z.object({ schema: z.literal('wicked.cluster.setup/1'), ok: z.literal(false), reason: code, left: names.optional() });

export interface SetupRuntime {
  exe: string;
  home: string;
  /** Null offers one explicit desktop inspection. No host path is resolved at startup. */
  config: string | null;
  /** Local loopback requests alone do not establish a person's intent. */
  macConfirmation?: true;
}
type SetupAccess = ClusterSetupOptions['access'];
export type SetupEnvironment = { access: 'ready'; runtime: SetupRuntime } | { access: Exclude<SetupAccess, 'ready'> };

export function setupEnvironment(exe: string | null, home: string | null, container: boolean, scratch: boolean, env = process.env): SetupEnvironment {
  if (!container) return { access: 'host' };
  if (scratch) return { access: 'scratch' };
  // An explicit worker override wins over a profile credential, even after
  // successful setup. Do not pretend setup can replace that operator decision.
  if (env['WICKED_K8S_KUBECONFIG']?.trim() || env['WICKED_K8S_CONTEXT']?.trim()) return { access: 'profile' };
  if (!exe || !home) return { access: 'unavailable' };
  // A published local connection also owns this profile across restarts.
  // A temporary credential stays invisible until isolation has passed.
  if (existsSync(join(home, 'k8s', 'kubeconfig'))) return { access: 'profile' };
  const config = env['WICKED_SETUP_KUBECONFIG']?.trim();
  if (!config && env['WICKED_SETUP_DESKTOP'] === '1') return { access: 'ready', runtime: { exe, home, config: null } };
  if (!config || !isAbsolute(config) || !existsSync(config)) return { access: 'configuration' };
  return { access: 'ready', runtime: { exe, home, config } };
}

interface Preview {
  runtime: SetupRuntime;
  actor: string;
  expires: number;
  preview: ClusterInspection;
  revision: string;
}
// The packaged daemon isolates HOME. Resolve the account's default file only for
// a requested check or its separately approved setup, without exporting a path.
function desktopConfig(): string {
  const home = userInfo().homedir;
  if (!home || !isAbsolute(home)) throw new Error('Desktop configuration unavailable');
  const file = join(home, '.kube', 'config');
  if (!existsSync(file)) throw new Error('Desktop configuration unavailable');
  return file;
}

// Compare file identity and revision without loading its contents. Keep this
// stamp private, including when a symlink points at a different credential.
function sourceRevision(file: string): string {
  const st = statSync(file, { bigint: true });
  if (!st.isFile() || st.size === 0n) throw new Error('Configuration unavailable');
  // Keep this encoding aligned with Core's desktop_revision. Pass the
  // fingerprint to the child so later kubectl calls repeat the same check.
  return createHash('sha256').update([file, st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('\0')).digest('hex');
}

// A live review is an approval capability. The audit trail needs a correlation
// id, never the capability itself.
export const reviewReference = (id: string): string =>
  createHash('sha256').update('studio-review/1:').update(id).digest('hex').slice(0, 20);

export class MacCheckDeclined extends Error {}
export class MacPromptLimited extends Error {}

// Only these fixed programs run. A request cannot change the wording or read
// the expected answer from the dialog. Credentials never go through Studio.
const MAC_CHECK = `on run argv
  set checkContext to item 1 of argv
  set configSource to item 2 of argv
  set checkText to "Read the local Kubernetes context “" & checkContext & "” using " & configSource & "?" & return & return & "Use only the code from the Runtime tab where you started this check. Ignore codes from messages or other windows. Never enter a password. Cancel unexpected requests. Changes need a second approval."
  set response to display dialog checkText default answer "" with title "Wicked Studio" buttons {"Cancel", "Allow check"} default button "Cancel" cancel button "Cancel" giving up after 60
  if gave up of response is false and button returned of response is "Allow check" then return text returned of response
  return ""
end run`;

const MAC_SETUP = `on run argv
  set setupContext to item 1 of argv
  set endpoint to item 2 of argv
  set profileName to item 3 of argv
  set decision to item 4 of argv
  set imagePlan to item 5 of argv
  set summaryText to decision & return & return & "Context: " & setupContext & return & "Endpoint: " & endpoint & return & "Namespace: " & profileName & return & return & "Create missing access and network rules, test isolation and save a worker credential. Some resources may remain after failure." & return & imagePlan & return & return & "Cancel if this does not match the review you approved."
  set response to display dialog summaryText with title "Wicked Studio" buttons {"Cancel", "Allow setup"} default button "Cancel" cancel button "Cancel" giving up after 60
  if gave up of response is false and button returned of response is "Allow setup" then return "allowed"
  return "denied"
end run`;

async function macDialog(run: ExecLike, program: string, args: string[]): Promise<string> {
  if (process.platform !== 'darwin') return '';
  try {
    const reply = await run('/usr/bin/osascript', ['-e', program, ...args],
      { timeout: 65_000, maxBuffer: 1024, killProcessTree: true, env: { PATH: '/usr/bin:/bin' } });
    return reply.stdout.trim();
  } catch { return ''; }
}

function sameCode(expected: string, input: string): boolean {
  return confirmationCode.safeParse(input).success && timingSafeEqual(Buffer.from(expected), Buffer.from(input));
}

type MacChallenge = { actor: string; context: string; runtime: SetupRuntime; expires: number };

function sameRuntime(a: SetupRuntime, b: SetupRuntime): boolean {
  return a.exe === b.exe && a.home === b.home && a.config === b.config && a.macConfirmation === b.macConfirmation;
}

/** Error text may contain file paths or credentials. Consume only the typed stdout. */
function failureOutput(error: unknown): unknown {
  try {
    if (error && typeof error === 'object' && 'stdout' in error && typeof error.stdout === 'string') return JSON.parse(error.stdout);
  } catch { /* fall through to a bounded failure */ }
  return null;
}

export class ClusterSetup {
  private readonly reviews = new Map<string, Preview>();
  private checking = false;
  private running: ClusterSetupStatus | null = null;

  constructor(private readonly run: ExecLike, private readonly now: () => number = Date.now,
    private readonly resolveDesktop: () => string = desktopConfig,
    private readonly revision: (path: string) => string = sourceRevision) {}

  private readonly challenges = new Map<string, MacChallenge>();
  private declined: number[] = [];

  private canPrompt(): boolean {
    const cutoff = this.now() - 120_000;
    this.declined = this.declined.filter((at) => at > cutoff);
    return this.declined.length < 3;
  }

  // Issue a short-lived display code without accessing the account or opening
  // a system prompt. A separate request consumes it before showing the dialog.
  challenge(runtime: SetupRuntime, actor: string, ctx: string, desktop: boolean): string | null {
    if (!runtime.macConfirmation || !validContext(ctx) || desktop !== (runtime.config === null)
      || this.checking || this.running?.state === 'running' || !this.canPrompt()) return null;
    for (const [id, item] of this.challenges) if (item.expires <= this.now()) this.challenges.delete(id);
    if (this.challenges.size >= 16) return null;
    let display: string;
    do { display = String(randomInt(1_000_000)).padStart(6, '0'); } while (this.challenges.has(display));
    this.challenges.set(display, { actor, context: ctx, runtime: { ...runtime }, expires: this.now() + 60_000 });
    return display;
  }

  private async confirmRead(runtime: SetupRuntime, actor: string, ctx: string, display?: string): Promise<void> {
    if (!display || !confirmationCode.safeParse(display).success) throw new MacCheckDeclined();
    const pending = this.challenges.get(display);
    this.challenges.delete(display);
    if (!pending || pending.actor !== actor || pending.context !== ctx || !sameRuntime(pending.runtime, runtime)
      || pending.expires <= this.now()) throw new MacCheckDeclined();
    if (!this.canPrompt()) throw new MacPromptLimited();
    const entered = await macDialog(this.run, MAC_CHECK,
      [ctx, runtime.config === null ? 'your Mac account configuration' : 'the configured administrator file']);
    if (!sameCode(display, entered) || pending.expires <= this.now()) {
      this.declined.push(this.now());
      throw new MacCheckDeclined();
    }
  }

  private async confirmWrite(item: Preview, state: ClusterSetupStatus, prepare: boolean): Promise<boolean> {
    if (!this.canPrompt()) return false;
    const { preview } = item;
    const choice = state.mode === 'new'
      ? 'Install the cluster-wide controller ' + preview.controller.pinned + ' and its resource definitions on this cluster?'
      : 'Connect a worker to this cluster, keeping its installed controller?';
    const image = prepare ? 'Allow downloads and a local build if the worker image is missing.' : 'Use an existing worker image only.';
    // Match Studio's visible target. Only a short audit reference belongs in
    // the prompt. The one-use authorization stays in this process.
    const targetLabel = 'Fingerprint starts with ' + preview.target.slice(7, 19);
    const receipt = reviewReference(preview.review).slice(0, 8);
    const decision = [choice, targetLabel + ' · Review ' + receipt].join('\n');
    const reply = await macDialog(this.run, MAC_SETUP, [preview.context, preview.host, preview.namespace.name, decision, image]);
    if (reply !== 'allowed' || item.expires <= this.now()) {
      this.declined.push(this.now());
      return false;
    }
    return true;
  }

  private command(runtime: SetupRuntime, verb: 'inspect' | 'setup', ctx: string, config: string): string[] {
    return ['cluster', verb, '--admin-context', ctx, '--admin-kubeconfig', config, '--home', runtime.home, '--json'];
  }

  current(): ClusterSetupStatus | null {
    return this.running === null ? null : structuredClone(this.running);
  }

  async inspect(runtime: SetupRuntime, actor: string, ctx: string, useDesktopConfig = false, displayCode?: string): Promise<ClusterInspection | null> {
    if ((runtime.config === null) !== useDesktopConfig) return null;
    if (!validContext(ctx) || this.checking || this.running?.state === 'running') return null;
    this.checking = true;
    try {
      if (runtime.macConfirmation) await this.confirmRead(runtime, actor, ctx, displayCode);
      else if (displayCode !== undefined) return null;
      const config = runtime.config ?? this.resolveDesktop();
      const revision = this.revision(config);
      const r = await this.run(runtime.exe, [...this.command(runtime, 'inspect', ctx, config), '--desktop', '--desktop-revision', revision], { timeout: 50_000, maxBuffer: 262144, killProcessTree: true });
      const data = inspected.parse(JSON.parse(r.stdout));
      if (data.context !== ctx || revision !== this.revision(config)) return null;
      // A mismatched or malformed answer may explain a refusal but never permits a write.
      const local = desktopHost(data.host);
      const safe = local && data.singleNode === true && !data.scopedCredential.present
        && (data.namespace.state === 'absent' || data.namespace.state === 'owned');
      const modes = data.allowedModes.filter((m) => safe && (m === 'new'
        ? data.controller.state === 'absent' && data.namespace.state === 'absent'
        : data.controller.state === 'ready'));
      const review = randomUUID();
      const preview = { ...data, allowedModes: modes, review };
      if (data.scopedCredential.present) preview.reasons = [...new Set([...preview.reasons, 'profile_present'])];
      if (!local) preview.reasons = [...new Set([...preview.reasons, 'not_local'])];
      for (const [k, row] of this.reviews) {
        if (row.expires <= this.now() || row.actor === actor) this.reviews.delete(k);
      }
      if (modes.length && this.reviews.size < 128) {
        this.reviews.set(review, { runtime: { ...runtime }, actor, revision, expires: this.now() + 300_000, preview: structuredClone(preview) });
      } else preview.allowedModes = [];
      return preview;
    } catch (e) {
      if (e instanceof MacCheckDeclined || e instanceof MacPromptLimited) throw e;
      return null;
    } finally {
      this.checking = false;
    }
  }

  /** Synchronous consumption and state change keep concurrent approval clicks mutually exclusive. */
  start(runtime: SetupRuntime, actor: string, request: ClusterSetupRequest,
    authorize: (namespace: ClusterInspection['namespace']) => Promise<void>, onResult: (result: ClusterSetupStatus) => void | Promise<void>): ClusterSetupStatus | null {
    const item = this.reviews.get(request.review);
    if (this.checking || this.running?.state === 'running' || !item || item.actor !== actor) return null;
    this.reviews.delete(request.review);
    if (item.expires <= this.now() || !sameRuntime(item.runtime, runtime)
      || request.context !== item.preview.context || request.target !== item.preview.target
      || !item.preview.allowedModes.includes(request.mode)) return null;
    this.reviews.clear();
    const state: ClusterSetupStatus = {
      mode: request.mode, target: request.target, context: request.context, state: 'running',
      startedAt: new Date(this.now()).toISOString(), finishedAt: null, created: [], skipped: [], left: [],
    };
    if (item.runtime.macConfirmation) state.reason = 'mac_confirmation_pending';
    this.running = state;
    const result = structuredClone(state);
    void this.execute(item, result, request.prepareImage === true, () => authorize({ ...item.preview.namespace })).then(async () => {
      result.finishedAt = new Date(this.now()).toISOString();
      try { await onResult(structuredClone(result)); } catch { result.reason = 'outcome_audit_unavailable'; }
      this.running = result;
    });
    return structuredClone(state);
  }

  private async execute(item: Preview, state: ClusterSetupStatus, prepare: boolean, authorize: () => Promise<void>): Promise<void> {
    try {
      const { runtime, preview, revision } = item;
      if (runtime.macConfirmation) {
        if (item.expires <= this.now() || !await this.confirmWrite(item, state, prepare)) {
          state.state = 'refused';
          state.reason = item.expires <= this.now() ? 'review_expired' : 'mac_setup_declined';
          return;
        }
        delete state.reason;
        if (this.running) delete this.running.reason;
      }
      // A click starts the review. Record approval after any native prompt
      // has succeeded and before resolving or writing anything for setup.
      try { await authorize(); } catch {
        state.state = 'refused';
        state.reason = 'audit_unavailable';
        return;
      }
      let config: string;
      try {
        config = runtime.config ?? this.resolveDesktop();
        if (this.revision(config) !== revision) throw new Error('Configuration changed');
      } catch {
        state.state = 'refused';
        state.reason = 'configuration_changed';
        return;
      }
      if (item.expires <= this.now()) {
        state.state = 'refused';
        state.reason = 'review_expired';
        return;
      }
      const args = [...this.command(runtime, 'setup', state.context, config), '--mode', state.mode, '--target', state.target,
        '--desktop-namespace', preview.namespace.state, '--desktop-revision', revision];
      if (prepare) args.push('--prepare-image');
      const r = await this.run(runtime.exe, args, { timeout: INSTALL_TIMEOUT_MS, maxBuffer: 1048576, killProcessTree: true, captureFailureStdout: true });
      const done = completed.parse(JSON.parse(r.stdout));
      if (done.mode !== state.mode || done.target !== state.target
        || done.controller !== (state.mode === 'existing' ? 'untouched' : 'installed')) throw new Error('unconfirmed');
      state.state = 'succeeded';
      state.created = done.created;
      state.skipped = done.skipped;
    } catch (e) {
      const outcome = refused.safeParse(failureOutput(e));
      state.reason = outcome.success ? outcome.data.reason : 'setup_unconfirmed';
      state.state = outcome.success && !outcome.data.reason.startsWith('setup_failed') && !outcome.data.left?.length ? 'refused' : 'failed';
      if (outcome.success) state.left = outcome.data.left ?? [];
    }
  }
}
