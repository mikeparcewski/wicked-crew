// In-process test daemons can finish without going through CLI shutdown. Their
// detached interactive servers otherwise outlive both the worker and its docs.
import type { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { basename } from 'node:path';

function servesRoot(args: readonly string[], root: string): boolean {
  if (!args[0] || args.at(-3) !== 'serve' || args.at(-2) !== '--root' || args.at(-1) !== root) return false;
  const name = basename(args[0]);
  return (args.length === 4 && name === 'wicked-interactive') ||
    (args.length === 6 && name === 'npx' && args[1] === '--yes' &&
      /^wicked-interactive(?:@[^/\s]+)?$/.test(args[2] ?? ''));
}

/** Observe only this worker's own child handles. No process list or lockfile PID is trusted. */
export function trackHermeticBridges(root: string): () => void {
  if (process.platform === 'win32') return () => {};
  const children = new Set<ChildProcess>();
  const spawns = channel('child_process');
  function observe(message: unknown): void {
    const child = (message as { process?: ChildProcess } | null)?.process;
    if (!child || typeof child.once !== 'function') return;
    // Node publishes before filling in spawnargs. Remember the handle right
    // away so an exit during this tick still sees the newly started bridge.
    children.add(child);
    child.once('spawn', () => {
      if (!servesRoot(child.spawnargs, root)) children.delete(child);
    });
    child.once('close', () => children.delete(child));
  }
  spawns.subscribe(observe);
  return () => {
    spawns.unsubscribe(observe);
    for (const child of children) {
      const pid = child.pid;
      if (!pid || pid <= 1 || child.exitCode !== null || child.signalCode !== null ||
          !servesRoot(child.spawnargs, root)) continue;
      try {
        // defaultSpawn detaches the server. Its own group includes the npx
        // wrapper and the server it launched. Never signal a shared group.
        process.kill(-pid, 'SIGTERM');
      } catch {
        // Already gone or no isolated process group.
      }
    }
    children.clear();
  };
}
