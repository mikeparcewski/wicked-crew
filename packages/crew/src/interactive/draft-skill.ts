/**
 * The document-deliverable quality floor skill — `wicked-garden-draft` (wicked-garden ≥ 12.35.0,
 * garden PR #1127) — as the interactive seams hand it to the engine.
 *
 * The 2026-09 recon's brochure (F-RECON-007/008/009: unreadable meta text, 4 pages for a 2-page
 * brief, an invented claim and a shipped `[PLACEHOLDER]`) was drafted by phases carrying
 * `skill_ref: null`: no skill owned drafting, so no design floor and no self-check ran. The
 * garden fix is a skill whose `## Runtime` block names ONE command the author runs on the SAVED
 * file before "done" (`self_check.py <out.html> --pages N --exact --render --repo <snapshot>`);
 * the skill rides the drafting steps of wicked-core's `interactive-*` presets (X-MIG M9,
 * wicked-core#860), and crew's half is to name in the TASK what the command needs — the page budget
 * the brief implies and the repository snapshot(s) claims must trace to — exactly as the skill's
 * "In a governed run" section expects.
 *
 * The presets ALWAYS require the skill (crew#935). The engine admits every `skill_ref` the run's
 * planned units name against the published skills snapshot before a unit runs, and FAILS the run
 * when the snapshot does not hold it (the PA's `pa-scope` names none, so it may run first; the
 * drafting steps it plans are refused) (wicked-core `SkillsError::Missing`: "… enable and republish them"), so a run on a
 * garden older than 12.35.0, or a snapshot not republished since upgrading, fails rather than
 * run without the floor. The seams ask the skills runtime once when they arm, only to LOG which way
 * it is and name the fix.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { childEnvWithBootEstateDb } from '../core/governance-store.js';
import { discoverLivePlugin } from '../skills/plugin-source.js';

/** The skill's name as the snapshot keys it (path-derived: `skills/draft/SKILL.md` → `wicked-garden-draft`). */
export const DRAFT_SKILL = 'wicked-garden-draft';
/** The first wicked-garden release that ships it. */
export const DRAFT_SKILL_GARDEN_VERSION = '12.35.0';

/** Predicate the seams are wired with: does the PUBLISHED snapshot hold (and enable) `name`? */
export type SkillHeld = (name: string) => boolean;

/** The page budget a brief + style imply, per the skill's § 2 defaults. */
export type PageBudget =
  | { pages: number; exact: true; source: 'brief' | 'style-default' }
  | { pages: null; exact: false; source: 'style-default' | 'unknown' };

const WORD_NUMBERS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  twelve: 12,
};

/** The nouns a "N-page …" adjective must qualify for the count to be the DELIVERABLE's budget. */
const DELIVERABLE_NOUNS =
  /^(?:brochures?|leaflets?|flyers?|handouts?|docs?|documents?|summar(?:y|ies)|briefs?|briefings?|reports?|overviews?|memos?|letters?|pdfs?|one-pagers?|print(?:out)?s?|spreads?|booklets?|pamphlets?|datasheets?|data sheets?|fact ?sheets?|one-sheets?|sheets?|white ?papers?|papers?|explainers?|writeups?|write-ups?|guides?|proposals?|essays?|articles?|websites?|web ?pages?|landing pages?|pages?|sites?|posters?|newsletters?|handbooks?|manuals?|playbooks?|primers?|case stud(?:y|ies)|plans?|resumes?|cvs?|decks?)(?![\w-])/;

/**
 * "two pages" / "2-page brochure" / "a one-pager" in the brief wins (`--exact`, the skill's default
 * reading of a named count). Otherwise the style decides: a brochure/leaflet is 2 pages, a `doc`
 * (memo/prose) and a `web` page have NO page budget, a `ppt` deck's budget is its slide count — which
 * the outline fixes, so the clause tells the worker to pass the count it planned.
 *
 * (crew#1005) A count in the brief is the budget only when it names the DELIVERABLE: the plural
 * ("two pages", "4 printed pages"), a spaced singular ("fit it on one page"), or a "N-page" adjective
 * on a document noun ("a 2-page printed brochure"). A "N-page" adjective on anything else describes
 * something else — "the one-page tip calculator" is the app the deck is about — and is skipped. And
 * a `ppt` deck never takes a PAGE count at all: its budget is the slide count (a Slides draft that
 * read "one-page" came out as six thumbnails on one landscape page).
 */
