import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SeatSignInFailure, SeatSignInFailureCode } from 'wicked-crew-api-types';

import type { CoreAdapter } from '../core/adapter.js';
import type { SeatContainerLoginOutcome } from '../core/types.js';
import { LOCAL_ACTOR, TERMINAL_ADMIN_ONLY, TerminalAccess } from './auth.js';
import type { RosterWithStanding } from './roster-standing.js';
import type { SeatHealthTracker } from './seat-health.js';
import { execCapped } from '../core/exec.js';
import { clearNamespaceMissing, setupHint, noteNamespaceMissing, engineCommand, publicText, type EngineSpot } from './cluster-status.js';
import { canonicalize } from '../projects/state-home-preflight.js';
import { crewStateHome, stateHomeOfDb } from '../projects/state-home.js';
import { homeless } from './seat-standing.js';
import { deliverLoginCallback, parseLoginCallback, undeliveredReason } from './seat-login-callback.js';
import { probeCommand } from './seat-probe.js';

export type SeatLoginVerb = 'argv' | 'ingest' | 'status' | 'sign-out' | 'abandon';
export type ExecLike = (
  file: string,
  args: string[],
  opts: { timeout: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface SeatLoginDeps {
  exec?: ExecLike;
  gatewayDir?: string;
}

/** First-use `seat-login argv` builds the seat image (codex crew-r2). */
export const ARGV_TIMEOUT_MS = 15 * 60_000;

/** The container seat floor is on, read exactly as the engine reads `WICKED_SEAT_FLOOR`
 *  (wicked-core `container_floor.rs`: trimmed, ASCII case-insensitive `container`), so crew's
 *  sign-in routes and roster never disagree with the engine about which floor is running. */
export function isContainerSeatFloor(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env['WICKED_SEAT_FLOOR'] ?? '').trim().toLowerCase() === 'container';
}

/** Whether the interim HOST floor is chosen — the engine's own rule (`host_floor_chosen`,
 *  wicked-core#976): `WICKED_SEAT_FLOOR` set to anything but `container`, a typo included. Unset is
 *  neither floor (a daemon always sets one, {@link defaultSeatFloor}). */
export function isHostSeatFloor(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env['WICKED_SEAT_FLOOR'] ?? '').trim();
  return v !== '' && v.toLowerCase() !== 'container';
}

/** The default seat floor of a crew daemon (C5): governed seats run in containers. Sets
 *  `WICKED_SEAT_FLOOR=container` in `env` unless the operator chose a floor — the engine (in this
 *  process) and crew's sign-in routes and roster then read the same value. `WICKED_SEAT_FLOOR=host`
 *  keeps the interim host floor (macOS Seatbelt / Linux bwrap), labelled as such. Returns the floor. */
export function defaultSeatFloor(env: NodeJS.ProcessEnv = process.env): string {
  const chosen = (env['WICKED_SEAT_FLOOR'] ?? '').trim();
  if (chosen !== '') return chosen;
  env['WICKED_SEAT_FLOOR'] = 'container';
  return 'container';
}

/** The seats whose sign-in the engine's `seat-login` runs. */
export const CONTAINER_LOGIN_CLIS: readonly string[] = ['claude', 'codex', 'pi', 'opencode', 'copilot', 'agy'];

export function isContainerLoginCli(cli: string): boolean {
  return CONTAINER_LOGIN_CLIS.includes(cli);
}

export function isNativeAgyHostLogin(cli: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return cli === 'agy' && isHostSeatFloor(env);
}

/** Where a container seat's one-time sign-in runs (the engine's `seat_login::host_login`): codex, pi and
 *  opencode run THIS host's own CLI (their browser logins call back on a host loopback port), so they need
 *  it installed here. Claude, Copilot and Antigravity sign in inside a login container. */
export function containerSignInOn(cli: string): 'host' | 'container' {
  return ['codex', 'pi', 'opencode'].includes(cli) ? 'host' : 'container';
}

/** Whether `cli`'s sign-in is as good as a shell on this host: pi signs in inside its own interactive program, whose
 *  `!command` input runs a shell command (the engine turns off its tools, not that). Every other sign-in runs one login
 *  command here, or runs in a login container. */
const signInIsShell = (cli: string): boolean => cli === 'pi' && containerSignInOn(cli) === 'host';

/** The gateway dir spelled as the ENGINE spells it: the canonical state home (its `--db` parent,
 *  canonicalized) + `gateway`. The gateway's name hashes this path, so a symlinked spelling
 *  (macOS `/tmp` vs `/private/tmp`) would address a different gateway and broker. */
export function gatewayDirOf(dir: string): string {
  const abs = resolve(dir);
  // The deepest existing ancestor is resolved (agy crew-r1: a state home not created yet under a
  // symlinked `/tmp` still spells as the engine will once it exists).
  return join(canonicalize(dirname(abs)), basename(abs));
}

/** The engine's gateway dir for the daemon whose store is `dbPath` (`<canonical db parent>/gateway`,
 *  as `execute_wrapped` arms it), shared by the roster's status cache and the sign-in routes
 *  (agy crew-r1: two derivations could address two gateways). */
/** The state home of a daemon store path (its parent), or `null` for no store / an in-memory one. */
export function stateHomeOfStore(dbPath: unknown): string | null {
  return typeof dbPath === 'string' && dbPath !== '' && dbPath !== ':memory:' ? stateHomeOfDb(dbPath) : null;
}

