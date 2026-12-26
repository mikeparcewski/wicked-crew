// Every child process this daemon shells out to runs through here (FINDING-016).
//
// # The defect
//
// Six `execFileAsync` call sites, none of which set `maxBuffer`. Node's default is 1 MiB: exceed it
// and the child is KILLED and the promise rejects with `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`. On a
// large repo `wicked-estate blast-radius` produces far more than that, so the endpoint answered
// HTTP 500 — and the 500 said nothing about output size, so it read as "the tool crashed".
//
// The size that breaks it is a property of the REPO, not of the request, which is the worst shape
// for a bug: it works in every test and on every small repo, and fails permanently on exactly the
// large ones the feature exists for.
//
// # Why a helper rather than six `maxBuffer:` arguments
//
// Adding the option at each call site covers exactly the sites someone remembered — the pattern
// this codebase keeps paying for, and the reason `wicked-core`'s spawn seam is a `hardened()`
// method with a workspace-scanning audit test rather than a convention. Same argument, same shape:
// one chokepoint, and a test that fails when a new raw call site appears.
//
// # Why the cap is finite
//
// `Infinity` is a real option and the wrong one: it turns a large repo into an unbounded heap
// allocation in the daemon process. A finite cap with an ACTIONABLE error beats both a 1 MiB
// silent kill and an OOM.

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { withoutAdoCredential } from './ado-env.js';
import { childEnvWithBootEstateDb, classifyEstateStore, estateChildEnv } from './governance-store.js';
import { isDirectoryPresent } from './repoPaths.js';

const execFileAsync = promisify(execFile);

// (crew#1843) The raw Azure DevOps credential's names and the two env helpers live in a leaf module (governance-store.ts
// drops the credential from every crew child, and this module imports governance-store.ts).
export { ADO_RAW_ENV, withAdoCredential, withoutAdoCredential } from './ado-env.js';

/** Whether `file` runs git itself (`git`, `/usr/bin/git`, `git.exe`). */
export function isGitProgram(file: string): boolean {
  return /^git(?:\.exe)?$/i.test(file.split(/[\\/]/).pop() ?? '');
}

/** The `-c` entry every crew git carries (crew#1843), in `GIT_CONFIG_PARAMETERS`' quoting. */
export const FSMONITOR_OFF_PARAMETER = "'core.fsmonitor=false'";

/**
 * (crew#1843) The environment of every git crew starts: a crew child's ({@link childEnvWithBootEstateDb}), without the
 * raw Azure DevOps credential, and with `core.fsmonitor=false`. A host whose global config turns fsmonitor on would
 * otherwise start a `git fsmonitor--daemon` per checkout crew reads, carrying this environment and outliving the
 * daemon. The setting rides `GIT_CONFIG_PARAMETERS`, the channel `git -c` uses (the engine's `hardened()` does the
 * same): git reads it after every config file and after the `GIT_CONFIG_COUNT` entries, and the last entry wins, so it
 * is appended to what `env` carries and a caller's own entries (a scoped header, a redirect refusal) keep theirs.
 */
export function gitChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = withoutAdoCredential(childEnvWithBootEstateDb(env));
  // Always appended (applied twice, it is there twice): a check for "already last" could be fooled by a quoted value.
  const current = (out['GIT_CONFIG_PARAMETERS'] ?? '').trim();
  out['GIT_CONFIG_PARAMETERS'] = current === '' ? FSMONITOR_OFF_PARAMETER : `${current} ${FSMONITOR_OFF_PARAMETER}`;
  return out;
}

/** Compare configured executable paths even when a caller supplies a trimmed environment. */
function isEstateProgram(file: string, env: NodeJS.ProcessEnv): boolean {
  if (/^wicked-estate(?:-mcp)?(?:\.exe)?$/i.test(file.split(/[\\/]/).pop() ?? '')) return true;
  const normalized = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  return ['WICKED_ESTATE_BIN', 'WICKED_ESTATE_MCP_EXE'].some((key) => {
    const read = (values: NodeJS.ProcessEnv): string | undefined => values[key] ?? values[Object.keys(values).find((k) => k.toUpperCase() === key) ?? key];
    const configured = read(env) ?? read(process.env);
    return configured !== undefined && configured.trim() !== '' && normalized(file) === normalized(configured.trim());
  });
}

/** One argv/env decision shared by buffered and streaming Estate launches. Metadata commands
 * keep their arguments; positional data after -- never selects a store. Repeated --db pairs
 * use the last value, as current Estate MCP does (the CLI may instead reject duplicates). */
