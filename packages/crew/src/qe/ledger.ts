/**
 * Read-only view over a repo's QE evidence ledger (wicked-ledger).
 *
 * The ledger is the data contract between the QE pipeline (wicked-garden's qe
 * skills, formerly the retired wicked-testing package) and the acceptance gate
 * this daemon owns: a DomainStore rooted at `<repo>/.wicked-qe/` (legacy
 * `<repo>/.wicked-testing/` — see qeLedgerRoot) holding `runs` and
 * `verdicts`, plus the public evidence manifest at
 * `<root>/evidence/<run-id>/manifest.json`.
 *
 * READ-ONLY means read-only (F-E2E-013). This module reads the ledger's
 * CANONICAL JSON files directly and never opens a `DomainStore`: opening one
 * is a write — `new DomainStore(root)` mkdirs the root, reaps `.tmp.*` files,
 * creates `wicked-qe.db` (+ WAL/SHM) inside the checkout, runs migrations and
 * a stale-run UPDATE sweep — and the index-healing `rebuildIndex()` this
 * module used to call on top of that bulk-inserted every canonical row into
 * the fresh index, which is where a legacy ledger's scenarios without
 * `format_version` failed ("SQLite write failed … NOT NULL constraint"). A
 * GET must leave the repository byte-identical. Canonical JSON is
 * authoritative by the ledger's own schema contract (the SQLite index is a
 * derived cache), so reading it directly loses nothing — and a record that
 * cannot be parsed is surfaced as a read failure (`error`), never skipped
 * into a cleaner answer.
 *
 * ATTRIBUTION (F-E2E-013): the gate answers about ONE crew run, so a verdict
 * is served only when it can be tied to that run — see {@link ReadSubject}.
 * "The newest PASS in the store" is not evidence about a run that recorded
 * none (the regression: an onboarding run that failed at plan time was shown a
 * two-month-old PASS from the repo's committed legacy ledger). Among the QE
 * runs that ARE this run's, deny-dominates holds ACROSS them: each QE run's
 * newest verdict is its current judgment, and one non-PASS among those denies
 * (review of #539, F2 — a later PASS on scenario Y must not mask a FAIL on
 * scenario X inside the same crew run).
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import type { EvidenceManifest, RunRecord, VerdictRecord } from 'wicked-ledger';

/**
 * The ledger root directory name under a repo root.
 *
 * Phase 6c (the wicked-testing retirement) renamed the wire contract to
 * `.wicked-qe`; `.wicked-testing` is the legacy dirname repos written by the
 * retired package (and pre-6c garden qe skills) still carry. Resolution is
 * dual-read and mirrors wicked-ledger's `resolveLedgerRoot`: the new name
 * wins, an existing legacy root is honored, fresh repos get the new name.
 */
export const DEFAULT_QE_LEDGER_DIRNAME = '.wicked-qe';
export const LEGACY_QE_LEDGER_DIRNAME = '.wicked-testing';

/**
 * The field a QE writer running INSIDE a governed run stamps on the ledger run
 * (and/or verdict) it records: the crew run id the engine hands every worker as
 * `WICKED_RUN_ID`. Canonical JSON preserves any field a writer supplies, so this
 * needs no ledger schema change; a record carrying it is attributed to that run
 * regardless of timing. (garden's QE runner does not stamp it yet — a wave-7
 * follow-up; until then lifetime linkage below is the inferred fallback.)
 */
export const CREW_RUN_ID_FIELD = 'crew_run_id';

/** The configured ledger dir name: `WICKED_QE_LEDGER_DIR` env override, else the default. */
export function qeLedgerDirName(): string {
  const env = process.env['WICKED_QE_LEDGER_DIR']?.trim();
  return env !== undefined && env !== '' ? env : DEFAULT_QE_LEDGER_DIRNAME;
}

/**
 * Absolute ledger root for a repo (dual-read, Phase 6c).
 *
 * An explicit `WICKED_QE_LEDGER_DIR` pins the root exactly — the operator is
 * driving, no fallback probing. An absolute value IS the root; a relative
 * value is a dirname under `repoRoot`. Otherwise: `<repo>/.wicked-qe` when it
 * exists; else an existing legacy `<repo>/.wicked-testing` (that ledger keeps
 * its root — a store must never split across two dirs); else `.wicked-qe`.
 */
export function qeLedgerRoot(repoRoot: string): string {
  const env = process.env['WICKED_QE_LEDGER_DIR']?.trim();
  if (env !== undefined && env !== '') return isAbsolute(env) ? env : join(repoRoot, env);
  const current = join(repoRoot, DEFAULT_QE_LEDGER_DIRNAME);
  if (existsSync(current)) return current;
  const legacy = join(repoRoot, LEGACY_QE_LEDGER_DIRNAME);
  if (existsSync(legacy)) return legacy;
  return current;
}

/** The variable garden's QE pipeline resolves wicked-ledger through first (`scripts/qe/lib/ledger-pkg.mjs`). */
export const LEDGER_PKG_ENV = 'WICKED_LEDGER_PKG_DIR';

/**
 * (crew#951) Export crew's OWN wicked-ledger package dir as `WICKED_LEDGER_PKG_DIR` for every
 * worker the engine spawns (the daemon's env reaches them; `hardened()` strips only engine-internal
 * variables). A governed run's QE unit then records its verdict with the very package this daemon's
 * acceptance check reads it with — no `npm i` in the worktree, which a fenced seat is refused and
 * which would change the tree under review. Live on the rig the seat reached a PASS and wrote no
 * run/verdict rows because the package did not resolve. An operator's own value is kept. Returns
 * the dir in effect, or `null` when crew's own package cannot be located (nothing is set).
 */
