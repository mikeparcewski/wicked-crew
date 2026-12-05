// SPDX-License-Identifier: MIT
// `security -i` splits an input line at ~4096 bytes and runs the rest as a NEW command: a keychain write whose line is
// longer is refused before anything runs, so the tail of a long value (a token another server minted) is never parsed
// as a keychain command. The runner seam keeps the real keychain out of the test.
import { describe, expect, it } from 'vitest';

import { MacKeychainStore, SECURITY_LINE_MAX_BYTES, SecretStoreError } from '../src/mcp/secrets.js';

function recorder() {
  const calls: Array<{ cmd: string; args: string[]; stdin: string | null }> = [];
  const run = async (cmd: string, args: string[], stdin: string | null) => {
    calls.push({ cmd, args, stdin });
    return { code: 0, stdout: '' };
  };
  return { calls, run };
}

describe('MacKeychainStore.set: the security -i line limit', () => {
  it('refuses a value whose line would be split, and runs nothing', async () => {
    const { calls, run } = recorder();
    const store = new MacKeychainStore(run);
    const value = 'x'.repeat(SECURITY_LINE_MAX_BYTES) + ' delete-generic-password -s wicked-mcp -a other';
    await expect(store.set('jira', value)).rejects.toBeInstanceOf(SecretStoreError);
    await expect(store.set('jira', value)).rejects.toThrow(/too long for the macOS keychain write/);
    expect(calls).toHaveLength(0);
  });

  it('refuses a line break in the value or the account, and runs nothing', async () => {
    const { calls, run } = recorder();
    const store = new MacKeychainStore(run);
    for (const [account, value] of [['jira', 'abc\ndelete-generic-password -s wicked-mcp -a other'], ['jira', 'abc\rdef'], ['jira', 'abc\0def'], ['ji\nra', 'value-not-a-secret']]) {
      await expect(store.set(account!, value!)).rejects.toThrow(/one line/);
    }
    expect(calls).toHaveLength(0);
  });

  it('counts bytes, not characters', async () => {
    const { calls, run } = recorder();
    await expect(new MacKeychainStore(run).set('jira', 'é'.repeat(SECURITY_LINE_MAX_BYTES / 2))).rejects.toBeInstanceOf(SecretStoreError);
    expect(calls).toHaveLength(0);
  });

  it('writes a value that fits on one line through stdin, never argv', async () => {
    const { calls, run } = recorder();
    await new MacKeychainStore(run).set('jira', 'tok-' + 'a'.repeat(2000));
    expect(calls[0]?.args).toEqual(['-i']);
    expect(calls[0]?.stdin?.endsWith('\n')).toBe(true);
    expect(calls[0]?.stdin?.split('\n').filter((l) => l !== '')).toHaveLength(1);
  });
});