export function childLaunchFor(file: string, env: NodeJS.ProcessEnv = process.env, args: readonly string[] = []): { args: string[]; env: NodeJS.ProcessEnv } {
  if (!isEstateProgram(file, env)) return { args: [...args], env: isGitProgram(file) ? gitChildEnv(env) : childEnvWithBootEstateDb(env) };
  const separator = args.indexOf('--');
  const end = separator < 0 ? args.length : separator;
  const flags = args.slice(0, end);
  const metadata = flags.some((a) => ['--help', '-h', '--version', '-V'].includes(a));
  let graph: ReturnType<typeof classifyEstateStore> | undefined;
  const dbTokens = new Set<number>();
  const pgTokens = new Set<number>();
  for (let i = 0; i < end; i += 1) {
    const arg = args[i]!;
    if (arg === '--db' || arg.startsWith('--db=')) {
      const at = i;
      const value = arg === '--db' ? (++i < end ? args[i] : undefined) : arg.slice(5);
      if (value === undefined || value === '' || value.startsWith('--')) throw new Error('Estate --db needs a nonempty value');
      graph = classifyEstateStore(value);
      dbTokens.add(at);
      dbTokens.add(i);
      if (graph.postgres) { pgTokens.add(at); pgTokens.add(i); }
    }
  }
  const out = estateChildEnv(env, graph?.spec ?? ':memory:');
  // A PG connection string may contain a password: never place it in process arguments.
  // With a PG selection remove every --db override; both env pins select that same graph.
  const omit = graph?.postgres ? dbTokens : pgTokens;
  const argv = graph === undefined && !metadata ? [...args.slice(0, end), '--db', out['WICKED_ESTATE_DB']!, ...args.slice(end)] : args.filter((_arg, i) => !omit.has(i));
  return { args: argv, env: out };
}

/** Environment-only callers still share the explicit argument interpretation. */
export function childEnvFor(file: string, env: NodeJS.ProcessEnv = process.env, args: readonly string[] = []): NodeJS.ProcessEnv {
  return childLaunchFor(file, env, args).env;
}

/** 64 MiB. Chosen to clear the largest `blast-radius` output observed in the corpus by a wide
 *  margin while still bounding the daemon's heap. Raise it deliberately, not reflexively — if a
 *  tool needs more than this, streaming is the answer rather than a bigger buffer. */
export const EXEC_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** Bytes at a scale a human reads. `Math.round(n / MiB)` renders a 1 KiB cap as "0 MiB", which
 *  reads as a bug in the message rather than a real limit — flagged in review. */
function humanBytes(n: number): string {
  if (n >= 1024 * 1024) return `${Math.round(n / (1024 * 1024))} MiB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KiB`;
  return `${n} bytes`;
}

/** A child produced more output than the cap allows.
 *
 *  Distinct from a generic failure ON PURPOSE: "this repo is too big for the current cap" and "the
 *  tool crashed" need different responses from an operator, and collapsing them into one 500 is
 *  the defect FINDING-050 describes in the gate. */
export class ExecOutputTooLarge extends Error {
  constructor(
    readonly file: string,
    readonly limitBytes: number,
  ) {
    super(
      `${file} produced more than ${humanBytes(limitBytes)} of output and was stopped. This is a ` +
        `limit of this daemon, not a failure of ${file}; the output size scales with repo size, so ` +
        `a larger repo can hit it where a smaller one does not.`,
    );
    this.name = 'ExecOutputTooLarge';
  }
}

/** The folder a child was to run in is gone, so it never started.
 *
 *  Node reports a missing spawn `cwd` exactly like a missing binary (`spawn <file> ENOENT`, code
 *  `ENOENT`), so a moved or deleted repo folder read as "wicked-estate is not installed" or "git
 *  executable not found" (rig, tiny-math). This names the folder; its `code` is NOT `ENOENT`, so no
 *  caller's missing-binary branch claims it. */
export class ExecCwdMissing extends Error {
  readonly code = 'ERR_CWD_MISSING';
  constructor(
    readonly file: string,
    readonly cwd: string,
  ) {
    super(`the folder ${file} was to run in is missing: ${cwd} (nothing was started)`);
    this.name = 'ExecCwdMissing';
  }
}

/** Node reports the overflow through `code`, not the message. */
export function isMaxBufferError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
  );
}

type ExecOpts = {
  timeout?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Suppress the console window a child would open on Windows (git, etc.). */
  windowsHide?: boolean;
  /** `number | undefined` on purpose: `exactOptionalPropertyTypes` would otherwise reject the very
   *  shape this module defends against, making the guard below untypeable and untestable. */
  maxBuffer?: number | undefined;
  /** Abort kills the child with `killSignal` and rejects, whatever it exits with (a deadline longer than a Node timer). */
  signal?: AbortSignal;
  killSignal?: NodeJS.Signals;
  /** Own the probe's process tree and confirm its exit before releasing its working directory. */
  killProcessTree?: boolean;
  /** Keep bounded stdout from a normal nonzero process exit for a typed result reader. */
  captureFailureStdout?: boolean;
};