export function pageBudgetFor(brief: string, style: string): PageBudget {
  if (style === 'ppt') return { pages: null, exact: false, source: 'style-default' };
  const text = brief.toLowerCase();
  const onePager = /\bone[- ]pager\b/.test(text);
  if (onePager) return { pages: 1, exact: true, source: 'brief' };
  const count = /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|twelve)([- ])(?:printed |a4 |letter )?(pages?)\b/g;
  for (let m = count.exec(text); m !== null; m = count.exec(text)) {
    const raw = m[1]!;
    const n = /^\d+$/.test(raw) ? Number(raw) : WORD_NUMBERS[raw];
    if (n === undefined || n < 1 || n > 60) continue;
    if (m[2] === '-' && m[3] === 'page') {
      // The attributive form: a budget when nothing follows it ("a one-page.") or it qualifies a
      // document noun within two words ("a 2-page printed brochure"); on any other noun it
      // describes that thing ("the one-page tip calculator").
      const after = text.slice(m.index + m[0].length).trimStart();
      // The noun may START in either of the next two words and run on (a compound such as
      // "printed fact sheet"); a hyphen continues the compound adjective ("one-page-only"), so it
      // is never the end of the phrase.
      // codex r2: only a closing mark ends the phrase (an opening quote or parenthesis does not),
      // and the noun is looked for only within the same clause, opening marks stripped.
      const clause = after.split(/[.,;:!?]/)[0] ?? '';
      const next = clause
        .split(/\s+/)
        .map((w) => w.replace(/^[("'\u201c\u2018[]+|[)"'\u201d\u2019\],]+$/g, ''))
        .filter((w) => w !== '')
        .slice(0, 4);
      // A straight quote may open as well as close, so only unambiguous closing marks end it.
      const endsHere = after === '' || /^[.,;:!?)\]\u201d\u2019]/.test(after);
      const namesDeliverable = [0, 1].some((i) => i < next.length && DELIVERABLE_NOUNS.test(next.slice(i).join(' ')));
      if (!endsHere && !namesDeliverable) continue;
    }
    return { pages: n, exact: true, source: 'brief' };
  }
  switch (style) {
    case 'brochure':
      return { pages: 2, exact: true, source: 'style-default' };
    case 'web':
    case 'doc':
      return { pages: null, exact: false, source: 'style-default' };
    default:
      return { pages: null, exact: false, source: 'unknown' };
  }
}

/** The launcher the skill's `## Runtime` block names for a wicked-crew run. */
export const DRAFT_SELF_CHECK_LAUNCHER = '"$WICKED_GARDEN_ROOT/scripts/wicked-garden" run scripts/draft/self_check.py';

/**
 * WHERE A DRAFTER'S PROCESS NOTES GO (artifact-runs-fix): a check that could not run, a source that
 * was not in reach, the citations of a repo-less draft. "The notes" read, to a worker drafting a
 * document (which has no notes), as the document itself — the shared PDF of run 2e6059da said
 * "Page count UNVERIFIED…" in its body. One sentence, used by every clause that says "disclose".
 */
export const PROCESS_NOTES_WHERE =
  'in notes.json beside the document (and in your reply), never in the document itself: not its visible text, not its speaker ' +
  'notes (a talk track only), not an attribute or a comment';

/**
 * DES-CHAT-ARTIFACTS-001 §11.2 (A6): the writer's notes file, at this fixed name beside the deliverable it describes:
 * `{left_out:[{claim, why}], sources:[{token, used}], assumptions:[]}`. The floor requires it, valid, before anything lands.
 */
export const NOTES_FILE = 'notes.json';

/** Where a deliverable's `notes.json` is: beside it, in the run's own inbox folder. */
export function notesPathOf(outPath: string): string {
  return join(dirname(outPath), NOTES_FILE);
}

/** The one sentence that tells a writer to write the notes file, and what goes in it. */
export function notesClause(notesPath: string): string {
  return (
    `NOTES (required): write ${notesPath} as JSON {"left_out":[{"claim":"…","why":"…"}],"sources":[{"token":"…","used":true}],` +
    `"assumptions":["…"]} — every claim you left out because nothing confirmed it, each source token you were given and whether ` +
    `you used it, and your assumptions (empty lists when there are none). How the draft was made goes there and in your reply, ` +
    `never in the document: no paths, run ids, check names, [S] markers or "I used …" in its text, speaker notes, attributes or comments. `
  );
}

/**
 * The single-line task clause (FINDING-011: no embedded newline) that hands the worker what the
 * skill's self-check needs: the budget, the snapshot(s) to cite against, and the exact command on
 * the SAVED file. `revision: true` is the edit/chat wording — the file already has a page count the
 * user accepted; the revision must not change it, and no repo snapshot rides those legs.
 */
export function draftQualityClause(
  outPath: string,
  budget: PageBudget,
  snapshotDirs: readonly string[],
  opts: { revision?: boolean; style?: string; notes?: string; runId?: string; repoGrounded?: boolean } = {},
): string {
  const pagesFlag =
    budget.pages !== null
      ? `--pages ${budget.pages}${budget.exact ? ' --exact' : ''}`
      : opts.style === 'ppt'
        ? '--pages <the slide count the outline fixed> --exact'
        : '--no-pages';
  const budgetWords =
    budget.pages !== null
      ? `${budget.pages} printed page${budget.pages === 1 ? '' : 's'}, exactly (${budget.source === 'brief' ? 'the brief names it' : 'the style default'}) — cut content to fit, never spill`
      : opts.style === 'ppt'
        ? 'the slide count your outline fixed, exactly'
        : 'none (a web page / prose document has no page budget)';
  const repos =
    snapshotDirs.length > 0
      ? `${snapshotDirs.map((d) => `--repo ${d}`).join(' ')} (the repository snapshot${snapshotDirs.length === 1 ? '' : 's'} every number, URL and product claim must trace to)`
      : opts.revision === true
        ? '(no repository snapshot rides a revision — the claims scan checks placeholders and labels only)'
        : opts.repoGrounded === false
          ? '(brief and supplied materials are the sources; cite them in process notes and label every mock visibly)'
          : `(no repository snapshot is available — cite the estate tool results ${PROCESS_NOTES_WHERE}, and label every mock visibly)`;
  const modeFlag = opts.style === 'web' ? ' --mode screen --min-font-pt 0' : '';
  // A6: the notes file is required and the run's own id must not appear in the document (the leak scan reads it).
  const honest = `${opts.notes !== undefined ? ` --notes ${opts.notes}` : ''}${opts.runId !== undefined ? ` --run-id ${opts.runId}` : ''}`;
  const when =
    opts.revision === true
      ? 'A revision can re-introduce a defect (a pin that darkens a caption), so before you end the turn run the wicked-garden-draft self-check on the revised file'
      : 'Before you declare the draft done, run the wicked-garden-draft self-check on the SAVED file';
  return (
    `QUALITY FLOOR (skill wicked-garden-draft): page budget = ${budgetWords}. ${when}: ` +
    `${DRAFT_SELF_CHECK_LAUNCHER} ${outPath} ${pagesFlag} --render${modeFlag}${honest} ${repos}; ` +
    `fix the document (never the check) and re-run until it prints PASS; paste the verdict line into your reply — ` +
    `a FAIL is yours to fix before the turn ends, and an UNVERIFIED page count must be disclosed ${PROCESS_NOTES_WHERE}, ` +
    `with the structural estimate, never stated as a count. ` +
    (opts.notes !== undefined ? notesClause(opts.notes) : '')
  );
}

/** The one log line a seam writes when it arms, saying which way the gate went and why. */
/**
 * Say the arm line — now, or (crew#1145) once the daemon's background skills ladder has landed:
 * asked before it lands, every seam would report the snapshot as missing while it is only being
 * verified. Never throws.
 */
export function logDraftSkillArmLine(
  seam: string,
  skillHeld: SkillHeld | undefined,
  skillsSettled: Promise<unknown> | undefined,
  log: (message: string) => void,
): void {
  const say = (): void => log(draftSkillArmLine(seam, (skillHeld ?? (() => false))(DRAFT_SKILL)));
  if (skillsSettled === undefined) say();
  else void skillsSettled.then(say, say);
}

export function draftSkillArmLine(seam: string, held: boolean): string {
  return held
    ? `[${seam}] the '${seam}' preset runs skill '${DRAFT_SKILL}' on its drafting steps — the published skills ` +
        `snapshot holds it, so the contrast / page-budget / claims floor (and its self-check) governs every run on this seam`
    : `[${seam}] the published skills snapshot does not hold '${DRAFT_SKILL}' (wicked-garden < ${DRAFT_SKILL_GARDEN_VERSION}, ` +
        `or not republished since upgrading), and the '${seam}' preset requires it: every run on this seam fails before ` +
        `the document work starts (the PA's rating step may run first) until it is published — upgrade wicked-garden and republish the snapshot`;
}


// ── THE DRAFT FLOOR: crew re-derives the skill's own verdict from the artifact (crew#621/#504) ──
//
// ## The defect
//
// On `interactive-draft` both agent phases ran `ungated: true` — "no deterministic floor: no
// pinned validator … no judge" — so the only thing between a breaching document and the user's
// canvas was the worker's own word. The brief asked for a print-ready two-page A4 brochure and the
// draft that landed was a ~3.4-page web layout with literal placeholder copy ("Demo and contact
// URL to be supplied") and invented "acceptance record" proof rows labelled only in an invisible
// ARIA attribute (crew#504). The worker IS told to run the `wicked-garden-draft` self-check
// ({@link draftQualityClause}) — and a run where it did, and fixed nine dangling citations, is
// exactly the run that proves the instruction is not a floor: nothing re-derived it.
//
// ## What crew can honestly own
//
// A `validator_pin` is a CONTENT ADDRESS into wicked-core's validator vault, and provisioning one
// is not exposed through the napi surface crew drives (`core/deliver.ts` documents this: the only
// pin crew can name is the worktree-diff EVIDENCE floor, which is fail-closed on the repo-less
// runs every interactive seam launches). So crew cannot pin the self-check as the draft phase's
// engine validator. What it CAN do is what the deliverable floor does one level out: re-derive the
// verdict itself, deterministically, from the artifact — by RUNNING the skill's own check, the same
// command with the same inputs, before the draft is published. No second copy of the rules: the
// floor's verdict IS `scripts/draft/self_check.py`'s.
//
// ## The one divergence, and why it is safe
//
// The worker runs the check with `--render` (headless Chrome prints the document and the page count
// is authoritative). Crew renders at finalize too when it has a renderer (PLAN G12: the operator's
// `WICKED_CHROME`, else the Chromium of crew's conformance runtime, made on the first draft launch):
// then the count is MEASURED and a count below an exact budget is a real refusal. Without one, its page
// count is the structural estimate — a LOWER bound, which cannot see a wrapper that overflows its sheet. A breach is
// therefore only reported when the count already EXCEEDS the budget (`> budget`): that direction is
// proven without a render, while "fewer pages than an exact budget" is exactly what only a render
// can judge and is left to the worker's own `--render` run and the page-count disclosure. The
// script's OWN verdict says FAIL on `pages` in that case (crew#812) — the floor sets that entry
// aside as UNMEASURED rather than refusing what it cannot measure; the `verdict === 'FAIL'`
// fallback still refuses on any check the floor has no rule for.
//
// A floor that cannot run (no garden plugin root, no Python, a timeout, an answer that is not the
// report's shape) is reported as UNAVAILABLE and the draft is published with that said out loud —
// never rounded to a pass, and never a hard failure of document generation on a machine whose
// Python is missing.

/** The self-check script, relative to the wicked-garden plugin root. */
export const DRAFT_SELF_CHECK_SCRIPT = 'scripts/draft/self_check.py';
/** The garden launcher crew spawns (it resolves the plugin's Python: venv → uv → python3 → python). */
export const DRAFT_LAUNCHER_SCRIPT = join('scripts', 'wicked-garden.mjs');
/** How long the floor gets before it is reported UNAVAILABLE (a claims scan walks the snapshot). */
export const DRAFT_FLOOR_TIMEOUT_MS = 120_000;

/** What crew's re-derivation of the draft floor concluded. */
export interface DraftFloorVerdict {
  /** `pass` — every floor the check could judge is met; `fail` — a floor is breached, with the
   *  rule named in {@link breaches}; `unverified` — no floor failed but the page count could not
   *  be verified (disclosed, published); `unavailable` — the floor could not run at all. */
  verdict: 'pass' | 'fail' | 'unverified' | 'unavailable';
  /** One line per breached floor, each naming the rule — what the thread and the log say. */
  breaches: string[];
  /** One line for the log / the thread: what was re-derived and what it found. */
  summary: string;
  /** (PLAN G12) The page count the check reported: `measured` when a renderer printed it (else a structural lower
   *  bound). `null` = no count in the report (no budget, or a floor that could not run). */
  pages?: { count: number; measured: boolean; budget: number | null; exact: boolean } | null;
  /** The claims scan's findings, as the report listed them (before any {@link withoutCarriedClaims}); absent when the
   *  report carried none it could read. */
  claimFindings?: ClaimFinding[];
}

/** One finding of garden's claims scan (`claims_scan.py` `Finding.as_dict`), as the floor compares them. */
export interface ClaimFinding {
  kind: string;
  text: string;
  detail: string;
}

/**
 * The claims findings that depend on the repository's contents rather than on the document alone: a cited line whose
 * text moved, a cited file that is gone, a URL no file mentions any more. The repository can change under a citation
 * after it was checked; every other kind (an uncited number, a placeholder, an escaped path) is about the document.
 */
export const REPO_DEPENDENT_CLAIM_KINDS: ReadonlySet<string> = new Set(['cite-off', 'dangling-source', 'unsourced-url']);

/** The report's claims findings, every well-formed one (`kind`, `text`, `detail` strings). */
export function claimFindingsOf(report: unknown): ClaimFinding[] | null {
  const claims = (report as SelfCheckReport | null)?.checks?.claims;
  if (typeof claims !== 'object' || claims === null || !Array.isArray(claims.findings)) return null;
  return claims.findings.flatMap((f: unknown) => {
    const r = f as Record<string, unknown> | null;
    return r !== null && typeof r === 'object' && typeof r['kind'] === 'string' && typeof r['text'] === 'string' && typeof r['detail'] === 'string'
      ? [{ kind: r['kind'], text: r['text'], detail: r['detail'] }]
      : [];
  });
}

/**
 * The report with the repository-dependent claims findings ({@link REPO_DEPENDENT_CLAIM_KINDS}) that `carried` already
 * has set aside — the same kind, element text and detail, counted (two copies of a finding the base had once leave one).
 * `carried` is the claims scan of the version a refine started from, judged against the SAME folders: what it already
 * had, the revision carried over unchanged, and was checked when it was written. What the revision adds or changes is
 * still judged. When no claims finding is left, `claims` passes and the report's `failed` / `verdict` are recomputed by
 * `self_check.py`'s own rules (`run`); any other finding, and a malformed one, stays.
 */
export function withoutCarriedClaims(report: unknown, carried: readonly ClaimFinding[]): { report: unknown; dropped: number } {
  const rep = report as { checks?: { claims?: Record<string, unknown> }; failed?: unknown; unverified?: unknown; verdict?: unknown } | null;
  const claims = rep?.checks?.claims;
  if (rep === null || typeof rep !== 'object' || typeof claims !== 'object' || claims === null || !Array.isArray(claims['findings'])) {
    return { report, dropped: 0 };
  }
  const key = (f: ClaimFinding): string => JSON.stringify([f.kind, f.text, f.detail]);
  const left = new Map<string, number>();
  for (const f of carried) if (REPO_DEPENDENT_CLAIM_KINDS.has(f.kind)) left.set(key(f), (left.get(key(f)) ?? 0) + 1);
  const kept: unknown[] = [];
  let dropped = 0;
  for (const f of claims['findings'] as unknown[]) {
    const one = claimFindingsOf({ checks: { claims: { findings: [f] } } })?.[0];
    const n = one !== undefined ? (left.get(key(one)) ?? 0) : 0;
    if (one !== undefined && n > 0) {
      left.set(key(one), n - 1);
      dropped += 1;
    } else kept.push(f);
  }
  if (dropped === 0) return { report, dropped: 0 };
  const byKind: Record<string, number> = {};
  for (const f of kept) {
    const kind = typeof (f as { kind?: unknown } | null)?.kind === 'string' ? (f as { kind: string }).kind : 'finding';
    byKind[kind] = (byKind[kind] ?? 0) + 1;
  }
  const ok = kept.length === 0;
  const nextClaims = { ...claims, ok, by_kind: byKind, findings: kept };
  const failed = Array.isArray(rep.failed) ? rep.failed.filter((n) => !(ok && n === 'claims')) : rep.failed;
  const unverified = Array.isArray(rep.unverified) ? rep.unverified : [];
  const verdict =
    rep.verdict !== 'FAIL' || !Array.isArray(failed) ? rep.verdict : failed.length > 0 ? 'FAIL' : unverified.length > 0 ? 'UNVERIFIED' : 'PASS';
  return { report: { ...rep, checks: { ...rep.checks, claims: nextClaims }, failed, verdict, ok: verdict === 'PASS' }, dropped };
}

interface SelfCheckReport {
  verdict?: unknown;
  failed?: unknown;
  unverified?: unknown;
  checks?: {
    claims?: { ok?: unknown; by_kind?: unknown; findings?: unknown; summary?: unknown };
    leaks?: { ok?: unknown; by_kind?: unknown; summary?: unknown };
    notes?: { ok?: unknown; findings?: unknown; summary?: unknown };
    contrast?: { ok?: unknown; contrast_failures?: unknown; size_failures?: unknown; summary?: unknown };
    pages?: { pages?: unknown; budget?: unknown; exact?: unknown; verified?: unknown; summary?: unknown };
  };
}

/** `wicked-garden run scripts/draft/self_check.py …` as argv for `node <launcher>` — the same
 *  inputs the worker's clause names ({@link draftQualityClause}); `--render` only when crew has a renderer
 *  (`opts.render`, see the module note above). */
export function draftFloorArgv(
  gardenRoot: string,
  outPath: string,
  budget: PageBudget,
  snapshotDirs: readonly string[],
  opts: { style?: string; notes?: string; runId?: string; render?: boolean } = {},
): string[] {
  const pages =
    budget.pages !== null
      ? ['--pages', String(budget.pages), ...(budget.exact ? ['--exact'] : [])]
      : ['--no-pages'];
  const mode = opts.style === 'web' ? ['--mode', 'screen', '--min-font-pt', '0'] : [];
  return [
    join(gardenRoot, DRAFT_LAUNCHER_SCRIPT),
    'run',
    DRAFT_SELF_CHECK_SCRIPT,
    outPath,
    ...pages,
    ...mode,
    ...snapshotDirs.flatMap((d) => ['--repo', d]),
    // A6: the notes file must exist and be valid, and the run's own id must not appear in the document.
    ...(opts.notes !== undefined ? ['--notes', opts.notes] : []),
    ...(opts.runId !== undefined ? ['--run-id', opts.runId] : []),
    // G12: with a renderer crew provisioned (`WICKED_CHROME` in the floor's env), the page count is measured.
    ...(opts.render === true ? ['--render'] : []),
    '--json',
  ];
}

/** The count of each finding kind, as a readable list ("6 uncited-number, 1 placeholder"). */
function kindList(byKind: unknown): string {
  if (typeof byKind !== 'object' || byKind === null) return '';
  return Object.entries(byKind as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'number')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${String(v)} ${k}`)
    .join(', ');
}

/** A check record with a boolean `ok` — the shape the floor judges. `null` for anything else. */
function checkRecord(value: unknown): { ok?: unknown; [k: string]: unknown } | null {
  if (typeof value !== 'object' || value === null) return null;
  return typeof (value as { ok?: unknown }).ok === 'boolean' ? (value as { ok?: unknown }) : null;
}

/**
 * The verdict, from the self-check's own `--json` report (pure — this is what the tests pin).
 *
 * `claims` and `contrast` are deterministic over the file alone, so their failure IS a breach.
 * `pages` is only a breach when the count already exceeds the budget (see the module note): a
 * count below an `--exact` budget is unproven without a render and is reported as unverified.
 *
 * The report's SHAPE is judged first (codex review): a report whose `checks.claims` /
 * `checks.contrast` are missing or carry no boolean `ok` is not this floor's report — a schema
 * drift, or another program's output — and answers `unavailable`, never `pass`. And a report that
 * declares itself FAILED for a reason this floor does not recognise is a breach in its own right:
 * the floor reports the check's own `failed` list rather than passing a document the check refused.
 */
export function draftFloorVerdict(report: unknown, budget: PageBudget, opts: { notes?: boolean } = {}): DraftFloorVerdict {
  if (typeof report !== 'object' || report === null) {
    return {
      verdict: 'unavailable',
      breaches: [],
      summary: 'the draft floor could not be re-derived: the self-check printed no report',
    };
  }
  const rep = report as SelfCheckReport;
  const checks = rep.checks;
  if (
    typeof checks !== 'object' ||
    checks === null ||
    checkRecord(checks.claims) === null ||
    checkRecord(checks.contrast) === null
  ) {
    return {
      verdict: 'unavailable',
      breaches: [],
      summary:
        `the draft floor could not be re-derived: ${DRAFT_SELF_CHECK_SCRIPT} answered JSON that is not its ` +
        `report (no checks.claims / checks.contrast verdict) — the floor judges nothing it cannot read`,
    };
  }
  const claims = rep.checks?.claims;
  const contrast = rep.checks?.contrast;
  const pages = rep.checks?.pages;
  const leaks = rep.checks?.leaks;
  const notes = rep.checks?.notes;
  const breaches: string[] = [];
  // A6 (DES §11.2): how the draft was made never ships inside it, and the writer's notes file is there and valid.
  if (leaks !== undefined && leaks !== null && (leaks as { ok?: unknown }).ok === false) {
    const kinds = kindList(leaks.by_kind);
    breaches.push(
      `leaks: ${kinds !== '' ? kinds : 'process notes'} in the document — how it was made (paths, run ids, check names, source ` +
        `markers, "I used …") goes in notes.json and the reply, never in the document`,
    );
  }
  if (notes !== undefined && notes !== null && (notes as { ok?: unknown }).ok === false) {
    const first = Array.isArray(notes.findings) && typeof notes.findings[0] === 'string' ? notes.findings[0] : 'it is missing or invalid';
    breaches.push(`notes: ${first} — notes.json lists what was left out, the sources used and the assumptions`);
  }
  if (claims?.ok === false) {
    const kinds = kindList(claims.by_kind);
    breaches.push(
      `claims: ${kinds !== '' ? kinds : 'findings'} — every number, URL and product claim must be cited ` +
        `(data-source path:line), every mock visibly labelled, and no placeholder copy may ship`,
    );
  }
  if (contrast?.ok === false) {
    const fails = typeof contrast.contrast_failures === 'number' ? contrast.contrast_failures : 0;
    const sizes = typeof contrast.size_failures === 'number' ? contrast.size_failures : 0;
    breaches.push(
      `contrast: ${fails} text/background pair(s) below the 4.5:1 floor and ${sizes} below the print size floor — ` +
        `the reader must be able to read it`,
    );
  }
  const count = typeof pages?.pages === 'number' ? pages.pages : null;
  // codex r3: the report's own UNVERIFIED list counts too, and a count with no verified flag is not a measurement.
  const pagesUnverified =
    (pages !== undefined && pages.verified === false) || (Array.isArray(rep.unverified) && rep.unverified.includes('pages'));
  const pagesRecord: DraftFloorVerdict['pages'] =
    count !== null ? { count, measured: pages?.verified === true && !pagesUnverified, budget: budget.pages, exact: budget.exact } : null;
  if (budget.pages !== null && count !== null && count > budget.pages) {
    breaches.push(
      `pages: the brief's budget is ${budget.pages} printed page(s)${budget.exact ? ' exactly' : ' at most'} and the ` +
        `document already declares ${count} — a page-size/count breach (the count is a lower bound: it cannot see a ` +
        `wrapper that overflows its sheet)`,
    );
  }
  // crew#812: without `--render` the script's own verdict is FAIL on `pages` for a count BELOW an exact
  // budget it could not verify — the one measurement the module note says this floor cannot make. A
  // refusal on an unmeasured count is not a verdict, so that entry is set aside before the fallback
  // judges what remains; a MEASURED (rendered) count below an exact budget stays a refusal.
  // (codex on crew#812: a count or a budget the report does not carry establishes nothing — only a
  // real estimate at or below a real budget is "unmeasured"; anything else stays the check's FAIL.)
  const pagesUnmeasured = pagesUnverified && count !== null && budget.pages !== null && count <= budget.pages;
  // The check refused the document for a reason this floor does not know how to name: report the
  // refusal as the check stated it, never a pass (codex review).
  if (breaches.length === 0 && rep.verdict === 'FAIL') {
    // Every entry counts, not only the well-formed ones: a malformed entry is a failure this floor
    // cannot name either, and must refuse like an unknown one (codex on crew#812).
    const failed: unknown[] = Array.isArray(rep.failed) ? rep.failed : [];
    const unattributed = failed.filter((f) => !(f === 'pages' && pagesUnmeasured));
    if (unattributed.length > 0 || failed.length === 0) {
      const names = unattributed.filter((f): f is string => typeof f === 'string' && f !== '');
      breaches.push(
        `the self-check reports FAIL on ${names.length > 0 ? names.join(', ') : 'a floor this check names'} — ` +
          `a verdict this floor cannot attribute to one rule, so the document is not published on it`,
      );
    }
  }
  if (breaches.length > 0) {
    return {
      verdict: 'fail',
      // (a breach the report proves stays a refusal whatever else it lacks)
      breaches,
      summary: `the draft floor FAILED on the saved document: ${breaches.length} breach(es) — ${breaches.join(' | ')}`,
      pages: pagesRecord,
    };
  }
  // A6 (codex/pi r1): the leak scan always runs, and the notes check whenever the floor named a notes file. A report
  // without them (an older garden) did not run what this floor requires: never a pass.
  // codex r2: and a page count the brief budgets is a requested check too: no count in the report is no measurement.
  const missing = [
    ...(checkRecord(checks.leaks) === null ? ['leaks'] : []),
    ...(opts.notes === true && checkRecord(checks.notes) === null ? ['notes'] : []),
    ...(budget.pages !== null && (count === null || typeof pages?.verified !== 'boolean') ? ['pages'] : []),
  ];
  if (missing.length > 0) {
    return {
      verdict: 'unavailable',
      breaches: [],
      summary:
        `the draft floor could not be re-derived: the self-check did not run its ${missing.join(' and ')} check (a wicked-garden older ` +
        `than the one with leak_scan.py and --notes?) — never a pass`,
      pages: pagesRecord,
    };
  }
  // codex r1: a check other than the page count that could not evaluate everything (a colour pair the contrast check
  // cannot read) is unverified too, also when a renderer measured the pages: never recorded as a pass.
  const otherUnverified = (Array.isArray(rep.unverified) ? rep.unverified : []).filter((n): n is string => typeof n === 'string' && n !== 'pages');
  if (otherUnverified.length > 0 && !pagesUnverified) {
    return {
      verdict: 'unverified',
      breaches: [],
      summary: `the draft floor met every rule it could judge; ${otherUnverified.join(', ')} could not be fully evaluated (UNVERIFIED, not passed)`,
      pages: pagesRecord,
    };
  }
  if (pagesUnverified) {
    const estimate = count !== null ? `the structural estimate is ${count}` : 'no structural estimate';
    const against =
      budget.pages !== null ? ` against a budget of ${budget.pages}${budget.exact ? ' exactly' : ' at most'}` : '';
    return {
      verdict: 'unverified',
      breaches: [],
      summary:
        `the draft floor met every rule it could judge; the page count is UNVERIFIED — unmeasured without a render ` +
        `(${estimate}${against}; a lower bound only a render can confirm — the worker's own --render run is the measurement)` +
        (otherUnverified.length > 0 ? `; ${otherUnverified.join(', ')} could not be fully evaluated either` : ''),
      pages: pagesRecord,
    };
  }
  return { verdict: 'pass', breaches: [], summary: 'the draft floor met every rule on the saved document', pages: pagesRecord };
}

