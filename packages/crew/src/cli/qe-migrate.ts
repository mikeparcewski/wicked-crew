/**
 * `wicked-crew qe migrate --to-team [--dry-run] [--root <walkthrough dir>]` (crew#2155): land the QE acceptance
 * ledgers this machine holds on the team database, so the verdicts a team run rests on are not on one disk only.
 *
 * A seat writes a run's ledger as plain files under `<walkthrough dir>/<run>/.wicked-qe` (a seat never holds the
 * database credential); this is the daemon-side half. Each run's tree is ingested READ-ONLY by the engine as
 * append-only `team_record` nodes in the `<prefix>_qe` schema of the team database, keyed by run, relative path and
 * content hash: safe to repeat, never overwrites, never follows a link. The files stay where they are.
 *
 * Importer only: the live acceptance check still reads the local files, and nothing reads the team copy back yet.
 */

import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CoreAdapter, GovernanceReplayUnsupportedError } from '../core/adapter.js';
import { deriveTeamDomainSpec, redactStoreSpec } from '../core/governance-store.js';
import { isPlainRunId } from '../core/walkthrough-root.js';
import { wickedHomeDir } from '../core/wicked-home.js';

export const QE_MIGRATE_USAGE =
  'Usage: wicked-crew qe migrate --to-team [--dry-run] [--root <walkthrough dir>]\n' +
  '\n' +
  'Land every run\'s QE acceptance ledger (<walkthrough dir>/<run>/.wicked-qe) on the team database, in the\n' +
  '<prefix>_qe schema derived from WICKED_STORE_URL (team profile only). The files are read, never changed; a record\n' +
  'lands once however often this runs. --dry-run counts and writes nothing. Default root: $WICKED_WALKTHROUGH_DIR,\n' +
  'else ~/.wicked/walkthroughs.';

export class QeMigrateUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QeMigrateUsageError';
  }
}

export interface QeMigrateOutcome {
  to: string;
  dryRun: boolean;
  runs: number;
  files: number;
  ingested: number;
  alreadyPresent: number;
  failed: number;
  skippedLinks: number;
  /** The engine stopped its walk at a file-count or depth cap: some files were not looked at. */
  truncated: boolean;
  targetMissing: boolean;
  note: string | null;
}

function valueOf(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('-')) throw new QeMigrateUsageError(`${name} requires a value`);
  return v;
}

/** The run directories under `root` that hold a plain `.wicked-qe` directory (never through a link). */
export function qeLedgerRoots(root: string): Array<{ runId: string; dir: string }> {
  const out: Array<{ runId: string; dir: string }> = [];
  for (const name of readdirSync(root).sort()) {
    if (!isPlainRunId(name)) continue;
    const dir = join(root, name, '.wicked-qe');
    try {
      const st = lstatSync(dir);
      if (st.isDirectory() && !st.isSymbolicLink() && !lstatSync(join(root, name)).isSymbolicLink()) out.push({ runId: name, dir });
    } catch (err) {
      // Only "there is no ledger in this run" is nothing to move. An unreadable run directory (EACCES, EIO) is a run whose ledger
      // could not be checked: the whole migration fails loudly rather than reporting success with that ledger left out.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
      throw new QeMigrateUsageError(`cannot read the QE ledger of run ${name}: ${(err as NodeJS.ErrnoException).code ?? 'error'}; nothing was moved`);
    }
  }
  return out;
}

