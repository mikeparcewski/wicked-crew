/**
 * What the team profile's auto-drain (governance-autodrain.ts) drains, and how (crew#2155).
 *
 * - The LIVE outbox is replayed by the existing replay: renamed to an archive, replayed by deterministic ids, the lines that
 *   did not land appended back. When every record in the archive is accounted for (landed, already there, or back on the
 *   live outbox / parked) the archive is removed, so a partial drain leaves NO second copy and the next tick never sees one.
 * - An ARCHIVE left by an interrupted replay (a crash between the rename and the end) is replayed IN PLACE: never renamed
 *   again, so it cannot multiply; its failures go to the live outbox and it is removed once accounted for. An archive that
 *   holds a line the engine skipped (neither landed nor failed) stays, and is retried in place: bounded, not growing.
 * - A line that fails POISON_AFTER ticks in a row for a reason of ITS OWN (a torn line, not valid UTF-8, a record the engine cannot
 *   parse: this process's count) is parked once in `<outbox>.poison` and no longer rewritten onto the live outbox every tick; the
 *   daemon says so, once. A failure that is the STORE's (the engine reports `store read failed`, `store write failed` or `store not
 *   attempted` per record when it could open the store but not use it) spends no attempt: an outage never parks a valid record.
 *   (When the store cannot be opened at all the engine throws, and the replay already restores the file whole.)
 *   Parked lines are offered for replay again once at every daemon boot (so an engine upgrade gets another go).
 *
 * The engine's emit queue is not touched here: the engine takes its own lock for every append and rename.
 */

import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

import { replayOutboxInto } from '../cli/governance.js';
import type { GovernanceStoreLocation } from '../core/governance-store.js';

export const POISON_AFTER = 5;
/** The engine's per-record reasons that are the store's, not the record's (wicked-apps-core emit.rs `replay_outbox_with`). */
const STORE_REASON = /^store (read|write) failed|^store not attempted/i;

export interface StoreDrain {
  /** The live outbox first, then any archive an interrupted replay left. */
  files(): string[];
  drain(file: string): Promise<{ read: number; replayed: number; failed: number }>;
}

export function createStoreDrain(
  store: GovernanceStoreLocation,
  opts: { onParked?: (count: number, where: string) => void; poisonAfter?: number } = {},
): StoreDrain {
  const outbox = store.outboxPath;
  const poisonPath = `${outbox}.poison`;
  const dir = dirname(outbox);
  const base = basename(outbox);
  const limit = opts.poisonAfter ?? POISON_AFTER;
  const failures = new Map<string, number>();
  const parked = new Set<string>();
  // Once per boot: what an earlier run parked goes back onto the live outbox for another try.
  try {
    if (existsSync(poisonPath)) {
      const back = readFileSync(poisonPath, 'utf8').split('\n').filter((l) => l.trim() !== '');
      if (back.length > 0) {
        const cur = existsSync(outbox) ? readFileSync(outbox, 'utf8') : '';
        appendFileSync(outbox, `${cur !== '' && !cur.endsWith('\n') ? '\n' : ''}${back.join('\n')}\n`);
      }
      rmSync(poisonPath, { force: true });
    }
  } catch {
    /* best effort: a parked file that cannot be read stays parked */
  }
  const hash = (line: string): string => createHash('sha256').update(line).digest('hex');

  // Called with the lines that failed this pass: counts a line's consecutive failures, parks one that reached the limit.
  const retainFailed = (failed: Array<{ line: string; reason: string }>): string[] => {
    const keep: string[] = [];
    const park: string[] = [];
    const seen = new Set<string>();
    for (const { line, reason } of failed) {
      const h = hash(line);
      seen.add(h);
      if (STORE_REASON.test(reason)) {
        keep.push(line); // the store's trouble, not the line's: no attempt spent
        continue;
      }
      const n = (failures.get(h) ?? 0) + 1;
      failures.set(h, n);
      if (n >= limit) park.push(line);
      else keep.push(line);
    }
    for (const h of [...failures.keys()]) if (!seen.has(h)) failures.delete(h); // landed, or gone: its count ends
    const fresh = park.filter((l) => !parked.has(hash(l)));
    if (fresh.length > 0) {
      appendFileSync(poisonPath, fresh.map((l) => `${l}\n`).join(''));
      for (const l of fresh) parked.add(hash(l));
      opts.onParked?.(fresh.length, poisonPath);
    }
    for (const l of park) failures.delete(hash(l));
    return keep;
  };

  return {
    files() {
      let archives: string[] = [];
      try {
        archives = readdirSync(dir).filter((n) => n.startsWith(`${base}.replayed-`)).sort().map((n) => join(dir, n));
      } catch {
        /* no directory yet */
      }
      return [outbox, ...archives];
    },
    async drain(file) {
      const inPlace = file !== outbox;
      const r = await replayOutboxInto(file, store, { dryRun: false, inPlace, liveOutbox: outbox, retainFailed });
      const o = r.outcome;
      if (typeof o.archive === 'string' && r.accounted) rmSync(o.archive, { force: true });
      return { read: o.read, replayed: o.replayed, failed: o.failed };
    },
  };
}
