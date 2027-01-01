/**
 * `wicked-crew audit ship --dry-run [--db <core db>]` (crew#2155): what the audit shipper would send, without sending it.
 *
 * Prints, per file (`audit.log`, each `decisions/*.jsonl`, `mcp/calls.ndjson`), the complete lines and bytes beyond the shipper's
 * cursor. A first start ships the whole history, so the dry run is the thing to read before turning the team profile on. Reads only:
 * no engine call, no cursor change, no state-home file written (the shipper's source id is created by the running daemon).
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { crewStateHome } from '../projects/state-home.js';
import { CoreAdapter } from '../core/adapter.js';
import { auditTeamDbSpec } from '../core/governance-store.js';
import { anchorHolds, countLinesFrom, decisionsCoverage, expectedIdsByFile, relocateAnchor, shipSources, type TeamRecordKind } from '../team/shipper.js';

export const AUDIT_USAGE =
  'Usage: wicked-crew audit ship --dry-run [--state-home <dir>]\n' +
  '       wicked-crew audit prove [--state-home <dir>]   (team profile: the environment names the team store)\n' +
  '\n' +
  'Show, per file, how many complete lines and bytes the audit shipper has not sent to the team store yet (the audit trail, the\n' +
  'decision ledger and the broker call ledger). Reads only. Default state home: the daemon\'s (~/.wicked-crew).';

export interface DryRunRow {
  file: string;
  kind: string;
  unshippedLines: number;
  unshippedBytes: number;
}

export function auditDryRun(stateHome: string): DryRunRow[] {
  type Cur = { offset?: number; anchor?: { len: number; sha: string } };
  let cursors: Record<string, Cur> = {};
  try {
    cursors = (JSON.parse(readFileSync(join(stateHome, 'daemon-shipper-cursors.json'), 'utf8')) as { files?: Record<string, Cur> }).files ?? {};
  } catch {
    /* no cursor file: nothing has been shipped */
  }
  const rows: DryRunRow[] = [];
  for (const src of shipSources(stateHome)) {
    const abs = join(stateHome, src.file);
    if (!existsSync(abs)) continue;
    const size = statSync(abs).size;
    const cur = cursors[src.file] ?? {};
    const offset = cur.offset ?? 0;
    // The shipper's own rules, so the dry run says what a start would send: a shorter file starts over; the broker ledger (the writer
    // compacts it) continues after its anchor line when the anchor moved. Counted in pieces: never the whole file in memory.
    let from = size < offset ? 0 : offset;
    if (src.kind === 'broker_call' && offset > 0 && !anchorHolds(abs, { offset, ...(cur.anchor !== undefined ? { anchor: cur.anchor } : {}) }, size)) {
      from = relocateAnchor(abs, cur);
    }
    const lines = countLinesFrom(abs, from);
    rows.push({ file: src.file, kind: src.kind, unshippedLines: lines, unshippedBytes: Math.max(0, size - from) });
  }
  return rows;
}

export interface ProveRow {
  kind: TeamRecordKind;
  /** Ids the local files should have in the team store. */
  local: number;
  /** Ids the team store holds for the kind (all installs, all time). */
  team: number;
  /** Local ids the team store does not hold: must be 0. */
  missing: number;
  missingSample: string[];
}

/**
 * The proof that the local files are NOT the system of record (crew#2155): every line of the audit trail, the decision ledgers and the
 * broker ledger has its id in the team store. Compares id sets (a matching total can hide a missing record). `fetchIds` lists the
 * stored ids of a kind. `shared_origin_files_proven` is the list the E6 inventory takes as its `--proof` (a file is proven when EVERY
 * one of its lines has its id stored). A line a poison record kept out is counted missing; it is in the dead-letter file with its reason.
 */