/** Where the live wicked-garden plugin is, or null when nothing is installed / discovery refused
 *  (a symlink below a config dir). The same source the daemon's skills runtime publishes from. */
export function gardenPluginRoot(): string | null {
  try {
    return discoverLivePlugin()?.path ?? null;
  } catch {
    return null;
  }
}

/**
 * (PLAN G12) What a `measured` page count means, for reuse: the counter, the renderer's print settings and where the
 * draft is printed from. It is byte for byte the engine's `draft_render::PROFILE` (wicked-core `src/draft_render.rs`; a
 * drift only turns reuse off, never on: the floor then prints as before), and it is also what this floor's own
 * `--render` does (`self_check.py` → `page_count.py`'s `render_pdf`, the draft at its own path): a record with this
 * profile is the count this floor would print.
 */
export const DRAFT_RENDER_PROFILE =
  'page_count.py --render: headless --print-to-pdf, no header/footer, offline host rules, 5 s virtual time; the draft at its own path';
/** How long the floor waits for the run's record before it prints the draft itself. */
export const DRAFT_RENDER_READ_TIMEOUT_MS = 10_000;
/** The catalog id of the engine's page-count step (`WorkUnit.catalog`). */
export const DRAFT_RENDER_CATALOG = 'draft_render';

/** The engine's `WorkUnit.draft_render` record of the run's LATEST `draft_render` unit (highest ord), or `null`. */
export function latestDraftRender(units: readonly unknown[] | undefined): Record<string, unknown> | null {
  let best: { ord: number; rec: Record<string, unknown> | null } | null = null;
  for (const u of units ?? []) {
    if (typeof u !== 'object' || u === null) continue;
    const unit = u as { ord?: unknown; catalog?: unknown; draft_render?: unknown };
    if (unit.catalog !== DRAFT_RENDER_CATALOG || typeof unit.ord !== 'number') continue;
    if (best !== null && unit.ord <= best.ord) continue;
    const rec = unit.draft_render;
    best = { ord: unit.ord, rec: typeof rec === 'object' && rec !== null && !Array.isArray(rec) ? (rec as Record<string, unknown>) : null };
  }
  return best?.rec ?? null;
}

