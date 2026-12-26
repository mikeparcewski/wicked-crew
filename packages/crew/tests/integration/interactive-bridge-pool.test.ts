// The bridge pool's spawn env + adopt-or-recycle (acceptance findings F-042 / F-043).
//
// A bridge is only useful to the daemon whose bus it emits to and whose crew API it registers
// against. These pin, with a REAL child process behind a REAL lockfile (only the spawn is faked):
//   - the spawn env carries WICKED_CREW_API (this daemon's origin) and WICKED_BUS_DATA_DIR (the
//     interactive seams' bus dir) on top of the daemon's own env, and the pair is recorded beside
//     the lockfile;
//   - a crew-started bridge whose recorded pair matches is ADOPTED; one recorded with a DIFFERENT
//     pair (a sibling daemon's) is RECYCLED — killed and restarted with the right env;
//   - a bridge nobody recorded (operator-run, pre-upgrade) is adopted with a warning, never killed;
//   - adopting a matching crew bridge whose owner daemon is GONE stamps THIS daemon as its owner
//     (F-W1-103): the reaper's orphan sweeps reap a crew bridge with a dead owner, so a bridge in
//     use must name a live one;
//   - recycling FAILS CLOSED (codex r4 on #506): a refused signal or a pid that survives the wait
//     refuses the start with the sidecar untouched; the replacement must be a different pid AND
//     descend from the child this daemon spawned before it is recorded as crew's;
//   - `busDataDirOf` maps a bus.db path to its directory and any other spelling to null.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recorderBrowsersPath } from '../../src/interactive/bridge-root.js';
import {
  BridgeUnavailableError,
  CREW_SIDECAR_NAME,
  InteractiveBridgePool,
  LOCK_NAME,
  bridgeEnvFor,
  bridgeEnvMatches,
  busDataDirOf,
  ownerAlive,
  parentPidOf,
  pidAlive,
  processStartedAt,
  readCrewSidecar,
  readLock,
  sidecarNamesBridge,
  SPAWN_TOKEN_ENV,
  spawnLineage,
  tokenLineage,
  type BridgePoolIo,
  resolveInteractiveSpec,
} from '../../src/interactive/bridge-pool.js';
import { removeScratch } from '../setup/scratch.js';

/** The fake bridge: lockfile + /api/health reporting its root, plus a peek at the env it got. */
const FAKE_BRIDGE = `
const { createServer } = require('node:http');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const root = process.argv[1];
// A bridge that shrugs off SIGTERM (a hung materialisation, a debugger attached): the recycle's
// grace must run out and SIGKILL — or the refusal — must follow.
if (process.env.FAKE_IGNORE_SIGTERM === '1') process.on('SIGTERM', () => {});
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/health') {
    return res.writeHead(200, {'content-type':'application/json'})
      .end(JSON.stringify({ ok: true, root, pid: process.pid }));
  }
  if (url.pathname === '/api/env') {
    return res.writeHead(200, {'content-type':'application/json'})
      .end(JSON.stringify({ crew: process.env.WICKED_CREW_API ?? null, bus: process.env.WICKED_BUS_DATA_DIR ?? null }));
  }
  res.writeHead(404).end();
});
server.listen(0, '127.0.0.1', () => {
  writeFileSync(join(root, '.wi-serve.json'), JSON.stringify({
    port: server.address().port, host: '127.0.0.1', pid: process.pid,
    startedAt: new Date().toISOString(), version: 'fake',
    // crew#509: a token-aware bridge echoes the spawn token; FAKE_LEGACY_BRIDGE plays an older one.
    ...(process.env.WICKED_BRIDGE_SPAWN_TOKEN && !process.env.FAKE_LEGACY_BRIDGE ? { spawnToken: process.env.WICKED_BRIDGE_SPAWN_TOKEN } : {}),
  }));
});
`;

let dir: string;
const children: ChildProcess[] = [];
const spawns: Array<{ root: string; env: NodeJS.ProcessEnv }> = [];

function spawnFake(root: string, env: NodeJS.ProcessEnv): ChildProcess {
  spawns.push({ root, env });
  const child = spawn(process.execPath, ['-e', FAKE_BRIDGE, root], { stdio: 'ignore', env: { ...process.env, ...env } });
  children.push(child);
  return child;
}

function lock(root: string): { pid: number; port: number } {
  return JSON.parse(readFileSync(join(root, LOCK_NAME), 'utf8')) as { pid: number; port: number };
}

async function envSeenBy(root: string): Promise<{ crew: string | null; bus: string | null }> {
  const res = await fetch(`http://127.0.0.1:${lock(root).port}/api/env`);
  return (await res.json()) as { crew: string | null; bus: string | null };
}

async function waitFor(cond: () => boolean, ms = 10_000, step = 50): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, step));
  }
}

function poolWith(
  env: { origin: string | null; bus: string | null },
  log?: (m: string) => void,
  extra: Partial<BridgePoolIo> = {},
): InteractiveBridgePool {
  return new InteractiveBridgePool({
    spawn: spawnFake,
    startTimeoutMs: 15_000,
    healthTimeoutMs: 1_000,
    studioOrigin: () => env.origin,
    busDataDir: env.bus,
    ...(log !== undefined ? { log } : {}),
    ...extra,
  });
}

/** A child that is NOT a bridge (never writes a lockfile) — stands in for a spawn that is still booting. */
function spawnSleeper(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  children.push(child);
  return child;
}

/** Launch a bridge into `root` OUTSIDE the pool (an operator's own `wicked-interactive serve`). It is up once ITS
 *  lockfile parses (crew#1346): the file exists from the bridge's open, before its record is written, so existing
 *  is not ready; the same reader the pool uses (`readLock`) decides, and the record must name this child. */
async function operatorBridge(root: string, env: NodeJS.ProcessEnv = { ...process.env }): Promise<number> {
  const child = spawn(process.execPath, ['-e', FAKE_BRIDGE, root], { stdio: 'ignore', env: { ...process.env, ...env } });
  children.push(child);
  await waitFor(() => readLock(root)?.pid === child.pid);
  return child.pid!;
}

/** A sidecar left by a bridge that DIED, naming a pid something else now holds (crew#510): a
 *  different env pair, an owner daemon that is gone, and the dead bridge's own instance marker. */
