// DES-SYSTEM-VIEW — the pure parts of `GET /system`: every infra state, every liveness verdict, the
// 7-day CLI fold and the governance cards over fixture stores, and the attention ordering.

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { RunHistoryUnreadable } from '../src/core/run-history.js';
import type { RecordedEvent, SessionView, SystemCli } from 'wicked-crew-api-types';

import {
  WeekFoldCache,
  weekFoldPendingNote,
  buildNeeds,
  buildClis,
  buildGovernance,
  diskRow,
  macAvailableBytes,
  foldWeek,
  gatewayName,
  judgeGaps,
  levelOf,
  livenessThresholds,
  loadRow,
  probeBroker,
  probeBus,
  probeEstate,
  estateMcpResolvable,
  probeGateway,
  probeInteractive,
  probeVault,
  powerWaitOf,
  readWeek,
  SYSTEM_STATS_RUN_CAP,
  runLiveness,
  settleWithin,
  skillsRow,
  sortRuns,
  stateHomeRow,
  stepWordsOf,
  type ExecLike,
  type RosterSeatLike,
} from '../src/api/system-snapshot.js';

const NOW = Date.UTC(2026, 9, 25, 12, 0, 0);
const DAY = 86_400_000;
const MIN = 60_000;

const never = (): Promise<never> => new Promise(() => undefined);

function view(id: string, status: string, units: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): SessionView {
  return {
    session: { id, problem: `problem ${id}`, status, clis: [], created_at: Math.floor((NOW - 2 * DAY) / 1000), ...extra },
    units,
  } as unknown as SessionView;
}

describe('settleWithin', () => {
  it('reads a hang as timeout, a throw as error, a value as ok', async () => {
    expect((await settleWithin(never, 20)).kind).toBe('timeout');
    const err = await settleWithin(() => Promise.reject(new Error('boom\nstack')), 50);
    expect(err).toMatchObject({ kind: 'error', error: 'boom' });
    expect(await settleWithin(async () => 7, 50)).toMatchObject({ kind: 'ok', value: 7 });
  });
});

