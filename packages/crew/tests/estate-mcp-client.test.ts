// Unit tests for the estate-MCP proposal-queue client (DES-MEM-FACETED-001 §5.0).
//
// These run against a FAKE estate-mcp: a tiny CommonJS node script (written to a temp dir) that
// speaks the same newline-delimited JSON-RPC 2.0 framing as `wicked-estate-mcp` — it logs every
// frame it receives to a file (so the test can assert the exact handshake) and answers `tools/call`
// per a mode arg. The client's spawn seam is injected to run that script, so no real binary is
// needed. Mirrors the spawned-subprocess pattern in mcp-server.test.ts.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  callEstateTool,
  EstateMcpError,
  EstateStartupTimeout,
  estateMcpExe,
  memoryStoreIsolationNotice,
  estateStoresEnv,
  resolveMemoryDb,
  resolveMemoryDbPath,
} from '../src/core/estate-mcp-client.js';
import { replaceSource } from '../src/knowledge/estate-write.js';
import { crewStateHome, defaultStateHome, isDefaultStateHome, setCrewStateHome } from '../src/projects/state-home.js';
import { useUnconfiguredTempHome } from './setup/temp-home.js';
import { removeScratch } from './setup/scratch.js';

// A fake estate-mcp server. argv: [logPath, mode]. Modes: 'ok' (mcp result), 'rpcerror' (JSON-RPC
// error), 'exit' (die on tools/call without answering). Logs every received frame as NDJSON.
const FAKE_SERVER = `
const fs = require('fs');
const readline = require('readline');
const [, , logPath, mode, result] = process.argv;
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  const t = line.trim();
  if (t === '') return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  fs.appendFileSync(logPath, JSON.stringify(msg) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'wicked-estate', version: 'fake' } } });
    return;
  }
  if (msg.method === 'tools/call') {
    if (mode === 'result') {
      send({ jsonrpc: '2.0', id: msg.id, result: JSON.parse(result) });
      return;
    }
    if (mode === 'exit') { process.exit(0); return; }
    if (mode === 'rpcerror') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'boom from estate' } });
      process.exit(0);
      return;
    }
    // mode 'ok': echo an MCP tool-result envelope carrying a JSON string, like the real server.
    const payload = { proposals: [
      { id: 'p1', kind_type: 'memory', payload: { content: 'x' }, facets: { cli: 'codex' },
        provenance: {}, state: 'pending', created_at: 1 },
    ], _echo: { name: msg.params && msg.params.name, arguments: msg.params && msg.params.arguments } };
    send({ jsonrpc: '2.0', id: msg.id, result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false } });
    process.exit(0);
    return;
  }
  // notifications/initialized and anything else: no response.
});
`;

interface Fixture {
  scriptPath: string;
  logPath: string;
  dir: string;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'estate-mcp-fake-'));
  const scriptPath = join(dir, 'fake-estate-mcp.cjs');
  const logPath = join(dir, 'frames.ndjson');
  writeFileSync(scriptPath, FAKE_SERVER);
  writeFileSync(logPath, '');
  return { scriptPath, logPath, dir };
}

function spawnFake(fx: Fixture, mode: 'ok' | 'rpcerror' | 'exit' | 'result', result: unknown = {}): () => ChildProcess {
  return () =>
    spawn(process.execPath, [fx.scriptPath, fx.logPath, mode, JSON.stringify(result)], { stdio: ['pipe', 'pipe', 'pipe'] });
}

