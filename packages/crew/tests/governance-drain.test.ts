// The team profile's drain over the REAL replay path (crew#2155, review F1/F2/F4): a persistent per-record failure must not
// multiply archives or bytes, a poison line is parked once, an interrupted archive is replayed in place, and the wiring
// the daemon uses (createStoreDrain + the auto-drain) never touches the emit queue. Only the engine call is stubbed.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CoreAdapter, type EmitOutboxReplayReport } from '../src/core/adapter.js';
import { createGovernanceAutoDrain } from '../src/api/governance-autodrain.js';
import { createStoreDrain } from '../src/api/governance-drain.js';
import type { GovernanceStoreLocation } from '../src/core/governance-store.js';

let dir: string;
let outbox: string;
let store: GovernanceStoreLocation;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crew-drain-'));
  outbox = join(dir, 'emit-outbox.ndjson');
  store = { dbPath: 'postgres://u:p@h:5432/d?schema=x_governance', displayPath: 'postgres://***@h:5432/d?schema=x_governance', source: 'team-store', outboxPath: outbox, outboxSource: 'derived' } as unknown as GovernanceStoreLocation;
  vi.spyOn(CoreAdapter, 'replayEmitOutboxSupported').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const POISON = '{"type":"poison","ts":1';
/** An engine that lands every parseable line and fails the poison line, reading the file it is handed. */
function engine(): void {
  vi.spyOn(CoreAdapter, 'replayEmitOutbox').mockImplementation(async (file: string): Promise<EmitOutboxReplayReport> => {
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
    const failed = lines.filter((l) => l.startsWith(POISON)).map((line) => ({ line, reason: 'not JSON' }));
    return { read: lines.length, replayed: lines.length - failed.length, failed, already_present: 0 };
  });
}
const names = (): string[] => readdirSync(dir).sort();
const bytes = (): number => names().reduce((n, f) => n + readFileSync(join(dir, f)).length, 0);

describe('the team store drain', () => {
  it('a line that ALWAYS fails does not multiply archives or bytes over many ticks (it is parked once after 5)', async () => {
    engine();
    writeFileSync(outbox, `${POISON}\n{"type":"ok","ts":2}\n`);
    const parked = vi.fn();
    const sd = createStoreDrain(store, { onParked: parked });
    const sizes: number[] = [];
    for (let i = 0; i < 12; i++) {
      for (const f of sd.files()) if (existsSync(f) && readFileSync(f).length > 0) await sd.drain(f);
      sizes.push(bytes());
    }
    expect(names().filter((n) => n.includes('.replayed-'))).toEqual([]); // no archive is left behind
    expect(Math.max(...sizes)).toBeLessThan(120); // bounded: one copy of the poison line at most, never doubling
    expect(parked).toHaveBeenCalledTimes(1); // parked once, not every tick
    expect(readFileSync(`${outbox}.poison`, 'utf8')).toBe(`${POISON}\n`);
    expect(existsSync(outbox) ? readFileSync(outbox, 'utf8') : '').toBe(''); // nothing left to rewrite each tick
  });

  it('an archive an interrupted replay left is replayed IN PLACE (never renamed again), its failures go to the live outbox, and it is removed', async () => {
    engine();
    const archive = `${outbox}.replayed-2026-12-14T00-00-00-000Z-1-abc`;
    writeFileSync(archive, `{"type":"ok","ts":1}\n${POISON}\n`);
    const sd = createStoreDrain(store);
    expect(sd.files()).toEqual([outbox, archive]);
    await sd.drain(archive);
    expect(existsSync(archive)).toBe(false);
    expect(readFileSync(outbox, 'utf8').trim()).toBe(POISON);
    expect(names().filter((n) => n.includes('.replayed-'))).toEqual([]);
  });

  it('an archive that holds a line the engine neither landed nor failed is kept, and retried in place without growing', async () => {
    vi.spyOn(CoreAdapter, 'replayEmitOutbox').mockResolvedValue({ read: 2, replayed: 1, failed: [], already_present: 0 });
    const archive = `${outbox}.replayed-2026-12-14T00-00-00-000Z-1-abc`;
    writeFileSync(archive, 'a\nb\n');
    const sd = createStoreDrain(store);
    for (let i = 0; i < 4; i++) await sd.drain(archive);
    expect(names()).toEqual(['emit-outbox.ndjson.replayed-2026-12-14T00-00-00-000Z-1-abc']);
    expect(readFileSync(archive, 'utf8')).toBe('a\nb\n');
  });

  it('through the auto-drain: the emit queue is never listed or renamed, and a failing line settles instead of growing', async () => {
    engine();
    const queue = join(dir, 'emit-queue.ndjson');
    writeFileSync(queue, '{"type":"q"}\n');
    writeFileSync(outbox, `${POISON}\n`);
    const sd = createStoreDrain(store);
    expect(sd.files().some((f) => f === queue)).toBe(false);
    let busy = false;
    const d = createGovernanceAutoDrain({ files: () => sd.files(), supported: () => true, drain: (f) => sd.drain(f), busy: () => busy, setBusy: (v) => { busy = v; } });
    for (let i = 0; i < 8; i++) await d.tick();
    expect(readFileSync(queue, 'utf8')).toBe('{"type":"q"}\n');
    expect(names().filter((n) => n.includes('.replayed-'))).toEqual([]);
  });

  it('an OUTAGE the engine reports per record (it opened the store but every read/write failed) parks nothing, however many ticks pass, and the records land when the store is back', async () => {
    let down = true;
    vi.spyOn(CoreAdapter, 'replayEmitOutbox').mockImplementation(async (file: string): Promise<EmitOutboxReplayReport> => {
      const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
      if (down) return { read: lines.length, replayed: 0, failed: lines.map((line, i) => ({ line, reason: i === 0 ? 'store write failed: connection refused' : 'store not attempted: an earlier record failed' })), already_present: 0 };
      return { read: lines.length, replayed: lines.length, failed: [], already_present: 0 };
    });
    writeFileSync(outbox, '{"type":"a","ts":1}\n{"type":"b","ts":2}\n');
    const parked = vi.fn();
    const sd = createStoreDrain(store, { onParked: parked });
    for (let i = 0; i < 12; i++) for (const f of sd.files()) if (existsSync(f) && readFileSync(f).length > 0) await sd.drain(f);
    expect(parked).not.toHaveBeenCalled();
    expect(existsSync(`${outbox}.poison`)).toBe(false);
    expect(readFileSync(outbox, 'utf8').split('\n').filter((l) => l !== '')).toEqual(['{"type":"a","ts":1}', '{"type":"b","ts":2}']);
    expect(names().filter((n) => n.includes('.replayed-'))).toEqual([]);
    down = false;
    await sd.drain(outbox);
    expect(existsSync(outbox) ? readFileSync(outbox, 'utf8').trim() : '').toBe('');
  });

  it('lines an earlier run parked are offered for replay again at the next boot (an engine upgrade gets another go)', async () => {
    engine();
    writeFileSync(`${outbox}.poison`, `${POISON}\n`);
    writeFileSync(outbox, '{"type":"ok","ts":2}\n');
    const sd = createStoreDrain(store);
    expect(existsSync(`${outbox}.poison`)).toBe(false);
    expect(readFileSync(outbox, 'utf8')).toBe(`{"type":"ok","ts":2}\n${POISON}\n`);
    expect(sd.files()).toEqual([outbox]);
  });
});
