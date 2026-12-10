import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { probeEstate } from '../src/api/system-snapshot.js';
import { callEstateTool, EstateMcpError, estateErrorSummary, redactPostgresUrls } from '../src/core/estate-mcp-client.js';
import { estateGraphSpec, estateRepoKey } from '../src/core/governance-store.js';
import { defaultEstateInvoker, EstateRelay, type EstateUnitScope } from '../src/mcp/estate-relay.js';

const scope: EstateUnitScope = {
  unit: { runId: 'r', ord: 1, attempt: 1, phase: 'code', seat: 'codex' },
  projectId: 'p', repoId: 'a', codeGraphDb: ':memory:',
};
// Synthetic credential, deliberately containing an RFC3986 user-info subdelimiter.
const spec = "postgres://user:fixture'password@db.example/team?schema=memory"; // ggignore
const cause = 'Postgres support is not compiled in';
function answer(result: unknown): ChildProcess {
  const frame = JSON.stringify({ jsonrpc: '2.0', id: 2, ...result as object });
  return spawn(process.execPath, ['-e', `process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(frame + '\n')}));`], { stdio: ['pipe', 'pipe', 'pipe'] });
}
const refusal = (text: string) => ({ result: { content: [{ type: 'text', text }], isError: true } });

describe('Estate profile review regressions', () => {
  it.each(['C:/repos/a', 'C:\\repos\\a', 'file:/repos/a', 'file:///repos/a'])('never derives a remote identity from %s', (remote) => {
    expect(estateRepoKey(remote)).toBeNull();
  });
  it.each(['https://github.com/OWNER/Repo.GIT', 'git@github.com:owner/repo.git', 'git+ssh://git@github.com/Owner/Repo', 'ssh+git://git@github.com/Owner/Repo'])('uses the shared forge identity for %s', (remote) => {
    expect(estateRepoKey(remote)).toBe('github.com/owner/repo');
  });
  it('keeps generic SSH account, relative versus absolute path and transport identity', () => {
    const keys = ['alice@host.example:repo', 'bob@host.example:repo', 'ssh://alice@host.example/repo', 'https://host.example/repo'].map(estateRepoKey);
    expect(new Set(keys).size).toBe(4);
    expect(keys.every(Boolean)).toBe(true);
    expect(estateRepoKey('git+ssh://alice@host.example/repo')).toBe(keys[2]);
  });
  it('drops https credentials from identity without exposing them', () => {
    expect(estateRepoKey('https://fixture-token@github.com/Owner/Repo.git')).toBe('github.com/owner/repo'); // ggignore
  });
  it.each(['postgresql:///team?host=%2Fvar%2Frun', 'postgres://host1:5432,host2:5433/team?application_name=hello%20world'])('preserves libpq URL bytes when appending a schema: %s', (url) => {
    expect(estateGraphSpec(url, 'org/a-b')).toBe(`${url}&schema=estate_graph__org_a_b_75b67ba1`);
  });
  it.each(['postgresql:///team?%73chema=explicit', 'postgres://host1,host2/team?schema=one&schema=two'])('preserves explicit libpq schemas without a repo lookup: %s', async (url) => {
    const repoRemote = vi.fn(async () => null);
    const relay = new EstateRelay({ resolver: () => async () => JSON.stringify({ ...scope, codeGraphDb: url }), repoRemote });
    expect((await relay.resolve('token'))?.codeGraphDb).toBe(url);
    expect(repoRemote).not.toHaveBeenCalled();
    expect(estateGraphSpec(url)).toBe(url);
  });
  it('refuses a fragment and a missing registry remote', () => {
    expect(() => estateGraphSpec('postgres://db/team#fragment', 'org/a-b')).toThrow(/fragment/);
    expect(() => estateGraphSpec('postgres://db/team', estateRepoKey(null))).toThrow(/canonical git remote/);
  });
  it('uses Rust Unicode White_Space, not JS trim, before hashing', () => {
    expect(estateGraphSpec('postgres://db/team', '\u0085org/a-b\u0085')).toBe(estateGraphSpec('postgres://db/team', 'org/a-b'));
    expect(estateGraphSpec('postgres://db/team', '\ufefforg/a-b')).not.toBe(estateGraphSpec('postgres://db/team', 'org/a-b'));
  });
  it('keeps a long schema within 63 bytes and trims a truncated trailing underscore', () => {
    const url = estateGraphSpec('postgres://db/team', 'x'.repeat(39) + '/y'.repeat(150));
    const schema = new URL(url).searchParams.get('schema')!;
    expect(schema).toMatch(/^estate_graph__x{39}_[a-f0-9]{8}$/);
    expect(Buffer.byteLength(schema)).toBeLessThanOrEqual(63);
  });
  it('redacts both raw and normalized configured Postgres pins', () => {
    const pin = 'postgres://db.example/team?schema=domain&application_name=two words';
    const env = { WICKED_MEMORY_DB: ` ${pin}\n` };
    expect(redactPostgresUrls(`open ${pin}; raw ${env.WICKED_MEMORY_DB}`, env)).toBe('open [configured Postgres store]; raw [configured Postgres store]');
  });
  it('redacts an apostrophe-bearing URL and flattens whitespace before the 200-character cap', () => {
    const summary = estateErrorSummary(`opening ${spec}\n${' '.repeat(300)}${cause}`);
    expect(summary).not.toContain('password');
    expect(summary).not.toContain('db.example');
    expect(summary).toBe(`opening [configured Postgres store] ${cause}`);
  });
  it('retains multiline tool refusal causes and redacts the classifier first line', async () => {
    const text = `opening ${spec}\nCaused by:\n${cause}`;
    const err = await callEstateTool('memory.coverage', {}, { spawn: () => answer(refusal(text)) }).catch((e: unknown) => e) as EstateMcpError;
    expect(err.message).toContain(cause);
    expect(err.message).not.toContain('password');
    expect(err.refusal).not.toContain('password');
    expect(err.refusal).not.toContain(cause);
  });
  it('waits for startup stderr after EPIPE instead of losing the store cause', async () => {
    const child = new EventEmitter() as ChildProcess;
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    const call = callEstateTool('memory.coverage', {}, { spawn: () => child, timeoutMs: 500 });
    child.stdin!.emit('error', new Error('write EPIPE'));
    child.stderr!.emit('data', `WICKED_RUNTIME=team: wicked-estate-mcp cannot serve a Postgres store yet\n${cause}`);
    child.emit('close', 1);
    await expect(call).rejects.toThrow(cause);
  });
  it('reports the real current-MCP PG startup refusal with a large queued request', async () => {
    const text = 'WICKED_RUNTIME=team: wicked-estate-mcp cannot serve a Postgres store yet — the MCP async graph path and the memory/knowledge stores are SQLite-only today.';
    await expect(callEstateTool('memory.coverage', { queued: 'x'.repeat(1024 * 1024) }, {
      spawn: () => spawn(process.execPath, ['-e', `process.stderr.write(${JSON.stringify(text)},()=>process.exit(1));`], { stdio: ['pipe', 'pipe', 'pipe'] }), timeoutMs: 2000,
    })).rejects.toThrow(/cannot serve a Postgres store yet/);
  });
  it.each([`\n${cause}`, JSON.stringify({ message: '' }), '   '])('/system gives a nonblank full tool refusal: %s', async (text) => {
    const row = await probeEstate({ memoryStore: { path: ':memory:', source: 'explicit', notice: null }, resolvable: () => true, call: async () => refusal(text) });
    expect(row.state).toBe('down');
    expect(row.reason).toContain(text.includes(cause) ? cause : 'refused the read');
  });
  it('/system does not call a store ENOENT a missing executable', async () => {
    const row = await probeEstate({ memoryStore: { path: ':memory:', source: 'explicit', notice: null }, resolvable: () => true, call: async () => { throw new Error('open store: ENOENT missing socket'); } });
    expect(row.reason).toContain('missing socket');
    expect(row.reason).not.toContain("isn't installed");
  });
  it.each(['message', 'stderr'] as const)('/system keeps the terminal transport cause from %s', async (field) => {
    const detail = `opening memory store\nCaused by:\n${cause}`;
    const row = await probeEstate({ memoryStore: { path: ':memory:', source: 'explicit', notice: null }, resolvable: () => true, call: async () => {
      throw field === 'message' ? new Error(detail) : Object.assign(new Error('Command failed: estate'), { stderr: detail });
    } });
    expect(row.reason).toContain(cause);
  });
  it.each(['upper', 'leading', 'trailing'] as const)('/system redacts a formatted PG URL in an injected refusal: %s', async (format) => {
    const path = format === 'upper' ? spec.toUpperCase() : format === 'leading' ? ` ${spec}` : `${spec}\n`;
    const row = await probeEstate({ memoryStore: { path, source: 'explicit', notice: path }, resolvable: () => true, exists: async () => false, call: async () => refusal(cause) });
    expect(JSON.stringify(row)).not.toMatch(/password/i);
    expect(row.reason).toContain(cause);
  });
  it.each(['rpc', 'tool'] as const)('redacts %s refusal messages before returning them to a worker', async (kind) => {
    const msg = kind === 'rpc' ? { error: { code: -32603, message: `opening ${spec}: ${cause}` } } : refusal(JSON.stringify({ message: `opening ${spec}`, cause }));
    const result = await defaultEstateInvoker({ spawn: () => answer(msg) })({ tool: 'SearchEntity', args: {}, scope, timeoutMs: 2000 });
    expect(JSON.stringify(result)).not.toContain('password');
    expect(JSON.stringify(result)).not.toContain('db.example');
    expect(JSON.stringify(result)).toContain(cause);
  });
});