describe('gateway probe', () => {
  const base = { containerFloor: true, gatewayDir: '/state/gateway', runtime: '/usr/bin/docker', timeoutMs: 50 };
  it('names the gateway exactly as the engine does (sha256 prefix of the gateway dir)', () => {
    expect(gatewayName('')).toBe('wicked-agw-e3b0c44298fc');
  });
  it('running → ok, stopped → down with a remedy', async () => {
    const calls: string[][] = [];
    const ok: ExecLike = async (_f, args) => {
      calls.push(args);
      return { stdout: 'true\n', stderr: '' };
    };
    const row = await probeGateway({ ...base, exec: ok });
    expect(row.state).toBe('ok');
    expect(calls[0]).toEqual(['container', 'inspect', '--format', '{{.State.Running}}', gatewayName('/state/gateway')]);
    const stopped = await probeGateway({ ...base, exec: async () => ({ stdout: 'false\n', stderr: '' }) });
    expect(stopped.state).toBe('down');
    expect(stopped.remedy).toMatch(/docker start/);
  });
  it('a runtime that refuses connections → down; a hang → unknown after its timeout', async () => {
    const refused = await probeGateway({ ...base, exec: async () => { throw new Error('Cannot connect to the Docker daemon at unix:///var/run/docker.sock'); } });
    expect(refused.state).toBe('down');
    // fr-privacy: a recognised daemon-down error reads a plain cause, not the raw docker line (FINDINGS C3a).
    expect(refused.reason).toBe("Docker isn't running");
    expect(refused.reason).not.toMatch(/unix:\/\//);
    const t0 = Date.now();
    const hung = await probeGateway({ ...base, exec: never });
    expect(hung.state).toBe('unknown');
    expect(hung.timeoutMs).toBe(50);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it('no container → degraded (the engine starts it); host floor → off; no runtime → down', async () => {
    expect((await probeGateway({ ...base, exec: async () => { throw new Error('Error: No such object: wicked-agw-x'); } })).state).toBe('degraded');
    // A stopped runtime whose socket is gone is the runtime down, not "no container yet".
    expect((await probeGateway({ ...base, exec: async () => { throw new Error('dial unix /var/run/docker.sock: connect: no such file or directory'); } })).state).toBe('down');
    expect((await probeGateway({ ...base, containerFloor: false, exec: never })).state).toBe('off');
    expect((await probeGateway({ ...base, runtime: null, exec: never })).state).toBe('down');
  });
});

describe('broker probe', () => {
  it('signed in → ok; refresh failing → degraded; all hung → unknown; host floor → off', async () => {
    expect((await probeBroker({ containerFloor: true, clis: ['claude', 'codex'], status: async (c) => ({ state: c === 'claude' ? 'signed_in' : 'signed_out' }) })).state).toBe('ok');
    const failing = await probeBroker({ containerFloor: true, clis: ['codex'], status: async () => ({ state: 'refresh_failing', reason: 'token revoked' }) });
    expect(failing.state).toBe('degraded');
    expect(failing.reason).toMatch(/token revoked/);
    expect((await probeBroker({ containerFloor: true, clis: ['codex'], status: never, timeoutMs: 30 })).state).toBe('unknown');
    expect(await probeBroker({ containerFloor: true, clis: ['codex'], status: async () => ({ state: 'signed_out' }) })).toMatchObject({ state: 'degraded', remedy: 'Sign a CLI in on the Helpers page.' });
    expect((await probeBroker({ containerFloor: false, clis: ['codex'], status: never })).state).toBe('off');
  });
});

describe('interactive probe', () => {
  const lock = { host: '127.0.0.1', port: 4242, pid: 1 };
  it('no lockfile → off; 200 → ok; refused → down; hang → unknown', async () => {
    expect((await probeInteractive({ roots: ['/r'], readLock: async () => null, health: never })).state).toBe('off');
    expect((await probeInteractive({ roots: ['/r'], readLock: async () => lock, health: async () => 200 })).state).toBe('ok');
    const refused = await probeInteractive({ roots: ['/r'], readLock: async () => lock, health: async () => { throw new Error('fetch failed: ECONNREFUSED'); } });
    expect(refused.state).toBe('down');
    expect(refused.reason).toMatch(/4242/);
    expect((await probeInteractive({ roots: ['/r'], readLock: async () => lock, health: never, timeoutMs: 30 })).state).toBe('unknown');
    // A lockfile read that hangs is inside the bound too (never a blocked event loop).
    expect((await probeInteractive({ roots: ['/r'], readLock: never, health: never, timeoutMs: 30 })).state).toBe('unknown');
  });
});

describe('estate, bus, vault probes', () => {
  const store = { path: '/s/memory.db', source: 'explicit', notice: null };
  it('probes a PG memory store without local stat and does not publish its credentials', async () => {
    const path = 'postgres://example:made-up-password@db.example/team?schema=memories'; // ggignore: made-up test value
    const exists = vi.fn(async () => false);
    const call = vi.fn(async () => ({ error: { code: -32603, message: `cannot open ${path}: permission denied for schema memories` } }));
    const row = await probeEstate({ memoryStore: { ...store, path }, resolvable: () => true, exists, call });
    expect(exists).not.toHaveBeenCalled();
    expect(call).toHaveBeenCalledOnce();
    expect(row.state).toBe('down');
    expect(row.reason).toContain('permission denied for schema memories');
    expect(JSON.stringify(row)).not.toContain('made-up-password');
  });
  it.each(['rpc', 'tool-text', 'tool-json', 'transport'] as const)('estate names the refused store cause for %s, even beyond the display cap', async (kind) => {
    const cause = 'permission denied for schema team_memory';
    const message = `opening the configured memory store: ${'store context '.repeat(24)}${cause}`;
    // The newline MCP client's real envelope: RPC error or content[0].text + isError;
    // plain and JSON refusals are both accepted by core/estate-mcp-client.ts.
    const call = async (): Promise<Record<string, unknown>> => {
      if (kind === 'transport') throw new Error(message);
      if (kind === 'rpc') return { jsonrpc: '2.0', id: 2, error: { code: -32603, message } };
      return { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: kind === 'tool-json' ? JSON.stringify({ message }) : message }], isError: true } };
    };
    const row = await probeEstate({ memoryStore: store, resolvable: () => true, exists: async () => true, call });
    expect(row.state).toBe('down');
    expect(row.reason).toContain(cause);
    expect(row.details?.['error']).toContain(cause);
    expect(String(row.details?.['error']).length).toBeLessThanOrEqual(200);
  });

  it('estate: one read-only call answered → ok; missing binary → down; rpc error → down; hang → unknown; no store yet → degraded (no call)', async () => {
    const answer = { result: { content: [{ text: JSON.stringify({ total: 12 }) }] } };
    const ok = await probeEstate({ memoryStore: store, resolvable: () => true, exists: async () => true, call: async () => answer });
    expect(ok.state).toBe('ok');
    expect(ok.reason).toMatch(/12 memories/);
    expect((await probeEstate({ memoryStore: store, resolvable: () => true, exists: async () => true, call: async () => { throw new Error('spawn wicked-estate-mcp ENOENT'); } })).state).toBe('down');
    expect((await probeEstate({ memoryStore: store, resolvable: () => true, exists: async () => true, call: async () => ({ error: { code: -32603, message: 'db locked' } }) })).state).toBe('down');
    expect((await probeEstate({ memoryStore: store, resolvable: () => true, exists: async () => true, call: never, timeoutMs: 30 })).state).toBe('unknown');
    let called = false;
    const none = await probeEstate({ memoryStore: store, resolvable: () => true, exists: async () => false, call: async () => { called = true; return answer; } });
    expect(none.state).toBe('degraded');
    expect(called).toBe(false);
  });
  it('estate: no binary → the not-installed row, with or without a store, before any call; binary + no store keeps "not created yet"', async () => {
    let called = false;
    const call = async (): Promise<Record<string, unknown>> => { called = true; return {}; };
    for (const present of [false, true]) {
      const row = await probeEstate({ memoryStore: store, resolvable: () => false, exists: async () => present, call });
      expect(row.state).toBe('down');
      // fr-privacy/FINDINGS B2: estate is needed to add a repository, so the row says so (not "optional").
      expect(row.reason).toMatch(/wicked-estate isn't installed/);
      expect(row.reason).toMatch(/code map/);
      expect(JSON.stringify(row)).toMatch(/npx wicked-installer install wicked-estate/);
      expect(JSON.stringify(row)).toMatch(/WICKED_ESTATE_MCP_EXE/);
      expect(JSON.stringify(row)).not.toMatch(/Nothing to fix/);
    }
    expect(called).toBe(false);
    const none = await probeEstate({ memoryStore: store, resolvable: () => true, exists: async () => false, call });
    expect(none.state).toBe('degraded');
    expect(none.reason).toMatch(/not been created yet/);
  });
  it('estateMcpResolvable: a path must be an executable file; a bare name is looked up on PATH', () => {
    expect(estateMcpResolvable({ WICKED_ESTATE_MCP_EXE: '/definitely/not/here/wicked-estate-mcp', PATH: '/usr/bin:/bin' })).toBe(false);
    expect(estateMcpResolvable({ PATH: '/definitely/not/here' })).toBe(false);
    expect(estateMcpResolvable({ WICKED_ESTATE_MCP_EXE: process.execPath, PATH: '' })).toBe(true);
  });
  it('estateMcpResolvable on Windows: .exe/.com resolve, a .cmd shim does not, PATHEXT is ignored', async () => {
    const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'estate-resolve-'));
    try {
      const put = (n: string): void => { writeFileSync(join(dir, n), ''); chmodSync(join(dir, n), 0o755); };
      const env = { PATH: dir, PATHEXT: '.CMD' };
      put('wicked-estate-mcp.cmd');
      expect(estateMcpResolvable(env, 'win32')).toBe(false);
      put('wicked-estate-mcp.exe');
      expect(estateMcpResolvable(env, 'win32')).toBe(true);
      expect(estateMcpResolvable(env, 'linux')).toBe(false);
      // An extensionless override path resolves to its .exe on Windows, as spawn does.
      expect(estateMcpResolvable({ WICKED_ESTATE_MCP_EXE: join(dir, 'wicked-estate-mcp'), PATH: '' }, 'win32')).toBe(true);
      expect(estateMcpResolvable({ WICKED_ESTATE_MCP_EXE: join(dir, 'wicked-estate-mcp'), PATH: '' }, 'linux')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('estateMcpResolvable: an empty PATH entry is the current directory, as spawn reads it', async () => {
    const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'estate-resolve-cwd-'));
    try {
      writeFileSync(join(dir, 'wicked-estate-mcp'), ''); chmodSync(join(dir, 'wicked-estate-mcp'), 0o755);
      expect(estateMcpResolvable({ PATH: ':/definitely/not/here' }, 'linux', dir)).toBe(true);
      expect(estateMcpResolvable({ PATH: '' }, 'linux', dir)).toBe(true);
      expect(estateMcpResolvable({ PATH: '/definitely/not/here' }, 'linux', dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('bus: unavailable → down; no file → down; seams off → degraded; watch down → degraded; none → off', async () => {
    const none = { unavailable: null, seamsOff: null, dbPath: null, watchBus: null, tailLagMs: null };
    expect((await probeBus({ ...none, unavailable: { reason: 'locked' } })).state).toBe('down');
    expect((await probeBus({ ...none, dbPath: '/definitely/not/here/bus.db' })).state).toBe('down');
    expect((await probeBus(none)).state).toBe('off');
    const file = new URL(import.meta.url).pathname;
    expect((await probeBus({ ...none, dbPath: file, seamsOff: { reason: 'old engine' } })).state).toBe('degraded');
    expect((await probeBus({ ...none, dbPath: file, watchBus: 'down' })).state).toBe('degraded');
    expect((await probeBus({ ...none, dbPath: file, watchBus: 'up', tailLagMs: 20 })).state).toBe('ok');
  });
  it('vault: version alone or cannot run → down; off → off; unresolvable → degraded', async () => {
    const v = { bin: '/x/wicked-vault', source: 'shipped', finding: null };
    expect((await probeVault({ vault: v, exec: async () => ({ stdout: '0.8.0\n', stderr: '' }) })).state).toBe('down');
    expect((await probeVault({ vault: v, exec: async () => { throw new Error('EACCES'); } })).state).toBe('down');
    let retained: string | undefined;
    try {
      const row = await probeVault({ vault: v, exec: (_file, _args, opts) => { retained = opts.cwd; return never(); }, timeoutMs: 30 });
      expect(row.state).toBe('down');
      expect(row.reason).toContain('processes did not stop; temporary vault retained');
    } finally {
      // This injected executor owns no process; the test can safely discard its retained directory.
      if (retained !== undefined) (await import('node:fs')).rmSync(retained, { recursive: true, force: true });
    }
    expect((await probeVault({ vault: { bin: null, source: 'off', finding: { message: 'off', remedy: 'r' } }, exec: never })).state).toBe('off');
    expect((await probeVault({ vault: { bin: null, source: 'unresolvable', finding: { message: 'gone', remedy: 'reinstall' } }, exec: never })).state).toBe('degraded');
  });
});

describe('derived rows', () => {
  it('skills, state home, disk and load map to their states', async () => {
    expect(skillsRow({ state: 'published', findings: [] }).state).toBe('ok');
    expect(skillsRow({ state: 'fallback', findings: [] }).state).toBe('degraded');
    expect(skillsRow({ state: 'blocked', findings: [{ severity: 'error', message: 'x' }] }).state).toBe('down');
    expect(skillsRow({ state: 'disabled', findings: [] }).state).toBe('off');
    expect(stateHomeRow(null).state).toBe('unknown');
    expect(stateHomeRow({ refusesLaunches: true, findings: [{ message: 'stray' }] }).state).toBe('down');
    expect(stateHomeRow({ refusesLaunches: false, findings: [] , error: null }).state).toBe('ok');
    const GiB = 2 ** 30;
    expect((await diskRow('/s', async () => ({ bavail: 1, bsize: GiB, blocks: 100 }))).state).toBe('down');
    expect((await diskRow('/s', async () => ({ bavail: 6, bsize: GiB, blocks: 100 }))).state).toBe('degraded');
    expect((await diskRow('/s', async () => ({ bavail: 60, bsize: GiB, blocks: 100 }))).state).toBe('ok');
    expect((await diskRow('/s', never, 30)).state).toBe('unknown');
  });

  it('crew#1145: the skills row says "skills: publishing" while the boot ladder runs in the background', () => {
    const row = skillsRow({ state: 'publishing', findings: [] });
    expect(row.state).toBe('degraded');
    expect(row.reason).toMatch(/^skills: publishing/);
  });

  it('crew#1145: the disk row is red BEFORE a write can fail — under 5 GiB free or over 95% used; degraded under 10 GiB or over 90% used', async () => {
    const GiB = 2 ** 30;
    const disk = async (freeGiB: number, totalGiB: number): Promise<string> =>
      (await diskRow('/s', async () => ({ bavail: freeGiB, bsize: GiB, blocks: totalGiB }))).state;
    expect(await disk(4, 1000)).toBe('down'); // under 5 GiB, whatever the size
    expect(await disk(17, 460)).toBe('down'); // the rig at the silent exit: 96% used
    expect(await disk(45, 460)).toBe('degraded'); // 90.2% used
    expect(await disk(8, 70)).toBe('degraded'); // under 10 GiB (88.6% used)
    expect(await disk(120, 1000)).toBe('ok');
    const down = await diskRow('/s', async () => ({ bavail: 3, bsize: GiB, blocks: 100 }));
    expect(down.reason).toMatch(/3 GiB free on the state-home volume \(97% used\)/);
  });

  it('operator 2026-10-29: the disk row says free now AND what macOS can make available, and the thresholds read the second', async () => {
    const GiB = 2 ** 30;
    const fs = (freeGiB: number, totalGiB: number) => async () => ({ bavail: freeGiB, bsize: GiB, blocks: totalGiB });
    // 6 GiB free, 70 GiB available once purgeable space is cleared: not "down", and both numbers are said.
    const row = await diskRow('/s', fs(6, 460), 1000, async () => 70 * GiB);
    expect(row.state).toBe('ok');
    expect(row.reason).toBe('6 GiB free now · 70 GiB available once macOS clears purgeable space (of 460 GiB)');
    expect(row.details).toMatchObject({ freeBytes: 6 * GiB, availableBytes: 70 * GiB });
    // Little purgeable space: the thresholds still hold on what is really available.
    const low = await diskRow('/s', fs(3, 460), 1000, async () => 4 * GiB);
    expect(low.state).toBe('down');
    expect(low.reason).toMatch(/^3 GiB free now · 4 GiB available once macOS clears purgeable space on the state-home volume/);
    // Off macOS (or a failed read): free space alone, as before.
    const off = await diskRow('/s', fs(6, 100), 1000, async () => null);
    expect(off.state).toBe('degraded');
    expect(off.reason).toBe('6 GiB free on the state-home volume');
    expect(off.details).toMatchObject({ availableBytes: null });
    // A small gap that still changes the state is said: the row is degraded, not down, because of the second number.
    const edge = await diskRow('/s', async () => ({ bavail: 4.5, bsize: GiB, blocks: 40 }), 1000, async () => 5.1 * GiB);
    expect(edge.state).toBe('degraded');
    expect(edge.reason).toMatch(/^4\.5 GiB free now · 5\.1 GiB available once macOS clears purgeable space/);
    // A reading below free space is not the important-usage capacity: ignored.
    expect((await diskRow('/s', fs(60, 100), 1000, async () => 1 * GiB)).state).toBe('ok');
    // The available read that throws or hangs never sinks the row.
    expect((await diskRow('/s', fs(60, 100), 30, () => new Promise(() => {}))).state).toBe('ok');
    expect((await diskRow('/s', fs(60, 100), 1000, async () => { throw new Error('no osascript'); })).state).toBe('ok');
  });

  it('macAvailableBytes reads nothing off macOS', async () => {
    expect(await macAvailableBytes('/s', 1000, 'linux')).toBeNull();
    expect(await macAvailableBytes('/s', 1000, 'win32')).toBeNull();
  });

  it('load rows', () => {
    expect(loadRow(() => ({ load1: 2, cores: 8 }), 'darwin').state).toBe('ok');
    expect(loadRow(() => ({ load1: 13.9, cores: 14 }), 'darwin').state).toBe('ok');
    expect(loadRow(() => ({ load1: 14, cores: 14 }), 'darwin').state).toBe('degraded');
    expect(loadRow(() => ({ load1: 16, cores: 8 }), 'darwin').state).toBe('degraded');
    expect(loadRow(() => ({ load1: 70, cores: 14 }), 'darwin').state).toBe('down');
    expect(loadRow(() => ({ load1: 0, cores: 8 }), 'win32').state).toBe('unknown');
  });
});

describe('the step a run is on, in words (artifact-runs-fix: the voice dashboard showed wf-<run>:unit-1)', () => {
  it('names the step from the unit id, never the synthetic phase_ref', () => {
    expect(stepWordsOf({ id: 'r1:answer-1', phase_ref: 'wf-r1:unit-1', stage: 'recon' }, 'r1')).toBe('answer 1');
    expect(stepWordsOf({ id: 'r1:pa-scope', phase_ref: 'wf-r1:unit-1:a1', stage: 'recon' }, 'r1')).toBe('pa scope');
  });
  it('falls back to the catalog entry, then the stage, when the engine numbered the step', () => {
    expect(stepWordsOf({ id: 'r1:unit-3', phase_ref: 'wf-r1:unit-3', catalog: 'critique', stage: 'review' }, 'r1')).toBe('critique');
    expect(stepWordsOf({ id: 'r1:unit-3', phase_ref: 'wf-r1:unit-3', stage: 'review' }, 'r1')).toBe('review');
    expect(stepWordsOf({ phase_ref: 'build' }, 'r1')).toBe('build');
    expect(stepWordsOf({}, 'r1')).toBeNull();
    // A plan with no workflow definition numbers its units `uN` (review r1).
    expect(stepWordsOf({ id: 'r:u1', phase_ref: 'wf-r:unit-1', stage: 'build' }, 'r')).toBe('build');
    // A bare ordinal is no name either (Copilot on #1266: system-route's `run-live:0` with phase_ref `fix`).
    expect(stepWordsOf({ id: 'run-live:0', phase_ref: 'fix' }, 'run-live')).toBe('fix');
    // A campaign run id holds colons: the known prefix is stripped whole (review r1).
    expect(stepWordsOf({ id: 'camp:node:a0:unit-3', phase_ref: 'wf-camp:node:a0:unit-3', catalog: 'critique' }, 'camp:node:a0')).toBe('critique');
    expect(stepWordsOf({ id: 'camp:node:a0:draft', phase_ref: 'wf-camp:node:a0:unit-1' }, 'camp:node:a0')).toBe('draft');
  });
});

describe('liveness (each verdict)', () => {
  const { quietAfterMs, stallAfterMs } = livenessThresholds(15);
  const exec = view('r-exec', 'executing', [{ ord: 2, status: 'distributed', phase_ref: 'build', assigned_cli: 'claude' }]);
  it('thresholds: stalled at the setting, quiet at a third (≤ 5 min)', () => {
    expect({ quietAfterMs, stallAfterMs }).toEqual({ quietAfterMs: 5 * MIN, stallAfterMs: 15 * MIN });
  });
  it('working with a recent event; quiet past quietAfter; stalled past stallAfter, with the last event time', () => {
    const at = (ago: number) => runLiveness({ view: exec, now: NOW, evidence: { at: NOW - ago, source: 'event_log' }, gate: null, quietAfterMs, stallAfterMs });
    const working = at(30_000);
    expect(working).toMatchObject({ liveness: 'working', phase: 'build', unitOrd: 2, seat: 'claude', evidence: 'event_log' });
    expect(at(7 * MIN).liveness).toBe('quiet');
    const stalled = at(42 * MIN);
    expect(stalled.liveness).toBe('stalled');
    expect(stalled.lastEventAt).toBe(new Date(NOW - 42 * MIN).toISOString());
    expect(stalled.reason).toMatch(/42 min/);
  });
  it('no evidence at all is never working: stalled when old, quiet when just launched', () => {
    expect(runLiveness({ view: exec, now: NOW, evidence: null, gate: null, quietAfterMs, stallAfterMs }).liveness).toBe('stalled');
    const fresh = view('r-new', 'executing', [], { created_at: Math.floor((NOW - MIN) / 1000) });
    expect(runLiveness({ view: fresh, now: NOW, evidence: null, gate: null, quietAfterMs, stallAfterMs }).liveness).toBe('quiet');
  });
  // wicked-crew#2293 (J-CONTROL.03 / J-TROUBLE.02): the engine fails a step behind a dead gateway after 1 to 4 minutes (60 s to 237 s seen live), inside or near the
  // 5/15-min clock; the run's row said "working: last event 5 s ago" beside its own `infra:gateway` attention item.
  describe('a seat step held by a down model gateway (wicked-crew#2293)', () => {
    const GW = 'stopped: scaled to no replicas (a quarantine), so seats have no route to their models';
    const live: { at: number; source: 'relay' | 'event_log' } = { at: NOW - 5_000, source: 'relay' };
    const down = (v: SessionView = exec, evidence: typeof live | null = live) => runLiveness({ view: v, now: NOW, evidence, gate: null, quietAfterMs, stallAfterMs, gatewayDown: GW });
    it('reads stalled at once, says why, and carries blockedBy', () => {
      const r = down();
      expect(r).toMatchObject({ liveness: 'stalled', blockedBy: 'gateway', phase: 'build', unitOrd: 2, seat: 'claude' });
      expect(r.reason).toMatch(/^stalled: the model gateway is down, so its helper cannot reach its model/);
      expect(r.reason).toContain(GW);
      expect(down(exec, { at: NOW - 7 * MIN, source: 'event_log' }).liveness).toBe('stalled'); // quiet becomes stalled too
    });
    it('is the same run without the gateway reading: working, no blockedBy', () => {
      const r = runLiveness({ view: exec, now: NOW, evidence: live, gate: null, quietAfterMs, stallAfterMs });
      expect(r.liveness).toBe('working');
      expect(r).not.toHaveProperty('blockedBy');
      expect(runLiveness({ view: exec, now: NOW, evidence: live, gate: null, quietAfterMs, stallAfterMs, gatewayDown: null }).liveness).toBe('working');
    });
    it('leaves a Tool step (the engine\'s own command), a run between steps, a gate and a power pause alone', () => {
      const tool = view('r-tool', 'executing', [{ ord: 2, status: 'distributed', phase_ref: 'deliver', assigned_cli: '/usr/bin/node', tool_cmd: ['node', 'deliver.mjs'] }]);
      expect(down(tool).liveness).toBe('working');
      const between = view('r-between', 'executing', [{ ord: 3, status: 'pending', phase_ref: 'review', assigned_cli: 'codex' }]);
      expect(down(between).liveness).toBe('working');
      const gated = view('r-gate', 'awaiting_human', [{ ord: 2, status: 'distributed', phase_ref: 'build', assigned_cli: 'claude' }]);
      const g = runLiveness({ view: gated, now: NOW, evidence: live, gate: { interactionId: 'ir', ord: 2, kind: 'plan_approval', prompt: null }, quietAfterMs, stallAfterMs, gatewayDown: GW });
      expect(g).toMatchObject({ liveness: 'waiting_on_you' });
      expect(g).not.toHaveProperty('blockedBy');
      const power = view('r-pow', 'executing', [{ ord: 2, status: 'distributed', phase_ref: 'build', assigned_cli: 'claude' }], { power: { pause: { checkpoint: 2, reasons: ['scope grew'] } } });
      expect(down(power).liveness).toBe('waiting_on_you');
    });
    it('keeps the clock reason when the run was already stalled by it, and still names the gateway', () => {
      const r = down(exec, { at: NOW - 42 * MIN, source: 'event_log' });
      expect(r).toMatchObject({ liveness: 'stalled', blockedBy: 'gateway' });
      expect(r.lastEventAt).toBe(new Date(NOW - 42 * MIN).toISOString());
      expect(r.reason).toMatch(/^no event for 42 min .*; the model gateway is down \(stopped/);
    });
  });
  it('a busy child process counts as evidence', () => {
    expect(runLiveness({ view: exec, now: NOW, evidence: { at: NOW - 1000, source: 'process' }, gate: null, quietAfterMs, stallAfterMs }).reason).toMatch(/processes are busy/);
  });
  it.each([
    { checkpoint: 3, reasons: ['scope grew', 'another reason'], suffix: ' (checkpoint 3): scope grew' },
    { checkpoint: 0, reasons: ['scope grew'], suffix: ' (checkpoint 0): scope grew' },
    { reasons: [], suffix: '' },
  ])('shares the Power checkpoint wait without changing the /system run ($suffix)', ({ suffix, ...pause }) => {
    const paused = view('r-power', 'executing', [], { power: { pause } });
    const run = runLiveness({ view: paused, now: NOW, evidence: null, gate: null, quietAfterMs, stallAfterMs });
    const reason = `waiting on you: this grew past its plan${suffix}`;
    expect(run).toEqual({
      runId: 'r-power', title: 'problem r-power', status: 'executing',
      liveness: 'waiting_on_you', reason, phase: null, unitOrd: null, seat: null,
      lastEventAt: null, evidence: null, quietForMs: null, quietAfterMs, stallAfterMs,
      createdAt: new Date(NOW - 2 * DAY).toISOString(),
    });
    expect(powerWaitOf(paused.session)).toEqual({ liveness: 'waiting_on_you', reason: run.reason });
  });
  it.each([undefined, null, { pause: null }, {}])('has no Power wait for an executing run with power=%j', (power) => {
    const unpaused = view('r-power', 'executing', [], { power });
    const run = runLiveness({ view: unpaused, now: NOW, evidence: { at: NOW, source: 'event_log' }, gate: null, quietAfterMs, stallAfterMs });
    expect(run).toEqual({
      runId: 'r-power', title: 'problem r-power', status: 'executing',
      liveness: 'working', reason: 'working: last event 1 s ago', phase: null, unitOrd: null, seat: null,
      lastEventAt: new Date(NOW).toISOString(), evidence: 'event_log', quietForMs: 0, quietAfterMs, stallAfterMs,
      createdAt: new Date(NOW - 2 * DAY).toISOString(),
    });
    expect(powerWaitOf(unpaused.session)).toBeNull();
  });
  it('at a gate: waiting_on_you with the gate id; an escalation or no gate on record: held', () => {
    const paused = view('r-gate', 'awaiting_human', [{ ord: 4, status: 'pending', phase_ref: 'review', assigned_cli: 'codex' }]);
    const gate = { interactionId: 'ir_abc', ord: 4, kind: 'plan_approval', prompt: 'Approve?' };
    const waiting = runLiveness({ view: paused, now: NOW, evidence: null, gate, quietAfterMs, stallAfterMs });
    expect(waiting).toMatchObject({ liveness: 'waiting_on_you', gate: { interactionId: 'ir_abc', ord: 4 } });
    expect(runLiveness({ view: paused, now: NOW, evidence: null, gate: { ...gate, kind: 'escalation' }, quietAfterMs, stallAfterMs }).liveness).toBe('held');
    expect(runLiveness({ view: paused, now: NOW, evidence: null, gate: null, quietAfterMs, stallAfterMs }).liveness).toBe('held');
  });
  it('sorts worst first: waiting_on_you › held › stalled › quiet › working', () => {
    const mk = (liveness: string, id: string) => ({ runId: id, liveness, quietForMs: 0 }) as never;
    expect(sortRuns([mk('working', 'a'), mk('stalled', 'b'), mk('waiting_on_you', 'c'), mk('quiet', 'd'), mk('held', 'e')]).map((r) => r.liveness)).toEqual([
      'waiting_on_you', 'held', 'stalled', 'quiet', 'working',
    ]);
  });
});

// ── The fixture run store: two runs inside the window, one outside ──

function ev(type: string, ts: number, fields: Record<string, unknown> = {}, seq = 0): RecordedEvent {
  return { type, ts, seq, ...fields } as RecordedEvent;
}

const D = (days: number, extraMs = 0) => NOW - days * DAY + extraMs;
const runA = view('run-a', 'completed', [
  { ord: 0, status: 'done', phase_ref: 'build', assigned_cli: 'claude' },
  { ord: 1, status: 'done', phase_ref: 'qe', assigned_cli: 'codex', qe_acceptance: { status: 'required' } },
], { created_at: Math.floor(D(3) / 1000), ended_at: Math.floor(D(1) / 1000) });
const eventsA = [
  ev('unitDistributed', D(3), { ord: 0, cli: 'claude' }, 1),
  ev('unitDispatched', D(3, 1000), { ord: 0, attempt: 0 }, 2),
  ev('unitOutputCaptured', D(3, 61_000), { ord: 0, attempt: 0 }, 3), // 60 s
  ev('gateEvaluated', D(3, 62_000), { ord: 0, combined: false, denial: { source: 'floor' }, agentVerdict: 'deny' }, 4),
  ev('repoChecksEvaluated', D(3, 62_500), { ord: 0, passed: false, outcome: 'failed' }, 5),
  ev('unitDispatched', D(3, 70_000), { ord: 0, attempt: 1 }, 6),
  ev('unitOutputCaptured', D(3, 190_000), { ord: 0, attempt: 1 }, 7), // 120 s
  ev('repoChecksEvaluated', D(3, 191_000), { ord: 0, passed: true, outcome: 'passed' }, 8),
  ev('gateEvaluated', D(3, 192_000), { ord: 0, combined: true, denial: null, agentVerdict: 'approve' }, 9),
  ev('cliUsage', D(3, 192_500), { ord: 0, inputTokens: 100, outputTokens: 40, costUsd: 0.25 }, 10),
  ev('unitDistributed', D(1), { ord: 1, cli: 'codex' }, 11),
  ev('seatBenched', D(1, 500), { cli: 'codex', reason: 'quota_exhausted (429 Too Many Requests)', source: 'worker' }, 12),
  ev('unitReassigned', D(1, 600), { ord: 1, newCli: 'claude' }, 13),
  ev('unitDispatched', D(1, 1000), { ord: 1, attempt: 0 }, 14),
  ev('acpFallback', D(1, 1500), { cliKey: 'claude', fallbackKind: 'session_died' }, 15),
  ev('unitOutputCaptured', D(1, 31_000), { ord: 1, attempt: 0 }, 16), // 30 s
  ev('gateEvaluated', D(1, 32_000), { ord: 1, combined: true, denial: null, agentVerdict: null }, 17),
];
const runB = view('run-b', 'executing', [{ ord: 0, status: 'distributed', phase_ref: 'fix', assigned_cli: 'codex' }], { created_at: Math.floor(D(0, -3600_000) / 1000) });
const eventsB = [
  ev('unitDistributed', D(0, -3600_000), { ord: 0, cli: 'codex' }, 1),
  ev('unitDispatched', D(0, -3500_000), { ord: 0, attempt: 0 }, 2),
  ev('seatBenched', D(0, -3400_000), { cli: 'codex', reason: 'not_logged_in', source: 'judge' }, 3),
];
const runOld = view('run-old', 'completed', [{ ord: 0, status: 'done', assigned_cli: 'claude' }], { created_at: Math.floor(D(30) / 1000), ended_at: Math.floor(D(29) / 1000) });

describe('7-day fold over a fixture run store', () => {
  it('matches the store exactly: units, pass %, median time, 429s, fallbacks, per-day, tokens', async () => {
    const reads: string[] = [];
    const fold = await readWeek([runA, runB, runOld], async (id) => {
      reads.push(id);
      return id === 'run-a' ? eventsA : id === 'run-b' ? eventsB : [ev('unitDispatched', D(30), { ord: 0, attempt: 0 })];
    }, { days: 7, now: NOW });
    expect(fold).not.toBeNull();
    expect(reads.sort()).toEqual(['run-a', 'run-b']); // the run that ended before the window is never read
    const claude = fold!.clis.get('claude')!;
    expect(claude).toMatchObject({
      units: 2, // run-a ord 0, run-a ord 1 (reassigned to claude)
      gated: 2,
      firstPass: 1, // ord 0's FIRST gate denied; ord 1 passed
      passPct: 50,
      medianUnitMs: 60_000, // [60 s, 120 s, 30 s] → 60 s
      rateLimited: 0,
      benches: 0,
      fallbacks: 1,
      tokens: { input: 100, output: 40 },
      costUsd: 0.25,
      runsRead: 2,
      truncated: false,
    });
    // ord 0 dispatched 3 days ago (bucket 4 of 0..6); ord 1 one day ago (bucket 6).
    expect(claude.perDay).toEqual([0, 0, 0, 0, 1, 0, 1]);
    const codex = fold!.clis.get('codex')!;
    expect(codex).toMatchObject({ units: 1, gated: 0, passPct: null, medianUnitMs: null, rateLimited: 1, benches: 2, fallbacks: 0 });
    expect(codex.tokens).toBeUndefined(); // absent, never 0
    expect(codex.costUsd).toBeUndefined();
    expect(codex.perDay).toEqual([0, 0, 0, 0, 0, 0, 1]);
    // The governance week.
    expect(fold!.floors).toEqual({ failed: 1, passed: 1 });
    expect(fold!.qe).toEqual({ passed: 1, failed: 0 });
    expect(fold!.judgedGates).toBe(2);
  });
  it('a store with no event-log binding is null, not an empty week', async () => {
    expect(await readWeek([runA], async () => null, { days: 7, now: NOW })).toBeNull();
  });
  it('the fold cache serves within its TTL and recomputes after it', async () => {
    let t = 0;
    let n = 0;
    const cache = new WeekFoldCache(1000, () => t);
    const compute = async () => { n += 1; return foldWeek([], { days: 7, now: NOW, truncated: false }); };
    await cache.get(compute);
    t = 999;
    await cache.get(compute);
    expect(n).toBe(1);
    t = 1000;
    await cache.get(compute);
    expect(n).toBe(2);
  });
});

const seat = (key: string, extra: Partial<RosterSeatLike> = {}): RosterSeatLike => ({ key, display_name: key, auth: 'signed_in', signed_in: true, council_eligible: true, work_eligible: true, ...extra });

describe('clis[], judges and attention', () => {
  let fold: Awaited<ReturnType<typeof foldWeek>>;
  let clis: SystemCli[];
  beforeAll(async () => {
    fold = await foldWeek([{ view: runA, events: eventsA }], { days: 7, now: NOW, truncated: false });
    clis = buildClis({ roster, acp: {}, seatGovernance: [], containerFloor: true, hostBoundary: null, week: fold });
  });
  const roster = [
    seat('claude', { sign_in: 'container', health: { status: 'active', since: 'x', lastErrorAt: '2026-10-25T10:00:00Z', message: 'rate limited' } }),
    seat('codex', {
      council_eligible: false,
      recent_bench: { kind: 'quota_exhausted', reason: 'quota_exhausted (no success in the run)', lifts_at: '2026-10-25T18:00:00.000Z', last_at: '2026-10-25T11:30:00Z', runs: 1, source: 'worker' },
      sign_in: 'container',
    }),
    seat('pi', { auth: 'signed_out', signed_in: false, council_eligible: false, council_ineligible_reason: 'signed out: no credential', login_invocation: 'pi login' }),
  ];
  it('carries state, why, sign-in and the 7-day record per CLI', () => {
    const byKey = Object.fromEntries(clis.map((c) => [c.cli, c]));
    expect(byKey['claude']).toMatchObject({ state: 'signed_in', stateReason: null, sandbox: 'container', canSignIn: true, lastError: { message: 'rate limited' } });
    expect(byKey['claude']!.stats!.units).toBe(2);
    expect(byKey['codex']).toMatchObject({ state: 'benched', benchedUntil: '2026-10-25T18:00:00.000Z' });
    expect(byKey['codex']!.stateReason).toMatch(/quota \(429\)/);
    expect(byKey['pi']).toMatchObject({ state: 'signed_out', stateReason: 'signed out: no credential', canSignIn: true });
    // A CLI with no unit in the window still has a (zero) record, never a missing one.
    expect(byKey['pi']!.stats).toMatchObject({ units: 0, passPct: null, perDay: [0, 0, 0, 0, 0, 0, 0] });
  });

  it('a benched CLI that leaves a gate without a distinct judge folds into the run it blocks (red); with a judge left it is no item', () => {
    const gated = view('run-g', 'awaiting_human', [{ ord: 3, status: 'pending', assigned_cli: 'claude' }], { clis: ['claude', 'codex'] });
    const run = runLiveness({ view: gated, now: NOW, evidence: null, gate: { interactionId: 'ir_1', ord: 3, kind: 'review', prompt: 'p' }, quietAfterMs: 5 * MIN, stallAfterMs: 15 * MIN });
    const gaps = judgeGaps([{ view: gated, run }], clis);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.blockedBy.map((c) => c.cli)).toEqual(['codex']);
    const { attention } = buildNeeds({ now: NOW, views: [gated], runs: [run], infra: [], clis, gaps, infraHoldsLive: () => false });
    // One cause, one item: the seat problem is part of the run it blocks, never an item of its own.
    expect(attention.map((a) => a.id)).toEqual(['run:run-g']);
    expect(attention[0]).toMatchObject({ severity: 'red', kind: 'prevents', blockedRunIds: ['run-g'], target: { kind: 'run', runId: 'run-g', gateOrd: 3, interactionId: 'ir_1' }, action: { kind: 'open_gate' } });
    expect(attention[0]!.reason).toBe('Waiting for your decision; no independent reviewer for claude’s work (codex benched)');
    expect(levelOf(attention)).toBe('red');

    // A third signed-in judge in the pool: the gate has a distinct judge; codex's bench is INFO (CLIs tab).
    const clis2 = buildClis({ roster: [...roster, seat('copilot')], acp: {}, seatGovernance: [], containerFloor: true, hostBoundary: null, week: fold });
    const gated2 = view('run-g', 'awaiting_human', [{ ord: 3, status: 'pending', assigned_cli: 'claude' }], { clis: ['claude', 'codex', 'copilot'] });
    const gaps2 = judgeGaps([{ view: gated2, run }], clis2);
    expect(gaps2).toHaveLength(0);
    const a2 = buildNeeds({ now: NOW, views: [gated2], runs: [run], infra: [], clis: clis2, gaps: gaps2, infraHoldsLive: () => false }).attention;
    expect(a2.map((a) => a.id)).toEqual(['run:run-g']);
    expect(a2[0]!.severity).toBe('yellow');
    expect(levelOf(a2)).toBe('yellow');
    expect(levelOf([])).toBe('green');
  });

  it('a down component on the live path is one item holding the live runs; a stalled run behind it is its, not its own cause', async () => {
    const gw = await probeGateway({ containerFloor: true, gatewayDir: '/g', runtime: '/d', exec: async () => ({ stdout: 'false', stderr: '' }) });
    const views = [view('q', 'executing', []), view('s', 'executing', [])];
    const quiet = { runId: 'q', liveness: 'quiet', reason: 'quiet', quietForMs: 6 * MIN } as never;
    const stalled = { runId: 's', liveness: 'stalled', reason: 'no event for 40 min', quietForMs: 40 * MIN } as never;
    const { attention } = buildNeeds({ now: NOW, views, runs: [quiet, stalled], infra: [gw], clis: [] as SystemCli[], gaps: [], infraHoldsLive: (k) => k === 'gateway' });
    expect(attention.map((a) => a.id)).toEqual(['infra:gateway']);
    expect(attention[0]).toMatchObject({ severity: 'red', kind: 'prevents', blocks: 2, action: { kind: 'recheck' } });
    expect([...attention[0]!.blockedRunIds!].sort()).toEqual(['q', 's']);
    expect(attention[0]!.remedy).toMatch(/docker start/);
    // Off the live path (the host floor), the gateway holds nothing; the stalled run is its own item.
    const host = buildNeeds({ now: NOW, views, runs: [quiet, stalled], infra: [gw], clis: [] as SystemCli[], gaps: [], infraHoldsLive: () => false }).attention;
    expect(host.map((a) => a.id)).toEqual(['run:s', 'infra:gateway']);
  });
});

describe('governance cards over a fixture store', () => {
  it('judge availability, floors, QE pass rate, gates by you vs judges, dead letters, rules, findings, store', async () => {
    const fold = await foldWeek([{ view: runA, events: eventsA }], { days: 7, now: NOW, truncated: false });
    const clis = buildClis({ roster: [seat('claude'), seat('codex')], acp: {}, seatGovernance: [], containerFloor: false, hostBoundary: 'sandbox-exec', week: fold });
    const cards = buildGovernance({
      governance: {
        store: { path: '/g/governance.db', source: 'core-db-sidecar' },
        records: { total: 120, sinceBoot: 7 },
        deadletters: { count: 2, path: '/g/outbox.ndjson' },
        findings: [{ kind: 'governance.deadletter', severity: 'warning', message: '2 dead letters' }],
      },
      skillsFindings: [{ kind: 'skills.source', severity: 'warning', message: 'installer copy' }],
      decisions: { claude: { ok: 1 } },
      clis,
      judgeGapCount: 0,
      week: fold,
      gatesByYou: 3,
      steeringRules: 0,
    });
    const by = Object.fromEntries(cards.map((c) => [c.key, c]));
    expect(by['judges']).toMatchObject({ state: 'ok', value: 2 });
    expect(by['floor_outcomes']).toMatchObject({ value: 2, breakdown: { failed: 1, passed: 1 } });
    expect(by['qe_acceptance']).toMatchObject({ value: 100, breakdown: { passed: 1, failed: 0 } });
    expect(by['gates_answered']).toMatchObject({ value: 5, breakdown: { byYou: 3, byJudges: 2 } });
    expect(by['dead_letters']).toMatchObject({ state: 'degraded', value: 2 });
    expect(by['steering_rules']).toMatchObject({ state: 'degraded', value: 0 });
    expect(by['findings']).toMatchObject({ state: 'degraded', value: 2, breakdown: { error: 0, warning: 2, info: 0 } });
    expect(by['store']).toMatchObject({ state: 'ok', value: 120 });
    // One judge left: a distinct judge cannot be seated.
    const solo = buildGovernance({
      governance: { store: null, records: { total: null, sinceBoot: null }, deadletters: { count: 0 }, findings: [] },
      skillsFindings: [], decisions: null, clis: clis.slice(0, 1), judgeGapCount: 0, week: null, gatesByYou: null, steeringRules: null,
    });
    const s = Object.fromEntries(solo.map((c) => [c.key, c]));
    // Nothing is held by it yet: governed work would need reduced assurance, a fix the person can make
    // (sign in a second agent), so the card says it without going red (nerve-tone, 2026-11-05).
    expect(s['judges']!.state).toBe('degraded');
    const soloHeld = buildGovernance({
      governance: null, skillsFindings: [], decisions: null, clis: clis.slice(0, 1), judgeGapCount: 1, week: null, gatesByYou: null, steeringRules: null,
    });
    expect(soloHeld.find((c) => c.key === 'judges')!.state).toBe('down');
    expect(s['floor_outcomes']).toMatchObject({ state: 'unknown', value: null });
    expect(s['gates_answered']).toMatchObject({ state: 'unknown', value: null });
    expect(s['store']!.state).toBe('down');
    expect(s['steering_rules']!.state).toBe('unknown');
  });
});

describe('crew#2039: a 7-day fold the run cap cut says its count is incomplete', () => {
  // 201 runs in the window: the newest SYSTEM_STATS_RUN_CAP (200) carry no floor and no gate; the
  // oldest, which the cap leaves unread, ran two floors and two judged gates (eventsA).
  const newest = Array.from({ length: SYSTEM_STATS_RUN_CAP }, (_, i) =>
    view(`run-new-${String(i).padStart(3, '0')}`, 'completed', [{ ord: 0, status: 'done', assigned_cli: 'claude' }], {
      created_at: Math.floor(D(1, i * 1000) / 1000),
      ended_at: Math.floor(D(1, i * 1000 + 500) / 1000),
    }),
  );
  const oldest = view('run-oldest', 'completed', [{ ord: 0, status: 'done', assigned_cli: 'claude' }], {
    created_at: Math.floor(D(6) / 1000),
    ended_at: Math.floor(D(5) / 1000),
  });
  const cards = async (views: SessionView[], read: readonly string[] = ['run-oldest'], gatesByYou: number | null = 1) => {
    const week = await readWeek(views, async (id) => (read.includes(id) ? eventsA : []), { days: 7, now: NOW });
    const by = Object.fromEntries(
      buildGovernance({ governance: null, skillsFindings: [], decisions: null, clis: [], judgeGapCount: 0, week, gatesByYou, steeringRules: 1 }).map((c) => [c.key, c]),
    );
    return { week: week!, by };
  };

  it('the floor, QE and gates cards never read "none ran" or ok when the cap cut the window', async () => {
    const { week, by } = await cards([...newest, oldest]);
    expect(week).toMatchObject({ truncated: true, runsRead: SYSTEM_STATS_RUN_CAP });
    for (const key of ['floor_outcomes', 'qe_acceptance', 'gates_answered'] as const) {
      expect(by[key]).toMatchObject({ state: 'unknown', value: null });
      expect(by[key]!.reason).toMatch(/the 7-day count is incomplete/);
      expect(by[key]!.reason).toContain(`more than ${SYSTEM_STATS_RUN_CAP} runs can touch the window (they ended in it or have not ended) and only the newest ${SYSTEM_STATS_RUN_CAP} were read`);
    }
    expect(by['floor_outcomes']!.reason).not.toMatch(/no repo-checks floor ran in the window/);
    expect(by['qe_acceptance']!.reason).not.toMatch(/no QE acceptance unit was gated in the window/);
    // No fold count is offered as a 7-day breakdown; the gates card keeps only the audit trail's own count.
    expect(by['floor_outcomes']!.breakdown).toBeUndefined();
    expect(by['qe_acceptance']!.breakdown).toBeUndefined();
    expect(by['gates_answered']!.breakdown).toEqual({ byYou: 1 });
  });

  it('what the newest runs show is named as theirs, never as the window\'s (xreview r1 on #2040)', async () => {
    // The newest run carries run-a's units and events: two floors (one passed), a QE unit whose last gate
    // passed, two judged gates.
    const newestA = { ...newest[SYSTEM_STATS_RUN_CAP - 1]!, units: runA.units } as SessionView;
    const views = [...newest.slice(0, -1), newestA, oldest];
    const { week, by } = await cards(views, [newestA.session.id, 'run-oldest']);
    expect(week).toMatchObject({ truncated: true, floors: { passed: 1, failed: 1 }, qe: { passed: 1, failed: 0 }, judgedGates: 2 });
    expect(by['floor_outcomes']).toMatchObject({ state: 'unknown', value: null });
    expect(by['floor_outcomes']!.reason).toMatch(/incomplete: .* \(in them, 1 of 2 repo-checks floors passed\)$/);
    expect(by['qe_acceptance']).toMatchObject({ state: 'unknown', value: null });
    expect(by['qe_acceptance']!.reason).toMatch(/incomplete: .* \(in them, 1 of 1 QE acceptance gates passed \(the QE unit's last gate per run\)\)$/);
    expect(by['gates_answered']).toMatchObject({ state: 'unknown', value: null, breakdown: { byYou: 1 } });
    expect(by['gates_answered']!.reason).toMatch(/incomplete: .* \(in them, 2 ruled by a judge\); 1 answered by you$/);
    for (const key of ['floor_outcomes', 'qe_acceptance'] as const) expect(by[key]!.breakdown).toBeUndefined();
    // An unreadable audit trail on a capped window names both causes.
    const { by: noAudit } = await cards(views, [newestA.session.id], null);
    expect(noAudit['gates_answered']).toMatchObject({ state: 'unknown', value: null, breakdown: {} });
    expect(noAudit['gates_answered']!.reason).toMatch(/^the 7-day count is incomplete: .*; the audit trail could not be read$/);
  });

  it('an empty window is a fact: no run touches it, none is read, and nothing ran (failure-mode pass)', async () => {
    const reads: string[] = [];
    const week = await readWeek([runOld], async (id) => { reads.push(id); return eventsA; }, { days: 7, now: NOW });
    expect(reads).toEqual([]);
    expect(week).toMatchObject({ runsRead: 0, truncated: false, floors: {}, judgedGates: 0 });
    const by = Object.fromEntries(
      buildGovernance({ governance: null, skillsFindings: [], decisions: null, clis: [], judgeGapCount: 0, week, gatesByYou: 0, steeringRules: 1 }).map((c) => [c.key, c]),
    );
    expect(by['floor_outcomes']).toMatchObject({ state: 'ok', value: 0, reason: 'no repo-checks floor ran in the window' });
    expect(by['gates_answered']).toMatchObject({ state: 'ok', value: 0 });
  });

  it('two snapshots at once share one fold: a concurrent refresh never starts a second (failure-mode pass)', async () => {
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const cache = new WeekFoldCache(1000, () => 0);
    const compute = async () => { n += 1; await gate; return foldWeek([], { days: 7, now: NOW, truncated: false }); };
    const a = cache.get(compute);
    const b = cache.get(compute);
    release();
    expect(await a).toBe(await b);
    expect(n).toBe(1);
  });

  it('a window under the cap still says what it read, as fact', async () => {
    const { week, by } = await cards(newest);
    expect(week.truncated).toBe(false);
    expect(by['floor_outcomes']).toMatchObject({ state: 'ok', value: 0, reason: 'no repo-checks floor ran in the window' });
    expect(by['qe_acceptance']).toMatchObject({ state: 'ok', value: null, reason: 'no QE acceptance unit was gated in the window' });
    expect(by['gates_answered']).toMatchObject({ state: 'ok', value: 1 });
  });
});

describe('crew#2044: a read log with lost records in the window says its count is incomplete', () => {
  // The record wicked-core's writer puts in the log for lost records (core src/event_log.rs module docs: `session`,
  // `reason: "writeFailed"`, `dropped`, and the `seq`/`ts` of the LAST lost record; the shape of its own test fixture).
  const gap = (ts: number, seq: number, dropped = 1) => ev('eventLogGap', ts, { session: 'run-gap', reason: 'writeFailed', dropped }, seq);
  const runGap = view('run-gap', 'completed', [{ ord: 0, status: 'done', phase_ref: 'build', assigned_cli: 'claude' }], {
    created_at: Math.floor(D(10) / 1000),
    ended_at: Math.floor(D(2) / 1000),
  });
  const cards = async (events: RecordedEvent[]) => {
    const week = await readWeek([runGap], async () => events, { days: 7, now: NOW });
    const by = Object.fromEntries(
      buildGovernance({ governance: null, skillsFindings: [], decisions: null, clis: [], judgeGapCount: 0, week, gatesByYou: 1, steeringRules: 1 }).map((c) => [c.key, c]),
    );
    return { week: week!, by };
  };

  it('a gap in the window: the floor, QE and gates cards never read "none ran" or ok', async () => {
    // The floor this run ran (seq 3) was lost; the log names the hole in place.
    const { week, by } = await cards([
      ev('unitDistributed', D(3), { ord: 0, cli: 'claude' }, 1),
      ev('unitDispatched', D(3, 1000), { ord: 0, attempt: 0 }, 2),
      gap(D(3, 62_500), 3),
      ev('unitOutputCaptured', D(3, 70_000), { ord: 0, attempt: 0 }, 4),
    ]);
    expect(week.truncated).toBe(false);
    for (const key of ['floor_outcomes', 'qe_acceptance', 'gates_answered'] as const) {
      expect(by[key]).toMatchObject({ state: 'unknown', value: null });
      expect(by[key]!.reason).toMatch(/^the 7-day count is incomplete: /);
      expect(by[key]!.reason).toContain('the event log of 1 read run lost records (eventLogGap)');
      expect(by[key]!.reason).not.toMatch(/runs can touch the window/);
    }
    expect(by['floor_outcomes']!.reason).not.toMatch(/no repo-checks floor ran in the window/);
    expect(by['floor_outcomes']!.breakdown).toBeUndefined();
  });

  it('a gap DATED before the window still counts (xreview r2): after a clock step back the gap carries an older ts than a lost floor inside the window', async () => {
    // The floor (in the window) and a later record were lost across a clock step back; the gap carries the LAST lost
    // record's ts, which is before the window.
    const { by } = await cards([
      ev('unitDistributed', D(3), { ord: 0, cli: 'claude' }, 1),
      ev('unitDispatched', D(3, 1000), { ord: 0, attempt: 0 }, 2),
      gap(D(9), 4, 2),
      ev('unitOutputCaptured', D(3, 70_000), { ord: 0, attempt: 0 }, 5),
    ]);
    for (const key of ['floor_outcomes', 'qe_acceptance', 'gates_answered'] as const) {
      expect(by[key]).toMatchObject({ state: 'unknown', value: null });
    }
    expect(by['floor_outcomes']!.reason).not.toMatch(/no repo-checks floor ran in the window/);
  });

  it('a whole log keeps the cards\' answer', async () => {
    const { by } = await cards([
      ev('unitDistributed', D(3), { ord: 0, cli: 'claude' }, 1),
      ev('unitDispatched', D(3, 1000), { ord: 0, attempt: 0 }, 2),
      ev('repoChecksEvaluated', D(3, 62_500), { ord: 0, passed: true, outcome: 'passed' }, 3),
    ]);
    expect(by['floor_outcomes']).toMatchObject({ state: 'ok', value: 1, reason: '1 of 1 repo-checks floors passed' });
  });
});

describe('crew#2050: the per-CLI stats over a gapped log say how many read runs lost records', () => {
  // A gap can hide a `unitDistributed` / `unitReassigned`, so which seat the lost records belonged to cannot be told:
  // like `truncated`, the count is fold-wide and every seat carries it (the empty-seat fallback included).
  const gap = (ts: number, seq: number, dropped = 1) => ev('eventLogGap', ts, { session: 'run-gap', reason: 'writeFailed', dropped }, seq);
  const runGap = view('run-gap', 'completed', [{ ord: 0, status: 'done', phase_ref: 'build', assigned_cli: 'claude' }], {
    created_at: Math.floor(D(10) / 1000),
    ended_at: Math.floor(D(2) / 1000),
  });
  const runClean = view('run-clean', 'completed', [{ ord: 0, status: 'done', phase_ref: 'build', assigned_cli: 'codex' }], {
    created_at: Math.floor(D(10) / 1000),
    ended_at: Math.floor(D(2) / 1000),
  });
  // The R-B repro (#2046): a priced seat over a gapped log read `costUsd: 0.5` with `truncated: false` and nothing else.
  const gapped: RecordedEvent[] = [
    ev('unitDistributed', D(3), { ord: 0, cli: 'claude' }, 1),
    ev('unitDispatched', D(3, 1000), { ord: 0, attempt: 0 }, 2),
    ev('cliUsage', D(3, 2000), { ord: 0, attempt: 0, inputTokens: 10, outputTokens: 5, costUsd: 0.5 }, 3),
    gap(D(3, 62_500), 4),
    ev('unitOutputCaptured', D(3, 70_000), { ord: 0, attempt: 0 }, 5),
  ];
  const clean: RecordedEvent[] = [
    ev('unitDistributed', D(3), { ord: 0, cli: 'codex' }, 1),
    ev('unitDispatched', D(3, 1000), { ord: 0, attempt: 0 }, 2),
    ev('unitOutputCaptured', D(3, 70_000), { ord: 0, attempt: 0 }, 3),
  ];
  const roster = [seat('claude'), seat('codex'), seat('pi')];
  const statsOf = async (runs: Array<{ view: SessionView; events: RecordedEvent[] }>) => {
    const week = await readWeek(runs.map((r) => r.view), async (id) => runs.find((r) => r.view.session.id === id)!.events, { days: 7, now: NOW });
    const clis = buildClis({ roster, acp: {}, seatGovernance: [], containerFloor: true, hostBoundary: null, week });
    return Object.fromEntries(clis.map((c) => [c.cli, c.stats!]));
  };

  it('one gapped run of two: every seat says 1 of 2 read runs lost records, the seat that ran there, a clean seat and an idle one alike', async () => {
    const by = await statsOf([{ view: runGap, events: gapped }, { view: runClean, events: clean }]);
    expect(by['claude']).toMatchObject({ units: 1, costUsd: 0.5, runsRead: 2, truncated: false, gapped: 1 });
    expect(by['codex']).toMatchObject({ units: 1, runsRead: 2, truncated: false, gapped: 1 });
    // The empty-seat fallback (no frame in the window): a lost `unitDistributed` could have been its.
    expect(by['pi']).toMatchObject({ units: 0, runsRead: 2, truncated: false, gapped: 1 });
  });

  it('a gap dated before the window still counts (the whole log, as the governance cards read it)', async () => {
    const by = await statsOf([{ view: runGap, events: [gapped[0]!, gapped[1]!, gap(D(9), 3, 2), gapped[4]!] }]);
    expect(by['claude']!.gapped).toBe(1);
    expect(by['pi']!.gapped).toBe(1);
  });

  it('whole logs: every seat says 0, never absent', async () => {
    const by = await statsOf([{ view: runClean, events: clean }]);
    for (const key of ['claude', 'codex', 'pi']) expect(by[key]!.gapped).toBe(0);
  });
});

describe('review fixes (xreview r1 on #1137)', () => {
  const cli = (key: string, extra: Partial<SystemCli> = {}): SystemCli =>
    ({ cli: key, label: key, state: 'signed_in', stateReason: null, canSignIn: false, councilEligible: true, workEligible: true, ...extra }) as SystemCli;

  it('a second seat of another CLI (`codex#2`) is a distinct judge; a second seat of the creator\'s CLI is not', () => {
    const v = view('r', 'executing', [{ ord: 0, status: 'distributed', assigned_cli: 'claude' }], { clis: ['claude', 'codex#2'] });
    const run = runLiveness({ view: v, now: NOW, evidence: { at: NOW, source: 'relay' }, gate: null, quietAfterMs: 5 * MIN, stallAfterMs: 15 * MIN });
    expect(judgeGaps([{ view: v, run }], [cli('claude'), cli('codex#2')])).toHaveLength(0);
    const same = view('r', 'executing', [{ ord: 0, status: 'distributed', assigned_cli: 'claude' }], { clis: ['claude', 'claude#2'] });
    expect(judgeGaps([{ view: same, run }], [cli('claude'), cli('claude#2')])).toHaveLength(1);
  });

  it('a work-only creator with a reviewer-only judge has a distinct judge: the card is ok', () => {
    const clis = [cli('claude', { councilEligible: false }), cli('codex', { workEligible: false })];
    const cards = buildGovernance({ governance: null, skillsFindings: [], decisions: null, clis, judgeGapCount: 0, week: null, gatesByYou: 0, steeringRules: 1 });
    expect(cards.find((c) => c.key === 'judges')).toMatchObject({ state: 'ok', value: 1 });
    expect(levelOf(buildNeeds({ now: NOW, views: [], runs: [], infra: [], clis, gaps: [], infraHoldsLive: () => false }).attention)).toBe('green');
  });

  it('diagnostics that did not answer never read as ok or 0: the dependent cards are unknown', () => {
    const cards = buildGovernance({ governance: null, governanceNote: 'diagnostics did not answer (no answer within 4 s)', skillsFindings: [], decisions: null, clis: [], judgeGapCount: 0, week: null, gatesByYou: null, steeringRules: null });
    for (const key of ['dead_letters', 'findings', 'store'] as const) {
      expect(cards.find((c) => c.key === key)).toMatchObject({ state: 'unknown', value: null, reason: 'diagnostics did not answer (no answer within 4 s)' });
    }
  });

  it('gated counts only units the seat ran in the window; zero tokens and cost stay absent', async () => {
    const v = view('w', 'executing', [{ ord: 0, status: 'distributed', assigned_cli: 'claude' }]);
    const fold = await foldWeek([{ view: v, events: [
      ev('unitDistributed', D(9), { ord: 0, cli: 'claude' }, 1),
      ev('unitDispatched', D(9), { ord: 0, attempt: 0 }, 2), // before the window
      ev('gateEvaluated', D(1), { ord: 0, combined: true, denial: null }, 3),
      ev('cliUsage', D(1), { ord: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }, 4),
    ] }], { days: 7, now: NOW, truncated: false });
    const claude = fold.clis.get('claude');
    expect(claude?.gated ?? 0).toBe(0);
    expect(claude?.tokens).toBeUndefined();
    expect(claude?.costUsd).toBeUndefined();
  });

  it('crew#2036: a run whose log read hangs fails the fold whole (as a rejection does), and the cache keeps nothing', async () => {
    // Left out, the run would read as "no floor ran" / "no QE gate" in the governance cards, cached for the TTL.
    let hang = true;
    const read = async (id: string) => (id === 'run-a' || !hang ? eventsA : never());
    const compute = () => readWeek([runA, runB], read, { days: 7, now: NOW, runReadTimeoutMs: 30 });
    const err = await compute().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RunHistoryUnreadable);
    expect(err).toMatchObject({ runId: 'run-b' });
    expect((err as Error).message).toMatch(/did not answer within/);
    const folds = new WeekFoldCache(60_000, () => 0, 5_000);
    await expect(folds.get(compute)).rejects.toThrow(/run run-b/);
    // The failure outlives the request that started the fold (a hung log takes its full bound, longer than a snapshot
    // waits): the next snapshot, still waiting on a fresh fold, names it rather than "the next read has it".
    expect(folds.lastFailure()).toMatch(/run run-b/);
    expect(weekFoldPendingNote(folds.lastFailure())).toMatch(/^the 7-day fold failed: .*run run-b.*; it is being read again$/);
    hang = false;
    await expect(folds.get(compute)).resolves.toMatchObject({ runsRead: 2, truncated: false });
    expect(folds.lastFailure()).toBeNull();
    expect(weekFoldPendingNote(folds.lastFailure())).toMatch(/the next read has it/);
  });

  it('a fold that never settles is dropped, never cached', async () => {
    let t = 0;
    const cache = new WeekFoldCache(1000, () => t, 30);
    await expect(cache.get(never)).rejects.toThrow(/did not finish/);
    // The wedged fold is gone: the next read computes afresh.
    let n = 0;
    await cache.get(async () => { n += 1; return foldWeek([], { days: 7, now: NOW, truncated: false }); });
    expect(n).toBe(1);
    t = 1;
  });

  it('a large history yields while it folds, so a deadline can still fire', async () => {
    const big = Array.from({ length: 50_000 }, (_, i) => ev('cliUsage', D(1, i), { ord: 0, inputTokens: 1 }, i));
    let ticked = false;
    const timer = setTimeout(() => { ticked = true; }, 0);
    await foldWeek([{ view: view('b', 'executing', [{ ord: 0, status: 'distributed', assigned_cli: 'claude' }]), events: big }], { days: 7, now: NOW, truncated: false });
    clearTimeout(timer);
    expect(ticked).toBe(true);
  });
});