/** The counter's path below a garden root (wicked-core `draft_render::COUNTER_SCRIPT`). */
export const DRAFT_PAGE_COUNTER_SCRIPT = 'scripts/draft/page_count.py';

/**
 * (crew#1750) Who would print the count here: the sha256 of the `page_count.py` this floor runs (its own garden root)
 * and its browser's own `--version` line. `null` for what this floor cannot name; a count is then never reused.
 */
export interface DraftRenderIdentity {
  counterSha256: string | null;
  rendererVersion: string | null;
}

/**
 * (PLAN G12) The engine's measured page count when it is this floor's own measurement of these exact bytes: `outcome`
 * `measured`, an integer count of at least one, the same sha256 (lowercase hex of the raw bytes, the landing record's
 * key) and the same print profile. (crew#1750, core#1337) And printed the way this floor would print it: the record's
 * `counter_sha256` and `renderer_version` equal the floor's own ({@link DraftRenderIdentity}); a record without them
 * (an older engine) is not reused. Anything else is `null`, and the floor prints (or estimates) as before.
 */
export function reusablePageCount(record: Record<string, unknown> | null, sha256: string | null, identity: DraftRenderIdentity): number | null {
  if (record === null || sha256 === null) return null;
  const pages = record['pages'];
  if (record['outcome'] !== 'measured' || typeof pages !== 'number' || !Number.isInteger(pages) || pages < 1) return null;
  if (record['sha256'] !== sha256 || record['profile'] !== DRAFT_RENDER_PROFILE) return null;
  if (identity.counterSha256 === null || record['counter_sha256'] !== identity.counterSha256) return null;
  if (identity.rendererVersion === null || record['renderer_version'] !== identity.rendererVersion) return null;
  return pages;
}

