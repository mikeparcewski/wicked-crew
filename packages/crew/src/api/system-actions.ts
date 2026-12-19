/**
 * Settings' system actions (settings design C4): `POST /system/restart` and `POST /system/cluster/install`.
 *
 * Both are a person's, admin's, audited, and optional: a local install that never presses them is unchanged.
 *
 * - Restart only when something will start the daemon again (a login service, or an operator's own supervisor
 *   named by `WICKED_CREW_SUPERVISED=1`). The daemon exits with {@link RESTART_EXIT_CODE} (non-zero: launchd's
 *   `KeepAlive.SuccessfulExit=false` and systemd's `Restart=on-failure` only restart a non-zero exit). Unsupervised,
 *   the answer is 409 with the exact command to run by hand; nothing exits.
 * - Cluster install runs the engine's `cluster install` as ONE background subprocess (W8: fixed argv, no shell,
 *   bounded time, one at a time, output redacted and bounded). The engine's install is idempotent (server-side apply;
 *   an existing installation is never torn down by a failed re-run) and answers one JSON line on stdout, exit 0, or a
 *   message on stderr and exit 1 (wicked-core `src/k8s/cli.rs`).
 */
import { RESTART_EXIT_CODE } from '../core/shutdown.js';
import { publicText, shellPath } from './cluster-status.js';
import { OutputScrubber } from './output-scrub.js';
import { spawnLines, type SpawnLines } from './seat-images.js';
import { readFileSync } from 'node:fs';
import { INSTALL_SERVICE_FLAG, installedService, serviceNames, servicePlatform, type ServicePlatform } from '../cli/service.js';

/** `cluster install` builds the floor image and runs the cluster's own proof: minutes. */
export const INSTALL_TIMEOUT_MS = 30 * 60_000;
const TAIL_LINES = 6;
const LINE_MAX = 240;
/** A kube context name as `kubectl` spells one; never a flag. */
const CONTEXT_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

export type SupervisorKind = 'launchd' | 'systemd' | 'declared';

/**
 * What will restart this daemon when it exits, or `null`. launchd sets `XPC_SERVICE_NAME` to the job's label for its
 * jobs only (a terminal's is `0`); systemd sets `INVOCATION_ID` for a service, and the unit crew wrote must exist for
 * this port and be the cgroup this process runs in. `WICKED_CREW_SUPERVISED=1` is the operator saying their own supervisor (a container policy, pm2) restarts it.
 */
export function detectSupervisor(
  port: number,
  env: NodeJS.ProcessEnv = process.env,
  platform: ServicePlatform = servicePlatform(),
  unitInstalled: () => boolean = () => installedService(platform, undefined, port) !== null,
  cgroup: () => string = () => { try { return readFileSync('/proc/self/cgroup', 'utf8'); } catch { return ''; } },
): SupervisorKind | null {
  if (platform === 'darwin' && env['XPC_SERVICE_NAME'] === serviceNames(port).label) return 'launchd';
  // This process is in crew's own unit (its cgroup names it), not some other service that happens to have an invocation id.
  if (platform === 'linux' && (env['INVOCATION_ID'] ?? '') !== '' && unitInstalled() && cgroup().includes(serviceNames(port).unit)) return 'systemd';
  if (env['WICKED_CREW_SUPERVISED'] === '1') return 'declared';
  return null;
}

/** The 409 text: why, and the exact command to run by hand. */
export function manualRestartHelp(port: number, dbPath: string | null = null): string {
  // The same state home, so the command never opens the default one by mistake.
  const serve = `wicked-crew serve --port ${port}${dbPath !== null ? ` --db ${shellPath(dbPath)}` : ''}`;
  return `This daemon is not running under a supervisor that restarts it, so it will not restart itself. Stop it and run \`${serve}\` again; to make it restart on its own (and at login), run \`${serve} ${INSTALL_SERVICE_FLAG}\`.`;
}

export interface InstallState {
  running: boolean;
  startedAt: string;
  finishedAt: string | null;
  /** The engine's exit code; `null` while running. */
  rc: number | null;
  /** Context the install was told to use. */
  context: string;
  /** Last lines it printed (bounded, home paths spelled `~`). */
  tail: string[];
  error: string | null;
}

export const validContext = (c: unknown): c is string => typeof c === 'string' && CONTEXT_RE.test(c);

/** One `cluster install` at a time; its state is kept for the `cluster` row's `details.install`. */
export class ClusterInstaller {
  private state: InstallState | null = null;

  constructor(
    private readonly run: SpawnLines = spawnLines,
    private readonly now: () => Date = () => new Date(),
  ) {}

  current(): InstallState | null {
    return this.state === null ? null : { ...this.state, tail: [...this.state.tail] };
  }

  async start(exe: string | null, home: string | null, context: string, extraEnv?: Record<string, string>): Promise<{ started: true; state: InstallState } | { started: false; reason: string; busy: boolean; state: InstallState | null }> {
    if (this.state?.running === true) return { started: false, reason: 'an install is already running', busy: true, state: this.current() };
    if (exe === null) return { started: false, reason: 'WICKED_CORE_EXE is not set: crew cannot reach the engine binary', busy: false, state: this.current() };
    if (home === null) return { started: false, reason: "this daemon has no state home to install for", busy: false, state: this.current() };
    if (!validContext(context)) return { started: false, reason: 'the cluster context is not a valid name', busy: false, state: this.current() };
    const state: InstallState = { running: true, startedAt: this.now().toISOString(), finishedAt: null, rc: null, context, tail: [], error: null };
    this.state = state; // taken before the spawn settles: a second press is refused, never a second run
    const scrub = new OutputScrubber();
    const onLine = (raw: string): void => {
      // Credentials (bearer headers, URL userinfo, kubeconfig fields, PEM blocks across lines) are scrubbed BEFORE the cut; every observer reads this.
      // The runtime socket path is the operator's own: never kept in the row everyone reads.
      const sock = extraEnv?.['DOCKER_HOST'];
      if (sock !== undefined) raw = raw.split(sock).join('<container runtime socket>').split(sock.replace(/^unix:\/\//, '')).join('<container runtime socket>');
      const l = scrub.line(raw);
      if (l === null) return;
      const kept = l.length > LINE_MAX ? `${l.slice(0, LINE_MAX - 1)}…` : l;
      state.tail.push(kept);
      if (state.tail.length > TAIL_LINES) state.tail.splice(0, state.tail.length - TAIL_LINES);
      if (/\b(fail(ed|s)?|error|denied|refused|cannot|could not|required)\b/i.test(kept)) state.error = kept;
    };
    const finish = (rc: number): void => {
      state.running = false;
      state.rc = rc;
      state.finishedAt = this.now().toISOString();
    };
    try {
      // Fixed argv, no shell: the only caller-chosen word is the validated context.
      const h = this.run(exe, ['cluster', 'install', '--admin-context', context, '--home', home], { timeout: INSTALL_TIMEOUT_MS, onLine, ...(extraEnv !== undefined ? { env: extraEnv } : {}) });
      await h.started;
      void h.done.then(finish, () => finish(1));
    } catch (e) {
      const why = publicText(e instanceof Error ? e.message : String(e));
      onLine(why);
      finish(127);
      return { started: false, reason: `the engine could not be started: ${why}`, busy: false, state: this.current() };
    }
    return { started: true, state: this.current()! };
  }
}

export { RESTART_EXIT_CODE };

/** Holds the process's restart request, set by `serve` once its shutdown handlers exist. */
export const restartHook: { request: (() => void) | null } = { request: null };