export const EXEC_PROCESS_TREE_DRAIN_MS = 1000;

async function waitUntil(check: () => boolean, deadline: number): Promise<boolean> {
  while (!check()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

/** Probe-only execution: execFile's abort kills just the wrapper, not its descendants. */
async function execProcessTree(file: string, args: string[], opts: ExecOpts, env: NodeJS.ProcessEnv, maxBuffer: number, captureFailureStdout = false): Promise<{ stdout: string; stderr: string }> {
  opts.signal?.throwIfAborted();
  const windows = process.platform === 'win32';
  const child = spawn(file, args, {
    cwd: opts.cwd, env, detached: !windows, windowsHide: opts.windowsHide ?? true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const bytes = { stdout: 0, stderr: 0 };
  let failure: unknown;
  let closed = false;
  let requestStop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => { requestStop = resolve; });
  const fail = (error: unknown) => { failure ??= error; requestStop(); };
  const completed = new Promise<void>((resolve) => {
    child.once('error', fail);
    child.once('close', (code, signal) => {
      closed = true;
      if (code !== 0 && failure === undefined) {
        const error = Object.assign(new Error('Probe command failed'), { code, signal });
        // Only a normal exit can complete a protocol record. Never parse partial
        // data after overflow, cancellation or a signal, or log the raw output.
        if (captureFailureStdout && code !== null && !signal) {
          Object.defineProperty(error, 'stdout', { value: Buffer.concat(output.stdout).toString('utf8') });
        }
        failure = error;
      }
      resolve();
    });
  });
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].on('data', (chunk: Buffer) => {
      if (failure !== undefined) return;
      bytes[stream] += chunk.length;
      if (bytes[stream] > maxBuffer) fail(new ExecOutputTooLarge(file, maxBuffer));
      else output[stream].push(chunk);
    });
  }
  const abort = () => fail(Object.assign(new Error('Probe command aborted'), { code: 'ABORT_ERR', killed: true }));
  opts.signal?.addEventListener('abort', abort, { once: true });
  if (opts.signal?.aborted) abort();
  const timer = opts.timeout !== undefined && opts.timeout > 0 ? setTimeout(abort, opts.timeout) : undefined;
  try {
    await Promise.race([completed, stopped]);
    const deadline = Date.now() + EXEC_PROCESS_TREE_DRAIN_MS;
    const pid = child.pid;
    let treeStopped = true;
    let isProcessTreeStopped = () => treeStopped && closed;
    if (pid !== undefined) {
      if (windows) {
        if (!closed) {
          try {
            await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
              env, windowsHide: true, timeout: EXEC_PROCESS_TREE_DRAIN_MS, killSignal: 'SIGKILL', maxBuffer: 4096,
            });
          } catch { treeStopped = false; }
        }
      } else {
        const groupGone = () => {
          try { process.kill(-pid, 0); return false; }
          catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
        };
        isProcessTreeStopped = () => groupGone() && closed;
        const signalGroup = (signal: NodeJS.Signals) => {
          try { process.kill(-pid, signal); } catch { /* absence or failure is checked below */ }
        };
        if (!groupGone()) {
          signalGroup('SIGTERM');
          if (!(await waitUntil(groupGone, Math.min(deadline, Date.now() + 150)))) signalGroup('SIGKILL');
        }
        treeStopped = await waitUntil(groupGone, deadline);
      }
    }
    const pipesClosed = await waitUntil(() => closed, deadline);
    if (!treeStopped || !pipesClosed) {
      // Preserve the caller's directory. A process we could not stop may still be using it.
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      throw Object.assign(new Error('Probe process tree did not stop'), {
        code: 'EXEC_PROCESS_TREE_UNSETTLED', isProcessTreeStopped,
      });
    }
    if (failure !== undefined) throw failure;
    return { stdout: Buffer.concat(output.stdout).toString('utf8'), stderr: Buffer.concat(output.stderr).toString('utf8') };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', abort);
  }
}

/** The cap that will actually apply. Exported so the rule can be tested directly: proving it
 *  end-to-end means making the process buffer 64 MiB, which is a disproportionate cost in CI for a
 *  one-line ordering rule. The end-to-end overflow path is covered separately. */
export function resolveMaxBuffer(opts: ExecOpts): number {
  return opts.maxBuffer ?? EXEC_MAX_BUFFER_BYTES;
}