/** (crew#1750) The first non-empty line of a `--version` answer, trimmed, at most 200 characters (core's
 *  `draft_render::read_version`), or `null`. */
export function versionLine(text: string): string | null {
  const line = text.split(/\r?\n/u).map((l) => l.trim()).find((l) => l !== '');
  return line === undefined ? null : [...line].slice(0, 200).join('');
}

/** (crew#1750) The browser's own `--version` line, or `null` when it does not answer one in time. */
export function rendererVersionOf(chrome: string, timeoutMs = 5_000): Promise<string | null> {
  return new Promise((resolvePromise) => {
    execFile(chrome, ['--version'], { timeout: timeoutMs, env: childEnvWithBootEstateDb() }, (err, stdout) => {
      resolvePromise(err !== null ? null : versionLine(String(stdout)));
    });
  });
}

/**
 * The self-check's report with its page check replaced by a count measured elsewhere (the engine's `draft_render`
 * step), and its `failed` / `unverified` / `verdict` recomputed by `self_check.py`'s own rules (`run`: a check failed
 * when `ok` is false, or `pages` when it is not within its budget; unverified when `verified` is false). Only the
 * page entry changes: every other name the report's own `failed` / `unverified` lists carry is kept (a check this floor
 * cannot read is still the check's refusal or warning), and a FAIL the report gives no reason for stays a FAIL. A
 * report without a page check is returned as it is.
 */