export function seatLoginDepsFor(dbPath: unknown, exec?: ExecLike): SeatLoginDeps {
  return {
    ...(exec !== undefined ? { exec } : {}),
    ...(typeof dbPath === 'string' && dbPath !== '' && dbPath !== ':memory:'
      ? { gatewayDir: join(stateHomeOfDb(dbPath), 'gateway') } : {}),
  };
}

const DETAIL_MAX = 240;

/** A seat-login diagnostic as it may cross the wire: its first line, the operator's home spelled
 *  `~`, bounded (agy crew-r1). The engine never prints a credential in one. */
export function loginDetail(text: string): string {
  const line = homeless(text.split(/[\r\n]/, 1)[0]?.trim() ?? '')
    .replace(/\/(?:Users|home)\/[^/\\\s"'),;:]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\/\s"'),;:]+/g, '~');
  return line.length <= DETAIL_MAX ? line : `${line.slice(0, DETAIL_MAX - 1)}…`;
}

/** The k8s runner's refusal kinds (wicked-core `FloorUnarmed`): the engine prints
 *  `wicked-core seat-login: <kind>: <why>` (`k8s::login::described`). */
const CLUSTER_KINDS = ['no_cluster', 'cluster_unreachable', 'controller_missing', 'pids_unlimited', 'policy_refused', 'admission_pending', 'image_unavailable', 'exec_stream_lost'] as const;
type ClusterKind = (typeof CLUSTER_KINDS)[number];
/** Anchored to a line the engine prints: `wicked-core seat-login: <kind>: <why>` (or a bare `<kind>: <why>`
 *  line); a kind word inside another refusal's explanation is not this refusal. */
const CLUSTER_KIND_RE = new RegExp(`^(?:wicked-core seat-login: )?(${CLUSTER_KINDS.join('|')}): ?(.*)$`, 'm');

/** The engine CLI and state home a sign-in runs with ({@link runSeatLogin}): the commands its refusals name are filled in
 *  with them, so they paste and run (crew#1844). */
export function engineSpotOf(deps: SeatLoginDeps, env: NodeJS.ProcessEnv = process.env): EngineSpot {
  return {
    exe: (env['WICKED_CORE_EXE'] ?? '').trim() || null,
    home: deps.gatewayDir !== undefined ? dirname(gatewayDirOf(deps.gatewayDir)) : crewStateHome(),
  };
}

/** kubectl's refusal when the daemon's own namespace is absent (`namespaces "wicked-sys-w…" not found`). */
const NAMESPACE_MISSING_RE = /\bnamespaces? "wicked-sys-[^"\s]+" not found/i;
export const isNamespaceMissing = (stderr: string): boolean => NAMESPACE_MISSING_RE.test(stderr);

/** A sign-in refused by the cluster, in words the operator can act on; `null` for any other refusal. */
export function clusterRefusal(stderr: string, cli: string, label: string, engine: EngineSpot = { exe: null, home: null }): { code: ClusterKind; error: string } | null {
  const m = CLUSTER_KIND_RE.exec(stderr);
  if (m === null) return null;
  const check = setupHint(engine);
  const code = m[1] as ClusterKind;
  // The engine's own why (credential shapes redacted, home paths spelled ~): what the kind alone
  // cannot say (a rollout still starting vs a missing controller, a refused vs an inconclusive probe).
  const said = loginDetail(publicText(m[2] ?? ''));
  const why = said !== '' ? ` The cluster said: ${said.replace(/[.\s]+$/, '')}.` : '';
  const error: Record<ClusterKind, string> = {
    no_cluster: `No Kubernetes cluster is set up for this daemon, so the ${label} sign-in can't start. ${check} Then try again.`,
    cluster_unreachable: `Kubernetes isn't answering, so the ${label} sign-in can't start. Start Rancher Desktop with Kubernetes on, then try again.`,
    controller_missing: `The cluster's sandbox controller isn't ready (missing, still starting, or not the pinned version), so the ${label} sign-in can't start.${why} If the controller stays unavailable, check with its administrator. ${check}`,
    pids_unlimited: `The cluster could not show that it limits each pod's processes, so sign-ins and seats are refused.${why} Set the kubelet's pod-max-pids to 4096 (Rancher Desktop: a k3s argument), then try again.`,
    policy_refused: `The cluster refused the ${label} sign-in pod.${why} Fix what it names, then try again.`,
    admission_pending: `The ${label} sign-in pod could not start yet: the cluster has no room for it now, or it is still starting.${why} Try again in a minute.`,
    image_unavailable: `The ${label} image isn't in the cluster's image store.${why} Build it (\`${engineCommand(engine, `seat-image build ${loginDetail(cli)}`, false)}\`), then try again.`,
    exec_stream_lost: `The connection to the ${label} sign-in pod was lost before it finished. Nothing was saved; try again.`,
  };
  return { code, error: error[code] };
}

/** Stable refusal codes keep runtime repair, missing host CLIs and reattachment distinct. */
export function signInFailure(stderr: string, cli: string, engine?: EngineSpot): { code: SeatSignInFailureCode; error: string } {
  const label = ({ claude: 'Claude', codex: 'Codex', pi: 'Pi', opencode: 'OpenCode', copilot: 'Copilot', agy: 'Antigravity' } as Record<string, string>)[cli] ?? loginDetail(cli);
  if (stderr.includes('container_runtime_down')) return {
    code: 'container_runtime_down',
    error: "Docker isn't running, so the sign-in container can't start. Start Rancher Desktop, then try again.",
  };
  const k8s = clusterRefusal(stderr, cli, label, engine);
  if (k8s !== null) return k8s;
  // A fresh profile can reach a shared controller and still lack its own namespace.
  if (NAMESPACE_MISSING_RE.test(stderr)) return {
    code: 'no_cluster',
    error: `This profile's own Kubernetes namespace isn't set up yet, so the ${label} sign-in can't start. Open Seats → Runtime and choose Connect an existing runtime.`,
  };
  if (/is not installed on this host/i.test(stderr)) {
    const command = stderr.match(/\b(?:npm (?:install|i) (?:-g |--global )?[@a-z0-9_./-]+|brew install [a-z0-9_./-]+|uv tool install [a-z0-9_./-]+)/i)?.[0];
    return { code: 'cli_not_installed', error: `${label} isn't installed on this computer. Its sign-in runs your own ${cli}: install it (${command === undefined ? 'see its install guide' : loginDetail(command)}), then try again.` };
  }
  if (/sign-in is already open/i.test(stderr)) return { code: 'signin_already_open', error: `A ${label} sign-in is already open. Finish it, or close it and start again.` };
  if (/sign-in.*superseded/i.test(stderr)) return { code: 'signin_superseded', error: `The ${label} sign-in was superseded. Start again.` };
  return { code: 'signin_failed', error: loginDetail(stderr) || 'Sign-in failed. Try again.' };
}

/** The engine's ingest refusal when the sign-in home holds no credential (`seat_login.rs` `missing`). */
export function notSignedIn(stderr: string): boolean {
  return /signed out; missing/i.test(stderr);
}

/** A host sign-in closed before it finished: nothing was saved, and how to finish next time. */
export function closedBeforeSignIn(cli: string): string {
  const name = ({ codex: 'Codex', pi: 'Pi', opencode: 'OpenCode' } as Record<string, string>)[cli] ?? cli;
  const finish = cli === 'pi'
    ? 'after /login says you are signed in, quit pi (ctrl+d) or close the window'
    : `let ${cli} finish: the window closes by itself`;
  return `Nothing was saved: ${name} was closed before its sign-in finished. Sign in again; ${finish}.`;
}

/** (wicked-core#2202) How long a sign-in terminal may stay silent after it opens. Every login prints at once (a
 *  host login its banner, a login pod the engine's first line, then the CLI's own screen through `kubectl exec`),
 *  so a terminal with no output by then is closed and the sign-in fails with {@link silentSignIn} (its exec never
 *  connected, or its CLI printed nothing), never a blank terminal and a 404 poll forever. */
export const SIGNIN_SILENT_MS = 45_000;

/** The outcome of a sign-in whose terminal showed nothing within {@link SIGNIN_SILENT_MS}. */
export function silentSignIn(cli: string): string {
  if (isNativeAgyHostLogin(cli)) {
    return `Antigravity printed nothing within ${SIGNIN_SILENT_MS / 1000} s, so Studio closed the sign-in. Check that agy runs on the daemon host, then try again.`;
  }
  return `The ${cli} sign-in showed nothing within ${SIGNIN_SILENT_MS / 1000} s, so it was closed: ` +
    `${containerSignInOn(cli) === 'host' ? `the host's ${cli} never started or printed nothing` : `kubectl exec into the login pod never connected, or ${cli} printed nothing`}. ` +
    'Sign in again; if it repeats, run `wicked-core cluster status` on the daemon host.';
}

/** Fifteen minutes allows browser/device approval but bounds an abandoned dialog's reservation. */
export const SIGNIN_MAX_AGE_MS = 15 * 60_000;
/** (crew#1523, wicked-core#1673) End the sign-in the engine's last `argv` opened for `cli`: the engine stops its
 *  login pod (or host login) and removes its store, and leaves the broker's credential alone. Idempotent. Crew
 *  never removes an engine-owned pod or container itself. A failure is logged and the next sign-in or sign-out
 *  clears what is left. The caller holds the seat's serial queue, so this can never end a newer sign-in. */
export async function endSignIn(cli: string, deps: SeatLoginDeps, log: (line: string) => void): Promise<void> {
  const out = await runSeatLogin('abandon', cli, deps);
  // Credential-shaped text (a kubectl auth diagnostic) is redacted before the line is cut (codex r1).
  if (out.rc !== 0) log(`Sign-in cleanup for ${cli} did not finish: ${loginDetail(publicText(out.stderr)) || 'seat-login abandon failed'}`);
}

/** A daemon start owns no sign-in: one a previous process opened (its terminal died with it) is ended through the
 *  engine before the routes listen, so it cannot race a new sign-in. */
export function registerLoginCleanup(app: FastifyInstance, deps: SeatLoginDeps, clis: readonly string[] = CONTAINER_LOGIN_CLIS): void {
  app.addHook('onReady', async () => {
    if (!isContainerSeatFloor()) return;
    await Promise.all(clis.map((cli) => endSignIn(cli, deps, (line) => app.log.info(line))));
  });
}

export async function runSeatLogin(
  verb: SeatLoginVerb,
  cli: string,
  deps: SeatLoginDeps = {},
): Promise<{ rc: number; stdout: string; stderr: string }> {
  if (!isContainerLoginCli(cli)) return { rc: 2, stdout: '', stderr: `unknown seat: ${cli}` };
  const exe = process.env['WICKED_CORE_EXE'];
  if (!exe) return { rc: 1, stdout: '', stderr: 'WICKED_CORE_EXE is not set' };
  try {
    const out = await (deps.exec ?? execCapped)(exe, ['seat-login', verb, cli], {
      // `argv` builds the seat image on first use (minutes); the others are quick.
      timeout: verb === 'argv' ? ARGV_TIMEOUT_MS : verb === 'ingest' ? 30_000 : 20_000,
      env: { ...process.env, WICKED_SEAT_GATEWAY_DIR: gatewayDirOf(deps.gatewayDir ?? join(crewStateHome(), 'gateway')) },
    });
    return { rc: 0, ...out };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: string };
    return {
      rc: typeof e.code === 'number' && e.code !== 0 ? e.code : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' && e.stderr !== '' ? e.stderr : e.message ?? 'seat-login failed',
    };
  }
}