function staleRecord(pid: number, ownerPid: number, busDir: string): string {
  const recorded: Record<string, unknown> = {
    pid,
    env: { WICKED_CREW_API: 'http://127.0.0.1:60785', WICKED_BUS_DATA_DIR: busDir },
    startedBy: 'wicked-crew',
    startedAt: '2026-01-01T00:00:00.000Z',
    bridgeStartedAt: '2026-01-01T00:00:00.000Z',
    ownerPid,
  };
  return JSON.stringify(recorded);
}

function sidecarBytes(root: string): string | null {
  return existsSync(join(root, CREW_SIDECAR_NAME)) ? readFileSync(join(root, CREW_SIDECAR_NAME), 'utf8') : null;
}

/** A crew-started bridge whose sidecar names a DIFFERENT env pair and an owner daemon that is gone. */
async function orphanedMismatch(root: string, env: NodeJS.ProcessEnv = process.env): Promise<{ pid: number; owner: number; sidecar: string }> {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  let first: { pid: number };
  try {
    first = await poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') }).ensure(root);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  const owner = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid ?? 999_999;
  expect(pidAlive(owner)).toBe(false);
  const sidecar = JSON.stringify({ ...readCrewSidecar(root)!, ownerPid: owner });
  writeFileSync(join(root, CREW_SIDECAR_NAME), sidecar, 'utf8');
  return { pid: first.pid, owner, sidecar };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'wi-pool-'));
});

afterAll(() => {
  for (const c of children) {
    try {
      c.kill('SIGKILL');
    } catch {
      /* gone */
    }
  }
  removeScratch(dir);
});

describe('ownerAlive — the owner is one process INCARNATION (crew #606 MED-2)', () => {
  it('pid alive + start time matches → alive; the same pid with a DIFFERENT start (recycled) → gone; a dead pid → gone; no owner → gone', () => {
    const started = processStartedAt(process.pid);
    expect(started).not.toBeNull();
    expect(ownerAlive({ ownerPid: process.pid, ownerStartedAt: started! })).toBe(true);
    expect(ownerAlive({ ownerPid: process.pid, ownerStartedAt: 'Thu Jan  1 00:00:00 1970' })).toBe(false);
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid ?? 999_999;
    expect(ownerAlive({ ownerPid: dead, ownerStartedAt: started! })).toBe(false);
    expect(ownerAlive({})).toBe(false);
    expect(ownerAlive({ ownerPid: 0 })).toBe(false);
  });

  it('a pre-#606 sidecar (no ownerStartedAt) is checked by pid alone; an UNREADABLE start time today reads as alive — never reapable on uncertainty', () => {
    expect(ownerAlive({ ownerPid: process.pid })).toBe(true);
    expect(ownerAlive({ ownerPid: process.pid, ownerStartedAt: 'x' }, { startedAt: () => null })).toBe(true);
    expect(ownerAlive({ ownerPid: 4242, ownerStartedAt: 'x' }, { alive: () => true, startedAt: () => 'x' })).toBe(true);
    expect(ownerAlive({ ownerPid: 4242, ownerStartedAt: 'x' }, { alive: () => true, startedAt: () => 'y' })).toBe(false);
    expect(ownerAlive({ ownerPid: 4242, ownerStartedAt: 'x' }, { alive: () => false, startedAt: () => 'x' })).toBe(false);
  });
});

describe('busDataDirOf (F-043)', () => {
  it('maps a bus.db path to its directory and any other file name to null', () => {
    expect(busDataDirOf('/state/bus/bus.db')).toBe('/state/bus');
    expect(busDataDirOf('/state/custom.db')).toBeNull();
    expect(busDataDirOf('rel/bus.db')).toBe(join(process.cwd(), 'rel'));
  });
});

describe('bridgeEnvFor / bridgeEnvMatches', () => {
  it('carries only the DEFINED halves of the F-042/F-043 pair, ALWAYS the browsers path (BC-50), and compares all three', () => {
    // The browsers path is crew's own placement under the state home — it rides even when nothing
    // else is defined (crew ≥ 0.7.35; the key a pre-0.7.35 sidecar lacks, which is the recycle trigger).
    const browsers = recorderBrowsersPath();
    expect(bridgeEnvFor({})).toEqual({ PLAYWRIGHT_BROWSERS_PATH: browsers });
    expect(bridgeEnvFor({ studioOrigin: () => 'http://127.0.0.1:60785', busDataDir: '/fresh/bus' })).toEqual({
      WICKED_CREW_API: 'http://127.0.0.1:60785',
      WICKED_BUS_DATA_DIR: '/fresh/bus',
      PLAYWRIGHT_BROWSERS_PATH: browsers,
    });
    expect(bridgeEnvFor({ studioOrigin: () => null, busDataDir: null })).toEqual({ PLAYWRIGHT_BROWSERS_PATH: browsers });
    expect(bridgeEnvMatches({ WICKED_CREW_API: 'a' }, { WICKED_CREW_API: 'a' })).toBe(true);
    expect(bridgeEnvMatches({ WICKED_CREW_API: 'a' }, { WICKED_CREW_API: 'a', WICKED_BUS_DATA_DIR: '/b' })).toBe(false);
    expect(bridgeEnvMatches({ WICKED_CREW_API: 'a', WICKED_BUS_DATA_DIR: '/b' }, { WICKED_CREW_API: 'a', WICKED_BUS_DATA_DIR: '/b', PLAYWRIGHT_BROWSERS_PATH: browsers })).toBe(false);
    expect(bridgeEnvMatches({}, {})).toBe(true);
  });
});