export function exportLedgerPackageDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const own = env[LEDGER_PKG_ENV]?.trim();
  if (own !== undefined && own !== '') return own;
  try {
    // Resolved, never loaded: the daemon itself opens no SQLite library (wicked-core#631 guard,
    // which admits only the `wicked-ledger/manifest` subpath by name).
    let dir = dirname(createRequire(import.meta.url).resolve('wicked-ledger/manifest'));
    for (let i = 0; i < 6; i++) {
      const pj = join(dir, 'package.json');
      // The nearest package.json above the resolved subpath is the package's root.
      if (existsSync(pj)) {
        env[LEDGER_PKG_ENV] = dir;
        return dir;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The QE ledger ONE crew run's verdicts live in (crew#951) — the ONE rule every per-run read uses.
 *
 * A run with an EVIDENCE ROOT (every repo-bound launch mints one, `CoreAdapter.launchRun`, outside
 * every worktree and state home) keeps its QE ledger there: `<evidence root>/.wicked-qe`. The engine
 * hands that path to the run's QE unit as `WICKED_QE_LEDGER_DIR` and admits it in that unit's
 * read-only write boundary, so garden's `qe accept` records the verdict where this reads it — never
 * in the worktree, whose guard discarded the verdict (with its PASS) when it landed there. Exactly
 * that path: neither crew's own `WICKED_QE_LEDGER_DIR` nor the repo's ledger speaks for such a run.
 * A run without an evidence root (a caller-chosen id, an older addon) reads its repo's ledger
 * ({@link qeLedgerRoot}); no repo and no evidence root ⇒ no ledger (`null`).
 */
export function runQeLedgerRoot(session: { evidence_root?: unknown }, repoRoot: string | null): string | null {
  const evidence = session.evidence_root;
  if (typeof evidence === 'string' && evidence.trim() !== '') return join(evidence, DEFAULT_QE_LEDGER_DIRNAME);
  return repoRoot !== null ? qeLedgerRoot(repoRoot) : null;
}

/**
 * The crew run a ledger read is FOR — what a verdict has to be tied to before
 * it is served as that run's acceptance evidence.
 */
export interface RunLinkage {
  /** The crew run id (what a QE writer inside the run sees as `WICKED_RUN_ID`). */
  runId: string;
  /**
   * Epoch millis the crew run started — its `sessionStarted` capture time from
   * the durable event log. `null` when the log records no start (an unknown
   * window links nothing: evidence that cannot be placed inside the run is not
   * the run's evidence).
   */
  startedAt: number | null;
  /**
   * Epoch millis the run reached a terminal state — the FIRST terminal frame in
   * its log (`sessionCompleted` / `sessionFailed` / `runCancelled`); `null`
   * while it is live (window open).
   */
  finishedAt: number | null;
  /**
   * Set when the run's event log could not be read at all (the read binding
   * threw) — a different fact from "the log records no start", with a
   * different remedy, so the denial names it (review of #539, F5).
   */
  logUnreadable?: string;
  /**
   * (crew#971) The run's QE attempts, from its event log: each dispatch of the QE unit (the ord
   * `qeAcceptanceDecided` names) to that attempt's `gateEvaluated`, with the tree the gate judged
   * (`assurance.tree`). A verdict recorded inside an attempt's window judged that attempt's tree.
   * Absent when the log names no QE unit (an older engine) — no tree scoping then.
   */
  qeAttempts?: QeAttemptWindow[];
  /**
   * (crew#971) The run's CURRENT deliverable tree (`session.verified_tree`; null ⇒ no scoping). With {@link qeAttempts}, only verdicts recorded in an attempt that judged THIS tree are
   * the run's evidence: a FAIL on a tree a send-back superseded no longer blocks the delivery.
   */
  currentTree?: string | null;
  /**
   * (crew#1560) The verdicts the ENGINE bound on the latest attempt of every unit it runs its
   * isolated QE reviewer for: each unit's bound QE run (`units[].qe_review.qe_run_id`) and the
   * nonce of the reviewer session whose verdict it bound (`qe_review.attempts[]`, status
   * `verdict`). Present only when every such unit has one. A verdict is identified by run AND
   * nonce, never by time: a verdict stamped with an isolated-review session the engine no longer
   * binds is an earlier attempt's and no longer counts (an older INCONCLUSIVE cannot outvote the
   * PASS the latest attempt bound); verdicts with no session stamp keep today's reading.
   */
  engineBound?: EngineBoundVerdict[];
  /**
   * (crew#1560, coord codex-check) The QE runs a "redo the QE check" RETIRED on the run's reviewer
   * units, and when (`units[].qe_redos[]` `qe_run_id`, `at`): verdicts recorded on them before the
   * redo are superseded; one written after it still counts.
   */
  engineRetiredQeRuns?: EngineRetiredQeRun[];
}

/** (crew#1560) A QE run a "redo the QE check" retired, and when (unix millis). */
export interface EngineRetiredQeRun {
  qeRunId: string;
  at: number;
}

/** (crew#1560) One verdict the engine bound: its QE run and its isolated reviewer's session nonce. */
export interface EngineBoundVerdict {
  qeRunId: string;
  session: string;
}

/** One dispatch of the run's QE unit: when it ran and which tree its gate judged. */
export interface QeAttemptWindow {
  start: number;
  /** The attempt's `gateEvaluated` time; `null` while it is still running. */
  end: number | null;
  /** The tree the attempt's gate judged; `null` when the gate records none (or has not run yet). */
  tree: string | null;
}

/**
 * (crew#971) Drop ONLY the verdicts that provably judged a superseded tree: recorded inside a QE
 * attempt whose gate judged a known tree other than `currentTree`, and inside no attempt that judged
 * `currentTree`. Every other verdict keeps counting — one recorded outside every window, or in an
 * attempt whose gate recorded no tree, is not shown to be about another tree, so its denial stands
 * (codex r1 on #973: uncertain attribution must refuse, never expose an earlier PASS). `null` = no
 * scoping applies (no attempts known, or no current tree) — every verdict stays, as before.
 */
function verdictsForCurrentTree(verdicts: VerdictRecord[], run: RunLinkage): { kept: VerdictRecord[]; superseded: number } | null {
  const attempts = run.qeAttempts;
  const tree = run.currentTree;
  if (attempts === undefined || attempts.length === 0 || tree === undefined || tree === null || tree === '') return null;
  const inside = (w: QeAttemptWindow, at: number) => at >= w.start && (w.end === null || at <= w.end);
  const kept = verdicts.filter((v) => {
    const at = epoch(v.created_at);
    if (at === null) return true;
    const judgedCurrent = attempts.some((w) => w.tree === tree && inside(w, at));
    const judgedOther = attempts.some((w) => w.tree !== null && w.tree !== tree && inside(w, at));
    return judgedCurrent || !judgedOther;
  });
  return { kept, superseded: verdicts.length - kept.length };
}

/**
 * (j4-gates) The LATEST QE attempt that judged the run's current tree governs: among the verdicts
 * {@link verdictsForCurrentTree} kept, those recorded BEFORE the newest attempt that judged
 * `currentTree` and holds a verdict no longer count — an older attempt's FAIL (one a daemon restart
 * orphaned before its gate ran, or an earlier same-tree re-run) does not outvote the PASS the latest
 * attempt recorded on the tree being delivered. Inside that attempt, and for anything recorded
 * after it began (an attempt with no known tree), deny-dominates still holds, so a FAIL on the
 * current tree still denies. `null` = no attempt is known to have judged the current tree with a
 * verdict in it: every kept verdict counts, as before.
 */
function verdictsFromLatestCurrentTreeAttempt(
  verdicts: VerdictRecord[],
  run: RunLinkage,
): { kept: VerdictRecord[]; superseded: number } | null {
  const attempts = run.qeAttempts;
  const tree = run.currentTree;
  if (attempts === undefined || attempts.length === 0 || tree === undefined || tree === null || tree === '') return null;
  const inside = (w: QeAttemptWindow, at: number) => at >= w.start && (w.end === null || at <= w.end);
  const latest = [...attempts]
    .filter((w) => w.tree === tree)
    .filter((w) => verdicts.some((v) => {
      const at = epoch(v.created_at);
      return at !== null && inside(w, at);
    }))
    .sort((a, b) => b.start - a.start)[0];
  if (latest === undefined) return null;
  const kept = verdicts.filter((v) => {
    const at = epoch(v.created_at);
    return at === null || at >= latest.start;
  });
  return { kept, superseded: verdicts.length - kept.length };
}

/**
 * What a read is scoped to: an explicit QE run (`?qeRun=<id>` — the caller
 * asserts the linkage), or the crew run whose evidence is wanted.
 */
export type ReadSubject = { qeRunId: string } | { run: RunLinkage };

/**
 * How the served verdict was tied to the crew run — or why none was. Always
 * populated on a found ledger; the route serves it so the answer explains itself.
 */
export type QeAttribution =
  /** The caller pinned the QE run (`?qeRun=`); its newest verdict is served. */
  | { kind: 'pinned'; qeRunId: string }
  /** The ledger run (or one of its verdicts) carries `crew_run_id` naming this crew run. */
  | { kind: 'stamped'; qeRunId: string }
  /** INFERRED: the QE run started inside this crew run's recorded lifetime (not stamped by the writer). */
  | { kind: 'run-window'; qeRunId: string; qeRunStartedAt: string }
  /** Nothing in the ledger is this run's evidence; `reason` says what the ledger does hold. */
  | { kind: 'none'; reason: string };

/**
 * One line a human can read on `gate.reason`: HOW the served verdict was tied to
 * the run, with the inferred kind labelled as such — an operator must be able to
 * tell "the writer said so" from "it happened while the run was live".
 */
export function describeAttribution(a: QeAttribution): string {
  switch (a.kind) {
    case 'pinned':
      return `pinned to QE run ${a.qeRunId} by ?qeRun — caller-asserted linkage`;
    case 'stamped':
      return `QE run ${a.qeRunId} is stamped ${CREW_RUN_ID_FIELD} with this run's id by the writer`;
    case 'run-window':
      return (
        `INFERRED from this run's lifetime — QE run ${a.qeRunId} started ${a.qeRunStartedAt} inside it; ` +
        `not stamped by the writer`
      );
    default:
      return a.reason;
  }
}

/**
 * The acceptance-relevant slice of a repo's ledger, scoped to one subject.
 *
 * `found: false` means the repo has no ledger at all (the dir is absent) —
 * a distinct fact from "a ledger with no verdicts", and the gate treats both
 * as a deny with different reasons. `error` carries a read-layer failure
 * (unreadable dir, a record that is not valid JSON); it is never set on an
 * ordinary empty ledger.
 */
export interface QeAcceptanceState {
  /** Absolute ledger root that was read (or probed). */
  root: string;
  /** Whether the ledger root exists on disk. */
  found: boolean;
  /** The QE run the served verdict belongs to, when resolvable. */
  run: RunRecord | null;
  /**
   * The governing verdict for the subject: among the attributed QE runs' newest
   * verdicts, the newest non-PASS if there is one (deny-dominates), else the
   * newest PASS.
   */
  verdict: VerdictRecord | null;
  /** The public evidence manifest for that run, when present and parseable. */
  manifest: EvidenceManifest | null;
  /** Absolute path the manifest was read from (null when absent). */
  manifestPath: string | null;
  /** How `verdict` was tied to the subject, or why nothing was. */
  attribution: QeAttribution;
  /** How many live verdicts the ledger holds in total — the repo-level picture the scoped read was carved from. */
  ledgerVerdicts: number;
  /**
   * How many QE runs are attributed to the subject (each contributes its newest
   * verdict to the deny-dominates set `verdict` was resolved over). 1 for a pin.
   */
  attributedVerdicts: number;
  /**
   * (j4-gates) How many verdicts on the run's current tree were recorded before the latest QE
   * attempt that judged it, and no longer count (absent when none).
   */
  supersededByLatest?: number;
  /**
   * (crew#1560) How many of the run's verdicts were recorded before the QE run(s) the engine bound
   * on the latest QE attempt, and no longer count (absent when none); with the runs' ids.
   */
  supersededByEngine?: { count: number; qeRunIds: string[] };
  /** Read-layer failure detail (a record could not be read or parsed). */
  error?: string;
}

/** Fields every canonical record carries (the store stamps them); the rest is table-specific. */
interface CanonicalRecord {
  id: string;
  created_at: string;
  deleted?: 0 | 1;
}

/** Read one canonical JSON record file; throws a message naming the file on anything but a valid record. */
function readRecordFile(path: string, label: string): CanonicalRecord {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label}: not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label}: not a record object`);
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec['id'] !== 'string' || rec['id'] === '') {
    throw new Error(`${label}: record has no id`);
  }
  return rec as unknown as CanonicalRecord;
}

/**
 * Every live record of a table, newest first — the canonical JSON files, read
 * as the ledger's own JSON-only mode reads them (`*.json`, in-flight `.tmp.*`
 * files skipped, soft-deleted rows dropped, `created_at` descending). A table
 * dir that does not exist is an empty table; a file that cannot be parsed is a
 * read FAILURE the caller must surface, not a row to skip.
 */
function listCanonical<T extends CanonicalRecord>(root: string, table: string): T[] {
  const dir = join(root, table);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`${table}/: ${err instanceof Error ? err.message : String(err)}`);
  }
  const rows: T[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || /\.tmp\.\d+$/.test(name)) continue;
    const rec = readRecordFile(join(dir, name), `${table}/${name}`);
    if (rec.deleted) continue;
    rows.push(rec as T);
  }
  return rows.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
}

/** One live record by id, or null when its file is absent (soft-deleted reads as absent too). */
function getCanonical<T extends CanonicalRecord>(root: string, table: string, id: string): T | null {
  const path = join(root, table, `${id}.json`);
  if (!existsSync(path)) return null;
  const rec = readRecordFile(path, `${table}/${id}.json`);
  return rec.deleted ? null : (rec as T);
}

/** The `crew_run_id` a writer stamped on a record, when it carries one (the typed schema has no such column; canonical JSON keeps it). */
function stampedCrewRun(rec: object | null): string | null {
  const v = (rec as Record<string, unknown> | null)?.[CREW_RUN_ID_FIELD];
  return typeof v === 'string' && v !== '' ? v : null;
}

/** Epoch millis of an ISO timestamp, or null when it does not parse. */
function epoch(iso: unknown): number | null {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

interface Picked {
  verdict: VerdictRecord | null;
  run: RunRecord | null;
  attribution: QeAttribution;
  attributedVerdicts: number;
  /** (j4-gates) Verdicts on the current tree recorded before its latest QE attempt (no longer counted). */
  supersededByLatest?: number;
  /** (crew#1560) Verdicts recorded before the engine-bound QE run(s) of the latest attempt. */
  supersededByEngine?: { count: number; qeRunIds: string[] };
}

/** One QE run as the ledger holds it: its newest verdict, its run row, and whether anything of it is stamped. */
interface QeRunEntry {
  newest: VerdictRecord;
  run: RunRecord | null;
  stamped: boolean;
}

/** The isolated-review session a verdict is stamped with (`review_session`), or null. */
function reviewSessionOf(v: VerdictRecord): string | null {
  const s = (v as unknown as Record<string, unknown>)['review_session'];
  return typeof s === 'string' && s !== '' ? s : null;
}

/**
 * Pick the verdict attributable to `subject` from the ledger's live verdicts
 * (newest first), resolving each verdict's run lazily.
 *
 * An explicit pin serves that QE run's newest verdict. Otherwise the ledger is
 * folded to one entry PER QE RUN (its newest verdict — a QE run re-reviewed
 * after its manifest was built keeps the newer row, as before), and a QE run
 * is ATTRIBUTED when its run row or any of its verdicts is stamped with this
 * crew run's id, or when its run row is dated and that start falls inside the
 * crew run's lifetime. A QE run with no dated run row is never placed by
 * inference (review of #539, F3): a verdict's own `created_at` says when it
 * was RECORDED, not when the QE run ran, and using it would attribute more
 * eagerly, not less. Across the attributed set deny-dominates holds: the newest
 * non-PASS governs when there is one, else the newest PASS (F2). Nothing else
 * in the store is this run's evidence, however recent or however green.
 */
function attribute(root: string, verdicts: VerdictRecord[], subject: ReadSubject): Picked {
  if ('qeRunId' in subject) {
    const verdict = verdicts.find((v) => v.run_id === subject.qeRunId) ?? null;
    if (verdict === null) {
      return {
        verdict: null,
        run: null,
        attribution: { kind: 'none', reason: `QE run ${subject.qeRunId} has no verdict recorded` },
        attributedVerdicts: 0,
      };
    }
    return {
      verdict,
      run: getCanonical<RunRecord>(root, 'runs', verdict.run_id),
      attribution: { kind: 'pinned', qeRunId: verdict.run_id },
      attributedVerdicts: 1,
    };
  }

  const { runId, startedAt, finishedAt, logUnreadable } = subject.run;
  // (crew#1560, codex r2) The engine-bound reading below matches the engine's own verdicts against
  // the WHOLE ledger: a time window never drops a verdict the engine names (or a later one).
  const unscoped = verdicts;
  // (crew#971) A verdict counts only for the tree it judged: scope to the run's current tree first,
  // so deny-dominates holds WITHIN that tree's verdicts and a FAIL on a superseded tree is history.
  const scoped = verdictsForCurrentTree(verdicts, subject.run);
  // (crew#1560) With engine-bound verdicts, attribution reads the whole ledger and the tree scope
  // applies to the unstamped rows only (below): the engine's own record names its tree.
  const engineBoundRead = (subject.run.engineBound?.length ?? 0) > 0;
  const scopedVerdicts = scoped !== null ? scoped.kept : verdicts;
  if (scoped !== null && !engineBoundRead) {
    verdicts = scoped.kept;
    if (verdicts.length === 0) {
      return {
        verdict: null,
        run: null,
        attribution: {
          kind: 'none',
          reason:
            `no QE verdict judged the run's current tree ${subject.run.currentTree}` +
            (scoped.superseded > 0
              ? ` (${scoped.superseded} verdict${scoped.superseded === 1 ? '' : 's'} judged a superseded tree and no longer count${scoped.superseded === 1 ? 's' : ''})`
              : ''),
        },
        attributedVerdicts: 0,
      };
    }
  }
  if (verdicts.length === 0) {
    return {
      verdict: null,
      run: null,
      attribution: { kind: 'none', reason: 'the ledger records no verdict' },
      attributedVerdicts: 0,
    };
  }
  // Fold to one entry per QE run, in newest-verdict order (verdicts are newest first, so the
  // first verdict seen for a run is its newest, and Map insertion order keeps runs newest-first).
  const byRun = new Map<string, QeRunEntry>();
  for (const v of verdicts) {
    let entry = byRun.get(v.run_id);
    if (entry === undefined) {
      entry = { newest: v, run: getCanonical<RunRecord>(root, 'runs', v.run_id), stamped: false };
      byRun.set(v.run_id, entry);
    }
    if (stampedCrewRun(v) === runId) entry.stamped = true;
  }
  for (const entry of byRun.values()) {
    if (stampedCrewRun(entry.run) === runId) entry.stamped = true;
  }

  const windowEnd = finishedAt ?? Date.now();
  const attributed: Array<{ verdict: VerdictRecord; run: RunRecord | null; attribution: QeAttribution }> = [];
  let undatedRuns = 0;
  for (const [qeRunId, e] of byRun) {
    if (e.stamped) {
      attributed.push({ verdict: e.newest, run: e.run, attribution: { kind: 'stamped', qeRunId } });
      continue;
    }
    if (startedAt === null) continue;
    // The QE run's own start (the row's `started_at`, else its `created_at`) is the linkage
    // instant. No dated run row ⇒ no inferred linkage: this QE run can only be attributed by
    // stamp or pin, and is counted so the denial can say so.
    const at = epoch(e.run?.started_at) ?? epoch(e.run?.created_at);
    if (at === null) {
      undatedRuns++;
      continue;
    }
    if (at >= startedAt && at <= windowEnd) {
      attributed.push({
        verdict: e.newest,
        run: e.run,
        attribution: { kind: 'run-window', qeRunId, qeRunStartedAt: new Date(at).toISOString() },
      });
    }
  }

  if (attributed.length > 0) {
    // (j4-gates) …and within the current tree, the LATEST attempt that judged it governs. Decided
    // AFTER attribution and from this run's own verdicts only (codex r1 on #1152): a QE run keeps the
    // attribution its whole record gives it (an older stamped verdict still ties its newer FAIL to
    // this run), and another crew run's verdict can never be the one that supersedes this run's.
    // Each attributed QE run then counts its newest verdict that is NOT superseded; a QE run whose
    // every verdict predates the latest attempt no longer counts.
    let current = attributed;
    let supersededByLatest = 0;
    // (crew#1560) The engine names the verdict its latest QE attempt bound, by QE run and reviewer
    // session nonce; it is matched against the unscoped ledger (no time window drops it).
    //  - The bound verdict is the NEWEST row of that (run, session), as the engine binds it.
    //  - Other verdicts are superseded only on positive evidence (below); then each QE run counts
    //    its newest remaining verdict, every bound verdict counts, and deny-dominates holds.
    const bound = subject.run.engineBound;
    if (bound !== undefined && bound.length > 0) {
      // The engine's bound runs are this run's whatever a time window kept of them (their bound
      // verdict must carry this run's stamp, checked below).
      const mine = new Set([...attributed.map((a) => a.verdict.run_id), ...bound.map((b) => b.qeRunId)]);
      const own = unscoped.filter((v) => mine.has(v.run_id));
      const qeRunIds = bound.map((b) => b.qeRunId);
      const runs = [...attributed];
      for (const id of qeRunIds) {
        if (!runs.some((a) => a.verdict.run_id === id)) {
          const row = own.find((v) => v.run_id === id);
          if (row !== undefined) {
            runs.push({ verdict: row, run: getCanonical<RunRecord>(root, 'runs', id), attribution: { kind: 'stamped', qeRunId: id } });
          }
        }
      }
      const none = (reason: string): Picked => ({
        verdict: null,
        run: null,
        attribution: { kind: 'none', reason },
        attributedVerdicts: 0,
      });
      const boundRows: VerdictRecord[] = [];
      for (const b of bound) {
        const row = own.find((v) => v.run_id === b.qeRunId && reviewSessionOf(v) === b.session);
        if (row === undefined || stampedCrewRun(row) !== runId) {
          return none(
            `the verdict the engine bound on QE run ${b.qeRunId} (isolated review session ${b.session}) is not in the ledger stamped with this run`,
          );
        }
        boundRows.push(row);
      }
      // The engine's attempt-window evidence (crew#971, j4-gates), as main reads every verdict: what
      // the tree scope and the latest same-tree attempt keep.
      const latest =
        scoped !== null
          ? verdictsFromLatestCurrentTreeAttempt(scopedVerdicts.filter((v) => mine.has(v.run_id)), subject.run)
          : null;
      const windowKept: VerdictRecord[] | null = latest !== null ? latest.kept : scoped !== null ? scopedVerdicts : null;
      // (coord codex-check on #1580) A verdict is superseded ONLY on positive evidence, never on its
      // timestamp against the bound PASS alone:
      //  - on a QE run the engine re-bound: recorded before that run's bound verdict (the engine bound
      //    the run's newest verdict); anything newer still counts, whatever a time window says;
      //  - on a QE run a "redo the QE check" retired: recorded before that redo (`at`); a verdict
      //    written on the retired run after the redo still counts;
      //  - on any other run: outside the engine's attempt windows (a superseded tree, or an earlier
      //    attempt of the delivered tree), as on main.
      // Then main's reading: each QE run's newest remaining verdict, plus every bound verdict, and
      // deny-dominates across them. An unknown session's FAIL still denies.
      const redoneAt = new Map<string, number>();
      for (const r of subject.run.engineRetiredQeRuns ?? []) {
        redoneAt.set(r.qeRunId, Math.max(redoneAt.get(r.qeRunId) ?? Number.NEGATIVE_INFINITY, r.at));
      }
      const retired = own.filter((v) => {
        if (boundRows.includes(v)) return false;
        const at = epoch(v.created_at);
        const boundOnRun = boundRows.find((b) => b.run_id === v.run_id);
        if (boundOnRun !== undefined) {
          const boundAt = epoch(boundOnRun.created_at);
          return at !== null && boundAt !== null && at < boundAt;
        }
        // On a redone run the redo is the evidence: only what predates it is superseded; a verdict
        // written after it counts, whatever a time window says (codex confirmation 5).
        const redo = redoneAt.get(v.run_id);
        if (redo !== undefined) return at !== null && at < redo;
        return windowKept !== null && !windowKept.includes(v);
      });
      const entries: Array<{ verdict: VerdictRecord; run: RunRecord | null; attribution: QeAttribution }> = [];
      for (const a of runs) {
        const id = a.verdict.run_id;
        for (const b of boundRows.filter((v) => v.run_id === id)) entries.push({ ...a, verdict: b });
        // `own` is newest first: the run's newest verdict the engine did not supersede.
        const newest = own.find((v) => v.run_id === id && !retired.includes(v));
        if (newest !== undefined && !boundRows.includes(newest)) entries.push({ ...a, verdict: newest });
      }
      const denying = entries.find((e) => e.verdict.verdict !== 'PASS');
      const pick = denying ?? entries.find((e) => boundRows.includes(e.verdict)) ?? entries[0];
      if (pick === undefined) return none(`QE run${qeRunIds.length === 1 ? '' : 's'} ${qeRunIds.join(', ')} hold no verdict`);
      const superseded = retired.length;
      return {
        ...pick,
        attributedVerdicts: new Set(entries.map((e) => e.verdict.run_id)).size,
        ...(superseded > 0 ? { supersededByEngine: { count: superseded, qeRunIds } } : {}),
      };
    }
    if (scoped !== null) {
      const mine = new Set(attributed.map((a) => a.verdict.run_id));
      const latest = verdictsFromLatestCurrentTreeAttempt(
        verdicts.filter((v) => mine.has(v.run_id)),
        subject.run,
      );
      if (latest !== null) {
        supersededByLatest = latest.superseded;
        current = attributed.flatMap((a) => {
          const newest = latest.kept.find((v) => v.run_id === a.verdict.run_id);
          return newest === undefined ? [] : [{ ...a, verdict: newest }];
        });
      }
    }
    // Deny-dominates ACROSS the attributed QE runs: any newest-per-run non-PASS governs (the
    // newest such, so the reason cites the latest failure); only when every attributed QE run's
    // newest verdict is PASS does the newest PASS govern.
    const denying = current.find((a) => a.verdict.verdict !== 'PASS');
    const pick = denying ?? current[0]!;
    return {
      ...pick,
      attributedVerdicts: current.length,
      ...(supersededByLatest > 0 ? { supersededByLatest } : {}),
    };
  }

  // Nothing attributed. Say what the ledger DOES hold, so the answer is checkable.
  const newest = verdicts[0]!;
  const held =
    `the ledger holds ${verdicts.length} verdict${verdicts.length === 1 ? '' : 's'} across ${byRun.size} QE run${byRun.size === 1 ? '' : 's'}, ` +
    `newest ${newest.verdict} (${newest.id}) at ${newest.created_at}`;
  const notStamped = `none is stamped with run ${runId}`;
  const undated =
    undatedRuns > 0
      ? `; ${undatedRuns} QE run${undatedRuns === 1 ? ' has' : 's have'} no dated run row and cannot be placed by inference`
      : '';
  const none = (reason: string): Picked => ({
    verdict: null,
    run: null,
    attribution: { kind: 'none', reason },
    attributedVerdicts: 0,
  });
  if (logUnreadable !== undefined) {
    return none(
      `${held}; ${notStamped}, and the run's event log could not be read (${logUnreadable}), ` +
        `so no verdict can be placed inside its lifetime${undated}`,
    );
  }
  if (startedAt === null) {
    return none(
      `${held}; ${notStamped}, and the run's start is not recorded ` +
        `(no sessionStarted in its event log), so no verdict can be placed inside its lifetime${undated}`,
    );
  }
  const started = new Date(startedAt).toISOString();
  const newestAt = epoch(newest.created_at);
  const placement =
    newestAt !== null && newestAt < startedAt
      ? `before this run started (${started})`
      : `outside this run's lifetime (started ${started}${
          finishedAt !== null ? `, finished ${new Date(finishedAt).toISOString()}` : ', still live'
        })`;
  return none(`${held}, recorded ${placement}; ${notStamped}${undated}`);
}