export interface BrokerStatus {
  signed_in: boolean | null;
  google_profile?: true;
  /** `refresh_failing`: still signed in, but the broker's last refresh failed (DES §6). */
  state: 'signed_in' | 'signed_out' | 'expired' | 'refresh_failing' | 'unknown';
  expires_at?: number;
  reason?: string;
}

export function parseBrokerStatus(stdout: string): BrokerStatus {
  try {
    const value = JSON.parse(stdout) as { status?: unknown; detail?: unknown } | null;
    if (value?.status === 'google_profile') {
      return { signed_in: true, state: 'signed_in', google_profile: true };
    }
    if (value?.status === 'signed_in') {
      const detail = value.detail as { expires_at?: unknown } | null;
      if (detail !== null && typeof detail === 'object' &&
          (detail.expires_at === null || (typeof detail.expires_at === 'number' && Number.isFinite(detail.expires_at)))) {
        return {
          signed_in: true,
          state: 'signed_in',
          ...(typeof detail.expires_at === 'number' ? { expires_at: detail.expires_at } : {}),
        };
      }
    }
    if (value?.status === 'refresh_failing') {
      const detail = value.detail as { expires_at?: unknown; reason?: unknown } | null;
      return {
        signed_in: true,
        state: 'refresh_failing',
        ...(typeof detail?.expires_at === 'number' && Number.isFinite(detail.expires_at) ? { expires_at: detail.expires_at } : {}),
        reason: typeof detail?.reason === 'string' ? loginDetail(detail.reason) : 'the last refresh failed',
      };
    }
    if (value?.status === 'signed_out' || value?.status === 'expired') return { signed_in: false, state: value.status };
    if (value?.status === 'unknown') {
      return { signed_in: null, state: 'unknown', ...(typeof value.detail === 'string' ? { reason: loginDetail(value.detail) } : {}) };
    }
  } catch {
    // Malformed output cannot establish whether a credential exists.
  }
  return { signed_in: null, state: 'unknown', reason: 'invalid broker status' };
}