export async function auditProve(stateHome: string, fetchIds: (kind: TeamRecordKind) => Promise<string[]>): Promise<{ ok: boolean; kinds: ProveRow[]; deadLetters: number; shared_origin_files_proven: string[]; not_covered: Array<{ file: string; reason: string }> } | { error: string }> {
  let files: ReturnType<typeof expectedIdsByFile>;
  try {
    files = expectedIdsByFile(stateHome);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  const coverage = decisionsCoverage(stateHome);
  // A decisions directory that cannot be read is a set of ledgers that cannot be proven: fail, never drop them into an ok.
  if (coverage.unreadable !== null) return { error: `cannot read decisions/ to prove the decision ledgers (${coverage.unreadable})` };
  if (files === null) return { error: 'this state home has no shipper source id: the audit shipper has never run here (nothing was shipped)' };
  const kinds: ProveRow[] = [];
  const proven: string[] = [];
  const notCovered: Array<{ file: string; reason: string }> = [
    ...coverage.outside.map((n) => ({ file: `decisions/${n}`, reason: "its name is outside the shipper's pattern: it is neither shipped nor proven" })),
    ...files.filter((f) => f.unknownEpoch === true).map((f) => ({ file: f.file, reason: 'the shipper cursor file is missing or corrupt, so the epoch of what is stored is unknown: unproven' })),
  ];
  const unknown = new Set(files.filter((f) => f.unknownEpoch === true).map((f) => f.file));
  for (const kind of ['audit_record', 'decision_line', 'broker_call'] as const) {
    const held = new Set(await fetchIds(kind));
    const mine = files.filter((f) => f.kind === kind);
    // A file whose cursor is unknown counts every line as missing: matching old epoch-0 ids would prove nothing.
    const missing = mine.flatMap((f) => (unknown.has(f.file) ? f.ids : f.ids.filter((id) => !held.has(id))));
    for (const f of mine) if (!unknown.has(f.file) && f.ids.every((id) => held.has(id))) proven.push(f.file);
    kinds.push({ kind, local: mine.reduce((n, f) => n + f.ids.length, 0), team: held.size, missing: missing.length, missingSample: missing.slice(0, 5) });
  }
  let deadLetters = 0;
  try {
    deadLetters = readFileSync(join(stateHome, 'daemon-shipper-dead.ndjson'), 'utf8').split('\n').filter((l) => l.trim() !== '').length;
  } catch {
    /* none */
  }
  return { ok: kinds.every((k) => k.missing === 0) && notCovered.length === 0, kinds, deadLetters, shared_origin_files_proven: proven, not_covered: notCovered };
}

export async function runAudit(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'prove' && !rest.includes('--help') && !rest.includes('-h')) {
    const i = rest.indexOf('--state-home');
    const home = i >= 0 ? rest[i + 1] : undefined;
    if (i >= 0 && (home === undefined || home.startsWith('-'))) {
      console.error('--state-home requires a value');
      return 2;
    }
    const spec = auditTeamDbSpec(process.env, CoreAdapter.teamRecordIdsSupported());
    if (spec === null) {
      console.error('audit prove needs the team profile (WICKED_RUNTIME=team and WICKED_STORE_URL) and an engine that can list the team audit store');
      return 2;
    }
    let result: Awaited<ReturnType<typeof auditProve>>;
    try {
      result = await auditProve(home !== undefined ? resolve(home) : crewStateHome(), (kind) => CoreAdapter.teamRecordIds(spec, kind));
    } catch {
      // A fixed message: the engine's text can carry a connection string in forms no scrub covers (libpq `host= password=`).
      console.error('audit prove could not read the team store (it is unreachable or refused the connection). Nothing was proven; the engine\'s error is not printed because it can carry the connection string.');
      return 1;
    }
    console.log(JSON.stringify(result, null, 2));
    return 'error' in result || !result.ok ? 1 : 0;
  }
  if (sub !== 'ship' || !rest.includes('--dry-run') || rest.includes('--help') || rest.includes('-h')) {
    console.error(AUDIT_USAGE);
    return sub === 'ship' && rest.includes('--help') ? 0 : 2;
  }
  const i = rest.indexOf('--state-home');
  const home = i >= 0 ? rest[i + 1] : undefined;
  if (i >= 0 && (home === undefined || home.startsWith('-'))) {
    console.error('--state-home requires a value');
    return 2;
  }
  const rows = auditDryRun(home !== undefined ? resolve(home) : crewStateHome());
  console.log(JSON.stringify({ dryRun: true, files: rows, totalLines: rows.reduce((n, r) => n + r.unshippedLines, 0), totalBytes: rows.reduce((n, r) => n + r.unshippedBytes, 0) }, null, 2));
  return 0;
}