/**
 * Read the ledger's acceptance state for a repo, scoped to `subject`.
 *
 * The verdicts TABLE is the system of record — the manifest is the public
 * artifact built from it at run finalization, returned here as display
 * evidence, never as a gate input: a run can legitimately be re-reviewed
 * after its manifest was built, and the newer verdict row wins.
 *
 * Reads canonical JSON only (see the module header): nothing under the ledger
 * root is created, modified or removed by this call.
 */
export async function readAcceptanceState(
  repoRoot: string,
  subject: ReadSubject,
): Promise<QeAcceptanceState> {
  return readLedgerAcceptanceState(qeLedgerRoot(repoRoot), subject);
}

/**
 * {@link readAcceptanceState} over an already-resolved LEDGER ROOT — what a per-run read passes
 * ({@link runQeLedgerRoot}). Read-only, canonical JSON only.
 */
export async function readLedgerAcceptanceState(
  root: string,
  subject: ReadSubject,
): Promise<QeAcceptanceState> {
  const state: QeAcceptanceState = {
    root,
    found: false,
    run: null,
    verdict: null,
    manifest: null,
    manifestPath: null,
    attribution: { kind: 'none', reason: 'no ledger' },
    ledgerVerdicts: 0,
    attributedVerdicts: 0,
  };
  // Probe before reading: a read must not install an empty ledger into a repo
  // that never had one, and a missing root is its own answer.
  if (!existsSync(root)) return state;
  state.found = true;

  try {
    const verdicts = listCanonical<VerdictRecord>(root, 'verdicts');
    state.ledgerVerdicts = verdicts.length;
    const picked = attribute(root, verdicts, subject);
    state.verdict = picked.verdict;
    state.run = picked.run;
    state.attribution = picked.attribution;
    state.attributedVerdicts = picked.attributedVerdicts;
    if (picked.supersededByLatest !== undefined) state.supersededByLatest = picked.supersededByLatest;
    if (picked.supersededByEngine !== undefined) state.supersededByEngine = picked.supersededByEngine;
    if (picked.verdict !== null) {
      state.manifestPath = join(root, 'evidence', picked.verdict.run_id, 'manifest.json');
      state.manifest = await readManifest(state.manifestPath);
    }
  } catch (err) {
    // A ledger that exists but cannot be read is NOT "no evidence" — the gate
    // still denies (deny-dominates), but the reason must name the read failure
    // so an operator fixes the store instead of hunting for a missing run.
    state.error = err instanceof Error ? err.message : String(err);
    state.verdict = null;
    state.run = null;
    state.manifest = null;
    state.manifestPath = null;
    state.attribution = { kind: 'none', reason: `the ledger could not be read: ${state.error}` };
    state.attributedVerdicts = 0;
  }
  return state;
}