export type BrokerReading = BrokerStatus & { probedAt: string };

/** Broker credentials belong to the gateway; roster reads must never inspect worker homes. */
export class SeatContainerStatus {
  private readonly cache = new Map<string, BrokerReading & { atMs: number }>();
  private readonly inflight = new Map<string, Promise<BrokerReading>>();
  private readonly generations = new Map<string, number>();

  constructor(private readonly deps: SeatLoginDeps = {}, private readonly now: () => number = Date.now) {}

  read(cli: string): BrokerReading | undefined {
    if (!isContainerLoginCli(cli)) return undefined;
    const hit = this.cache.get(cli);
    const ttl = hit?.signed_in === true ? 5 * 60_000 : 30_000;
    if (hit === undefined || this.now() - hit.atMs >= ttl) void this.refresh(cli);
    return hit;
  }

  invalidate(cli: string): void {
    this.cache.delete(cli);
    this.generations.set(cli, (this.generations.get(cli) ?? 0) + 1);
  }

  async refreshFresh(cli: string): Promise<BrokerReading> {
    const running = this.inflight.get(cli);
    if (running !== undefined) await running;
    return this.refresh(cli);
  }

  refresh(cli: string): Promise<BrokerReading> {
    const running = this.inflight.get(cli);
    if (running !== undefined) return running;
    const generation = this.generations.get(cli) ?? 0;
    // Defer the spawn until after the synchronous roster request path has returned.
    const job = Promise.resolve().then(async () => {
      const out = await runSeatLogin('status', cli, this.deps);
      const status = parseBrokerStatus(out.stdout);
      const reading = {
        ...(out.rc !== 0 && (status.state !== 'unknown' || status.reason === 'invalid broker status')
          ? { signed_in: null, state: 'unknown', reason: loginDetail(out.stderr) || 'status failed' } as BrokerStatus
          : status),
        probedAt: new Date(this.now()).toISOString(),
      };
      if ((this.generations.get(cli) ?? 0) === generation) this.cache.set(cli, { ...reading, atMs: this.now() });
      return reading;
    }).finally(() => {
      this.inflight.delete(cli);
      // A status started before ingest/sign-out cannot repopulate the invalidated cache.
      if ((this.generations.get(cli) ?? 0) !== generation) void this.refresh(cli);
    });
    this.inflight.set(cli, job);
    return job;
  }
}

