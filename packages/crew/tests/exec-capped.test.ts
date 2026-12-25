// FINDING-016: six execFileAsync call sites, none setting `maxBuffer`.
//
// Node's default is 1 MiB. Exceed it and the child is KILLED and the promise rejects with
// ERR_CHILD_PROCESS_STDIO_MAXBUFFER. `wicked-estate blast-radius` on a large repo produces far
// more than that, so the endpoint answered HTTP 500 — and the 500 said nothing about output size,
// so it read as "the tool crashed".
//
// The size that breaks it is a property of the REPO, not of the request. That is the worst shape a
// bug can have: it passes every test and every small repo, and fails permanently on exactly the
// large ones the feature exists for.
//
// The audit test below is the one that matters long-term. Adding `maxBuffer:` at six call sites
// covers exactly the sites someone remembered; this fails the build when a SEVENTH appears. Same
// argument as wicked-core's spawn_audit, which is the precedent it is modelled on.

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXEC_MAX_BUFFER_BYTES,
  ExecOutputTooLarge,
  execCapped,
  execHeadBytes,
  isMaxBufferError,
  resolveMaxBuffer,
} from '../src/core/exec.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const CHOKEPOINT = join(SRC, 'core', 'exec.ts');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) return tsFiles(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

describe('every child process goes through the capped helper (FINDING-016)', () => {
  /// The audit. A new raw call site is a build failure, not a review note.
  it('no source file calls execFileAsync directly except the chokepoint', () => {
    const offenders = tsFiles(SRC)
      .filter((f) => f !== CHOKEPOINT)
      .filter((f) => /\bexecFileAsync\s*\(/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f));

    expect(
      offenders,
      'these bypass the output cap — route them through execCapped() in src/core/exec.ts, which ' +
        'is what keeps a large repo from turning into an opaque HTTP 500',
    ).toEqual([]);
  });

  it('caps output well above 1 MiB, the default that caused this', () => {
    expect(EXEC_MAX_BUFFER_BYTES).toBeGreaterThan(1024 * 1024);
  });

  /// A REAL overflow, not a mocked one: node prints more than the cap and the helper must convert
  /// the raw ERR_CHILD_PROCESS_STDIO_MAXBUFFER into something an operator can act on.
  it.each([false, true])('turns an overflow into a named, actionable error (process tree: %s)', async (killProcessTree) => {
    await expect(
      execCapped(process.execPath, ['-e', 'process.stdout.write("x".repeat(200000))'], {
        maxBuffer: 1024,
        killProcessTree,
      }),
    ).rejects.toBeInstanceOf(ExecOutputTooLarge);

    // It must say WHAT happened and that the limit is ours, or the operator debugs the wrong tool.
    let message = '';
    try {
      await execCapped(process.execPath, ['-e', 'process.stdout.write("x".repeat(200000))'], {
        maxBuffer: 1024,
        killProcessTree,
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/output/i);
    expect(message).toMatch(/limit of this daemon/i);
  });

  /// Output UNDER the cap must be untouched — a fix that broke the ordinary path would be worse
  /// than the defect.
  it.each([false, true])('passes ordinary output straight through (process tree: %s)', async (killProcessTree) => {
    const { stdout } = await execCapped(process.execPath, ['-e', 'process.stdout.write("ok")'], { killProcessTree });
    expect(stdout).toBe('ok');
  });

  /// The chokepoint must not be defeatable by ACCIDENT. `{ maxBuffer: cfg?.limit }` produces
  /// `maxBuffer: undefined` trivially, and under `{ maxBuffer: DEFAULT, ...opts }` the spread
  /// overwrote the default with undefined — node then falls back to its own 1 MiB and the exact
  /// defect this module exists to prevent returns, through the thing meant to stop it.
  it('an explicit maxBuffer: undefined does not remove the cap', () => {
    // Measured, not assumed — node's behaviour here is the opposite of the obvious guess:
    //   no maxBuffer key     -> ERR_CHILD_PROCESS_STDIO_MAXBUFFER at node's 1 MiB default
    //   maxBuffer: undefined -> OK, 3145728 bytes            <-- NO limit at all
    //   maxBuffer: 1 MiB     -> ERR_CHILD_PROCESS_STDIO_MAXBUFFER
    // So the accidental spread does not SHRINK the cap, it DELETES it — the unbounded allocation
    // the finite cap exists to prevent. `{ maxBuffer: cfg?.limit }` produces that shape trivially.
    expect(resolveMaxBuffer({ maxBuffer: undefined })).toBe(EXEC_MAX_BUFFER_BYTES);
    expect(resolveMaxBuffer({})).toBe(EXEC_MAX_BUFFER_BYTES);
    // ...but a deliberate cap is still honoured.
    expect(resolveMaxBuffer({ maxBuffer: 4096 })).toBe(4096);
  });

  /// The overflow message must state a limit a human can read. Math.round(1024 / MiB) is 0, and
  /// "more than 0 MiB" reads as a bug in the message rather than a real limit.
  it('states small caps in units that are not zero', async () => {
    let message = '';
    try {
      await execCapped(process.execPath, ['-e', 'process.stdout.write("x".repeat(50000))'], {
        maxBuffer: 1024,
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('1 KiB');
    expect(message).not.toMatch(/\b0 MiB\b/);
  });

  /// A non-overflow failure must NOT be relabelled as an overflow.
  it.each([false, true])('keeps a completed error record only by request and out of serialized errors (%s)', async (captureFailureStdout) => {
    const child = execCapped(process.execPath, ['-e', 'console.log("record");console.error("hidden");process.exitCode=3'], {
      killProcessTree: true, captureFailureStdout,
    });
    const error = await child.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: 3 });
    if (captureFailureStdout) expect(error).toHaveProperty('stdout', 'record\n');
    else expect(error).not.toHaveProperty('stdout');
    expect(error).not.toHaveProperty('stderr');
    expect(JSON.stringify(error)).not.toMatch(/record|hidden/);
  });

  it('drops even requested stdout when the child exceeded a cap', async () => {
    const child = execCapped(process.execPath, ['-e', 'console.log("record");console.error("x".repeat(2048));process.exitCode=1'], {
      killProcessTree: true, captureFailureStdout: true, maxBuffer: 64,
    });
    await expect(child).rejects.toBeInstanceOf(ExecOutputTooLarge);
    await expect(child).rejects.not.toHaveProperty('stdout');
  });

  it.each([false, true])('does not mistake an ordinary failure for an overflow (process tree: %s)', async (killProcessTree) => {
    let caught: unknown;
    try {
      await execCapped(process.execPath, ['-e', 'process.exit(3)'], { killProcessTree });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    expect(caught).not.toBeInstanceOf(ExecOutputTooLarge);
    expect(isMaxBufferError(caught)).toBe(false);
  });
});

// crew#2006 (codex r1): a capped FILE read holds only what it serves, whatever the child would write.
describe('execHeadBytes: the first bytes of a child, then the child is stopped', () => {
  it('returns exactly the limit from a child that writes far more (past the exec buffer), and the whole of a short one', async () => {
    const big = await execHeadBytes(process.execPath, ['-e', 'const b = Buffer.alloc(1 << 20, 120); for (let i = 0; i < 80; i++) process.stdout.write(b)'], 4096, { timeout: 30_000 });
    expect(big.length).toBe(4096);
    expect(big.every((x) => x === 120)).toBe(true);
    const short = await execHeadBytes(process.execPath, ['-e', 'process.stdout.write(Buffer.from([1, 0, 2]))'], 4096);
    expect([...short]).toEqual([1, 0, 2]);
  });

  it('a failing child rejects with its exit code; a child past its timeout rejects as killed', async () => {
    await expect(execHeadBytes(process.execPath, ['-e', 'process.stderr.write("nope"); process.exit(3)'], 10)).rejects.toMatchObject({ code: 3 });
    await expect(execHeadBytes(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], 10, { timeout: 200 })).rejects.toMatchObject({ killed: true });
  });
});
