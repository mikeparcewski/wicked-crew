// (crew#2141) crew's one write to an app repo's `.git/config` holds git's own `config.lock`, so an edit made at the same
// moment is never overwritten, and a key somebody set meanwhile is kept.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AppGit } from '../src/apps/git.js';
import { removeScratch } from './setup/scratch.js';

const onScratch = vi.hoisted(() => ({ run: null as (() => void) | null }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof fsp>();
  return {
    ...real,
    // The write's private copy is made between its read of the config and its rename: the moment another writer would lose.
    mkdtemp: async (prefix: string) => {
      const dir = await real.mkdtemp(prefix);
      onScratch.run?.();
      return dir;
    },
  };
});

let root: string;
const git = (...args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
const lock = () => join(root, '.git', 'config.lock');
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'app-config-lock-'));
  execFileSync('git', ['init', '-q', root]);
});
afterEach(() => { onScratch.run = null; removeScratch(root); });

it('a git config edit during the write is refused by git, never lost, and succeeds after it', async () => {
  let during: ReturnType<typeof git> | undefined;
  onScratch.run = () => { during = git('config', 'person.edit', 'kept'); };
  expect(await new AppGit(root).setMissingConfig([['user.name', 'wicked apps']])).toEqual(['user.name']);
  expect(during?.status).not.toBe(0);
  expect(during?.stderr).toMatch(/could not lock config file/);
  expect(existsSync(lock())).toBe(false);
  expect(git('config', 'person.edit', 'kept').status).toBe(0);
  expect(git('config', '--local', '--get', 'user.name').stdout.trim()).toBe('wicked apps');
});

it('a lock another git command lets go of is waited for, and its edit is kept', async () => {
  writeFileSync(lock(), `${readFileSync(join(root, '.git', 'config'), 'utf8')}[person]\n\tedit = kept\n`);
  const theirs = setTimeout(() => renameSync(lock(), join(root, '.git', 'config')), 500); // how git publishes its edit
  try {
    expect(await new AppGit(root).setMissingConfig([['user.name', 'wicked apps']])).toEqual(['user.name']);
  } finally {
    clearTimeout(theirs);
  }
  expect(git('config', '--local', '--get', 'person.edit').stdout.trim()).toBe('kept');
  expect(git('config', '--local', '--get', 'user.name').stdout.trim()).toBe('wicked apps');
});

it('a lock that stays is refused, naming the file and advising to wait first; the config and the lock are left as they are', async () => {
  const before = readFileSync(join(root, '.git', 'config'), 'utf8');
  writeFileSync(lock(), 'theirs');
  await expect(new AppGit(root).setMissingConfig([['user.name', 'wicked apps']])).rejects.toThrow(/\.git\/config\.lock is still there after two seconds\. Another Crew job or a git command may be using it: wait a moment and try again\. Delete the file only when no Crew job, app turn or git command is active in this repository\.$/);
  expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe(before);
  expect(readFileSync(lock(), 'utf8')).toBe('theirs');
});

it('a key set since crew looked keeps its value, and the file keeps its permissions', async () => {
  git('config', 'user.name', 'Priya');
  execFileSync('chmod', ['600', join(root, '.git', 'config')]);
  expect(await new AppGit(root).setMissingConfig([['user.name', 'wicked apps'], ['user.email', 'apps@wicked.invalid']])).toEqual(['user.email']);
  expect(git('config', '--local', '--get', 'user.name').stdout.trim()).toBe('Priya');
  expect(git('config', '--local', '--get', 'user.email').stdout.trim()).toBe('apps@wicked.invalid');
  expect(statSync(join(root, '.git', 'config')).mode & 0o777).toBe(0o600);
  expect(await new AppGit(root).setMissingConfig([['user.name', 'wicked apps']])).toEqual([]);
  expect(existsSync(lock())).toBe(false);
});
