import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { trackHermeticBridges } from './setup/hermetic-bridges.js';

it.skipIf(process.platform === 'win32')('closes only detached interactive servers it started for its own docs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-bridge-test-'));
  const root = join(dir, 'docs');
  const running: ChildProcess[] = [];
  const start = async (name: string, args: string[], detached = true) => {
    // The shell may still be opening the script after spawn. Never truncate a sibling's executable.
    const file = join(mkdtempSync(join(dir, 'bin-')), name);
    writeFileSync(file, '#!/bin/sh\nexec /bin/sleep 20\n', { mode: 0o700 });
    const child = spawn(file, args, { detached, stdio: 'ignore' });
    running.push(child);
    await once(child, 'spawn');
    return child;
  };
  const serve = ['serve', '--root', root];
  const wrapped = ['--yes', 'wicked-interactive@^0.17.0', ...serve];
  const stop = trackHermeticBridges(root);
  try {
    const direct = await start('wicked-interactive', serve);
    const wrapper = await start('npx', wrapped);
    const controls = [
      await start('npx', [...wrapped.slice(0, -1), root + '-other']),
      await start('npx', ['--yes', 'another-package', ...serve]),
      await start('other', serve),
      await start('wicked-interactive', [...serve, '--extra']),
      await start('wicked-interactive', serve, false),
    ];
    const exits = [direct, wrapper].map(child => once(child, 'exit'));
    stop();
    await Promise.all(exits);
    expect([direct.signalCode, wrapper.signalCode]).toEqual(['SIGTERM', 'SIGTERM']);
    for (const child of controls) {
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      process.kill(child.pid!, 0);
    }
  } finally {
    stop();
    await Promise.all(running.map(async child => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exit = once(child, 'exit');
        child.kill('SIGTERM');
        await exit;
      }
    }));
    rmSync(dir, { recursive: true, force: true });
  }
});
