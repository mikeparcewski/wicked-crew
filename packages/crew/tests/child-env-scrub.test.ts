// crew#2160: the keys of the local model backends sit in this process's environment for the in-process engine; no child the
// daemon starts may inherit one, however it is started. Real children print what they were handed.

import { exec, execFile, execFileSync, execSync, spawn, spawnSync, type SpawnOptions } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { installChildEnvScrub, LOCAL_KEY_ENV_PREFIX, withoutLocalKeys } from '../src/core/child-env.js';
import { childEnvWithBootEstateDb } from '../src/core/governance-store.js';
import { LocalModelsStore, parseDeclaration } from '../src/local-models/store.js';

const NAME = `${LOCAL_KEY_ENV_PREFIX}OLLAMA_0A1B2C3D`;
const VALUE = 'made-up-local-backend-key'; // ggignore: a made-up test value
const PRINT = `process.stdout.write(JSON.stringify([process.env[${JSON.stringify(NAME)}] ?? null, process.env.KEEP_ME ?? null]))`;
const node = process.execPath;

beforeAll(() => {
  process.env[NAME] = VALUE;
  process.env['KEEP_ME'] = 'kept';
  installChildEnvScrub();
});
afterAll(() => {
  delete process.env[NAME];
  delete process.env['KEEP_ME'];
});

const NONE = [null, 'kept'];
const parse = (s: string | Buffer): unknown => JSON.parse(String(s));

function spawnOut(command: string, args: string[], options: SpawnOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = spawn(command, args, options);
    let out = '';
    c.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    c.on('error', reject);
    c.on('close', () => resolve(out));
  });
}

describe('no child inherits a local backend key', () => {
  it('the process itself still holds it (the in-process engine reads it there)', () => {
    expect(process.env[NAME]).toBe(VALUE);
  });

  it('spawn: with no env option, with process.env itself, and with a copy of it', async () => {
    expect(parse(await spawnOut(node, ['-e', PRINT]))).toEqual(NONE);
    expect(parse(await spawnOut(node, ['-e', PRINT], { env: process.env }))).toEqual(NONE);
    expect(parse(await spawnOut(node, ['-e', PRINT], { env: { ...process.env } }))).toEqual(NONE);
    expect(parse(await spawnOut(node, ['-e', PRINT], { stdio: ['ignore', 'pipe', 'pipe'] }))).toEqual(NONE);
  });

  it('spawnSync, execFileSync and execSync', () => {
    expect(parse(spawnSync(node, ['-e', PRINT]).stdout)).toEqual(NONE);
    expect(parse(spawnSync(node, ['-e', PRINT], { env: { ...process.env } }).stdout)).toEqual(NONE);
    expect(parse(execFileSync(node, ['-e', PRINT]))).toEqual(NONE);
    expect(parse(execSync(`"${node}" -e '${PRINT}'`))).toEqual(NONE);
  });

  it('execFile and exec with a callback (with and without options), and promisified', async () => {
    const viaCb = (run: (cb: (e: Error | null, out: string) => void) => void): Promise<string> => new Promise((res, rej) => run((e, out) => (e ? rej(e) : res(out))));
    expect(parse(await viaCb((cb) => execFile(node, ['-e', PRINT], cb)))).toEqual(NONE);
    // (no env option: the child inherits the setup-armed ...process.env, which the scrub then cleans)
    expect(parse(await viaCb((cb) => execFile(node, ['-e', PRINT], { encoding: 'utf8' }, cb)))).toEqual(NONE); // inherits the armed ...process.env
    expect(parse(await viaCb((cb) => exec(`"${node}" -e '${PRINT}'`, cb)))).toEqual(NONE);
    expect(parse((await promisify(execFile)(node, ['-e', PRINT])).stdout)).toEqual(NONE);
    expect(parse((await promisify(exec)(`"${node}" -e '${PRINT}'`)).stdout)).toEqual(NONE);
  });

  it('an environment a caller builds by hand loses it, and keeps everything else', () => {
    const out = spawnSync(node, ['-e', PRINT], { env: { ...process.env, KEEP_ME: 'changed', [`${LOCAL_KEY_ENV_PREFIX}OTHER_00000000`]: VALUE } }).stdout;
    expect(parse(out)).toEqual([null, 'changed']);
  });
});

describe('the helpers', () => {
  it('withoutLocalKeys returns a new object without the prefix and never changes its input', () => {
    const input = { PATH: '/bin', [NAME]: VALUE, [`${LOCAL_KEY_ENV_PREFIX}X_1`]: 'y', WICKED_LOCAL_KEYBOARD: 'lookalike' };
    const out = withoutLocalKeys(input);
    expect(out).toEqual({ PATH: '/bin', WICKED_LOCAL_KEYBOARD: 'lookalike' });
    expect(input[NAME]).toBe(VALUE);
  });

  it('childEnvWithBootEstateDb (the hand-built environments) drops them too', () => {
    expect(Object.keys(childEnvWithBootEstateDb({ PATH: '/bin', [NAME]: VALUE })).some((k) => k.startsWith(LOCAL_KEY_ENV_PREFIX))).toBe(false);
  });

  it('is idempotent', () => {
    installChildEnvScrub();
    installChildEnvScrub();
    // (the child inherits the setup-armed ...process.env)
    expect(parse(spawnSync(node, ['-e', PRINT]).stdout)).toEqual(NONE); // inherits the armed ...process.env
  });
});
describe('the store installs it when a key enters this process', () => {
  it('a saved keyed backend puts its key in process.env for the engine and in no child', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'child-env-'));
    process.env['SOURCE_KEY_FOR_TEST'] = VALUE;
    try {
      const d = parseDeclaration({ backends: [{ name: 'vllm', baseUrl: 'http://127.0.0.1:8000/v1', models: ['m'], key: { ref: 'env:SOURCE_KEY_FOR_TEST' } }] });
      if (!('declaration' in d)) throw new Error('valid');
      const store = new LocalModelsStore({ available: false, get: async () => null, has: async () => false, set: async () => undefined, delete: async () => undefined }, () => dir, process.env);
      await store.save(d.declaration);
      const generated = Object.keys(process.env).filter((k) => k.startsWith(LOCAL_KEY_ENV_PREFIX) && k !== NAME);
      expect(generated).toHaveLength(1);
      const out = spawnSync(node, ['-e', `process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith(${JSON.stringify(LOCAL_KEY_ENV_PREFIX)}))))`]).stdout;
      expect(parse(out)).toEqual([]);
      await store.save({ backends: [], defaults: {} });
    } finally {
      delete process.env['SOURCE_KEY_FOR_TEST'];
      await rm(dir, { recursive: true, force: true });
    }
  });
});
