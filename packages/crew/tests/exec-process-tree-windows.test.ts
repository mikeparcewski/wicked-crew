// Exercise the Windows cancellation contract without claiming a native Windows run.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(), ...mocks,
}));
import { execCapped } from '../src/core/exec.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => { Object.defineProperty(process, 'platform', platform); vi.clearAllMocks(); });

describe('Windows probe process-tree termination', () => {
  it.each([false, true])('uses taskkill on the owned PID and preserves an unconfirmed tree (taskkill fails: %s)', async (fails) => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const child = Object.assign(new EventEmitter(), {
      pid: 424242, stdout: new PassThrough(), stderr: new PassThrough(), unref: vi.fn(),
    });
    mocks.spawn.mockReturnValue(child);
    mocks.execFile.mockImplementation((_file, _args, _opts, callback) => {
      if (fails) callback(new Error('taskkill failed'));
      else { child.emit('close', null, 'SIGKILL'); callback(null, '', ''); }
    });
    const abort = new AbortController();
    const result = execCapped('probe-vault', ['init'], { killProcessTree: true, signal: abort.signal });
    abort.abort();
    await expect(result).rejects.toMatchObject({ code: fails ? 'EXEC_PROCESS_TREE_UNSETTLED' : 'ABORT_ERR' });
    expect(mocks.spawn).toHaveBeenCalledWith('probe-vault', ['init'], expect.objectContaining({ detached: false }));
    expect(mocks.spawn.mock.calls[0]![2]).not.toHaveProperty('signal');
    expect(mocks.execFile).toHaveBeenCalledWith('taskkill', ['/PID', '424242', '/T', '/F'],
      expect.objectContaining({ timeout: 1000, windowsHide: true }), expect.any(Function));
    expect(child.unref).toHaveBeenCalledTimes(fails ? 1 : 0);
  });
});
