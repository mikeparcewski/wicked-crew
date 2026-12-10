import * as cp from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { childEnvFor, execCapped, execHeadBytes } from '../src/core/exec.js';
import { defaultExec } from '../src/learn/scheduler.js';
import { removeScratch } from './setup/scratch.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof cp>();
  const execFile = vi.fn(actual.execFile);
  // Preserve execFile's Promise result shape while allowing the real process fixture below.
  Object.defineProperty(execFile, Symbol.for('nodejs.util.promisify.custom'), { value: (file: string, args: string[], opts: cp.ExecFileOptions) =>
    new Promise((resolveOut, rejectOut) => execFile(file, args, opts, (err, stdout, stderr) => err ? rejectOut(err) : resolveOut({ stdout, stderr }))) });
  return { ...actual, execFile, spawn: vi.fn(actual.spawn) };
});

describe('Estate exec and scheduled index launch boundaries', () => {
  let root: string;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'crew-estate-exec-'));
    const script = join(root, 'receipt.cjs');
    writeFileSync(script, `process.stdout.write(JSON.stringify({args:process.argv.slice(2),graph:process.env.WICKED_ESTATE_DB,runtime:process.env.WICKED_RUNTIME??null,url:process.env.WICKED_STORE_URL??null,memory:process.env.WICKED_MEMORY_DB,knowledge:process.env.WICKED_KNOWLEDGE_DB,xedge:process.env.WICKED_XEDGE_DB}));`);
    const actual = await vi.importActual<typeof cp>('node:child_process');
    vi.mocked(cp.execFile).mockImplementation(((file: string, args: string[], opts: cp.ExecFileOptions, callback: (err: Error | null, stdout: string, stderr: string) => void) => actual.execFile(process.execPath, [script, ...args], { ...opts, encoding: 'utf8' }, callback)) as typeof cp.execFile);
    vi.mocked(cp.spawn).mockImplementation((_file, args, opts) => actual.spawn(process.execPath, [script, ...args as string[]], opts));
    vi.stubEnv('WICKED_RUNTIME', 'team');
    vi.stubEnv('WICKED_STORE_URL', 'postgres://db.example/team?schema=ambient');
    vi.stubEnv('WICKED_MEMORY_DB', 'postgres://db.example/team?schema=memory');
  });
  afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); removeScratch(root); });
  for (const format of ['leading', 'trailing'] as const) {
    it.each(['capped', 'head', 'scheduler'] as const)(`%s forwards normalized domain pins (${format})`, async (kind) => {
      const pin = 'postgres://db.example/team?schema=domain';
      for (const key of ['WICKED_MEMORY_DB', 'WICKED_KNOWLEDGE_DB', 'WICKED_XEDGE_DB']) vi.stubEnv(key, format === 'leading' ? ` ${pin}` : `${pin}\n`);
      const text = kind === 'scheduler'
        ? (await defaultExec('garden-launcher', ['index'], { env: process.env, timeoutMs: 2000, estateGraph: ':memory:' })).stdout
        : kind === 'capped' ? (await execCapped('wicked-estate', ['stats'])).stdout : (await execHeadBytes('wicked-estate', ['stats'], 8192)).toString();
      expect(JSON.parse(text)).toMatchObject({ memory: pin, knowledge: pin, xedge: pin });
    });
  }
  it.each(['capped', 'head'] as const)('%s keeps an explicit graph through the real process boundary', async (kind) => {
    const graph = 'postgres://user:fixture-password@db.example/team?schema=graph'; // ggignore: synthetic credential
    const args = ['--db', graph, 'search', 'needle'];
    const text = kind === 'capped' ? (await execCapped('wicked-estate', args)).stdout : (await execHeadBytes('wicked-estate', args, 8192)).toString();
    expect(JSON.parse(text)).toMatchObject({ args: ['search', 'needle'], graph, runtime: null, url: graph });
    expect(JSON.stringify(JSON.parse(text).args)).not.toMatch(/postgres:\/\/|fixture-password/);
  });
  it.each(['--help', '-h', '--version', '-V'])('does not add store arguments to metadata %s', async (flag) => {
    const out = JSON.parse((await execCapped('wicked-estate', [flag])).stdout);
    expect(out.args).toEqual([flag]);
    expect(out.runtime).toBeNull();
  });
  it('inserts its default before -- and treats later --db as data', async () => {
    const out = JSON.parse((await execCapped('wicked-estate', ['search', '--', '--db', 'literal'])).stdout);
    expect(out.args).toEqual(['search', '--db', ':memory:', '--', '--db', 'literal']);
    expect(out.graph).toBe(':memory:');
  });
  it('refuses missing or empty db values and mirrors MCP last-pair selection', async () => {
    for (const args of [['--db'], ['--db', ''], ['--db=']]) await expect(execCapped('wicked-estate', args)).rejects.toThrow(/--db.*value/);
    const out = JSON.parse((await execCapped('wicked-estate-mcp', ['--db', '/one', '--db', '/two'])).stdout);
    expect(out.graph).toBe('/two');
  });
  it('recognizes a normalized override even with a trimmed child environment', () => {
    vi.stubEnv('WICKED_ESTATE_BIN', './tools/custom-estate');
    expect(childEnvFor(resolve('tools/custom-estate'), { WICKED_RUNTIME: 'team' })['WICKED_RUNTIME']).toBeUndefined();
  });
  it('recognizes an override whose env key uses Windows-style casing', () => {
    expect(childEnvFor('/tools/custom-estate', { wicked_estate_bin: '/tools/custom-estate', WICKED_RUNTIME: 'team' })['WICKED_RUNTIME']).toBeUndefined();
  });
  it('keeps the CLI --db=value spelling and matching environment', async () => {
    const args = ['--db=/graphs/chosen.db', 'stats'];
    expect(JSON.parse((await execCapped('wicked-estate', args)).stdout)).toMatchObject({ args, graph: '/graphs/chosen.db', runtime: null });
  });
  it('never leaves a PG graph in metadata arguments, including --db=value', async () => {
    const graph = 'postgres://user:fixture-password@db.example/team?schema=graph'; // ggignore: synthetic credential
    const out = JSON.parse((await execCapped('wicked-estate', [`--db=${graph}`, '--help'])).stdout);
    expect(out.args).toEqual(['--help']);
    expect(out.url).toBe(graph);
  });
  it.each(['upper', 'leading', 'trailing'] as const)('keeps a formatted PG URL out of argv: %s', async (format) => {
    const graph = 'postgres://user:fixture-password@db.example/team?schema=graph'; // ggignore: synthetic credential
    const supplied = format === 'upper' ? graph.replace('postgres:', 'POSTGRES:') : format === 'leading' ? ` ${graph}` : `${graph}\n`;
    const call = execCapped('wicked-estate', ['--db', supplied, 'stats']);
    if (format === 'upper') {
      await expect(call).rejects.toThrow(/lowercase/);
      expect(cp.execFile).not.toHaveBeenCalled();
    } else {
      expect(JSON.parse((await call).stdout)).toMatchObject({ args: ['stats'], graph, url: graph, runtime: null });
    }
  });
  it('profiles Garden indexing after generic boot-store restoration without adding Estate CLI flags', async () => {
    const args = ['run', 'scripts/learn/index.py', '--repo', '/repo'];
    const out = await defaultExec('garden-launcher', args, { env: process.env, timeoutMs: 2000, estateGraph: ':memory:' });
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({ args, graph: ':memory:', runtime: null, url: null, memory: process.env['WICKED_MEMORY_DB'] });
  });
});