describe('the spawn env + the sidecar (F-042 / F-043)', () => {
  it('spawns the bridge with THIS daemon\'s WICKED_CREW_API and WICKED_BUS_DATA_DIR on top of the daemon env, and records the pair beside the lockfile', async () => {
    const root = join(dir, 'root-a');
    const pool = poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') });
    const bridge = await pool.ensure(root);
    expect(spawns.length).toBe(1);
    const env = spawns[0]!.env;
    expect(env.WICKED_CREW_API).toBe('http://127.0.0.1:60785');
    expect(env.WICKED_BUS_DATA_DIR).toBe(join(dir, 'state', 'bus'));
    expect(env.PATH).toBe(process.env.PATH); // the daemon's own env rides underneath
    // The child really sees them (the F-042 failure was the bridge defaulting to :7701).
    expect(await envSeenBy(root)).toEqual({ crew: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') });
    // The sidecar names the LIVE pid (the bridge's, not npx's) and the pair.
    const sidecar = readCrewSidecar(root);
    expect(sidecar?.pid).toBe(bridge.pid);
    expect(sidecar?.pid).toBe(lock(root).pid);
    expect(sidecar?.env).toEqual({
      WICKED_CREW_API: 'http://127.0.0.1:60785',
      WICKED_BUS_DATA_DIR: join(dir, 'state', 'bus'),
      PLAYWRIGHT_BROWSERS_PATH: recorderBrowsersPath(),
    });
    expect(sidecar?.startedBy).toBe('wicked-crew');
    // The owner is ONE incarnation of this daemon: pid + the start time the process table reports.
    expect(sidecar?.ownerPid).toBe(process.pid);
    expect(sidecar?.ownerStartedAt).toBe(processStartedAt(process.pid));
    expect(existsSync(join(root, CREW_SIDECAR_NAME))).toBe(true);
  }, 30_000);

  it('crew#1843: the bridge gets none of the daemon\'s raw Azure DevOps credential', async () => {
    const names = ['AZURE_DEVOPS_EXT_PAT', 'CREW_ADO_TENANT_ID', 'CREW_ADO_CLIENT_ID', 'CREW_ADO_CLIENT_SECRET'];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) process.env[n] = 'made-up-ado-value'; // ggignore: a made-up test value
    try {
      const root = join(dir, 'root-ado');
      const before = spawns.length;
      await poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') }).ensure(root);
      expect(spawns.length).toBe(before + 1);
      const env = spawns.at(-1)!.env;
      for (const n of names) expect(env[n], n).toBeUndefined();
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      for (const n of names) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
    }
  }, 30_000);

  it('ADOPTS a crew-started bridge whose recorded pair matches (no spawn); a DIFFERENT pair whose owner daemon is GONE is recycled — killed, restarted with the right env, sidecar rewritten', async () => {
    const root = join(dir, 'root-b');
    const first = poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') });
    const b1 = await first.ensure(root);
    const spawnsAfterFirst = spawns.length;
    expect(readCrewSidecar(root)?.ownerPid).toBe(process.pid);

    // A second daemon with the SAME pair (a restart of this one) adopts silently.
    const logged: string[] = [];
    const same = poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') }, (m) => logged.push(m));
    const b2 = await same.ensure(root);
    expect(b2.pid).toBe(b1.pid);
    expect(spawns.length).toBe(spawnsAfterFirst);
    expect(logged).toEqual([]);

    // The owning daemon EXITED (a previous daemon on this root): its bridge, recorded with a
    // different pair, is nobody's — recycle it so the new daemon's events reach the new daemon.
    const deadOwner = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid ?? 999_999;
    const sidecar = readCrewSidecar(root)!;
    writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify({ ...sidecar, ownerPid: deadOwner }), 'utf8');
    expect(pidAlive(deadOwner)).toBe(false);
    let oldAliveAtSpawn: boolean | null = null;
    const successor = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, (m) => logged.push(m), {
      spawn: (r, e) => {
        oldAliveAtSpawn = pidAlive(b1.pid); // the replacement is spawned only once the old pid is PROVEN gone
        return spawnFake(r, e);
      },
    });
    const b3 = await successor.ensure(root);
    expect(b3.pid).not.toBe(b1.pid);
    expect(spawns.length).toBe(spawnsAfterFirst + 1);
    expect(oldAliveAtSpawn, 'the recycled pid must be gone before its replacement is spawned').toBe(false);
    expect(pidAlive(b1.pid)).toBe(false);
    expect(logged.some((m) => m.includes('recycling'))).toBe(true);
    expect(readCrewSidecar(root)?.ownerPid).toBe(process.pid);
    expect(await envSeenBy(root)).toEqual({ crew: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') });
    expect(readCrewSidecar(root)?.pid).toBe(b3.pid);
    expect(readCrewSidecar(root)?.env.WICKED_CREW_API).toBe('http://127.0.0.1:7701');
  }, 60_000);

  it('ADOPTING a matching crew bridge whose owner daemon is GONE claims it: ownerPid becomes this daemon, pid/env untouched, no spawn (F-W1-103)', async () => {
    const root = join(dir, 'root-claim');
    const pair = { origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') };
    const b1 = await poolWith(pair).ensure(root);
    const spawnsBefore = spawns.length;
    const recorded = readCrewSidecar(root)!;
    // The spawning daemon exited; its bridge (same pair — a restart of the same daemon identity)
    // is left with a dead owner, exactly what the boot/periodic sweeps reap.
    const deadOwner = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid ?? 999_999;
    expect(pidAlive(deadOwner)).toBe(false);
    writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify({ ...recorded, ownerPid: deadOwner }), 'utf8');
    expect(readCrewSidecar(root)?.ownerPid).toBe(deadOwner);

    const logged: string[] = [];
    const b2 = await poolWith(pair, (m) => logged.push(m)).ensure(root);

    expect(b2.pid).toBe(b1.pid);
    expect(spawns.length).toBe(spawnsBefore);
    expect(logged).toEqual([]);
    const claimed = readCrewSidecar(root)!;
    expect(claimed.ownerPid).toBe(process.pid);
    expect(claimed.ownerStartedAt).toBe(processStartedAt(process.pid));
    expect(claimed.pid).toBe(recorded.pid);
    expect(claimed.env).toEqual(recorded.env);
    expect(claimed.startedAt).toBe(recorded.startedAt);
  }, 30_000);

  it('NEVER recycles a mismatched bridge of UNPROVEN ownership — a pre-upgrade sidecar without ownerPid is refused, the bridge left running (codex r3 on #506)', async () => {
    const root = join(dir, 'root-e');
    const owner = poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') });
    const theirs = await owner.ensure(root);
    const sidecar = readCrewSidecar(root)!;
    const { ownerPid: _dropped, ...legacy } = sidecar as typeof sidecar & { ownerPid?: number };
    void _dropped;
    writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify(legacy), 'utf8');
    expect(readCrewSidecar(root)?.ownerPid).toBeUndefined();
    const logged: string[] = [];
    const spawnsBefore = spawns.length;
    const other = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, (m) => logged.push(m));
    await expect(other.ensure(root)).rejects.toBeInstanceOf(BridgeUnavailableError);
    await expect(other.ensure(root)).rejects.toThrow(/cannot identify/);
    expect(pidAlive(theirs.pid), 'a bridge of unproven ownership must never be killed').toBe(true);
    expect(spawns.length).toBe(spawnsBefore);
    expect(logged.some((m) => m.includes('unproven ownership'))).toBe(true);
    const hint = await other.ensure(root).catch((e: BridgeUnavailableError) => e.hint);
    expect(String(hint)).toContain(`kill ${theirs.pid}`);
  }, 60_000);

  it('NEVER kills a bridge another LIVE daemon owns (codex on #506): a foreign healthy bridge is left running and this daemon is refused with the fix named', async () => {
    const root = join(dir, 'root-d');
    const owner = poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') });
    const theirs = await owner.ensure(root);
    // The sidecar names a DIFFERENT daemon that is still alive (this very test process stands in
    // for it — any live pid that is not `process.pid` of the adopting daemon would do; we spoof
    // the owner as a live helper process).
    const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(helper);
    const sidecar = readCrewSidecar(root)!;
    // …recorded truthfully: the helper's pid AND its start time (a live daemon, not a recycled pid).
    writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify({ ...sidecar, ownerPid: helper.pid, ownerStartedAt: processStartedAt(helper.pid!) }), 'utf8');
    const logged: string[] = [];
    const spawnsBefore = spawns.length;
    const intruder = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, (m) => logged.push(m));
    await expect(intruder.ensure(root)).rejects.toBeInstanceOf(BridgeUnavailableError);
    await expect(intruder.ensure(root)).rejects.toThrow(/owned by another running crew daemon/);
    expect(pidAlive(theirs.pid), 'the foreign bridge must still be running').toBe(true);
    expect(spawns.length).toBe(spawnsBefore);
    expect(logged.some((m) => m.includes('NOT recycling'))).toBe(true);
    const hint = await intruder.ensure(root).catch((e: BridgeUnavailableError) => e.hint);
    expect(String(hint)).toContain('interactiveRoot');
    expect(readCrewSidecar(root)?.pid).toBe(theirs.pid); // untouched
    helper.kill('SIGKILL');
  }, 60_000);

  it('a RECYCLED owner pid is "owner gone" (crew #606 MED-2): the sidecar names a live pid whose start time is not the recorded one → the mismatched bridge is recycled, the unrelated live process untouched', async () => {
    const root = join(dir, 'root-recycled-owner');
    const b1 = await poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') }).ensure(root);
    // A live process that happens to hold the pid the dead owner daemon had — a different incarnation.
    const squatter = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(squatter);
    const sidecar = readCrewSidecar(root)!;
    writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify({ ...sidecar, ownerPid: squatter.pid, ownerStartedAt: 'Thu Jan  1 00:00:00 1970' }), 'utf8');
    expect(pidAlive(squatter.pid!)).toBe(true);
    const logged: string[] = [];
    const successor = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, (m) => logged.push(m));
    const b2 = await successor.ensure(root);
    expect(b2.pid).not.toBe(b1.pid);
    expect(pidAlive(b1.pid)).toBe(false);
    expect(logged.some((m) => m.includes('recycling'))).toBe(true);
    expect(pidAlive(squatter.pid!), 'the process holding the recycled pid is never signalled').toBe(true);
    const claimed = readCrewSidecar(root)!;
    expect(claimed.ownerPid).toBe(process.pid);
    expect(claimed.ownerStartedAt).toBe(processStartedAt(process.pid));
    expect(claimed.env.WICKED_CREW_API).toBe('http://127.0.0.1:7701');
    squatter.kill('SIGKILL');
  }, 60_000);

  it('ADOPTS a bridge nobody recorded (operator-run / pre-upgrade) with a warning that names the pid and the fix — never kills it', async () => {
    const root = join(dir, 'root-c');
    // An operator's own `wicked-interactive serve`: no sidecar, no crew env.
    mkdirSync(root, { recursive: true });
    const operatorPid = await operatorBridge(root);
    expect(lock(root).pid).toBe(operatorPid);
    expect(existsSync(join(root, CREW_SIDECAR_NAME))).toBe(false);

    const logged: string[] = [];
    const spawnsBefore = spawns.length;
    const pool = poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') }, (m) => logged.push(m));
    const adopted = await pool.ensure(root);
    expect(adopted.pid).toBe(operatorPid);
    expect(pidAlive(operatorPid)).toBe(true);
    expect(spawns.length).toBe(spawnsBefore);
    const warning = logged.find((m) => m.includes('did not start'));
    expect(warning).toBeDefined();
    expect(warning).toContain(`kill ${operatorPid}`);
    expect(warning).toContain('WICKED_CREW_API=http://127.0.0.1:60785');
  }, 30_000);
});