/** Parse the public manifest, or null when absent/malformed (display evidence only). */
async function readManifest(path: string): Promise<EvidenceManifest | null> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as EvidenceManifest;
    // Minimal shape check — enough to know this is a manifest and not stray JSON.
    if (typeof parsed !== 'object' || parsed === null) return null;
    if (typeof parsed.run_id !== 'string' || typeof parsed.manifest_version !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** The summary of a manifest the acceptance route serves (never the full artifact list). */
export interface QeManifestSummary {
  manifestVersion: string;
  runId: string;
  scenarioName: string | null;
  status: string;
  artifactCount: number;
  verdict: { value: string; reviewer: string; recordedAt: string | null };
}

/** Reduce a manifest to the route's summary shape. */
export function summarizeManifest(manifest: EvidenceManifest): QeManifestSummary {
  return {
    manifestVersion: manifest.manifest_version,
    runId: manifest.run_id,
    scenarioName: typeof manifest.scenario_name === 'string' ? manifest.scenario_name : null,
    status: manifest.status,
    artifactCount: Array.isArray(manifest.artifacts) ? manifest.artifacts.length : 0,
    verdict: {
      value: manifest.verdict?.value ?? 'INCONCLUSIVE',
      reviewer: manifest.verdict?.reviewer ?? '',
      recordedAt: manifest.verdict?.recorded_at ?? null,
    },
  };
}

/** One ledger verdict a walkthrough recorder stamped (WT-W2), with the stamps read off the verdict or its run. */
export interface StampedLedgerVerdict {
  verdict: VerdictRecord;
  /** The chapter key the row is about (`chapter`, else the run's `scenario_id`); `null` when neither names one. */
  chapter: string | null;
  tree: string | null;
  take: number | null;
}

/**
 * The verdicts of a PROOF ROOT's own ledger (`<proofRoot>/.wicked-qe/`) stamped with `crew_run_id` =
 * `runId` and `step_id` = `stepId` (on the verdict or on its run), newest first — the rows a
 * walkthrough's recorder writes, one run and one verdict per chapter per take (DES-walkthrough-proof
 * §4.4 step 6). Read-only, canonical JSON only, like {@link readAcceptanceState}. A ledger that does
 * not exist reads `found: false`; one that cannot be parsed reads `error`.
 */
export function readStampedVerdicts(
  proofRoot: string,
  runId: string,
  stepId: string,
): { found: boolean; rows: StampedLedgerVerdict[]; error?: string } {
  // Exactly `<proofRoot>/.wicked-qe`, where the recorder writes it: crew's own WICKED_QE_LEDGER_DIR
  // pins the repo ledger, never a proof root's (codex r1 on crew#951).
  const root = join(proofRoot, DEFAULT_QE_LEDGER_DIRNAME);
  if (!existsSync(root)) return { found: false, rows: [] };
  try {
    const rows: StampedLedgerVerdict[] = [];
    for (const v of listCanonical<VerdictRecord>(root, 'verdicts')) {
      const run = getCanonical<RunRecord>(root, 'runs', v.run_id);
      const field = (name: string): unknown => (v as unknown as Record<string, unknown>)[name] ?? (run as unknown as Record<string, unknown> | null)?.[name];
      if (field(CREW_RUN_ID_FIELD) !== runId || field('step_id') !== stepId) continue;
      const chapter = field('chapter') ?? (run as unknown as Record<string, unknown> | null)?.['scenario_id'];
      const tree = field('tree');
      const take = field('take');
      rows.push({
        verdict: v,
        chapter: typeof chapter === 'string' && chapter !== '' ? chapter : null,
        tree: typeof tree === 'string' && tree !== '' ? tree : null,
        take: typeof take === 'number' && Number.isFinite(take) ? take : null,
      });
    }
    return { found: true, rows };
  } catch (err) {
    return { found: true, rows: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/** One review verdict of a document, as the interactive-review seam recorded it (EP-C2). */
export interface DocReviewLedgerRow {
  /** The ledger verdict row's id. */
  id: string;
  /** The crew run that reviewed (`crew_run_id`). */
  runId: string;
  doc: string;
  version: number;
  /** The reviewer's schema id (`match` | `a11y` | `copy` | `qe`). */
  reviewer: string;
  /** `pass` | `changes` | `error` (`review_verdict`; the ledger's own `verdict` is PASS | FAIL | INCONCLUSIVE). */
  reviewVerdict: string;
  findings: unknown[];
  /** The seat that ran the review, when the run named one. */
  seat: string | null;
  /** The seats the launch excluded (the document's authors). */
  excludedSeats: string[];
  /** Whether the document's authoring runs were found (an empty exclusion with `false` = author unknown). */
  authorKnown: boolean;
  skill: string | null;
  /** `stand_in_model` when the seat that wrote the document checked it on a different model (never independent); else `null`. */
  reviewKind: string | null;
  /** The models it was written and checked on, when `reviewKind` is set. */
  authorModel: string | null;
  reviewerModel: string | null;
  /** `explicit_pin` (crew pinned the canonical id) or `provider_report` (the CLI reported it), per model. */
  authorModelSource: 'explicit_pin' | 'provider_report' | null;
  reviewerModelSource: 'explicit_pin' | 'provider_report' | null;
  /** How the stand-in was agreed to (`launch` = this request, `setting` = standInReview: always); `null` when not a stand-in. */
  standInConsentVia: string | null;
  reason: string | null;
  createdAt: string;
}

/**
 * The review verdicts in a document's REVIEW ROOT ledger (`<reviewRoot>/.wicked-qe/`), newest first —
 * the rows the interactive-review seam writes, one per reviewer per review run, each stamped with
 * `crew_run_id` (DES-artifact-editor-plugins §7.6). Read-only, canonical JSON only, like
 * {@link readStampedVerdicts}; `runId` narrows to one review run. A ledger that does not exist reads
 * `found: false`; one that cannot be parsed reads `error` — never a cleaner answer.
 */
export function readDocReviewVerdicts(
  reviewRoot: string,
  runId?: string,
): { found: boolean; rows: DocReviewLedgerRow[]; error?: string } {
  const root = join(reviewRoot, DEFAULT_QE_LEDGER_DIRNAME);
  if (!existsSync(root)) return { found: false, rows: [] };
  try {
    const rows: DocReviewLedgerRow[] = [];
    for (const v of listCanonical<VerdictRecord>(root, 'verdicts')) {
      const r = v as unknown as Record<string, unknown>;
      const stamp = r[CREW_RUN_ID_FIELD];
      if (typeof stamp !== 'string' || stamp === '') continue;
      if (runId !== undefined && stamp !== runId) continue;
      const doc = r['doc'];
      const version = r['version'];
      const reviewVerdict = r['review_verdict'];
      if (typeof doc !== 'string' || typeof version !== 'number' || !Number.isInteger(version) || typeof reviewVerdict !== 'string') continue;
      rows.push({
        id: v.id,
        runId: stamp,
        doc,
        version,
        reviewer: typeof v.reviewer === 'string' ? v.reviewer : '',
        reviewVerdict,
        findings: Array.isArray(r['findings']) ? (r['findings'] as unknown[]) : [],
        seat: typeof r['seat'] === 'string' && r['seat'] !== '' ? r['seat'] : null,
        excludedSeats: Array.isArray(r['excluded_seats']) ? (r['excluded_seats'] as unknown[]).filter((s): s is string => typeof s === 'string') : [],
        authorKnown: r['author_known'] === true,
        skill: typeof r['skill'] === 'string' && r['skill'] !== '' ? r['skill'] : null,
        reviewKind: r['review_kind'] === 'stand_in_model' ? 'stand_in_model' : null,
        authorModel: typeof r['author_model'] === 'string' && r['author_model'] !== '' ? r['author_model'] : null,
        reviewerModel: typeof r['reviewer_model'] === 'string' && r['reviewer_model'] !== '' ? r['reviewer_model'] : null,
        authorModelSource: r['author_model_source'] === 'explicit_pin' || r['author_model_source'] === 'provider_report' ? r['author_model_source'] : null,
        reviewerModelSource: r['reviewer_model_source'] === 'explicit_pin' || r['reviewer_model_source'] === 'provider_report' ? r['reviewer_model_source'] : null,
        standInConsentVia: typeof r['stand_in_consent_via'] === 'string' && r['stand_in_consent_via'] !== '' ? r['stand_in_consent_via'] : null,
        reason: typeof v.reason === 'string' && v.reason !== '' ? v.reason : null,
        createdAt: v.created_at,
      });
    }
    return { found: true, rows };
  } catch (err) {
    return { found: true, rows: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/** One verdict of a crew run, as the default evals read it (DES-DEFAULT-EVALS-001 S3). */
export interface RunVerdictRow {
  id: string;
  verdict: string;
  reason: string;
  /** The tree the writer stamped, when it stamped one. */
  tree: string | null;
  createdAt: string;
}

/**
 * Every live verdict in a QE ledger root stamped with `crew_run_id` = `runId` (on the verdict or on its run),
 * newest first. Read-only, canonical JSON only, like {@link readAcceptanceState}. A root that does not exist reads
 * as no verdicts; one that cannot be parsed throws, for the caller to surface.
 */
export function readRunVerdicts(root: string, runId: string): RunVerdictRow[] {
  if (!existsSync(root)) return [];
  const rows: RunVerdictRow[] = [];
  for (const v of listCanonical<VerdictRecord>(root, 'verdicts')) {
    const run = getCanonical<RunRecord>(root, 'runs', v.run_id);
    if (stampedCrewRun(v) !== runId && stampedCrewRun(run) !== runId) continue;
    const tree = (v as unknown as Record<string, unknown>)['tree'] ?? (run as unknown as Record<string, unknown> | null)?.['tree'];
    rows.push({
      id: v.id,
      verdict: String(v.verdict),
      reason: typeof v.reason === 'string' ? v.reason : '',
      tree: typeof tree === 'string' && tree !== '' ? tree : null,
      createdAt: v.created_at,
    });
  }
  return rows;
}
