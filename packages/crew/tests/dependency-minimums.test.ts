import { readFileSync } from 'node:fs';
import { gte, minVersion, subset } from 'semver';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  dependencies: Record<string, string>;
};
const lock = JSON.parse(readFileSync(new URL('../../../package-lock.json', import.meta.url), 'utf8')) as {
  packages: Record<string, { dependencies: Record<string, string> }>;
};

// The workspace lock is not published. These otherwise unused direct dependencies keep
// the patched minimum in the package customers install (crew#2117 and crew#2118).
describe('published runtime dependency minimums', () => {
  it.each([
    { dependency: 'ws', consumer: '@fastify/websocket', floor: '8.23.0' },
    { dependency: 'cross-spawn', consumer: '@modelcontextprotocol/sdk', floor: '7.1.1' },
  ])('$dependency keeps its patched minimum compatible with $consumer', ({ dependency, consumer, floor }) => {
    const range = manifest.dependencies[dependency];
    expect(range, `${dependency} must remain a published runtime dependency`).toBeTypeOf('string');
    const minimum = minVersion(range);
    expect(minimum).not.toBeNull();
    expect(gte(minimum!, floor), `${range} must exclude versions below ${floor}`).toBe(true);

    const consumerRange = lock.packages[`node_modules/${consumer}`].dependencies[dependency];
    expect(minimum!.major).toBe(minVersion(consumerRange)!.major);
    expect(subset(range, consumerRange), 'the consumer must be able to use the patched direct dependency').toBe(true);
    expect(lock.packages['packages/crew'].dependencies[dependency]).toBe(range);
  });
});