export interface SeatContainerLoginRouteDeps {
  adapter: Pick<CoreAdapter, 'openTerminal' | 'closeTerminal' | 'onEvent'>;
  rosterWithStanding: RosterWithStanding;
  containerStatus: SeatContainerStatus;
  seatHealth: SeatHealthTracker;
  seatLoginDeps: SeatLoginDeps;
  /** Who may use a terminal: a sign-in's is its starter's. Absent = a human admin's. */
  terminals?: TerminalAccess;
  parseSession: (body: unknown) => { success: true; data: { cols?: number | undefined; rows?: number | undefined } } | { success: false };
}

/** Sign-in reservations belong to the daemon, not a browser socket: explicit close and expiry
 *  invalidate their generation before any terminal exit can ingest into a newer session. */
export function registerSeatContainerLoginRoutes(app: FastifyInstance, input: SeatContainerLoginRouteDeps): void {
  const { adapter, rosterWithStanding, containerStatus, seatHealth, seatLoginDeps, terminals = new TerminalAccess(), parseSession } = input;
  const V = '/api/v1';
  const message = (err: unknown): string => err instanceof Error ? err.message : String(err);
  const failureBody = (stderr: string, cli: string): SeatSignInFailure => {
    const engine = engineSpotOf(seatLoginDeps);
    // The sign-in proved this daemon's namespace is missing: the cluster row says so too, whatever the engine reports.
    if (isNamespaceMissing(stderr)) noteNamespaceMissing(engine.home);
    const failure = signInFailure(stderr, cli, engine);
    return { ...failure, ...(failure.code === 'cli_not_installed' ? { cli } : {}) };
  };
  const containerLoginOutcomes = new Map<string, SeatContainerLoginOutcome>();
  const containerSeat = (cli: string): boolean =>
    isContainerSeatFloor() && isContainerLoginCli(cli) && rosterWithStanding().some((seat) => seat.key === cli);
  const loginSeat = (cli: string): boolean =>
    containerSeat(cli) || (isNativeAgyHostLogin(cli) && rosterWithStanding().some((seat) => seat.key === cli));
  const agyCommand = () => probeCommand('agy', process.env['WICKED_WORKER_HOME'])!;
  const loginError = (stderr: string): string => loginDetail(stderr) || 'seat-login failed';
  // One sign-in/sign-out at a time per seat, and a generation every new sign-in and every sign-out
  // bumps (agy crew-r1): an abandoned login terminal that exits later never ingests over a newer
  // sign-in or a sign-out, and an ingest in flight finishes before a sign-out runs.
  const loginGeneration = new Map<string, number>();
  const seatOps = new Map<string, Promise<unknown>>();
  const serial = <T>(cli: string, op: () => Promise<T>): Promise<T> => {
    const next = (seatOps.get(cli) ?? Promise.resolve()).then(op, op);
    seatOps.set(cli, next.catch(() => undefined));
    return next;
  };
  const bump = (cli: string): number => {
    const g = (loginGeneration.get(cli) ?? 0) + 1;
    loginGeneration.set(cli, g);
    return g;
  };
  // The one sign-in per seat, reserved synchronously from the request's first await until its
  // ingest settles (codex crew-r1/r2: two sessions would share the engine's login session), and
  // released only by its owner (the generation that reserved it).
  const openLogins = new Map<string, {
    generation: number; openedAt: number; terminalId: string | null; exited: boolean;
    nativeAgy: boolean;
    stop?: () => void;
    /** (crew-0182) A HOST sign-in whose terminal is open: close it and ingest for this same generation. A host CLI
     *  such as pi keeps running after its sign-in finished, so closing the view is how the person ends it. */
    finish?: (() => Promise<void>) | undefined;
  }>();
  const release = (cli: string, generation: number): void => {
    if (openLogins.get(cli)?.generation === generation) openLogins.delete(cli);
  };

  const abandonLogin = (cli: string): Promise<boolean> => {
    const session = openLogins.get(cli);
    if (session === undefined) return Promise.resolve(false);
    // Invalidate before closing: closeTerminal itself emits terminalExited.
    bump(cli);
    openLogins.delete(cli);
    session.stop?.();
    containerLoginOutcomes.delete(cli);
    return serial(cli, async () => {
      if (session.terminalId !== null) {
        try { await adapter.closeTerminal(session.terminalId); } catch { /* already exited */ }
      }
      // The engine ends the remote half (login pod or host login, and its store) (crew#1523).
      if (!session.nativeAgy) await endSignIn(cli, seatLoginDeps, (line) => app.log.info(line));
      return true;
    });
  };
  app.addHook('onClose', async () => {
    rosterWithStanding.close?.();
    await Promise.all([...openLogins.keys()].map(abandonLogin));
  });

  /** Closing the view: an open host sign-in is finished (what it saved is kept), anything else is cancelled. */
  const closeLogin = async (cli: string): Promise<{ closed: boolean; saved?: boolean }> => {
    const session = openLogins.get(cli);
    if (session?.finish === undefined) return { closed: await abandonLogin(cli) };
    await session.finish();
    // The outcome this generation recorded (a newer sign-in or a sign-out may own the seat by now: then nothing).
    const outcome = containerLoginOutcomes.get(cli);
    return { closed: true, ...(outcome !== undefined && loginGeneration.get(cli) === session.generation ? { saved: outcome.ok } : {}) };
  };

  app.delete(
    `${V}/seats/:cli/container-login`,
    { config: { manifest: { responseType: '{ closed: boolean; saved?: boolean }', statusCodes: [200, 403, 404] } } },
    async (req, reply) => {
      const { cli } = req.params as { cli: string };
      if (!loginSeat(cli)) return reply.code(404).send(failureBody(`terminal login unavailable for seat: ${cli}`, cli));
      return reply.send(await closeLogin(cli));
    },
  );

  app.post(
    `${V}/seats/:cli/container-login`,
    {
      config: { manifest: { requestType: 'SeatSessionBody', responseType: 'SeatContainerLoginResponse', statusCodes: [201, 400, 403, 404, 409, 500, 502] } },
      errorHandler: (error, req, reply) => {
        const { cli } = req.params as { cli: string };
        const status = error.statusCode ?? 500;
        return reply.code(status >= 400 && status <= 599 ? status : 500).send(failureBody(error.message, cli));
      },
    },
    async (req, reply) => {
      const { cli } = req.params as { cli: string };
      if (!loginSeat(cli)) return reply.code(404).send(failureBody(`terminal login unavailable for seat: ${cli}`, cli));
      const actor = req.actor ?? LOCAL_ACTOR;
      if (signInIsShell(cli) && !terminals.mayOpen(actor)) {
        return reply.code(403).send({ code: TERMINAL_ADMIN_ONLY, cli, error: `Signing in ${cli} opens its own interactive program, which can run shell commands: ${terminals.reason(actor)}` } satisfies SeatSignInFailure);
      }
      const parsed = parseSession(req.body ?? {});
      if (!parsed.success) return reply.code(400).send(failureBody('Invalid request body', cli));
      for (let open = openLogins.get(cli); open !== undefined; open = openLogins.get(cli)) {
        if (!open.exited && Date.now() - open.openedAt < SIGNIN_MAX_AGE_MS) {
          return reply.code(409).send({ ...signInFailure('sign-in is already open', cli), ...(open.terminalId !== null ? { terminalId: open.terminalId } : {}) });
        }
        await abandonLogin(cli);
      }
      // Reserved BEFORE the first await: a sign-out that lands meanwhile wins.
      const generation = bump(cli);
      const nativeAgy = isNativeAgyHostLogin(cli);
      const session = { generation, openedAt: Date.now(), terminalId: null as string | null, exited: false, nativeAgy, stop: () => {}, finish: undefined as (() => Promise<void>) | undefined };
      openLogins.set(cli, session);
      containerLoginOutcomes.delete(cli);
      const nativeCommand = nativeAgy ? agyCommand() : null;
      let argv: string[];
      try {
        if (nativeCommand !== null) {
          const home = nativeCommand.env['HOME'] ?? homedir();
          await mkdir(home, { recursive: true, mode: 0o700 });
          argv = ['/usr/bin/env', `HOME=${home}`, nativeCommand.cmd, 'login', '--no-browser'];
        } else {
          const out = await serial(cli, () => runSeatLogin('argv', cli, seatLoginDeps));
          if (out.rc !== 0) {
            release(cli, generation);
            return reply.code(502).send(failureBody(out.stderr, cli));
          }
          clearNamespaceMissing(engineSpotOf(seatLoginDeps).home);
          const value: unknown = JSON.parse(out.stdout);
          if (!Array.isArray(value) || value.length === 0 || !value.every((arg: unknown) => typeof arg === 'string' && arg.length > 0)) {
            throw new Error('seat-login argv must be a non-empty array of non-empty strings');
          }
          argv = value as string[];
        }
      } catch (err) {
        release(cli, generation);
        return reply.code(502).send(failureBody(message(err), cli));
      }
      // Superseded: whatever bumped the generation (a cancel, a sign-out, a newer sign-in) queued the engine call
      // that ends this session after its argv, on the seat's serial queue.
      if (loginGeneration.get(cli) !== generation) {
        release(cli, generation);
        return reply.code(409).send(signInFailure('sign-in was superseded', cli));
      }
      let termId: string | null = null;
      let completed = false;
      const exitedEarly = new Set<string>();
      // The person closed an open host sign-in (its ingest reads what the CLI saved before it was closed).
      let closedEarly = false;
      let ingesting: Promise<void> | null = null;
      // (wicked-core#2202) Whether the terminal has shown any output, and whether the silence bound closed it.
      let shown = false;
      let silent = false;
      let silence: ReturnType<typeof setTimeout> | undefined;
      const shownEarly = new Set<string>();
      const ingest = (): Promise<void> => serial(cli, async () => {
        // A newer sign-in or a sign-out superseded this terminal: nothing to ingest or record.
        if (loginGeneration.get(cli) !== generation) return;
        if (nativeCommand !== null) {
          if (silent) return;
          let ok = false;
          try {
            const exec = seatLoginDeps.exec ?? execCapped;
            const check = await exec(nativeCommand.cmd, nativeCommand.args, { env: nativeCommand.env, timeout: 15_000 });
            ok = /^Signed in\b/im.test(check.stdout);
          } catch { /* A closed or failed native terminal may leave the CLI signed out. */ }
          if (loginGeneration.get(cli) !== generation) return;
          rosterWithStanding.reprobe?.(cli);
          if (ok) {
            seatHealth.clearAuthFailureBefore(cli, session.openedAt);
            seatHealth.clearRecentBench(cli);
          }
          containerLoginOutcomes.set(cli, {
            cli, ok, at: new Date().toISOString(),
            ...(!ok ? { error: 'Antigravity did not confirm a saved Google sign-in.' } : {}),
          });
          return;
        }
        if (silent) {
          // Nothing was ever shown, so nothing was typed: no ingest; the remote half ends (the outcome was recorded
          // at the bound, before this cleanup, so a slow cleanup never delays it).
          containerStatus.invalidate(cli);
          await endSignIn(cli, seatLoginDeps, (line) => app.log.info(line));
          return;
        }
        // Refusals the OLD credential earned up to now are superseded by this sign-in (codex
        // crew-r2: a 401 during the interactive login must not outlive it).
        const cutoff = Date.now();
        const result = await runSeatLogin('ingest', cli, seatLoginDeps);
        // The broker may have changed whatever happens next: the next reading is its own.
        containerStatus.invalidate(cli);
        rosterWithStanding.reprobe?.(cli);
        const outcome: SeatContainerLoginOutcome = { cli, ok: result.rc === 0, at: new Date().toISOString() };
        if (result.rc !== 0) outcome.error = closedEarly && notSignedIn(result.stderr) ? closedBeforeSignIn(cli) : loginError(result.stderr);
        else {
          try {
            const value = JSON.parse(result.stdout) as { files?: unknown; expires_at?: unknown } | null;
            if (value === null || !Array.isArray(value.files) || !value.files.every((file: unknown) => typeof file === 'string') ||
                !(value.expires_at === null || (typeof value.expires_at === 'number' && Number.isFinite(value.expires_at)))) {
              throw new Error('invalid seat-login ingest response');
            }
            // Only the public ingest fields cross the wire; raw stdout may contain credentials.
            outcome.files = value.files as string[];
            outcome.expires_at = value.expires_at;
          } catch {
            outcome.ok = false;
            outcome.error = 'invalid seat-login ingest response';
          }
        }
        if (outcome.ok) {
          seatHealth.clearAuthFailureBefore(cli, cutoff);
          seatHealth.clearRecentBench(cli);
        } else if (loginGeneration.get(cli) === generation) {
          // A failed ingest leaves its login store for a retry crew never makes: end it now, still on this
          // generation's serial operation, so it can never reach a newer sign-in (codex r1).
          await endSignIn(cli, seatLoginDeps, (line) => app.log.info(line));
        }
        // A sign-out (or a newer sign-in) while this ingest ran owns the outcome now.
        if (loginGeneration.get(cli) === generation) containerLoginOutcomes.set(cli, outcome);
      }).finally(() => {
        release(cli, generation);
      });
      const done = (): void => {
        if (completed) return;
        completed = true;
        session.exited = true;
        stop();
        ingesting = ingest();
      };
      // Subscribe before spawn: an immediate exit still needs exactly one ingest.
      const unsubscribe = adapter.onEvent((event) => {
        if (typeof event.id !== 'string') return;
        if (event.type === 'terminalOutput') {
          if (termId === null) shownEarly.add(event.id);
          else if (event.id === termId && !shown) {
            shown = true;
            clearTimeout(silence);
          }
          return;
        }
        if (event.type !== 'terminalExited') return;
        if (termId === null) exitedEarly.add(event.id);
        else if (event.id === termId) done();
      });
      const stop = (): void => {
        clearTimeout(silence);
        unsubscribe();
      };
      session.stop = stop;
      try {
        termId = await adapter.openTerminal(homedir(), argv, parsed.data.cols ?? 100, parsed.data.rows ?? 30, true);
      } catch (err) {
        stop();
        release(cli, generation);
        // No terminal opened, so nothing else will end the session this argv opened (queued before any newer argv).
        if (!nativeAgy && loginGeneration.get(cli) === generation) void serial(cli, () => endSignIn(cli, seatLoginDeps, (line) => app.log.info(line)));
        return reply.code(400).send(failureBody(message(err), cli));
      }
      session.terminalId = termId;
      terminals.started(termId, actor);
      if (nativeAgy || containerSignInOn(cli) === 'host') {
        const id = termId;
        session.finish = () => {
          // One close-and-ingest per sign-in, memoized before its first await: a second close waits for the same one.
          if (!completed) {
            completed = true;
            closedEarly = true;
            session.exited = true;
            stop();
            ingesting = (async () => {
              // Closing the terminal ends the CLI; whatever it already saved stays in its throwaway home for the ingest.
              try { await adapter.closeTerminal(id); } catch { /* already exited */ }
              await ingest();
            })();
          }
          return ingesting ?? Promise.resolve();
        };
      }
      if (loginGeneration.get(cli) !== generation) {
        stop();
        try { await adapter.closeTerminal(termId); } catch { /* already closed */ }
        release(cli, generation);
        return reply.code(409).send(signInFailure('sign-in was superseded', cli));
      }
      if (shownEarly.has(termId)) shown = true;
      if (exitedEarly.has(termId)) done();
      else if (!shown) {
        const id = termId;
        silence = setTimeout(() => {
          if (shown || completed || loginGeneration.get(cli) !== generation) return;
          silent = true;
          // The failure is visible at the bound (codex r1): recorded now, before the close and the engine cleanup.
          containerLoginOutcomes.set(cli, { cli, ok: false, at: new Date().toISOString(), error: silentSignIn(cli) });
          app.log.warn(`[seat-login] ${cli}: sign-in terminal showed nothing within ${SIGNIN_SILENT_MS / 1000} s; closing it`);
          // Closing ends the terminal; its exit runs the one `done` (an adapter that emits no exit still ends it).
          void adapter.closeTerminal(id).catch(() => undefined).finally(done);
        }, SIGNIN_SILENT_MS);
        silence.unref?.();
      }
      return reply.code(201).send({ terminalId: termId, cli, action: 'sign_in' });
    },
  );

  app.get(
    `${V}/seats/:cli/container-login`,
    { config: { manifest: { responseType: 'SeatContainerLoginOutcome', statusCodes: [200, 404] } } },
    async (req, reply) => {
      const { cli } = req.params as { cli: string };
      const outcome = loginSeat(cli) ? containerLoginOutcomes.get(cli) : undefined;
      if (outcome === undefined) return reply.code(404).send({ error: `no container login outcome for seat: ${cli}` });
      return reply.send(outcome);
    },
  );

  /** (core#2202 PR2) The address a host sign-in's browser page ended on, pasted back when that page could not load
   *  (studio on another machine than the daemon): replayed once to the CLI's own loopback listener on this host.
   *  Only while that seat's host sign-in terminal is open; the address is never logged or echoed. */
  app.post(
    `${V}/seats/:cli/login-callback`,
    {
      bodyLimit: 16 * 1024,
      config: { manifest: { requestType: 'SeatLoginCallbackBody', responseType: 'SeatLoginCallbackResponse', statusCodes: [200, 400, 404, 409, 502] } },
      // A body that does not parse is refused by a fixed text: a parser's message could quote what was pasted.
      errorHandler: (error, _req, reply) => {
        const status = error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
        return reply.code(status).send({ error: status === 500 ? 'The pasted address could not be sent' : 'Invalid request body' });
      },
    },
    async (req, reply) => {
      const { cli } = req.params as { cli: string };
      if (!containerSeat(cli) || containerSignInOn(cli) !== 'host') return reply.code(404).send({ error: `no host sign-in for seat: ${cli}` });
      const open = openLogins.get(cli);
      if (open === undefined || open.terminalId === null || open.exited || loginGeneration.get(cli) !== open.generation
        || Date.now() - open.openedAt >= SIGNIN_MAX_AGE_MS) {
        return reply.code(409).send({ error: `${cli}'s sign-in is not open. Start it again, then paste the address.` });
      }
      const parsed = parseLoginCallback(cli, (req.body as { url?: unknown } | null | undefined)?.url);
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      const result = await deliverLoginCallback(parsed.port, parsed.target, parsed.host, parsed.then !== undefined ? { then: parsed.then } : {});
      if (!result.delivered) {
        app.log.warn(`[seat-login] ${cli}: a pasted sign-in address did not reach port ${parsed.port} (${result.reason})`);
        return reply.code(502).send({ error: undeliveredReason(cli, parsed.port, result.reason) });
      }
      app.log.info(`[seat-login] ${cli}: a pasted sign-in address reached port ${parsed.port} (HTTP ${result.status})`);
      return reply.send({ delivered: true, status: result.status });
    },
  );

  app.post(
    `${V}/seats/:cli/container-logout`,
    { config: { manifest: { responseType: 'SeatContainerLogoutResponse', statusCodes: [200, 403, 404, 502] } } },
    async (req, reply) => {
      const { cli } = req.params as { cli: string };
      if (!loginSeat(cli)) return reply.code(404).send({ error: `terminal logout unavailable for seat: ${cli}` });
      const nativeAgy = isNativeAgyHostLogin(cli);
      bump(cli);
      // Both queued before yielding (codex r1): a sign-in opened while this runs queues its argv AFTER the sign-out,
      // so the sign-out can never end it.
      void abandonLogin(cli);
      const out = await serial(cli, async () => {
        containerLoginOutcomes.delete(cli);
        if (nativeAgy) {
          const command = agyCommand();
          try {
            await (seatLoginDeps.exec ?? execCapped)(command.cmd, ['logout'], { env: command.env, timeout: 15_000 });
            return { rc: 0, stderr: '' };
          } catch {
            return { rc: 1, stderr: 'Antigravity could not sign out of its Google profile.' };
          }
        }
        return runSeatLogin('sign-out', cli, seatLoginDeps);
      });
      // Whatever the engine managed before failing, the next reading is the broker's (codex crew-r1).
      containerStatus.invalidate(cli);
      rosterWithStanding.reprobe?.(cli);
      if (out.rc !== 0) return reply.code(502).send({ error: loginError(out.stderr) });
      return reply.send({ cli, action: 'sign_out' });
    },
  );

}
