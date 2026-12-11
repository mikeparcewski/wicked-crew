import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { probeVault, type ExecLike } from '../src/api/system-snapshot.js';
import { execCapped } from '../src/core/exec.js';
import { resolveShippedVaultBin } from '../src/core/vault-bin.js';
import { removeScratch } from './setup/scratch.js';

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'vault-probe-test-'));
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, scratch);
  vi.stubEnv('WICKED_RUNTIME', 'local');
});
afterEach(() => { vi.unstubAllEnvs(); removeScratch(scratch); });

it('shares an active probe and reclaims a retained slot when its late executor settles', async () => {
  let release: () => void = () => {};
  const pending = new Promise<{ stdout: string; stderr: string }>((resolve) => {
    release = () => resolve({ stdout: '', stderr: '' });
  });
  const vault = { bin: 'probe-vault', source: 'operator', finding: null };
  let calls = 0;
  const exec: ExecLike = async () => { calls += 1; return pending; };
  try {
    const rows = await Promise.all([probeVault({ vault, exec, timeoutMs: 30 }), probeVault({ vault, exec, timeoutMs: 30 })]);
    expect(rows[0]).toBe(rows[1]);
    expect(rows[0]!.state).toBe('down');
    expect(calls).toBe(1);
    expect((await probeVault({ vault, exec, timeoutMs: 30 })).reason).toBe('previous probe did not shut down');
    expect(calls).toBe(1);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    const retry: ExecLike = async (_file, _args, opts) => {
      calls += 1;
      expect(existsSync(opts.cwd!)).toBe(true);
      throw new Error('EACCES');
    };
    expect((await probeVault({ vault, exec: retry })).reason).toContain('initialization probe failed');
    expect(calls).toBe(2);
    expect(readdirSync(scratch)).toEqual([]);
  } finally { release(); }
});

it('does not allocate, spawn or remove a fixed slot whose previous owner is unknown', async () => {
  const slot = join(scratch, 'wicked-vault-probe', 'vault');
  mkdirSync(slot, { recursive: true });
  writeFileSync(join(slot, 'retained.txt'), 'keep until the previous processes are confirmed stopped');
  const exec = vi.fn<ExecLike>();
  for (let i = 0; i < 3; i += 1) {
    const row = await probeVault({ vault: { bin: 'probe-vault', source: 'operator', finding: null }, exec });
    expect(row.state).toBe('down');
    expect(row.reason).toBe('previous probe did not shut down');
  }
  expect(exec).not.toHaveBeenCalled();
  expect(readdirSync(join(scratch, 'wicked-vault-probe'))).toEqual(['vault']);
  expect(readFileSync(join(slot, 'retained.txt'), 'utf8')).toContain('keep until');
});

it.each(['unsettled executor', 'unconfirmed process tree'])('retains the temporary vault for an %s', async (failure) => {
  let cwd: string | undefined;
  let release: () => void = () => {};
  const pending = new Promise<{ stdout: string; stderr: string }>((resolve) => {
    release = () => resolve({ stdout: '', stderr: '' });
  });
  const exec: ExecLike = async (_file, _args, opts) => {
    cwd = opts.cwd;
    if (failure === 'unconfirmed process tree') {
      throw Object.assign(new Error('process tree did not stop'), { code: 'EXEC_PROCESS_TREE_UNSETTLED' });
    }
    return pending;
  };
  try {
    const row = await probeVault({ vault: { bin: 'probe-vault', source: 'operator', finding: null }, exec, timeoutMs: 30 });
    expect({ state: row.state, kept: cwd !== undefined && existsSync(cwd) })
      .toEqual({ state: 'down', kept: true });
    expect(row.reason).toMatch(/processes did not stop.*retained/);
    expect(JSON.stringify(row)).not.toContain(cwd);
  } finally { release(); }
});

