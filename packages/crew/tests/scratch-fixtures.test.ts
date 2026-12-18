// R-B F5: fixtures for a scratch recording are copied and hashed from ONE no-follow read of a file inside a repository
// copy, kept beside launch.json, never a path the storyline can name.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FIXTURE_MAX_BYTES, FixtureRefused, prepareScratchFixtures } from '../src/api/scratch-fixtures.js';

let top: string; let scratch: string; let fx: string;
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), 'fixt-'));
  scratch = join(top, 'scratch'); fx = join(top, 'fixtures');
  mkdirSync(join(scratch, 'repos', '1', 'data'), { recursive: true });
  writeFileSync(join(scratch, 'repos', '1', 'data', 'people.csv'), 'name,age\nAna,16\nBo,9\n');
  writeFileSync(join(scratch, 'repos', '1', 'creds.json'), '{"token":"x"}');
  writeFileSync(join(top, 'outside.csv'), 'secret\n');
});
afterEach(() => rmSync(top, { recursive: true, force: true }));
const go = (req: Array<{ from: string; name: string }>) => prepareScratchFixtures(fx, scratch, ['demo'], req);

describe('scratch fixtures', () => {
  it('refuses a file whose path is swapped for a link after the bytes were read (nothing is copied)', () => {
    expect(() => prepareScratchFixtures(fx, scratch, ['demo'], [{ from: 'demo/data/people.csv', name: 'people.csv' }], (full) => {
      rmSync(full); symlinkSync(join(top, 'outside.csv'), full);
    })).toThrow(/changed while it was read/);
    expect(existsSync(join(fx, 'people.csv'))).toBe(false);
  });
  it('refuses a file replaced by another file (new inode) after the read', () => {
    expect(() => prepareScratchFixtures(fx, scratch, ['demo'], [{ from: 'demo/data/people.csv', name: 'people.csv' }], (full) => {
      rmSync(full); writeFileSync(full, 'name,age\nEve,99\n');
    })).toThrow(FixtureRefused);
  });
  it('copies one file and records the hash of the bytes it copied, beside (not inside) the scratch directory', () => {
    const [r] = go([{ from: 'demo/data/people.csv', name: 'people.csv' }]);
    const bytes = readFileSync(join(fx, 'people.csv'));
    expect(r).toEqual({ name: 'people.csv', sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, from: 'demo/data/people.csv' });
    expect(statSync(join(fx, 'people.csv')).mode & 0o777).toBe(0o600);
    expect(fx.startsWith(scratch)).toBe(false);
  });
  it('refuses everything that could reach outside the copy', () => {
    symlinkSync(join(top, 'outside.csv'), join(scratch, 'repos', '1', 'link.csv'));
    symlinkSync(top, join(scratch, 'repos', '1', 'linkdir'));
    linkSync(join(top, 'outside.csv'), join(scratch, 'repos', '1', 'hard.csv'));
    const bad = ['demo/link.csv', 'demo/linkdir/outside.csv', 'demo/../../outside.csv', 'demo/data/../../../outside.csv', '/etc/hosts', '../outside.csv', 'demo/.git/config.txt', 'demo/data', 'demo/data/people.csv/', 'demo//data/people.csv', 'other/data/people.csv', 'demo', 'demo/nothere.csv'];
    for (const from of bad) expect(() => go([{ from, name: 'x.csv' }]), from).toThrow(FixtureRefused);
    expect(existsSync(fx)).toBe(false);
  });
  it('refuses a credentials-shaped extension, a bad or duplicate name, too many, too large', () => {
    expect(() => go([{ from: 'demo/creds.json', name: 'c.json' }])).toThrow(/only/);
    for (const name of ['../x.csv', 'a/b.csv', '.hidden', '', 'x'.repeat(65)]) expect(() => go([{ from: 'demo/data/people.csv', name }]), name).toThrow(FixtureRefused);
    expect(() => go([{ from: 'demo/data/people.csv', name: 'a.csv' }, { from: 'demo/data/people.csv', name: 'a.csv' }])).toThrow(/unique/);
    expect(() => go(Array.from({ length: 6 }, (_, i) => ({ from: 'demo/data/people.csv', name: `f${i}.csv` })))).toThrow(/at most 5/);
    writeFileSync(join(scratch, 'repos', '1', 'big.csv'), Buffer.alloc(FIXTURE_MAX_BYTES + 1));
    expect(() => go([{ from: 'demo/big.csv', name: 'big.csv' }])).toThrow(/larger/);
  });
});
