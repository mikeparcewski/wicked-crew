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
import { shipSources } from '../team/shipper.js';

export const AUDIT_USAGE =
  'Usage: wicked-crew audit ship --dry-run [--state-home <dir>]\n' +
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
  let cursors: Record<string, { offset?: number }> = {};
  try {
    cursors = (JSON.parse(readFileSync(join(stateHome, 'daemon-shipper-cursors.json'), 'utf8')) as { files?: Record<string, { offset?: number }> }).files ?? {};
  } catch {
    /* no cursor file: nothing has been shipped */
  }
  const rows: DryRunRow[] = [];
  for (const src of shipSources(stateHome)) {
    const abs = join(stateHome, src.file);
    if (!existsSync(abs)) continue;
    const size = statSync(abs).size;
    const offset = cursors[src.file]?.offset ?? 0;
    const from = size < offset ? 0 : offset;
    const text = readFileSync(abs).subarray(from).toString('utf8');
    const lines = text.split('\n').slice(0, -1).filter((l) => l.trim() !== '').length;
    rows.push({ file: src.file, kind: src.kind, unshippedLines: lines, unshippedBytes: Math.max(0, size - from) });
  }
  return rows;
}

export async function runAudit(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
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