/** `execFile`, with a bounded output buffer and an overflow that says what it was.
 *
 *  Callers may override `maxBuffer`, but not by forgetting it. */
export async function execCapped(
  file: string,
  args: string[],
  opts: ExecOpts = {},
): Promise<{ stdout: string; stderr: string }> {
  // Resolve the cap BEFORE spreading. `{ maxBuffer: DEFAULT, ...opts }` lets a caller that passes
  // `maxBuffer: undefined` — trivially produced by `{ maxBuffer: cfg?.limit }` — overwrite the
  // default. Flagged in review; measured rather than assumed, because the consequence is the
  // opposite of the obvious guess:
  //
  //   no maxBuffer key     -> ERR_CHILD_PROCESS_STDIO_MAXBUFFER at node's 1 MiB default
  //   maxBuffer: undefined -> OK, 3145728 bytes            <-- NO limit at all
  //   maxBuffer: 1 MiB     -> ERR_CHILD_PROCESS_STDIO_MAXBUFFER
  //
  // So an accidental `undefined` does not fall back to 1 MiB, it removes the cap entirely — the
  // unbounded heap allocation this module's finite cap exists to prevent. The cap is not
  // overridable by ACCIDENT, only on purpose.
  const maxBuffer = resolveMaxBuffer(opts);
  const launch = childLaunchFor(file, opts.env ?? process.env, args);
  try {
    // Every crew child gets the process env with the engine-only store variables restored to their
    // BOOT values (`childEnvWithBootEstateDb`): the daemon exports its governance store as
    // WICKED_ESTATE_DB for the in-process engine, and that is nobody else's business — not git's,
    // uv's, the estate CLI's or a version probe's. An explicit `opts.env` is scrubbed the same way,
    // so a caller that spreads `process.env` is covered too. A git also loses the raw Azure DevOps credential and runs
    // with fsmonitor off (`gitChildEnv`, crew#1843).
    const { killProcessTree, captureFailureStdout, ...execOpts } = opts;
    if (killProcessTree) return await execProcessTree(file, launch.args, opts, launch.env, maxBuffer, captureFailureStdout);
    return await execFileAsync(file, launch.args, {
      ...execOpts,
      maxBuffer,
      env: launch.env,
    });
  } catch (err) {
    if (isMaxBufferError(err)) throw new ExecOutputTooLarge(file, maxBuffer);
    // Only on a failed spawn, so a healthy call pays nothing: ENOENT with a cwd that is not there
    // is the folder, not the binary.
    if ((err as { code?: unknown }).code === 'ENOENT' && typeof opts.cwd === 'string' && !(await isDirectoryPresent(opts.cwd))) {
      throw new ExecCwdMissing(file, opts.cwd);
    }
    throw err;
  }
}

/**
 * (crew#2006) The first `limit` bytes a child writes to stdout, then the child is stopped: a capped file read that
 * holds no more than it serves (a 1 GB blob costs `limit` bytes). Same env as {@link execCapped}. A child that ran
 * past `opts.timeout` is killed and rejects with `killed: true` (the route's "busy" answer); a non-zero exit of its
 * own rejects with its `code` and stderr; a missing program rejects with ENOENT.
 */
export function execHeadBytes(file: string, args: string[], limit: number, opts: Pick<ExecOpts, 'timeout' | 'cwd' | 'env' | 'windowsHide'> = {}): Promise<Buffer> {
  return new Promise((resolveOut, rejectOut) => {
    const launch = childLaunchFor(file, opts.env ?? process.env, args);
    const child = spawn(file, launch.args, { cwd: opts.cwd, env: launch.env, windowsHide: opts.windowsHide ?? true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let got = 0;
    let full = false;
    let timedOut = false;
    let stderr = '';
    const timer = opts.timeout !== undefined ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, opts.timeout) : undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      if (full) return;
      const take = chunk.subarray(0, limit - got);
      chunks.push(take);
      got += take.length;
      if (got >= limit) {
        full = true;
        child.stdout.destroy();
        child.kill('SIGTERM');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (timer !== undefined) clearTimeout(timer);
      rejectOut(err);
    });
    child.on('close', (code, signal) => {
      if (timer !== undefined) clearTimeout(timer);
      if (timedOut) {
        rejectOut(Object.assign(new Error(`${file} did not answer in time`), { killed: true, signal }));
        return;
      }
      // Stopped by us once the prefix was read: the bytes are the answer, whatever it exited with.
      if (full || code === 0) {
        resolveOut(Buffer.concat(chunks, got));
        return;
      }
      rejectOut(Object.assign(new Error(`${file} ${args[0] ?? ''} failed: ${stderr.trim().slice(0, 500)}`), { code, signal }));
    });
  });
}
