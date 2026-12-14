// The daemon's wiring of the team auto-drain (crew#2155, review F4): over the REAL server assembly (createServer). A local
// install (a file store) starts no drain and never touches its outbox; a team store drains its outbox at boot through the
// real replay, removes the archive once everything is accounted for, and leaves the engine's emit queue alone.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CoreAdapter } from '../src/core/adapter.js';
import { createServer } from '../src/api/server.js';
import type { GovernanceStoreLocation } from '../src/core/governance-store.js';
import { removeScratch } from './setup/scratch.js';

async function boot(team: boolean): Promise<{ close: () => Promise<void>; outbox: string; queue: string; sidecar: string; scratch: string }> {
  const scratch = mkdtempSync(join(tmpdir(), 'crew-autodrain-wiring-'));
  const coreDbPath = join(scratch, 'core.db');
  const sidecar = `${coreDbPath}.governance`;
  mkdirSync(sidecar, { recursive: true });
  const outbox = join(sidecar, 'emit-outbox.ndjson');
  const queue = join(sidecar, 'emit-queue.ndjson');
  writeFileSync(outbox, '{"type":"a","ts":1}\n{"type":"b","ts":2}\n');
  writeFileSync(queue, '{"type":"q","ts":3}\n');
  const location = {
    dbPath: team ? 'postgres://u:p@127.0.0.1:1/d?schema=t_governance' : join(sidecar, 'governance.db'),
    displayPath: team ? 'postgres://***@127.0.0.1:1/d?schema=t_governance' : join(sidecar, 'governance.db'),
    source: team ? 'team-store' : 'core-db-sidecar',
    outboxPath: outbox,
    outboxSource: 'core-db-sidecar',
    sidecarDir: sidecar,
    coreDbPath,
  } as unknown as GovernanceStoreLocation;
  const adapter = {
    stub: true,
    governanceStore: location,
    projectsSupported: () => false,
    getSettings: async () => ({}),
    onLaunch: (): (() => void) => () => undefined,
    onEvent: () => () => {},
  } as unknown as CoreAdapter;
  const app = await createServer(adapter, {
    auth: { mode: 'off' },
    auditPath: join(scratch, 'audit.log'),
    projectEvents: { disabled: true },
    interactiveWsRelay: { disabled: true },
    stallWatchdog: { enabled: false },
    studioRoot: join(scratch, 'no-studio'),
  });
  await app.ready();
  return { close: () => app.close(), outbox, queue, sidecar, scratch };
}

afterEach(() => vi.restoreAllMocks());

describe('the daemon wires the governance auto-drain only for a team store', () => {
  it('a local install starts nothing: the engine is never asked to replay and the outbox is untouched', async () => {
    vi.spyOn(CoreAdapter, 'replayEmitOutboxSupported').mockReturnValue(true);
    const spy = vi.spyOn(CoreAdapter, 'replayEmitOutbox').mockResolvedValue({ read: 2, replayed: 2, failed: [], already_present: 0 });
    const t = await boot(false);
    try {
      await new Promise((r) => setTimeout(r, 150));
      expect(spy).not.toHaveBeenCalled();
      expect(readFileSync(t.outbox, 'utf8')).toBe('{"type":"a","ts":1}\n{"type":"b","ts":2}\n');
    } finally {
      await t.close();
      removeScratch(t.scratch);
    }
  });

  it('a team store drains its outbox at boot, drops the archive once everything landed, and never touches the emit queue', async () => {
    vi.spyOn(CoreAdapter, 'replayEmitOutboxSupported').mockReturnValue(true);
    const spy = vi.spyOn(CoreAdapter, 'replayEmitOutbox').mockResolvedValue({ read: 2, replayed: 2, failed: [], already_present: 0 });
    const t = await boot(true);
    try {
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(readdirSync(t.sidecar).filter((n) => n.includes('.replayed-'))).toEqual([]));
      expect(existsSync(t.outbox)).toBe(false);
      expect(readFileSync(t.queue, 'utf8')).toBe('{"type":"q","ts":3}\n');
      expect(String(spy.mock.calls[0]![0])).toContain('.replayed-');
    } finally {
      await t.close();
      removeScratch(t.scratch);
    }
  });
});