export function withMeasuredPages(report: unknown, count: number, budget: PageBudget): unknown {
  if (typeof report !== 'object' || report === null) return report;
  const rep = report as { checks?: unknown };
  if (typeof rep.checks !== 'object' || rep.checks === null) return report;
  const checks = rep.checks as Record<string, unknown>;
  const prior = checks['pages'];
  if (typeof prior !== 'object' || prior === null) return report;
  // A budget is always exact (`PageBudget`); `self_check.py`'s own rule is kept for both, as it states it.
  const limit: number | null = budget.pages;
  const exact: boolean = budget.exact;
  const within = limit === null ? null : exact ? count === limit : count <= limit;
  const pages = {
    ...(prior as Record<string, unknown>),
    pages: count,
    source: 'chrome-render',
    verified: true,
    ok: within === null ? true : within,
    ...(within === null ? {} : { within_budget: within }),
    measured_by: 'draft_render',
  };
  const next: Record<string, unknown> = { ...checks, pages };
  const rec = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null);
  const original = report as { failed?: unknown; unverified?: unknown; verdict?: unknown };
  /** The report's own list without its `pages` entry (the one this replaces); every other entry, well-formed or not. */
  const others = (list: unknown): unknown[] => (Array.isArray(list) ? list.filter((n) => n !== 'pages') : []);
  const union = (a: unknown[], b: unknown[]): unknown[] => [...a, ...b.filter((n) => !a.includes(n))];
  const failed = union(
    Object.entries(next)
      .filter(([name, v]) => rec(v)?.['ok'] === false || (name === 'pages' && rec(v)?.['within_budget'] === false))
      .map(([name]) => name),
    others(original.failed),
  );
  const unverified = union(Object.entries(next).filter(([, v]) => rec(v)?.['verified'] === false).map(([name]) => name), others(original.unverified));
  // A refusal the report names no check for is not the page check's: it stays a refusal.
  const unexplained = original.verdict === 'FAIL' && (!Array.isArray(original.failed) || original.failed.length === 0);
  const verdict = failed.length > 0 || unexplained ? 'FAIL' : unverified.length > 0 ? 'UNVERIFIED' : 'PASS';
  return { ...(report as Record<string, unknown>), checks: next, failed, unverified, verdict, ok: verdict === 'PASS' };
}

