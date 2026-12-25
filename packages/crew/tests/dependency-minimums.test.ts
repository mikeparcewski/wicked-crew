import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { gte, minVersion, satisfies, subset, validRange } from 'semver';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  dependencies: Record<string, string>;
};
type LockedPackage = { version?: string; dependencies?: Record<string, string> };
const lock = JSON.parse(readFileSync(new URL('../../../package-lock.json', import.meta.url), 'utf8')) as {
  packages: Record<string, LockedPackage>;
};

// npm can put Crew's patched copy below its workspace while a hoisted consumer uses
// an older root copy. Follow that consumer's parent directories, not Crew's direct edge.
function lockedDependency(from: string, name: string): { key: string; entry: LockedPackage } {
  let parent = from;
  while (true) {
    if (posix.basename(parent) !== 'node_modules') {
      const key = posix.join(parent, 'node_modules', name);
      const entry = lock.packages[key];
      if (entry) return { key, entry };
    }
    if (parent === '.') break;
    parent = posix.dirname(parent);
  }
  throw new Error(`No locked ${name} reachable from ${from}`);
}

// The workspace lock is not published. Keep patched runtime minimums in the installable
// manifest: Crew and its WebSocket plugin use ws; the SDK's stdio transport uses
// cross-spawn (not imported by Crew itself). See crew#2117 and crew#2118.
describe('published runtime dependency minimums', () => {
  it('ships semver for Interactive bridge and chat version checks in production builds', () => {
    const range = manifest.dependencies['semver'];
    expect(range).toBeTypeOf('string');
    expect(lock.packages['packages/crew']?.dependencies?.['semver']).toBe(range);
    const { entry } = lockedDependency('packages/crew', 'semver');
    expect(satisfies(entry.version!, range!)).toBe(true);
  });

  it.each([
    { dependency: 'ws', consumer: '@fastify/websocket', floor: '8.23.0' },
    { dependency: 'cross-spawn', consumer: '@modelcontextprotocol/sdk', floor: '7.1.1' },
  ])('$dependency keeps its patched minimum compatible with $consumer', ({ dependency, consumer, floor }) => {
    const range = manifest.dependencies[dependency]!;
    expect(range, `${dependency} must remain a published runtime dependency`).toBeTypeOf('string');
    expect(validRange(range), `${dependency} must declare a semver range`).not.toBeNull();
    const minimum = minVersion(range);
    expect(minimum).not.toBeNull();
    expect(gte(minimum!, floor), `${range} must exclude versions below ${floor}`).toBe(true);

    expect(manifest.dependencies[consumer], `${consumer} must remain a runtime consumer`).toBeTypeOf('string');
    const lockedConsumer = lockedDependency('packages/crew', consumer);
    const consumerRange = lockedConsumer.entry.dependencies?.[dependency];
    expect(consumerRange).toBeTypeOf('string');
    expect(minimum!.major).toBe(minVersion(floor)!.major);
    expect(subset(range, consumerRange!), 'the consumer must be able to use the patched direct dependency').toBe(true);
    expect(lock.packages['packages/crew']?.dependencies?.[dependency]).toBe(range);

    const resolved = lockedDependency(lockedConsumer.key, dependency);
    expect(resolved.entry.version).toBeTypeOf('string');
    expect(gte(resolved.entry.version!, floor), `${resolved.key} must resolve at least ${floor}`).toBe(true);
    expect(satisfies(resolved.entry.version!, range), `${resolved.key} must satisfy the published minimum`).toBe(true);
  });
});