describe.skipIf(process.platform === 'win32')('Vault evidence health proof', () => {
  it('refuses initialization that would let record fall back to an ancestor vault', async () => {
    const vault = { bin: resolveShippedVaultBin(), source: 'shipped', finding: null };
    const initialized = await execCapped(vault.bin, ['init', '--cwd', scratch], {
      cwd: scratch, env: { ...process.env, WICKED_VAULT_NO_BUS: '1' }, timeout: 4000,
    });
    const exec: ExecLike = (file, args, opts) => args[0] === 'init'
      ? Promise.resolve(initialized) // A broken init claims success without creating this probe's vault.
      : execCapped(file, args, opts);
    const row = await probeVault({ vault, exec });
    expect({ state: row.state, ancestorEntries: readdirSync(join(scratch, '.wicked-vault', 'entries')).length })
      .toEqual({ state: 'down', ancestorEntries: 0 });
    expect(readdirSync(scratch)).toEqual(['.wicked-vault']);
  });

  it.each(['hash_ok', 'status', 'id', 'rederived'] as const)('refuses a successful CLI exit with invalid %s', async (field) => {
    const vault = { bin: resolveShippedVaultBin(), source: 'shipped', finding: null };
    const exec: ExecLike = async (file, args, opts) => {
      expect(opts.env?.['WICKED_VAULT_NO_BUS']).toBe('1');
      const result = await execCapped(file, args, opts);
      if (args[0] !== 'verify') return result;
      // Start with output from the installed CLI's actual verify writer, then corrupt one field.
      const body = JSON.parse(result.stdout);
      body[field] = field === 'id' ? 'different-artifact' : field === 'status' ? 'fail' : false;
      return { ...result, stdout: JSON.stringify(body) };
    };
    expect((await probeVault({ vault, exec })).state).toBe('down');
    expect(readdirSync(scratch)).toEqual([]);
  });

  it.each(['stderr', 'stdout'])('does not expose a failing executable %s response', async (channel) => {
    const vault = { bin: resolveShippedVaultBin(), source: 'shipped', finding: null };
    const row = await probeVault({ vault, exec: async (file, args, opts) => {
      if (args[0] === 'init') return execCapped(file, args, opts);
      if (channel === 'stdout') return { stdout: 'postgres://probe.invalid/hidden', stderr: '' };
      throw Object.assign(new Error('postgres://probe.invalid/hidden'), { stderr: 'postgres://probe.invalid/hidden' });
    } });
    expect(row.state).toBe('down');
    expect(JSON.stringify(row)).not.toContain('probe.invalid');
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('stops a hung real child and removes its temporary vault after the deadline', async () => {
    const pidFile = join(scratch, 'child.pid');
    const vault = { bin: resolveShippedVaultBin(), source: 'shipped', finding: null };
    const exec: ExecLike = (_file, _args, opts) => execCapped(process.execPath, ['-e',
      'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)', pidFile], opts);
    const row = await probeVault({ vault, exec, timeoutMs: 1500 });
    expect(row.state).toBe('unknown');
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => {
      expect(() => process.kill(pid, 0)).toThrow();
      expect(readdirSync(scratch)).toEqual(['child.pid']);
    });
  });

  it('keeps a command deadline unknown even when it expires before the outer wait', async () => {
    const now = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementationOnce(() => now() - 200);
    try {
      const vault = { bin: resolveShippedVaultBin(), source: 'shipped', finding: null };
      const exec: ExecLike = (_file, _args, opts) => execCapped(process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'], opts);
      expect((await probeVault({ vault, exec, timeoutMs: 700 })).state).toBe('unknown');
    } finally { clock.mockRestore(); }
  });

  it('waits for command termination before removing its working directory and returning', async () => {
    let completed = false;
    let directoryPresentAtCompletion = false;
    const vault = { bin: resolveShippedVaultBin(), source: 'shipped', finding: null };
    const exec: ExecLike = async (_file, _args, opts) => {
      try {
        return await execCapped(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], opts);
      } finally {
        // Model a short drain after abort; the probe must keep the directory until it completes.
        await new Promise((resolve) => setTimeout(resolve, 80));
        directoryPresentAtCompletion = existsSync(opts.cwd!);
        completed = true;
      }
    };
    const row = await probeVault({ vault, exec, timeoutMs: 700 });
    const completedAtReturn = completed;
    await vi.waitFor(() => expect(completed).toBe(true)); // Test teardown also on the red implementation.
    expect({ state: row.state, completedAtReturn, directoryPresentAtCompletion })
      .toEqual({ state: 'unknown', completedAtReturn: true, directoryPresentAtCompletion: true });
    expect(readdirSync(scratch)).toEqual([]);
  });
});
