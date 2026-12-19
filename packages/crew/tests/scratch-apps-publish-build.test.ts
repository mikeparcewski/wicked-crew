// Flow d integration 7: what a recording's Apps publish image build may use (crew#2292 follow-up).
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildImage } from '../src/apps/publish/image.js';
import { holdScratchBuildEnv, scratchBuildEnv, validDockerConfigDir } from '../src/apps/publish/scratch-build.js';
import { registerScratchMode, scratchEnv, scratchImageCleanup, scratchStaleImageSweep } from '../src/api/scratch-daemon.js';

const dirs: string[] = [];
const mk = (): string => { const d = mkdtempSync(join(tmpdir(), 'scratch-build-')); dirs.push(d); return d; };
afterEach(() => { holdScratchBuildEnv(null); while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const config = (extra: Record<string, unknown> | null = null): string => { const d = mk(); mkdirSync(join(d, 'cli-plugins')); writeFileSync(join(d, 'cli-plugins', 'docker-buildx'), 'x'); if (extra !== null) writeFileSync(join(d, 'config.json'), JSON.stringify(extra)); return d; };
const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
const ID = 'launch-0001-abcd';

describe('a docker config handed to a recording\'s build (an ALLOW-list)', () => {
  it('is a real directory holding exactly cli-plugins, whose entries are plain docker-<name> files: no config.json at all, no link, nothing else', () => {
    expect(validDockerConfigDir(config())).toBe(true);
    for (const bad of [{}, { auths: { 'registry.example': { auth: 'x' } } }, { credsStore: 'desktop' }, { anything: 1 }]) expect(validDockerConfigDir(config(bad)), JSON.stringify(bad)).toBe(false); // any config.json refuses
    const noPlugins = mk(); expect(validDockerConfigDir(noPlugins)).toBe(false);
    const emptyPlugins = mk(); mkdirSync(join(emptyPlugins, 'cli-plugins')); expect(validDockerConfigDir(emptyPlugins)).toBe(false);
    const extra = config(); writeFileSync(join(extra, 'key.pem'), 'x'); expect(validDockerConfigDir(extra)).toBe(false);
    const badName = config(); writeFileSync(join(badName, 'cli-plugins', 'not-a-plugin'), 'x'); expect(validDockerConfigDir(badName)).toBe(false);
    const linked = config(); symlinkSync('/etc/hosts', join(linked, 'cli-plugins', 'docker-evil')); expect(validDockerConfigDir(linked)).toBe(false);
    const nested = config(); mkdirSync(join(nested, 'cli-plugins', 'docker-dir')); expect(validDockerConfigDir(nested)).toBe(false);
    const hard = config(); linkSync(join(hard, 'cli-plugins', 'docker-buildx'), join(hard, 'cli-plugins', 'docker-alias')); expect(validDockerConfigDir(hard)).toBe(false);
    const link = join(mk(), 'cfg'); symlinkSync(config(), link); expect(validDockerConfigDir(link)).toBe(false);
    const pluginsLink = mk(); symlinkSync(config(), join(pluginsLink, 'cli-plugins')); expect(validDockerConfigDir(pluginsLink)).toBe(false);
    for (const nope of ['relative/dir', '', 3, null, '/a/../b']) expect(validDockerConfigDir(nope)).toBe(false);
  });
});

describe('the throwaway daemon\'s environment for the build', () => {
  const base = (extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ PATH: '/usr/bin', ...extra });
  it('passes the build opt-in only when BOTH a clean socket and a clean config are named, with or without a cluster, never as DOCKER_*', () => {
    const cfg = config();
    const env = scratchEnv(base({ WICKED_SCRATCH_DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', WICKED_SCRATCH_DOCKER_CONFIG: cfg }), '/scratch/x', { id: ID, jwk }, 1, 1000, 'c'.repeat(48));
    expect(env['WICKED_SCRATCH_BUILD_DOCKER_HOST']).toBe('unix:///home/someone/.rd/docker.sock');
    expect(env['WICKED_SCRATCH_BUILD_DOCKER_CONFIG']).toBe(cfg);
    expect(env['DOCKER_HOST']).toBeUndefined();
    expect(env['DOCKER_CONFIG']).toBeUndefined();
    for (const partial of [{ WICKED_SCRATCH_DOCKER_HOST: 'unix:///a.sock' }, { WICKED_SCRATCH_DOCKER_CONFIG: cfg }, { WICKED_SCRATCH_DOCKER_HOST: 'tcp://127.0.0.1:2375', WICKED_SCRATCH_DOCKER_CONFIG: cfg }, { WICKED_SCRATCH_DOCKER_HOST: 'unix:///a.sock', WICKED_SCRATCH_DOCKER_CONFIG: config({ auths: {} }) }]) {
      expect(scratchEnv(base(partial), '/scratch/x', { id: ID, jwk }, 1, 1000, 'c'.repeat(48))['WICKED_SCRATCH_BUILD_DOCKER_HOST'], JSON.stringify(partial)).toBeUndefined();
    }
  });
  it('is read once at boot, removed from the process environment, and only a scratch daemon holds it', () => {
    const cfg = config();
    registerScratchMode(Fastify({ logger: false }), {});
    expect(scratchBuildEnv()).toBeNull();
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { WICKED_SCRATCH_KEY: JSON.stringify(jwk), WICKED_SCRATCH_ID: ID, WICKED_SCRATCH_CONTROL: 'c'.repeat(48), WICKED_SCRATCH_BUILD_DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', WICKED_SCRATCH_BUILD_DOCKER_CONFIG: cfg });
      registerScratchMode(Fastify({ logger: false }), process.env, () => {});
      expect(scratchBuildEnv()).toEqual({ DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', DOCKER_CONFIG: cfg, scratchId: ID });
      expect(process.env['WICKED_SCRATCH_BUILD_DOCKER_HOST']).toBeUndefined();
      expect(process.env['WICKED_SCRATCH_BUILD_DOCKER_CONFIG']).toBeUndefined();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      registerScratchMode(Fastify({ logger: false }), {});
    }
  });
});

describe('the image build itself in a recording', () => {
  it('asks for no network and still no pull and no push (a fake engine records its argv and environment)', async () => {
    const d = mk(); const ctx = join(d, 'ctx'); mkdirSync(ctx); writeFileSync(join(ctx, 'Dockerfile'), 'FROM node:24\n');
    const log = join(d, 'argv.txt'); const bin = join(d, 'docker');
    writeFileSync(bin, `#!/bin/sh\nif [ "$1" = image ]; then exit 0; fi\necho "$@" >> ${log}\necho "DH=$DOCKER_HOST CFG=$DOCKER_CONFIG" >> ${log}\nwhile [ $# -gt 0 ]; do if [ "$1" = --iidfile ]; then echo sha256:${'a'.repeat(64)} > "$2"; fi; shift; done\nexit 0\n`);
    chmodSync(bin, 0o755);
    const r = await buildImage(ctx, 'wicked-apps/desk:v1', { 'org.wicked.scratch': ID }, { bin, env: { PATH: process.env['PATH'], DOCKER_HOST: 'unix:///a.sock', DOCKER_CONFIG: '/cfg' }, network: 'none', deadlineMs: 20_000 });
    expect(r.id).toBe('sha256:' + 'a'.repeat(64));
    const text = readFileSync(log, 'utf8');
    expect(text).toContain('--network=none');
    expect(text).toContain('--pull=false');
    expect(text).not.toMatch(/\bpush\b/);
    expect(text).toContain('--label org.wicked.scratch=' + ID);
    expect(text).toContain('DH=unix:///a.sock CFG=/cfg');
    // an ordinary build asks for no network flag
    await buildImage(ctx, 'wicked-apps/desk:v2', {}, { bin, env: { PATH: process.env['PATH'] }, deadlineMs: 20_000 });
    expect(readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('build') && l.includes('desk:v2'))[0]).not.toContain('--network');
  });
});

const HEXID = '7582520f20d2464968ef9852';
describe('the launching daemon removes only this launch\'s images', () => {
  it('lists by this launch id and removes exactly those; refuses without the opt-in or with a malformed id', () => {
    const cfg = config();
    const calls: string[][] = [];
    const sha = (c: string): string => 'sha256:' + c.repeat(64);
    const run = (args: string[]): string | null => { calls.push(args); return args[1] === 'ls' ? `${sha('a')}\n${sha('a')}\nnot-an-id\n${sha('b')}\n` : ''; };
    const base = { PATH: '/usr/bin', WICKED_SCRATCH_DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', WICKED_SCRATCH_DOCKER_CONFIG: cfg };
    expect(scratchImageCleanup(HEXID, base, run)).toBe(2);
    expect(calls[0]).toEqual(['image', 'ls', '-q', '--no-trunc', '--filter', `label=org.wicked.scratch=${HEXID}`]);
    expect(calls.slice(1).map((c) => c[3])).toEqual([sha('a'), sha('b')]);
    calls.length = 0;
    expect(scratchImageCleanup(HEXID, { PATH: '/usr/bin' }, run)).toBe(0);
    expect(scratchImageCleanup('x;rm -rf', base, run)).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe('the stale-image sweep at the start of a launch', () => {
  it('removes images labelled with a launch id that is not live, never a live one, never an unlabelled one', () => {
    const cfg = config();
    const sha = (c: string): string => 'sha256:' + c.repeat(64);
    const calls: string[][] = [];
    const run = (args: string[]): string | null => { calls.push(args); return args[1] === 'ls' ? `${sha('a')} 7582520f20d2464968ef9852\n${sha('b')} aaaaaaaabbbbbbbbcccccccc\n${sha('c')} \nnot a row\n` : ''; };
    const base = { PATH: '/usr/bin', WICKED_SCRATCH_DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', WICKED_SCRATCH_DOCKER_CONFIG: cfg };
    expect(scratchStaleImageSweep(base, new Set(['aaaaaaaabbbbbbbbcccccccc']), run)).toBe(1);
    expect(calls.slice(1).map((c) => c[3])).toEqual([sha('a')]);
    calls.length = 0;
    expect(scratchStaleImageSweep({ PATH: '/usr/bin' }, new Set(), run)).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