describe('recycling fails closed (codex r4 on #506)', () => {
  const EPERM = (): never => {
    throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  };

  it('a REFUSED signal (EPERM) refuses the start: the error names the pid and its owner, nothing is spawned, the sidecar is untouched, the bridge lives', async () => {
    const root = join(dir, 'root-eperm');
    const { pid, owner, sidecar } = await orphanedMismatch(root);
    const spawnsBefore = spawns.length;
    const logged: string[] = [];
    const successor = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, (m) => logged.push(m), { kill: EPERM });
    const err = await successor.ensure(root).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeUnavailableError);
    const { message, hint } = err as BridgeUnavailableError;
    expect(message).toContain(`pid ${pid}`);
    expect(message).toContain(`daemon pid ${owner}`);
    expect(message).toContain('EPERM');
    expect(hint).toContain(`kill ${pid}`);
    expect(spawns.length, 'no replacement beside a bridge that may still be running').toBe(spawnsBefore);
    expect(sidecarBytes(root), 'the sidecar is never relabelled on a failed stop').toBe(sidecar);
    expect(pidAlive(pid)).toBe(true);
    expect(logged.some((m) => m.includes('could not stop'))).toBe(true);
  }, 30_000);

  it('a bridge STILL ALIVE after SIGTERM, the grace and SIGKILL refuses the start — bounded wait, sidecar untouched, nothing spawned', async () => {
    const root = join(dir, 'root-immortal');
    const { pid, owner, sidecar } = await orphanedMismatch(root, { FAKE_IGNORE_SIGTERM: '1' });
    const signals: string[] = [];
    const spawnsBefore = spawns.length;
    const successor = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, undefined, {
      // SIGTERM is delivered (and ignored by the bridge); SIGKILL is swallowed — an ineffective kill.
      kill: (p, sig) => {
        signals.push(sig);
        if (sig !== 'SIGKILL') process.kill(p, sig);
      },
      recycleGraceMs: 200,
      recycleHardMs: 200,
    });
    const t0 = Date.now();
    const err = await successor.ensure(root).catch((e: unknown) => e);
    expect(Date.now() - t0).toBeLessThan(5_000); // bounded, not the 3 s + 1 s production budget either
    expect(err).toBeInstanceOf(BridgeUnavailableError);
    expect((err as Error).message).toContain(`pid ${pid}`);
    expect((err as Error).message).toContain(`daemon pid ${owner}`);
    expect((err as Error).message).toContain('still running');
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(spawns.length).toBe(spawnsBefore);
    expect(sidecarBytes(root)).toBe(sidecar);
    expect(pidAlive(pid), 'the immortal bridge is still there — and we said so instead of relabelling it').toBe(true);
    process.kill(pid, 'SIGKILL');
    await waitFor(() => !pidAlive(pid));
  }, 30_000);

  it('a replacement that answers with the RECYCLED pid is refused (the liveness probe lied), our own spawn is abandoned, the sidecar untouched', async () => {
    const root = join(dir, 'root-same-pid');
    const { pid, sidecar } = await orphanedMismatch(root, { FAKE_IGNORE_SIGTERM: '1' });
    let sleeper: ChildProcess | null = null;
    const successor = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, undefined, {
      kill: () => {}, // signals go nowhere
      alive: (p) => (p === pid ? false : pidAlive(p)), // ...and the process table claims it left
      recycleGraceMs: 50,
      recycleHardMs: 50,
      spawn: () => (sleeper = spawnSleeper()), // the "replacement" never takes the lockfile
    });
    const err = await successor.ensure(root).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeUnavailableError);
    expect((err as Error).message).toContain(`pid ${pid}`);
    expect((err as Error).message).toContain('still answering');
    // crew#510: `terminate()` drops the record once the pid is PROVEN gone — here the injected
    // liveness probe claimed it left, so the record goes and nothing is claimed on that pid. A
    // record left behind is what let a later daemon recycle (kill) a bridge it never started.
    expect(sidecarBytes(root)).toBeNull();
    void sidecar;
    expect(sleeper).not.toBeNull();
    await waitFor(() => !pidAlive(sleeper!.pid!)); // ours, so it is stopped
    expect(pidAlive(pid)).toBe(true);
    process.kill(pid, 'SIGKILL');
    await waitFor(() => !pidAlive(pid));
  }, 30_000);

  it('a FOREIGN bridge that takes the lockfile while we start is refused and never written into the sidecar; our spawn is abandoned; the foreign bridge is left alone', async () => {
    const root = join(dir, 'root-foreign');
    let sleeper: ChildProcess | null = null;
    const pool = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, undefined, {
      spawn: () => {
        sleeper = spawnSleeper();
        void operatorBridge(root); // races our start and wins the lockfile
        return sleeper;
      },
      // The lookup says: that pid's parent is some shell (4242), whose parent is the init process.
      parentOf: (p) => (p === 4242 ? 1 : 4242),
    });
    const err = await pool.ensure(root).catch((e: unknown) => e);
    const foreignPid = lock(root).pid;
    expect(foreignPid).not.toBe(sleeper!.pid);
    expect(err).toBeInstanceOf(BridgeUnavailableError);
    expect((err as Error).message).toContain('did not start');
    expect((err as Error).message).toContain(`pid ${foreignPid}`);
    expect(sidecarBytes(root), 'a sidecar is a claim of ownership; none for a pid we did not spawn').toBeNull();
    await waitFor(() => !pidAlive(sleeper!.pid!));
    expect(pidAlive(foreignPid)).toBe(true);
  }, 30_000);

  it('a lineage that cannot be read is USED but not recorded — no sidecar, a log line saying so (a bridge that does not echo the spawn token)', async () => {
    const root = join(dir, 'root-unknown-lineage');
    const logged: string[] = [];
    const pool = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, (m) => logged.push(m), {
      spawn: (r, e) => {
        // The lockfile ends up naming a pid that is NOT the child handle we got back (an `npx` wrapper
        // would look like this) and the platform cannot tell us who its parent is.
        spawnFake(r, { ...e, FAKE_LEGACY_BRIDGE: '1' });
        return spawnSleeper();
      },
      parentOf: () => null,
    });
    const bridge = await pool.ensure(root);
    expect(pidAlive(bridge.pid)).toBe(true);
    expect(sidecarBytes(root)).toBeNull();
    expect(logged.some((m) => m.includes('NOT recording'))).toBe(true);
  }, 30_000);

  it('crew#509: a bridge that ECHOES the spawn token is proven ours with no process table — recorded, token in the sidecar', async () => {
    const root = join(dir, 'root-token-ours');
    const pool = poolWith({ origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') }, undefined, {
      // The same shape as the unknown-lineage case (wrapper pid, unreadable ps) — the token decides.
      spawn: (r, e) => {
        spawnFake(r, e);
        return spawnSleeper();
      },
      parentOf: () => {
        throw new Error('the process table must not be consulted when the bridge echoes the token');
      },
    });
    const bridge = await pool.ensure(root);
    const issued = spawns[spawns.length - 1]!.env[SPAWN_TOKEN_ENV];
    expect(typeof issued).toBe('string');
    expect(issued).toMatch(/^[0-9a-f]{32}$/);
    expect(bridge.spawnToken).toBe(issued);
    const sidecar = readCrewSidecar(root);
    expect(sidecar).toMatchObject({ pid: bridge.pid, spawnToken: issued });
    // The token is per spawn, not configuration: it never rides the recorded env.
    expect(Object.keys(sidecar!.env)).not.toContain(SPAWN_TOKEN_ENV);
  }, 30_000);

  it('crew#509: tokenLineage — same token ours, another token foreign, none undecided (fall back to ps); the sidecar check prefers the token', () => {
    expect(tokenLineage({ spawnToken: 'a' }, 'a')).toBe('ours');
    expect(tokenLineage({ spawnToken: 'b' }, 'a')).toBe('foreign');
    expect(tokenLineage({ spawnToken: null }, 'a')).toBeNull();
    expect(tokenLineage({}, 'a')).toBeNull();
    const side = { pid: 7, env: {}, startedBy: 'wicked-crew' as const, startedAt: '2026-01-01T00:00:00.000Z', bridgeStartedAt: '2026-01-01T00:00:00.000Z', spawnToken: 't1' };
    expect(sidecarNamesBridge(side, { host: 'h', port: 1, pid: 7, startedAt: '2026-01-01T00:00:00.000Z', spawnToken: 't1' })).toBe('names-it');
    // Same pid AND same start marker, different token: a different bridge — the token wins.
    expect(sidecarNamesBridge(side, { host: 'h', port: 1, pid: 7, startedAt: '2026-01-01T00:00:00.000Z', spawnToken: 't2' })).toBe('stale');
    // A lockfile without the echo is judged the pre-token way.
    expect(sidecarNamesBridge(side, { host: 'h', port: 1, pid: 7, startedAt: '2026-01-01T00:00:00.000Z', spawnToken: null })).toBe('names-it');
  });

  it('spawnLineage: the child itself or a descendant is ours; the init process or a cycle is foreign; an unreadable hop or too many hops is unknown', () => {
    const tree = new Map<number, number>([
      [300, 200], // node ← sh
      [200, 100], // sh ← npx (the child we spawned)
      [100, 50], // npx ← this daemon
      [50, 1],
      [900, 800], // somebody else's: ← their shell
      [800, 1],
    ]);
    const parentOf = (p: number): number | null => tree.get(p) ?? null;
    expect(spawnLineage(100, 100, parentOf)).toBe('ours');
    expect(spawnLineage(300, 100, parentOf)).toBe('ours');
    expect(spawnLineage(900, 100, parentOf)).toBe('foreign');
    expect(spawnLineage(50, 100, parentOf)).toBe('foreign'); // our own ancestor is not our child
    expect(spawnLineage(777, 100, parentOf)).toBe('unknown'); // no such hop
    expect(spawnLineage(300, 100, () => null)).toBe('unknown');
    const cycle = (p: number): number | null => (p === 5 ? 6 : 5);
    expect(spawnLineage(5, 100, cycle)).toBe('foreign');
    expect(spawnLineage(1000, 100, (p) => p + 1)).toBe('unknown'); // never reaches the child within the hop budget
  });

  it('parentPidOf reads the real process table: a grandchild\'s parent is our child, our child\'s parent is this process, nonsense is null', async () => {
    // node -e spawns a sleeper and prints ITS pid, then idles — a two-hop chain like npx → node.
    const child = spawn(
      process.execPath,
      ['-e', "const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});process.stdout.write(String(c.pid));setInterval(()=>{},1000)"],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    children.push(child);
    let out = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    await waitFor(() => /^\d+$/.test(out.trim()));
    const grandchild = Number(out.trim());
    try {
      expect(parentPidOf(grandchild)).toBe(child.pid);
      expect(parentPidOf(child.pid!)).toBe(process.pid);
      expect(spawnLineage(grandchild, child.pid!, parentPidOf)).toBe('ours');
      expect(spawnLineage(process.pid, child.pid!, parentPidOf)).toBe('foreign');
    } finally {
      try {
        process.kill(grandchild, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
    expect(parentPidOf(0)).toBeNull();
    expect(parentPidOf(-1)).toBeNull();
    expect(parentPidOf(2 ** 22 + 12345)).toBeNull();
  }, 30_000);
});

describe('a sidecar names a bridge INSTANCE, not a pid (crew#510)', () => {
  it('sidecarNamesBridge: the recorded lockfile marker decides; a different (or missing) marker is STALE; a pre-marker record is judged by "the lockfile cannot post-date the record"', () => {
    const live = { host: '127.0.0.1', port: 1, pid: 42, startedAt: '2026-09-29T10:00:00.000Z' };
    const base = { env: {}, startedBy: 'wicked-crew' as const, startedAt: '2026-09-29T10:00:01.000Z' };
    // With the marker: equal → this instance; anything else → a different bridge on the same pid.
    expect(sidecarNamesBridge({ ...base, pid: 42, bridgeStartedAt: live.startedAt }, live)).toBe('names-it');
    expect(sidecarNamesBridge({ ...base, pid: 42, bridgeStartedAt: '2026-09-29T09:00:00.000Z' }, live)).toBe('stale');
    expect(sidecarNamesBridge({ ...base, pid: 42, bridgeStartedAt: live.startedAt }, { ...live, startedAt: null })).toBe('stale');
    expect(sidecarNamesBridge({ ...base, pid: 7, bridgeStartedAt: live.startedAt }, live)).toBe('other-pid');
    // Pre-marker record: crew records it AFTER the bridge answers, so a lockfile that started
    // later is a different bridge; one that started before (or within the clock skew) is this one.
    expect(sidecarNamesBridge({ ...base, pid: 42 }, live)).toBe('names-it');
    expect(sidecarNamesBridge({ ...base, pid: 42 }, { ...live, startedAt: '2026-09-29T10:00:01.500Z' })).toBe('names-it');
    expect(sidecarNamesBridge({ ...base, pid: 42 }, { ...live, startedAt: '2026-09-29T10:05:00.000Z' })).toBe('stale');
    // Nothing to compare (a lockfile without the field, an unparseable stamp) → the pid stands alone.
    expect(sidecarNamesBridge({ ...base, pid: 42 }, { ...live, startedAt: null })).toBe('names-it');
    expect(sidecarNamesBridge({ ...base, pid: 42, startedAt: 'not a date' }, live)).toBe('names-it');
  });

  it('records the live lockfile\'s startedAt as the instance marker when it starts a bridge', async () => {
    const root = join(dir, 'root-marker');
    const bridge = await poolWith({ origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') }).ensure(root);
    const lockJson = JSON.parse(readFileSync(join(root, LOCK_NAME), 'utf8')) as { startedAt: string };
    const sidecar = readCrewSidecar(root)!;
    expect(sidecar.pid).toBe(bridge.pid);
    expect(sidecar.bridgeStartedAt).toBe(lockJson.startedAt);
  }, 30_000);

  it('crew#1346: an operator bridge counts as up only once its lockfile parses, not once the file exists', async () => {
    const root = join(dir, 'root-lock-mid-write');
    mkdirSync(root, { recursive: true });
    // The window a bridge's write leaves open: the lockfile exists (the open truncated it) and holds no record yet.
    writeFileSync(join(root, LOCK_NAME), '');
    const pid = await operatorBridge(root);
    const record = JSON.parse(readFileSync(join(root, LOCK_NAME), 'utf8')) as { pid: number; startedAt: string };
    expect(record.pid).toBe(pid);
    expect(typeof record.startedAt).toBe('string');
  }, 30_000);

  it('a STALE sidecar on a reused pid is never a kill licence: the foreign bridge that holds the pid is adopted with a warning, not recycled, and the stale record is dropped', async () => {
    const root = join(dir, 'root-reused-pid');
    // A bridge crew never started (an operator's `wicked-interactive serve`, or another daemon's
    // pool) is answering on this root.
    mkdirSync(root, { recursive: true });
    const foreignPid = await operatorBridge(root);
    const foreignLock = JSON.parse(readFileSync(join(root, LOCK_NAME), 'utf8')) as { startedAt: string };
    // Crew's record from a PREVIOUS bridge that died and left this pid behind: same pid, a
    // different env pair, an owner daemon that is gone, and the dead bridge's own marker.
    const deadOwner = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid ?? 999_999;
    expect(pidAlive(deadOwner)).toBe(false);
    writeFileSync(join(root, CREW_SIDECAR_NAME), staleRecord(foreignPid, deadOwner, join(dir, 'state', 'bus')), 'utf8');
    expect(foreignLock.startedAt).not.toBe('2026-01-01T00:00:00.000Z');

    const logged: string[] = [];
    const spawnsBefore = spawns.length;
    const adopted = await poolWith(
      { origin: 'http://127.0.0.1:7701', bus: join(dir, 'other', 'bus') },
      (m) => logged.push(m),
    ).ensure(root);

    expect(adopted.pid).toBe(foreignPid);
    expect(pidAlive(foreignPid), 'a bridge crew did not start must never be killed on a stale record').toBe(true);
    expect(spawns.length).toBe(spawnsBefore);
    expect(logged.some((m) => m.includes('pid was reused'))).toBe(true);
    expect(logged.some((m) => m.includes('recycling'))).toBe(false);
    expect(sidecarBytes(root), 'the record describes a bridge that is gone').toBeNull();
  }, 30_000);

  it('a pre-crew#510 record that IS about the live bridge is adopted and upgraded with the instance marker', async () => {
    const root = join(dir, 'root-marker-upgrade');
    const pair = { origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') };
    const bridge = await poolWith(pair).ensure(root);
    const recorded = readCrewSidecar(root)!;
    const { bridgeStartedAt: marker, ...legacy } = recorded;
    expect(marker).toBeDefined();
    writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify(legacy), 'utf8');
    expect(readCrewSidecar(root)?.bridgeStartedAt).toBeUndefined();

    const logged: string[] = [];
    const spawnsBefore = spawns.length;
    const adopted = await poolWith(pair, (m) => logged.push(m)).ensure(root);

    expect(adopted.pid).toBe(bridge.pid);
    expect(spawns.length).toBe(spawnsBefore);
    expect(logged).toEqual([]);
    const upgraded = readCrewSidecar(root)!;
    expect(upgraded.bridgeStartedAt).toBe(marker);
    expect(upgraded.pid).toBe(recorded.pid);
    expect(upgraded.env).toEqual(recorded.env);
    expect(upgraded.startedAt).toBe(recorded.startedAt);
  }, 30_000);
});

describe('crew#1288 bridge version adoption', () => {
  function belowFloor(root: string): void {
    const path = join(root, LOCK_NAME);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), version: '0.14.1' }));
  }

  it('recycles a below-floor bridge with matching env and a gone owner', async () => {
    const root = join(dir, 'below-floor-owned');
    mkdirSync(root);
    const pair = { origin: 'http://127.0.0.1:60785', bus: join(dir, 'state', 'bus') };
    const { pid } = await orphanedMismatch(root);
    belowFloor(root);
    const replacement = await poolWith(pair).ensure(root);
    expect(replacement.pid).not.toBe(pid);
    expect(pidAlive(pid)).toBe(false);
  });

  it('refuses an unrecorded below-floor bridge without killing it', async () => {
    const root = join(dir, 'below-floor-unrecorded');
    mkdirSync(root);
    const pid = await operatorBridge(root);
    belowFloor(root);
    const spawnsBefore = spawns.length;
    const err = await poolWith({ origin: 'http://127.0.0.1:60785', bus: null }).ensure(root).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeUnavailableError);
    const hint = (err as BridgeUnavailableError).hint;
    expect(hint).toContain(`Wicked Interactive 0.14.1 is already running for this folder (pid ${pid})`);
    expect(hint).toContain(`this Crew needs ${resolveInteractiveSpec().range}`);
    expect(hint).not.toContain('kill');
    expect(hint.indexOf('Save open work')).toBeGreaterThan(-1);
    expect(hint.indexOf('Save open work')).toBeLessThan(hint.indexOf('to stop it'));
    expect(spawns.length).toBe(spawnsBefore);
    expect(pidAlive(pid)).toBe(true);
  });
});