/** Injectable IO for {@link runDraftFloor} — tests substitute the spawn and the root. */
export interface DraftFloorIo {
  gardenRoot?: () => string | null;
  /** Runs `node <argv>` and resolves its stdout (the `--json` report). Default: `node:child_process`. `chrome` is the
   *  renderer the check prints with (`WICKED_CHROME` in its env), when crew has one. */
  run?: (argv: string[], timeoutMs: number, chrome?: string) => Promise<{ stdout: string; code: number | null }>;
  /** (PLAN G12) The Chromium crew provisioned for this host (`conformance-runtime.ts`), or `null` when none is made yet:
   *  with one, the floor renders the document and the page count is MEASURED. Default: none. */
  chrome?: () => string | null;
  /** (PLAN G12) The run's own `draft_render` record (the engine's {@link latestDraftRender} of its units), read when the
   *  floor runs. A measurement of the same bytes with the same profile is reused ({@link reusablePageCount}). */
  engineRender?: (runId: string) => Promise<Record<string, unknown> | null>;
  /** The draft's bytes, for the sha256 a reuse is matched on (and the counter's, for its identity). Default:
   *  `readFileSync`. */
  readBytes?: (path: string) => Buffer;
  /** (crew#1750) The browser's own `--version` line ({@link rendererVersionOf}). */
  rendererVersion?: (chrome: string) => Promise<string | null>;
  /** How long {@link engineRender} may take before the floor prints instead. Default {@link DRAFT_RENDER_READ_TIMEOUT_MS}. */
  engineRenderTimeoutMs?: number;
  timeoutMs?: number;
}