function readFrames(logPath: string): Array<Record<string, unknown>> {
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('callEstateTool', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) removeScratch(d);
  });

  it('ends a stalled handshake and omits the child diagnostics', async () => {
    const stalled = spawn(process.execPath, ['-e', 'console.error("private test detail");setInterval(()=>{}, 10000)'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const call = callEstateTool('memory.list', {}, { spawn: () => stalled, startupTimeoutMs: 200 });
    await expect(call).rejects.toBeInstanceOf(EstateStartupTimeout);
    await expect(call).rejects.not.toThrow(/private test detail/);
    expect(stalled.killed).toBe(true);
  });

  it('leaves the full tool deadline intact once the handshake succeeds', async () => {
    const program = [
      'console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { capabilities: {} } }));',
      'setTimeout(() => console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "[]" }] } })), 1200);',
    ].join('\n');
    const io = { spawn: () => spawn(process.execPath, ['-e', program], { stdio: 'pipe' }), startupTimeoutMs: 1000, timeoutMs: 4000 };
    await expect(callEstateTool('memory.list', {}, io)).resolves.toEqual([]);
  });

  it('performs the initialize→initialized→tools/call handshake and returns the unwrapped tool result', async () => {
    const fx = makeFixture();
    dirs.push(fx.dir);

    const result = (await callEstateTool(
      'proposal.list',
      { kind_type: 'memory', state: 'pending' },
      { spawn: spawnFake(fx, 'ok'), timeoutMs: 5000 },
    )) as { proposals: unknown[]; _echo: { name: string; arguments: unknown } };

    // The MCP tool-result envelope was unwrapped (result.content[0].text → parsed JSON).
    expect(Array.isArray(result.proposals)).toBe(true);
    expect((result.proposals[0] as { id: string }).id).toBe('p1');
    // The tool name + arguments reached the server verbatim.
    expect(result._echo.name).toBe('proposal.list');
    expect(result._echo.arguments).toEqual({ kind_type: 'memory', state: 'pending' });

    // The handshake was exactly initialize → notifications/initialized → tools/call.
    const frames = readFrames(fx.logPath);
    expect(frames).toHaveLength(3);

    const init = frames[0]!;
    expect(init['method']).toBe('initialize');
    const initParams = init['params'] as { protocolVersion: string; clientInfo: { name: string; version: unknown } };
    expect(initParams.protocolVersion).toBe('2024-11-05');
    expect(initParams.clientInfo.name).toBe('wicked-crew');
    expect(typeof initParams.clientInfo.version).toBe('string');

    const initialized = frames[1]!;
    expect(initialized['method']).toBe('notifications/initialized');
    expect(initialized['id']).toBeUndefined(); // a notification carries no id

    const call = frames[2]!;
    expect(call['method']).toBe('tools/call');
    expect(call['params']).toEqual({ name: 'proposal.list', arguments: { kind_type: 'memory', state: 'pending' } });
  });

  it('surfaces a JSON-RPC error from the tool call as EstateMcpError (with the code)', async () => {
    const fx = makeFixture();
    dirs.push(fx.dir);

    await expect(
      callEstateTool('proposal.approve', { id: 'p1' }, { spawn: spawnFake(fx, 'rpcerror'), timeoutMs: 5000 }),
    ).rejects.toMatchObject({ name: 'EstateMcpError', code: -32603, message: 'boom from estate' });
  });

  it('unwraps the captured estate 0.35.3 replace_source success envelope (crew#1524)', async () => {
    const fx = makeFixture();
    dirs.push(fx.dir);
    const result = {
      content: [{
        type: 'text',
        text: '{"docs":1,"generation":1,"links":{"cleanup":null,"stale_removed":0,"written":0},"orphaned_edges":{"count":0,"edges":[]},"sections":1,"sourceId":"src-1","tombstoned":{"doc_count":0,"docs":[],"nodes":0}}',
      }],
      isError: false,
    };
    await expect(callEstateTool('knowledge.replace_source', {}, { spawn: spawnFake(fx, 'result', result) })).resolves.toEqual({
      docs: 1, generation: 1, links: { cleanup: null, stale_removed: 0, written: 0 },
      orphaned_edges: { count: 0, edges: [] }, sections: 1, sourceId: 'src-1',
      tombstoned: { doc_count: 0, docs: [], nodes: 0 },
    });
  });

  it.each([
    "replace_source committed nothing and tombstoned nothing (any link rows it staged stay hidden, and the source's next generation deletes them): invalid argument: generation 1 is older than the stored generation 2 for source src-1",
    "replace_source committed nothing and tombstoned nothing (any link rows it staged stay hidden, and the source's next generation deletes them): storage error: database is locked",
  ])('reports the estate 0.35.3 refusal itself: %s', async (firstLine) => {
    const fx = makeFixture();
    dirs.push(fx.dir);
    const result = { content: [{ type: 'text', text: `${firstLine}\nAdditional diagnostic body` }], isError: true };
    const err = await callEstateTool('knowledge.replace_source', {}, { spawn: spawnFake(fx, 'result', result) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EstateMcpError);
    expect((err as EstateMcpError).message.length).toBeLessThanOrEqual(200);
    expect((err as EstateMcpError).message).toContain(firstLine.slice(-70));
    expect((err as EstateMcpError).message).not.toContain('not JSON');
    expect((err as EstateMcpError).refusal).toBe(firstLine);
  });

  it('preserves the message from a JSON isError payload', async () => {
    const fx = makeFixture();
    dirs.push(fx.dir);
    const result = { content: [{ type: 'text', text: '{"message":"estate refused this generation"}' }], isError: true };
    await expect(callEstateTool('knowledge.replace_source', {}, { spawn: spawnFake(fx, 'result', result) }))
      .rejects.toMatchObject({ name: 'EstateMcpError', message: 'estate refused this generation', refusal: 'estate refused this generation' });
  });

  it('keeps the terminal cause of a long estate refusal in the bounded display message', async () => {
    const fx = makeFixture();
    dirs.push(fx.dir);
    // Estate 0.35.3 knowledge.replace_source's captured refusal (same wire shape as above).
    const refusal = "replace_source committed nothing and tombstoned nothing (any link rows it staged stay hidden, and the source's next generation deletes them): invalid argument: generation 1 is older than the stored generation 2 for source src-1";
    const result = { content: [{ type: 'text', text: refusal }], isError: true };
    const err = await callEstateTool('knowledge.replace_source', {}, { spawn: spawnFake(fx, 'result', result) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EstateMcpError);
    expect((err as EstateMcpError).message).toContain('replace_source committed nothing');
    expect((err as EstateMcpError).message).toContain('older than the stored generation 2');
    expect((err as EstateMcpError).message.length).toBeLessThanOrEqual(200);
    expect((err as EstateMcpError).refusal).toBe(refusal);
  });

  it.each([
    {
      name: 'retries the captured estate 0.35.3 lock refusal', isError: true, retry: true,
      firstLine: "replace_source committed nothing and tombstoned nothing (any link rows it staged stay hidden, and the source's next generation deletes them): storage error: database is locked",
    },
    { name: 'does not retry non-error text mentioning a lock', isError: false, retry: false, firstLine: 'database is locked' },
    { name: 'retries a refusal whose lock cause is past the display cap', isError: true, retry: true, firstLine: `${'long context '.repeat(20)}storage error: database is locked` },
    { name: 'does not classify a lock mentioned only after the refusal\'s first line', isError: true, retry: false, firstLine: 'invalid argument: generation is older' },
  ])('$name through the parser and writer', async ({ firstLine, isError, retry }) => {
    const fx = makeFixture();
    dirs.push(fx.dir);
    const errors: EstateMcpError[] = [];
    let attempts = 0;
    const call = vi.fn(async (tool: string, args: Record<string, unknown>) => {
      const result = ++attempts <= 2
        ? { content: [{ type: 'text', text: `${firstLine}\nAdditional diagnostics: database is locked` }], isError }
        : { content: [{ type: 'text', text: '{"docs":1}' }], isError: false };
      try {
        return await callEstateTool(tool, args, { spawn: spawnFake(fx, 'result', result) });
      } catch (err) {
        expect(err).toBeInstanceOf(EstateMcpError);
        errors.push(err as EstateMcpError);
        throw err;
      }
    });
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const args = { sourceId: 'src-1', generation: 1, docs: [] };
    const answer = await replaceSource(call, args, { sleep }).catch((err: unknown) => err);
    if (retry) expect(answer).toEqual({ docs: 1 });
    else expect(answer).toBe(errors[0]);
    expect(call).toHaveBeenCalledTimes(retry ? 3 : 1);
    expect(sleep.mock.calls).toEqual(retry ? [[250], [1_000]] : []);
    expect(errors).toHaveLength(retry ? 2 : 1);
    for (const err of errors) {
      expect(err.refusal).toBe(isError ? firstLine : undefined);
      expect(err.message).toContain(firstLine.slice(-50));
      expect(err.message.replace(/^estate-mcp knowledge\.replace_source answered text, not JSON: /, '').length).toBeLessThanOrEqual(200);
      if (!isError) expect(err.message).toMatch(/^estate-mcp knowledge\.replace_source answered text, not JSON:/);
    }
    for (const [tool, sent] of call.mock.calls) {
      expect(tool).toBe('knowledge.replace_source');
      expect(sent).toBe(args);
    }
  });

  it.each(['Unexpected answer', 'x'.repeat(240)])('reports only the capped first line of non-error text', async (firstLine) => {
    const fx = makeFixture();
    dirs.push(fx.dir);
    const result = { content: [{ type: 'text', text: `${firstLine}\r\nAdditional diagnostic body` }], isError: false };
    const err = await callEstateTool('knowledge.replace_source', {}, { spawn: spawnFake(fx, 'result', result) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EstateMcpError);
    expect((err as Error).message).toMatch(/^estate-mcp knowledge\.replace_source answered text, not JSON:/);
    expect((err as Error).message).toContain(firstLine.slice(-50));
    expect((err as Error).message).not.toContain('Additional diagnostic body');
    expect((err as Error).message.replace(/^estate-mcp knowledge\.replace_source answered text, not JSON: /, '').length).toBeLessThanOrEqual(200);
  });

  it('rejects (EstateMcpError) when the server exits before answering', async () => {
    const fx = makeFixture();
    dirs.push(fx.dir);

    const err = await callEstateTool(
      'proposal.reject',
      { id: 'p1' },
      { spawn: spawnFake(fx, 'exit'), timeoutMs: 5000 },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EstateMcpError);
    expect((err as EstateMcpError).message).toMatch(/exited before answering proposal\.reject/);
    expect((err as EstateMcpError).spawnCode).toBeUndefined();
  });

  it('a server that exits without reading a large call is a rejected call, never an unhandled EPIPE (codex r3)', async () => {
    // The describe projector writes whole source generations (megabytes) into estate's stdin; a server that dies at
    // start-up used to make stdin emit an unhandled 'error' and take the daemon down.
    const big = { sourceId: 's', generation: 1, docs: [{ key: 'k', sections: [{ key: 'c', text: 'x'.repeat(4 * 1024 * 1024) }] }] };
    const err = await callEstateTool(
      'knowledge.replace_source',
      big,
      { spawn: () => spawn(process.execPath, ['-e', 'process.stdin.destroy(); process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] }), timeoutMs: 10_000 },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EstateMcpError);
    expect((err as EstateMcpError).message).toMatch(/stopped reading its input|exited before answering/);
  });

  it('carries the OS code when the server cannot be spawned at all (crew#1213)', async () => {
    const err = await callEstateTool(
      'memory.coverage',
      {},
      { spawn: () => spawn(join(tmpdir(), 'definitely-not-here', 'wicked-estate-mcp'), [], { stdio: ['pipe', 'pipe', 'pipe'] }), timeoutMs: 5000 },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EstateMcpError);
    expect((err as EstateMcpError).message).toMatch(/^failed to spawn wicked-estate-mcp: /);
    expect((err as EstateMcpError).spawnCode).toBe('ENOENT');
    expect((err as EstateMcpError).code).toBeUndefined();
  });
});

describe('resolveMemoryDbPath', () => {
  const scratch: string[] = [];
  // crew#986: a temp HOME per test and no configured state home; the armed one is restored after.
  useUnconfiguredTempHome();
  afterEach(() => {
    for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('honors WICKED_MEMORY_DB when set', () => {
    expect(resolveMemoryDbPath({ WICKED_MEMORY_DB: '/custom/mem.db' })).toBe('/custom/mem.db');
  });
  it.each(['leading', 'trailing'] as const)('normalizes explicit Postgres domain pins: %s', (format) => {
    const pin = 'postgresql://db.example/team?schema=domain';
    const supplied = format === 'leading' ? ` ${pin}` : `${pin}\n`;
    const env = { WICKED_MEMORY_DB: supplied, WICKED_KNOWLEDGE_DB: supplied, WICKED_XEDGE_DB: supplied };
    expect(resolveMemoryDb(env)).toEqual({ path: pin, source: 'explicit' });
    expect(estateStoresEnv(env)).toEqual({ WICKED_MEMORY_DB: pin, WICKED_KNOWLEDGE_DB: pin, WICKED_XEDGE_DB: pin });
  });
  it('preserves whitespace in explicit local filenames', async () => {
    const pin = ' local memory.db ';
    const env = { WICKED_MEMORY_DB: pin, WICKED_KNOWLEDGE_DB: pin, WICKED_XEDGE_DB: pin };
    const { estateChildEnv } = await import('../src/core/governance-store.js');
    expect(resolveMemoryDbPath(env)).toBe(pin);
    expect(estateChildEnv(env)).toMatchObject(env);
  });
  it('falls back to ${WICKED_HOME}/memory.db', () => {
    expect(resolveMemoryDbPath({ WICKED_HOME: '/opt/wk' })).toBe(join('/opt/wk', 'memory.db'));
  });
  it('defaults to ~/.wicked/memory.db when neither is set', () => {
    const p = resolveMemoryDbPath({});
    expect(p.endsWith(join('.wicked', 'memory.db'))).toBe(true);
  });

  // ── F5 (ship-proof C7) — THE MEMORY STORE FOLLOWS `--db` LIKE EVERY OTHER STORE ──────────────
  //
  // A brand-new state home on a free port (`--db <scratch>/core.db`) showed 596 of the operator's
  // real memories on Steering → Memories, and a Retire click there would have erased a row from
  // their store. Every other durable store resolves through `crewStateHome()`; memory resolved
  // from `homedir()` unconditionally — the crew#330/#351/#353 escape, a fourth time.
  //
  // The DEFAULT state home deliberately keeps `~/.wicked/memory.db`: that file is not crew's
  // private store, it is the operator's global one — the estate MCP's own default and what
  // garden's `mem` skills read. Moving the default daemon off it would split a single-state-home
  // user's memories from their own CLI. So isolation is keyed on "is this the default daemon".
  it('an ISOLATED state home gets its OWN memory store — two state homes never share one', () => {
    setCrewStateHome('/scratch/rig-a');
    const a = resolveMemoryDbPath({});
    setCrewStateHome('/scratch/rig-b');
    const b = resolveMemoryDbPath({});

    // Under `mcp/`, not the top level: the top level of the state home is core's embedded Read-fence
    // registry, and an unregistered top-level `memory.db` would refuse every governed run at intake
    // on the released engine — worse than the defect, and exactly on these state homes.
    expect(a).toBe(join('/scratch/rig-a', 'mcp', 'memory.db'));
    expect(b).toBe(join('/scratch/rig-b', 'mcp', 'memory.db'));
    expect(a).not.toBe(b);
    // The C7 signature: both resolved to the operator's host-global store.
    for (const p of [a, b]) expect(p.endsWith(join('.wicked', 'memory.db'))).toBe(false);
    // And the path is INSIDE the state home — a registered, worker-denied subtree of it.
    for (const [home, p] of [['/scratch/rig-a', a], ['/scratch/rig-b', b]] as const) {
      expect(p.startsWith(join(home, 'mcp'))).toBe(true);
    }
  });

  it('an isolated state home ignores WICKED_HOME — that names the GLOBAL store, not this daemon', () => {
    setCrewStateHome('/scratch/rig-a');
    expect(resolveMemoryDbPath({ WICKED_HOME: '/opt/wk' })).toBe(join('/scratch/rig-a', 'mcp', 'memory.db'));
  });

  it('WICKED_MEMORY_DB still outranks the state home — the explicit instruction is the specific one', () => {
    setCrewStateHome('/scratch/rig-a');
    expect(resolveMemoryDbPath({ WICKED_MEMORY_DB: '/custom/mem.db' })).toBe('/custom/mem.db');
  });

  // DES-KNOWLEDGE-DATA-001 §4.1: crew now WRITES source structure into the knowledge store, so a rig or a test
  // daemon must never reach the operator's global one; the default daemon keeps estate's default (garden's CLI).
  it('the knowledge store takes the same ladder: an isolated home its own, the default home and an explicit pin estate\'s', async () => {
    const { estateRelayEnv } = await import('../src/mcp/estate-relay.js');
    const memory = { WICKED_MEMORY_DB: resolveMemoryDbPath({}) };
    expect(estateStoresEnv({})).toEqual(memory);
    for (const [key, file] of [['WICKED_KNOWLEDGE_DB', 'knowledge.db'], ['WICKED_XEDGE_DB', 'xedge.db']] as const) {
      expect(estateStoresEnv({ [key]: '', WICKED_HOME: '/opt/wk' })[key]).toBe(join('/opt/wk', file));
      expect(estateStoresEnv({ [key]: '' })[key]).toBe(join(homedir(), '.wicked', file));
    }
    setCrewStateHome('/scratch/rig-a');
    for (const [key, file] of [['WICKED_KNOWLEDGE_DB', 'knowledge.db'], ['WICKED_XEDGE_DB', 'xedge.db']] as const) {
      expect(estateStoresEnv({ [key]: '' })[key]).toBe(join('/scratch/rig-a', 'mcp', file));
      expect(estateStoresEnv({})[key]).toBe(join('/scratch/rig-a', 'mcp', file));
      expect(estateStoresEnv({ [key]: '/custom/k.db' })[key]).toBeUndefined();
      const scope = { unit: { runId: 'r', ord: 1, attempt: 1, phase: 'unit-1', seat: 'pi' }, projectId: null, repoId: null, codeGraphDb: null };
      expect(estateRelayEnv(scope, {})[key]).toBe(join('/scratch/rig-a', 'mcp', file));
      expect(estateRelayEnv(scope, { [key]: '/custom/k.db' })[key]).toBe('/custom/k.db');
    }
    expect(estateStoresEnv({})['WICKED_MEMORY_DB']).toBe(join('/scratch/rig-a', 'mcp', 'memory.db'));
    expect(estateStoresEnv({ WICKED_MEMORY_DB: '/custom/m.db' })['WICKED_MEMORY_DB']).toBe('/custom/m.db');
  });

  // codex review of this PR, MEDIUM: an operator who has always run ONE daemon on a CUSTOM --db
  // lands on the isolated arm and sees an empty store. Nothing distinguishes them from a throwaway
  // test daemon, so there is no signal to adopt the global store on — and adopting it is the
  // defect. The choice is: isolate, and SAY SO, once.
  it('an isolated daemon with no store of its own NAMES the global store it is not reading', () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-f5-'));
    scratch.push(root);
    const stateHome = join(root, 'state-home');
    const globalHome = join(root, 'global');
    mkdirSync(join(stateHome, 'mcp'), { recursive: true });
    mkdirSync(globalHome, { recursive: true });
    writeFileSync(join(globalHome, 'memory.db'), 'SQLite format 3\0');
    setCrewStateHome(stateHome);

    expect(resolveMemoryDb({ WICKED_HOME: globalHome })).toEqual({
      path: join(stateHome, 'mcp', 'memory.db'),
      source: 'state-home',
    });
    const notice = memoryStoreIsolationNotice({ WICKED_HOME: globalHome });
    expect(notice).not.toBeNull();
    expect(notice).toContain(join(stateHome, 'mcp', 'memory.db'));
    expect(notice).toContain(join(globalHome, 'memory.db'));
    expect(notice).toContain('no run of this daemon can see or retire those memories');
    expect(notice).toContain(`WICKED_MEMORY_DB=${join(globalHome, 'memory.db')}`);

    // Nothing to say once this daemon has a store of its own …
    writeFileSync(join(stateHome, 'mcp', 'memory.db'), 'SQLite format 3\0');
    expect(memoryStoreIsolationNotice({ WICKED_HOME: globalHome })).toBeNull();
    // … nor when the operator named a store explicitly …
    rmSync(join(stateHome, 'mcp', 'memory.db'));
    expect(memoryStoreIsolationNotice({ WICKED_HOME: globalHome, WICKED_MEMORY_DB: '/x/mem.db' })).toBeNull();
    // … nor when there is no global store to have been using.
    rmSync(join(globalHome, 'memory.db'));
    expect(memoryStoreIsolationNotice({ WICKED_HOME: globalHome })).toBeNull();
    // … nor on the default daemon, which reads the global store.
    setCrewStateHome(undefined);
    expect(memoryStoreIsolationNotice({ WICKED_HOME: globalHome })).toBeNull();
  });

  it('isDefaultStateHome recognizes symlinks, alias spellings and a default home that does not exist yet', () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-f5-'));
    scratch.push(root);
    const home = process.env['HOME'];
    const profile = process.env['USERPROFILE'];
    const armed = crewStateHome();
    const fake = join(root, 'fake-home');
    const defaultHome = join(fake, '.wicked-crew');
    mkdirSync(defaultHome, { recursive: true });
    try {
      process.env['HOME'] = fake;
      process.env['USERPROFILE'] = fake;
      const link = join(root, 'alias');
      symlinkSync(defaultHome, link, 'dir');
      setCrewStateHome(link);
      expect(isDefaultStateHome()).toBe(true);
      setCrewStateHome(join(fake, '.', '.wicked-crew', ''));
      expect(isDefaultStateHome()).toBe(true);
      rmSync(defaultHome, { recursive: true });
      // Not created yet, reached through a linked parent: the deepest existing ancestor is resolved.
      const homeLink = join(root, 'home-link');
      symlinkSync(fake, homeLink, 'dir');
      setCrewStateHome(join(homeLink, '.wicked-crew'));
      expect(isDefaultStateHome()).toBe(true);
      const other = mkdtempSync(join(root, 'other-'));
      setCrewStateHome(other);
      expect(isDefaultStateHome()).toBe(false);
    } finally {
      if (home === undefined) delete process.env['HOME'];
      else process.env['HOME'] = home;
      if (profile === undefined) delete process.env['USERPROFILE'];
      else process.env['USERPROFILE'] = profile;
      setCrewStateHome(armed);
    }
  });

  it('the DEFAULT state home keeps the operator global store — a single-state-home user loses nothing', () => {
    setCrewStateHome(defaultStateHome(homedir()));
    expect(resolveMemoryDbPath({})).toBe(join(homedir(), '.wicked', 'memory.db'));
    // A relative/unnormalised spelling of the same directory is the same daemon.
    setCrewStateHome(join(homedir(), '.wicked-crew', '.', ''));
    expect(resolveMemoryDbPath({})).toBe(join(homedir(), '.wicked', 'memory.db'));
  });
});

describe('estateMcpExe', () => {
  it('defaults to wicked-estate-mcp', () => {
    expect(estateMcpExe({})).toBe('wicked-estate-mcp');
  });
  it('honors WICKED_ESTATE_MCP_EXE', () => {
    expect(estateMcpExe({ WICKED_ESTATE_MCP_EXE: '/bin/fake' })).toBe('/bin/fake');
  });
});