export async function migrateQe(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ outcome: QeMigrateOutcome; exitCode: number }> {
  // Strict flags: an ignored `--dry-run=true` would write for real, an ignored `--root=dir` would read the default root.
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--to-team' || a === '--dry-run') continue;
    if (a === '--root') { i += 1; continue; }
    throw new QeMigrateUsageError(`unknown argument ${JSON.stringify(a.startsWith('--root=') ? '--root=...' : a.split('=')[0])}: use --to-team, --dry-run and --root <dir> (no "=" forms)`);
  }
  if (!args.includes('--to-team')) throw new QeMigrateUsageError('qe migrate needs --to-team');
  if (!CoreAdapter.ingestTeamRecordsSupported()) throw new GovernanceReplayUnsupportedError('Ingesting the QE ledger into the team store');
  if (env['WICKED_RUNTIME']?.trim().toLowerCase() !== 'team') {
    throw new QeMigrateUsageError('the QE ledger moves to a team store only in the team profile: set WICKED_RUNTIME=team and WICKED_STORE_URL');
  }
  const teamUrl = env['WICKED_STORE_URL']?.trim();
  const spec = teamUrl === undefined || teamUrl === '' ? null : deriveTeamDomainSpec(teamUrl, 'qe');
  if (spec === null) throw new QeMigrateUsageError('no team store to move the ledger to: WICKED_STORE_URL is missing or has no usable schema');
  const dryRun = args.includes('--dry-run');
  const rootArg = valueOf(args, '--root');
  const root = rootArg !== undefined ? resolve(rootArg) : wickedHomeDir('WICKED_WALKTHROUGH_DIR', 'walkthroughs');
  const shown = redactStoreSpec(spec);
  if (!existsSync(root)) {
    return {
      outcome: { to: shown, dryRun, runs: 0, files: 0, ingested: 0, alreadyPresent: 0, failed: 0, skippedLinks: 0, truncated: false, targetMissing: false, note: `no walkthrough directory at ${root}: nothing to move` },
      exitCode: 0,
    };
  }
  const total: QeMigrateOutcome = { to: shown, dryRun, runs: 0, files: 0, ingested: 0, alreadyPresent: 0, failed: 0, skippedLinks: 0, truncated: false, targetMissing: false, note: null };
  for (const { runId, dir } of qeLedgerRoots(root)) {
    const report = await CoreAdapter.ingestTeamRecords(dir, 'qe-ledger', runId, spec, dryRun);
    total.runs += 1;
    total.files += report.files;
    total.ingested += report.ingested;
    total.alreadyPresent += report.already_present;
    total.failed += report.failed.length;
    total.skippedLinks += report.skipped_links;
    if (report.truncated) total.truncated = true;
    if (report.target_missing === true) total.targetMissing = true;
  }
  total.note =
    total.failed > 0
      ? `${total.failed} file(s) did not land (run it again to retry only those)`
      : total.truncated
        ? 'the engine stopped its walk at a file-count or depth cap: NOT every file was looked at; narrow --root to fewer runs and run it again'
      : total.runs === 0
        ? 'no run has a QE ledger here: nothing to move'
        : dryRun
          ? total.targetMissing
            ? 'dry run: nothing was written; the team store has no QE schema yet, so every file counts as new'
            : 'dry run: nothing was written'
          : 'the local files are unchanged; they stay as the seat wrote them';
  return { outcome: total, exitCode: total.failed > 0 || total.truncated ? 1 : 0 };
}

/** The `wicked-crew qe …` entry. Returns the exit code (no `process.exit`, crew#1660). */
export async function runQe(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== 'migrate' || rest.includes('--help') || rest.includes('-h')) {
    console.error(QE_MIGRATE_USAGE);
    return sub === 'migrate' ? 0 : 2;
  }
  try {
    const { outcome, exitCode } = await migrateQe(rest);
    console.log(JSON.stringify(outcome, null, 2));
    if (outcome.note !== null) console.error(`[qe] ${outcome.note}`);
    return exitCode;
  } catch (err) {
    if (err instanceof QeMigrateUsageError) {
      console.error(`[qe] ${err.message}\n\n${QE_MIGRATE_USAGE}`);
      return 2;
    }
    if (err instanceof GovernanceReplayUnsupportedError) {
      console.error(`[qe] ${err.message}\nNothing was moved; upgrade the engine.`);
      return 2;
    }
    throw err;
  }
}
