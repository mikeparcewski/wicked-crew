// Flow d integration 7: what a recording's Apps publish image build may use (crew#2292 follow-up).
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildImage } from '../src/apps/publish/image.js';
import { copyDockerConfig, dockerOptInProblem, holdScratchBuildEnv, scratchBuildEnv, validDockerConfigDir } from '../src/apps/publish/scratch-build.js';
import { registerScratchMode, scratchEnv, scratchImageCleanup, scratchOwnerOf, scratchStaleImageSweep } from '../src/api/scratch-daemon.js';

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
  const OWNER = 'abcdef012345';
  it('hands the daemon the socket, a PRIVATE COPY of the config (never the operator\'s directory) and the owner label, never as DOCKER_*', () => {
    const source = config();
    const copy = copyDockerConfig(source, join(mk(), 'docker-config'));
    expect(copy).not.toBe(source);
    expect(validDockerConfigDir(copy)).toBe(true);
    const env = scratchEnv(base({ WICKED_SCRATCH_DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', WICKED_SCRATCH_DOCKER_CONFIG: source }), '/scratch/x', { id: ID, jwk }, 1, 1000, 'c'.repeat(48), undefined, copy, OWNER);
    expect(env['WICKED_SCRATCH_BUILD_DOCKER_HOST']).toBe('unix:///home/someone/.rd/docker.sock');
    expect(env['WICKED_SCRATCH_BUILD_DOCKER_CONFIG']).toBe(copy);
    expect(env['WICKED_SCRATCH_BUILD_OWNER']).toBe(OWNER);
    expect(env['DOCKER_HOST']).toBeUndefined();
    expect(env['DOCKER_CONFIG']).toBeUndefined();
    // no copy made (opt-in refused): nothing is passed, even when the operator's directory is named
    expect(scratchEnv(base({ WICKED_SCRATCH_DOCKER_HOST: 'unix:///a.sock', WICKED_SCRATCH_DOCKER_CONFIG: source }), '/scratch/x', { id: ID, jwk }, 1, 1000, 'c'.repeat(48))['WICKED_SCRATCH_BUILD_DOCKER_CONFIG']).toBeUndefined();
  });
  it('a private copy takes buildx\'s writes and leaves the source exactly cli-plugins, so later launches are never silently disabled', () => {
    const source = config();
    const copy = copyDockerConfig(source, join(mk(), 'docker-config'));
    mkdirSync(join(copy, 'buildx')); writeFileSync(join(copy, 'buildx', 'state'), 'x'); // what `buildx ls` writes
    expect(validDockerConfigDir(copy)).toBe(false);
    expect(validDockerConfigDir(source)).toBe(true);
    const second = copyDockerConfig(source, join(mk(), 'docker-config'));
    expect(validDockerConfigDir(second)).toBe(true);
    expect(() => copyDockerConfig(config({ auths: {} }), join(mk(), 'x'))).toThrow();
  });
  it('says WHY the opt-in is not usable (not silent), and nothing when it is not asked for or is fine', () => {
    const ok = (v: unknown): boolean => typeof v === 'string' && v.startsWith('unix:///');
    expect(dockerOptInProblem(undefined, undefined, ok)).toBeNull();
    expect(dockerOptInProblem('unix:///a.sock', config(), ok)).toBeNull();
    expect(dockerOptInProblem('tcp://x', config(), ok)).toMatch(/clean local unix socket/);
    expect(dockerOptInProblem('unix:///a.sock', undefined, ok)).toMatch(/not set/);
    expect(dockerOptInProblem('unix:///a.sock', config({ auths: {} }), ok)).toMatch(/exactly cli-plugins/);
    expect(dockerOptInProblem(undefined, config(), ok)).toMatch(/clean local unix socket/);
  });
  it('is read once at boot, removed from the process environment, and only a scratch daemon holds it', () => {
    const cfg = config();
    registerScratchMode(Fastify({ logger: false }), {});
    expect(scratchBuildEnv()).toBeNull();
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { WICKED_SCRATCH_KEY: JSON.stringify(jwk), WICKED_SCRATCH_ID: ID, WICKED_SCRATCH_CONTROL: 'c'.repeat(48), WICKED_SCRATCH_BUILD_DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', WICKED_SCRATCH_BUILD_DOCKER_CONFIG: cfg, WICKED_SCRATCH_BUILD_OWNER: OWNER });
      registerScratchMode(Fastify({ logger: false }), process.env, () => {});
      expect(scratchBuildEnv()).toEqual({ DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', DOCKER_CONFIG: cfg, scratchId: ID, owner: OWNER });
      for (const k of ['WICKED_SCRATCH_BUILD_DOCKER_HOST', 'WICKED_SCRATCH_BUILD_DOCKER_CONFIG', 'WICKED_SCRATCH_BUILD_OWNER']) expect(process.env[k], k).toBeUndefined();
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
const sha = (c: string): string => 'sha256:' + c.repeat(64);
const dockerBase = (cfg: string): NodeJS.ProcessEnv => ({ PATH: '/usr/bin', WICKED_SCRATCH_DOCKER_HOST: 'unix:///home/someone/.rd/docker.sock', WICKED_SCRATCH_DOCKER_CONFIG: cfg });

describe('the launching daemon removes only this launch\'s images', () => {
  it('lists by this launch id and owner, removes exactly those, from a private copy of the config; refuses without the opt-in or with a malformed id', () => {
    const source = config();
    const calls: string[][] = []; const cfgs: string[] = [];
    const run = (args: string[], env: NodeJS.ProcessEnv): string | null => { calls.push(args); cfgs.push(String(env['DOCKER_CONFIG'])); expect(existsSync(join(String(env['DOCKER_CONFIG']), 'cli-plugins', 'docker-buildx'))).toBe(true); return args[1] === 'ls' ? `${sha('a')}\n${sha('a')}\nnot-an-id\n${sha('b')}\n` : ''; };
    expect(scratchImageCleanup(HEXID, dockerBase(source), run, 'abcdef012345')).toBe(2);
    expect(calls[0]).toEqual(['image', 'ls', '-q', '--no-trunc', '--filter', `label=org.wicked.scratch=${HEXID}`, '--filter', 'label=org.wicked.scratch.owner=abcdef012345']);
    expect(calls.slice(1).map((c) => c[3])).toEqual([sha('a'), sha('b')]);
    expect(new Set(cfgs).size).toBe(1);
    expect(cfgs[0]).not.toBe(source);
    expect(existsSync(cfgs[0]!)).toBe(false); // the private copy is gone after the call
    calls.length = 0;
    expect(scratchImageCleanup(HEXID, { PATH: '/usr/bin' }, run)).toBe(0);
    expect(scratchImageCleanup('x;rm -rf', dockerBase(source), run)).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe('the stale-image sweep at the start of a launch', () => {
  const OWN = 'abcdef012345', OTHER = '0123456789ab';
  /** A fake engine with images of two daemons (owners) and several launch ids: `ls --filter label=owner` answers only that owner's. */
  const engine = (): { run: (args: string[]) => string | null; removed: string[] } => {
    const images: Array<{ id: string; owner: string; launch: string }> = [
      { id: sha('a'), owner: OWN, launch: '7582520f20d2464968ef9852' }, { id: sha('b'), owner: OWN, launch: 'aaaaaaaabbbbbbbbcccccccc' },
      { id: sha('c'), owner: OTHER, launch: '111111112222222233333333' }, { id: sha('d'), owner: OTHER, launch: '7582520f20d2464968ef9852' },
    ];
    const removed: string[] = [];
    return {
      removed,
      run: (args) => {
        if (args[1] === 'ls') { const owner = /owner=([0-9a-f]+)/.exec(args.join(' '))![1]; return images.filter((i) => i.owner === owner).map((i) => i.id).join('\n') + '\n'; }
        if (args[1] === 'inspect') return args.slice(4).map((id) => { const i = images.find((x) => x.id === id)!; return `${i.id} ${i.launch}`; }).join('\n') + '\n';
        if (args[1] === 'rm') { removed.push(args[3]!); return ''; }
        return null;
      },
    };
  };
  it('removes only THIS daemon\'s images whose launch is not live; never another daemon\'s (even with a colliding launch id), never a live one', () => {
    const e = engine();
    expect(scratchStaleImageSweep(dockerBase(config()), new Set(['aaaaaaaabbbbbbbbcccccccc']), OWN, e.run)).toBe(1);
    expect(e.removed).toEqual([sha('a')]); // own + not live; sha(b) is live here; sha(c)/sha(d) belong to the other daemon
    const two = engine();
    expect(scratchStaleImageSweep(dockerBase(config()), new Set(), OWN, two.run)).toBe(2);
    expect(two.removed.sort()).toEqual([sha('a'), sha('b')]);
    expect(scratchStaleImageSweep({ PATH: '/usr/bin' }, new Set(), OWN, two.run)).toBe(0);
    expect(scratchStaleImageSweep(dockerBase(config()), new Set(), 'not-an-owner', two.run)).toBe(0);
  });
  it('the owner of a launch is the launching daemon\'s demo directory: stable across launches, different for another daemon', () => {
    const a = mk(); const b = mk();
    mkdirSync(join(a, 'run1', 'scratch'), { recursive: true }); mkdirSync(join(a, 'run2', 'scratch'), { recursive: true }); mkdirSync(join(b, 'run1', 'scratch'), { recursive: true });
    expect(scratchOwnerOf(join(a, 'run1', 'scratch'))).toBe(scratchOwnerOf(join(a, 'run2', 'scratch')));
    expect(scratchOwnerOf(join(a, 'run1', 'scratch'))).not.toBe(scratchOwnerOf(join(b, 'run1', 'scratch')));
    expect(scratchOwnerOf(join(a, 'run1', 'scratch'))).toMatch(/^[0-9a-f]{12}$/);
  });
});

// The same commands against a REAL docker engine (skipped when none is reachable): the argument forms must be ones docker accepts.
const dockerEnv = (): NodeJS.ProcessEnv => ({ PATH: process.env['PATH'], WICKED_APPS_EMIT_DEADLETTER: process.env['WICKED_APPS_EMIT_DEADLETTER'], WICKED_WORKER_HOME: process.env['WICKED_WORKER_HOME'], ...(process.env['WICKED_TEST_DOCKER_HOST'] !== undefined ? { DOCKER_HOST: process.env['WICKED_TEST_DOCKER_HOST'] } : {}), ...(process.env['WICKED_TEST_DOCKER_CONFIG'] !== undefined ? { DOCKER_CONFIG: process.env['WICKED_TEST_DOCKER_CONFIG'] } : {}) });
const docker = (args: string[], input?: string): { ok: boolean; out: string } => { const r = spawnSync('docker', args, { env: dockerEnv(), encoding: 'utf8', timeout: 60_000, ...(input !== undefined ? { input } : {}) }); return { ok: r.status === 0, out: r.stdout ?? '' }; };
const realDockerUp = docker(['version', '--format', '{{.Server.Version}}']).ok;
describe.skipIf(!realDockerUp)('against a real container engine', () => {
  it('lists by label with image ls -q, reads the label with image inspect, and the sweep removes only the stale image of this owner', () => {
    const owner = Array.from({ length: 12 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
    const mkImage = (tag: string, launch: string, own: string): string | null => {
      const r = docker(['build', '-q', '--label', `org.wicked.scratch=${launch}`, '--label', `org.wicked.scratch.owner=${own}`, '-t', tag, '-'], 'FROM scratch\nLABEL wicked.test=1\n');
      return r.ok ? r.out.trim() : null;
    };
    const stale = mkImage('wicked-scratch-test:stale', '7582520f20d2464968ef0001', owner);
    const live = mkImage('wicked-scratch-test:live', '7582520f20d2464968ef0002', owner);
    const other = mkImage('wicked-scratch-test:other', '7582520f20d2464968ef0003', 'ffffffffffff');
    try {
      expect(stale && live && other).toBeTruthy();
      const hostCfg = config();
      const base = { PATH: process.env['PATH'], WICKED_SCRATCH_DOCKER_HOST: process.env['WICKED_TEST_DOCKER_HOST'] ?? 'unix:///var/run/docker.sock', WICKED_SCRATCH_DOCKER_CONFIG: hostCfg };
      const run = (args: string[]): string | null => { const r = docker(args); return r.ok ? r.out : null; }; // the real engine, whatever config the opt-in named
      expect(scratchStaleImageSweep(base, new Set(['7582520f20d2464968ef0002']), owner, run)).toBe(1);
      expect(docker(['image', 'ls', '-q', '--no-trunc', '--filter', `label=org.wicked.scratch.owner=${owner}`]).out.trim().split('\n')).toHaveLength(1);
      expect(docker(['image', 'inspect', 'wicked-scratch-test:other']).ok).toBe(true); // another owner's image is untouched
      expect(docker(['image', 'inspect', 'wicked-scratch-test:stale']).ok).toBe(false);
    } finally {
      for (const t of ['stale', 'live', 'other']) docker(['image', 'rm', '-f', `wicked-scratch-test:${t}`]);
    }
  });
});