export function runNode(argv: string[], timeoutMs: number, chrome?: string): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolvePromise, reject) => {
    // The child's env goes through `childEnvWithBootEstateDb` like every other spawn in src/
    // (crew#495, `tests/governance-child-env.test.ts`): a daemon-exported governance store must
    // not reach the self-check's Python.
    const child = spawn(process.execPath, argv, {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      env: chrome !== undefined ? { ...childEnvWithBootEstateDb(), WICKED_CHROME: chrome } : childEnvWithBootEstateDb(),
    });
    let stdout = '';
    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.resume(); // drained, never buffered: the JSON report is on stdout
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ stdout, code }));
  });
}

/**
 * Re-derive the draft floor on the SAVED document: run the skill's own self-check and judge its
 * report ({@link draftFloorVerdict}). Never throws — a floor that cannot run answers
 * `unavailable` with the reason, because a broken check must not read as a pass and must not take
 * document generation down with it.
 */
export async function runDraftFloor(
  outPath: string,
  budget: PageBudget,
  snapshotDirs: readonly string[],
  opts: {
    style?: string;
    notes?: string;
    runId?: string;
    /** A refine's: the claims findings the version it started from already has (that version's own claims scan,
     *  against the same folders), asked only when this document's claims check fails. Those it carries over are set
     *  aside ({@link withoutCarriedClaims}); `null` = not known, nothing is set aside. */
    carried?: () => Promise<ClaimFinding[] | null>;
  } = {},
  io: DraftFloorIo = {},
): Promise<DraftFloorVerdict> {
  const root = (io.gardenRoot ?? gardenPluginRoot)();
  if (root === null) {
    return {
      verdict: 'unavailable',
      breaches: [],
      summary:
        'the draft floor could not be re-derived: no installed wicked-garden plugin root was found, so ' +
        `${DRAFT_SELF_CHECK_SCRIPT} could not be run (install wicked-garden, or set WICKED_CREW_SKILLS_SOURCE)`,
    };
  }
  // (PLAN G12) The run's engine already printed these exact bytes with this floor's profile: that count is reused, and
  // the self-check runs without its own render. Any doubt (no record, another hash, another profile, not measured, a
  // read that fails) and the floor prints or estimates as before.
  let reused: number | null = null;
  let chrome: string | null;
  try {
    chrome = io.chrome?.() ?? null;
  } catch {
    chrome = null;
  }
  if (budget.pages !== null && opts.runId !== undefined && io.engineRender !== undefined && chrome !== null) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Bounded: the record is an optimisation, and a read that stalls must not hold the floor (and the document's
      // landing) — on expiry the floor prints as before.
      const expiry = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the run read took too long')), io.engineRenderTimeoutMs ?? DRAFT_RENDER_READ_TIMEOUT_MS);
      });
      const [record, rendererVersion] = await Promise.race([Promise.all([io.engineRender(opts.runId), (io.rendererVersion ?? rendererVersionOf)(chrome)]), expiry]);
      const read = io.readBytes ?? readFileSync;
      const sha = createHash('sha256').update(read(outPath)).digest('hex');
      const counterSha256 = createHash('sha256').update(read(join(root, DRAFT_PAGE_COUNTER_SCRIPT))).digest('hex');
      reused = reusablePageCount(record, sha, { counterSha256, rendererVersion });
    } catch {
      reused = null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  // A reused count needs no browser: the self-check runs without its own render.
  if (reused !== null) chrome = null;
  const { carried: carriedOf, ...argvOpts } = opts;
  const argv = draftFloorArgv(root, outPath, budget, snapshotDirs, { ...argvOpts, render: chrome !== null });
  let answer: { stdout: string; code: number | null };
  try {
    answer = await (io.run ?? runNode)(argv, io.timeoutMs ?? DRAFT_FLOOR_TIMEOUT_MS, chrome ?? undefined);
  } catch (err) {
    return {
      verdict: 'unavailable',
      breaches: [],
      summary: `the draft floor could not be re-derived: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let report: unknown;
  try {
    report = JSON.parse(answer.stdout.trim());
  } catch {
    return {
      verdict: 'unavailable',
      breaches: [],
      summary:
        `the draft floor could not be re-derived: ${DRAFT_SELF_CHECK_SCRIPT} exited ${String(answer.code)} without a ` +
        `JSON report (is Python 3 installed for the wicked-garden launcher?)`,
    };
  }
  const claimFindings = claimFindingsOf(report);
  // A refine: the claims findings the version it started from already had are set aside (coord r2 on crew#1853).
  let judged = report;
  let dropped = 0;
  if (carriedOf !== undefined && (report as SelfCheckReport).checks?.claims?.ok === false) {
    let carried: ClaimFinding[] | null;
    try {
      carried = await carriedOf();
    } catch {
      carried = null;
    }
    if (carried !== null) ({ report: judged, dropped } = withoutCarriedClaims(report, carried));
  }
  const carriedNote =
    dropped > 0
      ? ` (${dropped} citation finding(s) the revision carried over unchanged from the version it started from were not ` +
        `judged again: the repository changed after they were checked)`
      : '';
  const withFindings = (v: DraftFloorVerdict): DraftFloorVerdict =>
    v.verdict === 'unavailable' ? v : { ...v, summary: `${v.summary}${carriedNote}`, ...(claimFindings !== null ? { claimFindings } : {}) };
  if (reused === null) return withFindings(draftFloorVerdict(judged, budget, { notes: opts.notes !== undefined }));
  const verdict = draftFloorVerdict(withMeasuredPages(judged, reused, budget), budget, { notes: opts.notes !== undefined });
  return verdict.verdict === 'unavailable'
    ? verdict
    : withFindings({ ...verdict, summary: `${verdict.summary} (pages: ${reused}, printed by the run's own draft_render step on these exact bytes)` });
}