describe('no bridge is started, adopted or recycled before the daemon is bound (crew#2225)', () => {
  const bus = (): string => join(dir, 'state', 'bus');

  it('studioOrigin() null: ensure refuses with a retriable BridgeUnavailableError and never spawns; once bound it spawns WITH WICKED_CREW_API', async () => {
    const root = join(dir, 'prebind-spawn');
    const env: { origin: string | null; bus: string | null } = { origin: null, bus: bus() };
    const pool = poolWith(env, undefined, { originWaitMs: 150 });
    const before = spawns.length;
    const err = await pool.ensure(root).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeUnavailableError);
    expect((err as BridgeUnavailableError).hint).toMatch(/retry/);
    expect(spawns.length).toBe(before);
    expect(pool.keys()).toEqual([]);
    env.origin = 'http://127.0.0.1:60785'; // the listen happened
    const b = await pool.ensure(root);
    expect(spawns.length).toBe(before + 1);
    expect(spawns[before]!.env['WICKED_CREW_API']).toBe('http://127.0.0.1:60785');
    expect(readCrewSidecar(root)?.env.WICKED_CREW_API).toBe('http://127.0.0.1:60785');
    expect(await envSeenBy(root)).toMatchObject({ crew: 'http://127.0.0.1:60785' });
    expect(pidAlive(b.pid)).toBe(true);
  }, 30_000);

  it('a request made before the bind WAITS for it and then goes on as if it came after: one bridge, with the origin, no lost work', async () => {
    const root = join(dir, 'prebind-wait');
    const env: { origin: string | null; bus: string | null } = { origin: null, bus: bus() };
    const pool = poolWith(env, undefined, { originWaitMs: 10_000 });
    const before = spawns.length;
    const calls = [pool.ensure(root), pool.ensure(root), pool.ensure(root)]; // event handlers during a slow boot
    await new Promise((r) => setTimeout(r, 300));
    expect(spawns.length).toBe(before); // still waiting: nothing started pre-bind
    env.origin = 'http://127.0.0.1:60785'; // listen happened
    const bridges = await Promise.all(calls);
    expect(new Set(bridges.map((b) => b.pid)).size).toBe(1);
    expect(spawns.length).toBe(before + 1);
    expect(spawns[before]!.env['WICKED_CREW_API']).toBe('http://127.0.0.1:60785');
  }, 30_000);

  it('stopWaiting (daemon closing): a request waiting for the bind gives up at once, and a later one refuses without waiting', async () => {
    const root = join(dir, 'prebind-close');
    const pool = poolWith({ origin: null, bus: bus() }, undefined, { originWaitMs: 60_000 });
    const before = spawns.length;
    const waiting = pool.ensure(root).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 150));
    const t0 = Date.now();
    pool.stopWaiting();
    expect(await waiting).toBeInstanceOf(BridgeUnavailableError);
    expect(Date.now() - t0).toBeLessThan(2_000);
    const t1 = Date.now();
    await expect(pool.ensure(root)).rejects.toBeInstanceOf(BridgeUnavailableError);
    expect(Date.now() - t1).toBeLessThan(500);
    expect(spawns.length).toBe(before);
  }, 30_000);

  it('a burst of callers that outwait the bind all get the refusal and still start nothing (in-flight map is not poisoned)', async () => {
    const root = join(dir, 'prebind-burst');
    const env: { origin: string | null; bus: string | null } = { origin: null, bus: bus() };
    const pool = poolWith(env, undefined, { originWaitMs: 150 });
    const before = spawns.length;
    const results = await Promise.allSettled([pool.ensure(root), pool.ensure(root), pool.ensure(root)]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(spawns.length).toBe(before);
    env.origin = 'http://127.0.0.1:60785';
    await pool.ensure(root);
    expect(spawns.length).toBe(before + 1);
  }, 30_000);

  it('kill -9 then restart: an orphaned GOOD bridge (it has the origin) is left alone pre-bind and ADOPTED after it — never recycled into one without the origin', async () => {
    const root = join(dir, 'prebind-kill9');
    const origin = 'http://127.0.0.1:60785';
    const first = await poolWith({ origin, bus: bus() }).ensure(root); // the daemon that is then SIGKILLed: its bridge lives on
    const gone = deadPid();
    writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify({ ...readCrewSidecar(root)!, ownerPid: gone }), 'utf8');
    const sidecarBefore = sidecarBytes(root);
    const killed: number[] = [];
    const env: { origin: string | null; bus: string | null } = { origin: null, bus: bus() };
    const restarted = poolWith(env, undefined, { originWaitMs: 150, kill: (pid) => void killed.push(pid) });
    const before = spawns.length;
    await expect(restarted.ensure(root)).rejects.toBeInstanceOf(BridgeUnavailableError); // the boot task, pre-bind
    expect(killed).toEqual([]);
    expect(pidAlive(first.pid)).toBe(true);
    expect(sidecarBytes(root)).toBe(sidecarBefore);
    env.origin = origin; // bound (same port: a restart)
    const adopted = await restarted.ensure(root);
    expect(adopted.pid).toBe(first.pid);
    expect(spawns.length).toBe(before);
    expect(await envSeenBy(root)).toMatchObject({ crew: origin });
    expect(readCrewSidecar(root)?.ownerPid).toBe(process.pid);
  }, 30_000);

  it('a bridge recorded WITHOUT the crew API (what the old boot path left behind) is recycled once the origin is bound, and comes back with it', async () => {
    const root = join(dir, 'prebind-stale-env');
    const orphan = deadPid();
    // The bridge the old daemon started pre-listen: real child, no WICKED_CREW_API in its env or its sidecar.
    const old = await new InteractiveBridgePool({ spawn: spawnFake, startTimeoutMs: 15_000, healthTimeoutMs: 1_000 }).ensure(root);
    expect(await envSeenBy(root)).toMatchObject({ crew: null });
    writeFileSync(join(root, CREW_SIDECAR_NAME), JSON.stringify({ ...readCrewSidecar(root)!, ownerPid: orphan }), 'utf8');
    const logged: string[] = [];
    const bound = poolWith({ origin: 'http://127.0.0.1:60785', bus: null }, (m) => logged.push(m));
    const fresh = await bound.ensure(root);
    expect(fresh.pid).not.toBe(old.pid);
    expect(pidAlive(old.pid)).toBe(false);
    expect(await envSeenBy(root)).toMatchObject({ crew: 'http://127.0.0.1:60785' });
    expect(readCrewSidecar(root)?.env.WICKED_CREW_API).toBe('http://127.0.0.1:60785');
    expect(logged.some((m) => m.includes('recycling'))).toBe(true);
  }, 30_000);

  it('negative: a pool built with no studioOrigin at all (no daemon behind it) still starts a bridge, with no WICKED_CREW_API', async () => {
    const root = join(dir, 'prebind-noorigin-io');
    const before = spawns.length;
    const pool = new InteractiveBridgePool({ spawn: spawnFake, startTimeoutMs: 15_000, healthTimeoutMs: 1_000 });
    const b = await pool.ensure(root);
    expect(pidAlive(b.pid)).toBe(true);
    expect(spawns.length).toBe(before + 1);
    expect(spawns[before]!.env['WICKED_CREW_API']).toBeUndefined();
  }, 30_000);
});

/** A pid that was a child of this test and has exited. */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid ?? 999_999;
}
