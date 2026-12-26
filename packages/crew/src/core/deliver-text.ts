/**
 * The deliver phase's PR + commit TEXT (crew#524, acceptance finding F-3R2-014).
 *
 * `gh pr create --fill` opened wicked-studio#249 with a title cut MID-WORD out of the intent's first
 * 72 characters (`…scenario CLN-2) aga`) and an EMPTY body: no `Fixes #214`, no run link, no record
 * of what ran or what passed — and the commit carried the same truncated headline. A reviewer got
 * nothing to review against. This module composes the text from the RUN instead. ONE composer, two
 * moments it can be asked:
 *
 *  - at DELIVERY, from the persisted run view (text/plain; the deliver script asks `POST /deliver/text`
 *    with the read key in its own key file, an operator `GET /runs/:id/deliver-text` with a bearer, crew#1885): every
 *    phase the run went through with its seat and gate outcome, the repo checks the verify phase
 *    ran with their exit codes, the evaluator's verdict, the run's assurance lines and a link to the run;
 *  - at LAUNCH, from the workflow definition — the text the deliver script carries for a launch that
 *    knew no daemon origin (a CLI-driven launch): the intent, the issue links, the run id and the
 *    phase list ARE known then; the runtime sections say plainly that they were not available rather
 *    than pretending. A known daemon that cannot answer refuses the delivery instead (crew#1885).
 *
 * The title is the intent's first line, cut at a WORD boundary within {@link DELIVER_TITLE_MAX}
 * characters (never mid-word), or `wicked-crew run <id>` when the intent is blank. `Fixes #N` is
 * emitted when the intent names an issue with a closing verb (`fix issue #214`, `closes #7`); every
 * other `#N` / `repo#N` / `owner/repo#N` mention rides as `Refs:`.
 *
 * FRAMING, shared by both carriers (the daemon's text/plain answer and the script's embedded
 * fallback) so the script parses exactly one shape: line 1 = title, line 2 = blank, then the body.
 * The framed text is also, verbatim, the message of the commit the deliver phase MAKES when the
 * run left uncommitted work (`git commit -F`: git takes the first paragraph as the subject). A run
 * that committed incrementally keeps its own commits untouched — the PR title is composed from the
 * run either way; only the deliver phase's own commit is guaranteed to match it.
 */

import { homedir, tmpdir } from 'node:os';
import { crewStateHome } from '../projects/state-home.js';
import { DEFAULT_QE_LEDGER_DIRNAME, LEGACY_QE_LEDGER_DIRNAME } from '../qe/ledger.js';

import type { GateSpec, PhaseDef, SessionView, WorkUnit } from './types.js';
import { stripLinkedIssues } from './linked-issues.js';
import { stripRunLearnings } from '../learnings/recall.js';
import { stripRulesBrief } from '../decisions/rules-brief.js';

/** The intent without the daemon's appended blocks: linked-issue text (crew#627), approved learnings and the rules. */
function intentOnly(problem: string): string {
  return stripRulesBrief(stripRunLearnings(stripLinkedIssues(problem)));
}
import { withRootAliases, type ChatRepoRoot } from './host-paths.js';
import { FRAMING_LINES } from '../workflow-catalog/framing-lines.js';
import { PROFILES } from '../knowledge/trackers/profiles/index.js';

/**
 * The PR title cap (crew#860, S17b F15 / S17a F20). GitHub ACCEPTS 256 characters, and under that
 * cap wicked-studio#586 opened as the intent's first 244 — a whole paragraph, cut mid-sentence,
 * wider than the PR list renders. A title is a headline: the intent's FIRST SENTENCE, cut at a word
 * boundary inside 100 characters; the full intent is the body's first section and the run id is
 * named there. (crew#550 P-1 — a 72-character cap severed a quoted phrase — is still honoured: the
 * cut is depth-aware, see {@link boundedTitle}.) The COMMIT subject keeps git's conventional width,
 * {@link COMMIT_SUBJECT_MAX}; a longer title then opens the commit body in full.
 */
export const DELIVER_TITLE_MAX = 100;
/** The commit subject cap — git's conventional subject width (crew#550). */
export const COMMIT_SUBJECT_MAX = 72;

/** One phase of the run, with as much as is known about it at composition time. */
export interface DeliverPhaseFact {
  id: string;
  stage: string;
  role: string;
  gate: string;
  /** The seat that did the work — `null` when unknown (launch time) or when the phase is tooling. */
  seat: string | null;
  /** The recorded gate outcome / unit status, or `—` at launch time. */
  outcome: string;
}

/** One repo check a phase's floor ran (`typecheck` / `lint` / `test`), as the engine recorded it. */
export interface DeliverCheckFact {
  /** The phase whose floor ran it (`verify`, `deliver`, …) — DES-L9. */
  phase: string;
  name: string;
  command: string;
  exitCode: number | null;
  durationMs: number | null;
  timedOut: boolean;
  spawnError: string | null;
  /** The engine's verdict on a non-zero exit (api-types 0.38.0 `RepoCheckRun.classification`) —
   *  `floor_env_mismatch` / `pre_existing_in_sandbox` / … — so a reader never sees "tests fail"
   *  over a run the engine itself excused (review-benchmark-prs D3). `null` when none. */
  classification: string | null;
}

/** An evaluator-role phase's recorded verdict. */
export interface DeliverVerdictFact {
  phase: string;
  seat: string | null;
  verdict: string;
  reason: string | null;
}

/**
 * What a unit's seat REPORTED in its final output (crew#860): the governed-worker output contract's
 * "What you did / Commands run (with exit codes) / Counts / Findings" block — for a creator, what
 * changed and the recipe it ran; for an evaluator, its findings by severity. Read from the unit's
 * captured output by {@link extractUnitReport}; `report` is bounded markdown, never empty.
 */
export interface DeliverReportFact {
  phase: string;
  seat: string | null;
  role: 'creator' | 'evaluator';
  report: string;
  /** The commands the seat says it ran, with the exit code it pasted beside each
   *  ({@link extractRecipeExits}) — a creator's recipe, read for the done-when evidence table.
   *  Absent/empty = the output named no command with an exit code. */
  exits?: DeliverRecipeExit[];
}

/** One command a seat reported running, with the exit code it pasted (crew#860). */
export interface DeliverRecipeExit {
  command: string;
  exit: number;
}

/**
 * (crew#1186) The run's assurance LABELS, read from the run's own contract (`session.assurance`): the
 * same on every delivery path (the deliver phase and a post-hoc delivery from the stranded card both
 * compose from the run view). `qe` is `null` when the run does not require QE acceptance.
 */
export interface DeliverAssuranceFact {
  /** `reduced` = launched in reduced-assurance mode (the distinct evaluator and the judge waived). */
  mode: 'full' | 'reduced' | (string & {});
  qe: {
    status: string;
    reason: string;
    /** (crew#1192) The attributed PASS a `required` decision stood on at delivery: the ledger verdict's
     *  id and reviewer (`QeAcceptanceCheck`). */
    pass?: { verdictId: string; reviewer: string | null };
  } | null;
  /** Every failed floor the operator overrode, with the phase it was on and who overrode it. */
  floorOverrides: Array<{ phase: string; by: string; label: string }>;
  /** (program DES-POWER-MODE) The run's power-mode record: the orchestrator and the rigor history. */
  power?: DeliverPowerFact;
  /** (DES-STANDIN-001 §6, K6) The stand-ins that took part in the run's checks (`session.assurance.standIns`). */
  standIns?: DeliverStandInFact;
}

/** (DES-STANDIN-001 §6) What the delivery says about the run's stand-ins. */
export interface DeliverStandInFact {
  /** Why they stood in, in words (the first binding's reason). */
  reason: string;
  /** Some independent role was also filled by a real helper (the session's and the units' receipt `roles`): the
   *  checks were mixed. */
  mixed: boolean;
  /** One entry per stand-in, in the order they were seated. `failed`: the stand-in was seated and did not answer
   *  (rev 3 N6, its binding or a receipt says so); it still took part. */
  roles: Array<{ role: string; by: string; failed: boolean }>;
}

/** (program DES-POWER-MODE) What the delivery says about a power run. */
export interface DeliverPowerFact {
  on: boolean;
  cli: string | null;
  turns: number;
  checkpoints: number;
  handoffRound: number;
  planned: { rigor: string; score: number } | null;
  rigor: string | null;
  history: Array<{ seq: number; trigger: string; from: string | null; to: string | null; actual: number; by: string; reason: string }>;
  toggles: Array<{ on: boolean; by: string; reason: string | null }>;
}

/** Everything the composer needs. Built by {@link factsFromRun} or {@link factsFromWorkflow}. */
export interface DeliverTextFacts {
  runId: string;
  intent: string;
  workflowId: string | null;
  repoRef: string | null;
  /** The studio bookmark for the run (`<daemon origin>/runs/<id>`), when the origin is known. */
  runUrl: string | null;
  /** `run`: from the persisted run view; `workflow`: from the definition at launch (no runtime facts). */
  source: 'run' | 'workflow';
  phases: DeliverPhaseFact[];
  /** Recorded repo checks; `null` when the run recorded none. Ignored when `source` is `workflow`. */
  checks: DeliverCheckFact[] | null;
  /**
   * WHY `checks` is empty, when the engine said (wave 6, wicked-core#449 @ 9e11685: a
   * `repoChecksEvaluated` with `checks: []` carries `detectError` / `sandboxError`, persisted on
   * the unit's repo-checks report). `null` when checks ran or the engine gave no reason. Rendered
   * as "0 checks detected — <reason>", never as "checks ran".
   */
  checksNote: string | null;
  verdicts: DeliverVerdictFact[];
  /** DES-L9: the open pull request this run REVISES (its commits land there; no new PR). */
  revisesPr?: { number: number; url: string } | null;
  /** crew#550: extra git trailers for the commit (`Co-Authored-By: …`), from
   *  {@link DELIVER_TRAILERS_ENV}; absent/empty = only the `Delivered-By:` trailer. */
  trailers?: string[];
  /** crew#550 P-7: the follow-ups the evaluator flagged (its `FOLLOW-UPS:` block, read from the
   *  evaluator units' output by {@link extractFollowUps}). `[]` = read, none flagged; absent = not
   *  read (a definition-time composition), and the section is left out. */
  followUps?: string[];
  /** crew#1186: the run's assurance labels (QE decision, overridden floors, reduced assurance);
   *  absent = not known (a definition-time composition, an older engine) and the section is left out. */
  assurance?: DeliverAssuranceFact;
  /** crew#860: the creator and evaluator seats' final reports, read from the unit outputs
   *  ({@link reportsFromOutputs}). `[]` = read, nothing reportable; absent = the outputs could not
   *  be read (a definition-time composition, or an adapter without transcripts) — said in the body. */
  reports?: DeliverReportFact[];
  /**
   * (DES-PM-001 §6 step 3) The issues the run addresses, as its launch resolved them through a registered PM source
   * (the run's `addresses` record). Each tracker's own form links back: a Jira key leads the PR title (Jira links a
   * pull request whose title names the key) and rides a `Tracks:` line; a GitHub issue keeps `Fixes #N` / `Refs:`,
   * which the intent's own words decide. Absent = none recorded.
   */
  trackerRefs?: Array<{ system: 'github' | 'jira' | 'gitlab' | 'ado'; ref: string; asked?: string }>;
  /**
   * (e2e-1105 F4c) The person's notes at the deliver gate ("Retry this step with a note": the `amend` rulings the engine
   * recorded on the deliver unit), oldest first. A ref one says this PR closes joins the closing line
   * ({@link issueRefs}); their text is not published. Absent = none.
   */
  deliveryNotes?: string[];
  /** (e2e-1105 F4c) The rules the person asked to skip at a gate ({@link ruleSkipsAsked}). Absent = none. */
  ruleSkipsAsked?: string[];
}

export interface DeliverText {
  /** The PR title: ≤ {@link DELIVER_TITLE_MAX} characters, one line, never cut mid-word. */
  title: string;
  /** Markdown; never empty. */
  body: string;
}

export interface IssueRefs {
  /** `#N` (or `repo#N`) mentions the intent pairs with a closing verb — emitted as `Fixes …`. */
  fixes: string[];
  /** Every other issue mention — emitted as `Refs: …`. */
  refs: string[];
  /** (e2e-1105 F4c) The `fixes` the person's note at the deliver gate added (the intent did not say them). */
  byNote?: string[];
}

// ── the title ──────────────────────────────────────────────────────────────────────────────────

/** Control characters other than newline/tab — never part of a title, a table cell or a commit. */
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
/** EVERY control character, newline and tab included — for values that must stay on one line. */
const ALL_CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** `s` as one line: control characters (newlines included) become spaces, runs collapse, ends trim. */
function oneLine(s: string): string {
  return s.replace(ALL_CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

/** One line of intent reduced to plain words: markdown markers and links stripped, spaces collapsed. */
function plainLine(raw: string): string {
  return raw
    .replace(CONTROL_CHARS, ' ')
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s+|\d+\.\s+)/, '') // heading / list / quote markers
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // [text](url) → text
    .replace(/\*\*|__|`/g, '') // strong / code markers
    // Paired single-marker emphasis (`*fix*`, `_fix_`), guarded by word boundaries so an identifier
    // like `snake_case_name` or a bare `a * b` is left alone.
    .replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w_])_([^_\s][^_]*?)_(?![\w_])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A line that is nothing but a URL (the benchmark runs' intents opened with the bare issue link). */
const BARE_URL = /^<?https?:\/\/\S+>?$/i;
/** `owner/repo#N` from a GitHub issue / pull URL. */
const GITHUB_ISSUE_URL = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)/i;

/**
 * A leading `Repository: <repo>` routing line (crew#1516): the key, ONE repository token (`name`,
 * `owner/name`, `name.git`, `.github`), then a `.`/`;`/`,` before whitespace or the end, or the end itself. It
 * scopes the job to its repository and says nothing about the change, so it never titles the PR
 * (every studio-delivered PR read `feat: Repository: wicked-crew`). A line where more words follow
 * the token without a separator (`Repository: x is broken`) is prose and stays.
 */
const REPOSITORY_ROUTING = /^repo(?:sitory)?\s*:\s*[\w.-]+(?:\/[\w.-]+)*\s*(?:[.;,]+(?=\s|$)\s*|$)/i;

/**
 * The intent's first non-blank PROSE line as plain words, or `''`. A line that is only a URL is
 * never a title (review-benchmark-prs D1: three PRs titled by the bare issue URL): it is skipped,
 * and when the intent has no prose at all the issue it names becomes the headline
 * (`resolve owner/repo#N`). A leading {@link REPOSITORY_ROUTING} line is skipped the same way (and
 * only its routing sentence when prose follows it on the same line). A line crew put first for the card the run was
 * started from ({@link FRAMING_LINES}: "Kind: polish. …", a depth line) is crew's, never the ask, and is skipped too
 * (crew#1938: `/refactor polish` delivered `chore: Kind: polish`).
 */
function firstLine(intent: string): string {
  let url: string | null = null;
  for (const raw of intent.split(/\r?\n/)) {
    if (FRAMING_LINES.has(raw.trim())) continue;
    const line = plainLine(raw).replace(REPOSITORY_ROUTING, '');
    if (line === '') continue;
    if (BARE_URL.test(line)) {
      url ??= line;
      continue;
    }
    return line;
  }
  const m = url === null ? null : GITHUB_ISSUE_URL.exec(url);
  return m === null ? '' : `resolve ${m[1]}/${m[2]}#${m[3]}`;
}

/** `fix:` / `feat:` / `chore:` — the conventional-commit type a workflow's delivery reads as. */
const CONVENTIONAL_TYPE_BY_WORKFLOW: Record<string, string> = {
  bug: 'fix',
  feature: 'feat',
  migration: 'refactor',
};
/**
 * A headline that already carries a CONVENTIONAL prefix (`fix(scope)!: …`) — the conventional-commit
 * type set, closed (review-L9-603 M1): an intent opening `wip: …` / `note: …` is a free-form word,
 * not a type, and gets the workflow's prefix like any other headline.
 */
const HAS_CONVENTIONAL_PREFIX = /^(?:feat|fix|refactor|chore|docs|test|build|ci|perf|style|revert)(?:\([^)]*\))?!?: /;

/**
 * The conventional-commit prefix for a headline: derived from the workflow (`bug` → `fix`,
 * `feature` → `feat`, `migration` → `refactor`, anything else → `chore`), applied only when the
 * headline does not already start with one (DES-L9; review-benchmark-prs D1).
 */
export function conventionalPrefix(workflowId: string | null | undefined): string {
  return CONVENTIONAL_TYPE_BY_WORKFLOW[workflowId ?? ''] ?? 'chore';
}

/** A `.` that ends one of these is an abbreviation, not a sentence (`e.g. the gate`, `vs. main`). */
const ABBREVIATION_BEFORE_DOT = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx|incl|resp|fig|no|vol|ca)$/i;

/**
 * The first SENTENCE of a headline line (crew#860): the text up to the first `.`, `!` or `?` that
 * is followed by whitespace or the end, at quote/bracket depth 0 (a period inside `(…)` or `"…"`
 * does not end the sentence), and not the dot of an abbreviation. A closing `.` is dropped (a
 * headline carries no full stop); `!` and `?` stay. A dot glued to the next word (`0.8.4`,
 * `deliver.ts`, `wicked-studio#586.`) never splits. No terminator ⇒ the whole line.
 */
export function firstSentence(line: string): string {
  const stack: string[] = [];
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!;
    const top = stack[stack.length - 1];
    if (top !== undefined && c === top) {
      stack.pop();
      continue;
    }
    if (c === "'") {
      if (i === 0 || line[i - 1] === ' ') stack.push("'");
      continue;
    }
    const closer = OPENERS[c];
    if (closer !== undefined) {
      stack.push(closer);
      continue;
    }
    if (stack.length > 0 || (c !== '.' && c !== '!' && c !== '?')) continue;
    // A run of terminators (`?!`, `...`) ends together; the sentence ends only when whitespace or
    // the end follows the run.
    let j = i;
    while (j + 1 < line.length && /[.!?]/.test(line[j + 1]!)) j += 1;
    if (j + 1 < line.length && !/\s/.test(line[j + 1]!)) continue;
    const head = line.slice(0, i);
    if (c === '.' && j === i && ABBREVIATION_BEFORE_DOT.test(head)) continue;
    const sentence = (c === '.' && j === i ? head : line.slice(0, j + 1)).trim();
    if (sentence === '') continue;
    return sentence;
  }
  return line;
}

/**
 * The PR title / commit subject: the FIRST SENTENCE of the intent's first prose line (crew#860),
 * whole when it fits, otherwise cut at the last word boundary that leaves room for a single `…` —
 * so the result is ≤ {@link DELIVER_TITLE_MAX} characters and never ends mid-word (the F-3R2-014
 * headline `…scenario CLN-2) aga`). Dangling punctuation before the ellipsis is dropped. A blank
 * intent names the run instead — through the SAME bounded cut, so a long caller-supplied session id
 * (the CLI passes `--session` through) is never cut mid-id either (Copilot on #525): the body names
 * the run id in full.
 */
export function deliverTitle(intent: string, runId: string, workflowId?: string | null): string {
  // crew#1499: redact first, so the title is cut (and measured) on what leaves the machine — the one
  // place the composer and this oracle agree on, whatever the host's temp or home path length.
  const line = firstSentence(stripLeadingIssueRef(firstLine(redactHostPaths(intent))));
  // The run id is caller-supplied too (`LaunchSchema` only requires it non-empty): a newline in it
  // must not turn the title into two lines and break the framing (Copilot on #525).
  if (line === '') return boundedTitle(oneLine(`wicked-crew run ${oneLine(runId)}`));
  // DES-L9: a conventional prefix derived from the WORKFLOW the run drove (a free-text run has no
  // workflow and keeps the bare headline), unless the intent already wrote one.
  const prefixed =
    workflowId === undefined || workflowId === null || workflowId === '' || HAS_CONVENTIONAL_PREFIX.test(line)
      ? line
      : `${conventionalPrefix(workflowId)}: ${line}`;
  return boundedTitle(prefixed);
}

/** Characters that OPEN a quoted or bracketed phrase, and what closes each. */
const OPENERS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '"': '"', '`': '`', '“': '”', '‘': '’' };

/**
 * `line` whole when it fits, else cut at a word boundary with a single `…` — ≤ `max` characters —
 * choosing the LAST boundary at nesting depth 0: never inside a quoted or bracketed phrase (crew#550
 * P-1: `… truncated at '(Failed):' and 'sign a seat…`). A straight apostrophe opens a quote only
 * after a space or at the start (so `daemon's` is a word, not a quote). When no depth-0 boundary
 * exists inside the room, any word boundary is taken; when not even one whole word fits, the result is
 * a bare `…` (`fix: …` after a conventional prefix, which is kept whole) — a word is never cut.
 */
export function boundedTitle(line: string, max: number = DELIVER_TITLE_MAX): string {
  if (line.length <= max) return line;
  const room = max - 1; // one character is the ellipsis
  const head = line.slice(0, room + 1); // one past the room: a space HERE means the room ends a word
  const stack: string[] = [];
  let lastAnyCut = -1;
  let lastDepth0Cut = -1;
  for (let i = 0; i < head.length; i += 1) {
    const c = head[i]!;
    if (c === ' ') {
      lastAnyCut = i;
      if (stack.length === 0) lastDepth0Cut = i;
      continue;
    }
    const top = stack[stack.length - 1];
    if (top !== undefined && c === top) {
      stack.pop();
      continue;
    }
    if (c === "'") {
      if (i === 0 || head[i - 1] === ' ') stack.push("'");
      continue;
    }
    const closer = OPENERS[c];
    if (closer !== undefined) stack.push(closer);
  }
  const cut = lastDepth0Cut > 0 ? lastDepth0Cut : lastAnyCut;
  // A cut that leaves no whole word after a conventional prefix keeps the prefix whole (`fix: …`, never
  // `fix…`): the prefix is a type marker, not a word to trim. A prefix too long to fit falls through.
  const prefixLen = HAS_CONVENTIONAL_PREFIX.exec(line)?.[0].length ?? 0;
  if (prefixLen > 0 && prefixLen + 1 <= max && cut < prefixLen) return `${line.slice(0, prefixLen)}…`;
  if (cut <= 0) return '…';
  const kept = head.slice(0, cut).replace(/[\s,;:(\-–—]+$/u, '');
  return `${kept}…`;
}

/**
 * The commit subject for a PR title (crew#550): the title itself when it fits git's 72-character
 * subject width, else the same depth-aware word-boundary cut at 72. The deliver script puts the
 * full title at the top of the commit body whenever the two differ.
 */
export function commitSubject(title: string): string {
  return boundedTitle(title, COMMIT_SUBJECT_MAX);
}

// ── issue references ───────────────────────────────────────────────────────────────────────────

/** One `#N` / `repo#N` / `owner/repo#N` inside a closing list. */
const ONE_REF = String.raw`(?:(?:[\w.-]+\/)?[\w.-]+)?#\d+\b`;
/**
 * A leading closing/reference clause — `Fixes #N:`, `Fix #N -`, `Closes owner/repo#N:`, `Refs #N:` (any
 * case; a `, #M` / `and #M` list too) — with its REQUIRED separator (a bare issue URL is rewritten to
 * `resolve owner/repo#N` upstream and must stay the headline). The body's `Fixes #N` line is derived from
 * the whole intent, not the title, so the title drops the clause (crew#1485).
 */
const LEADING_ISSUE_REF = new RegExp(
  String.raw`^\s*(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?|refs?)\s*:?\s*` +
    ONE_REF +
    String.raw`(?:\s*(?:,|&|\band\b)\s*` +
    ONE_REF +
    String.raw`)*\s*[:\-–—]+\s*`,
  'i',
);

function stripLeadingIssueRef(line: string): string {
  return line.replace(LEADING_ISSUE_REF, '').trim();
}
/**
 * `fix issue #214`, `fixes #7`, `fix the bug #3`, `closes wicked-studio#3`, `resolved: #9` — a closing verb + a ref —
 * and a LIST after one verb (crew#635: `fix #618, #619 and #620` closed only #618, so every merge
 * left the rest open): refs joined by `,` / `and` / `&` / `+` / `/` all ride the one verb.
 */
const CLOSING_LIST = new RegExp(
  String.raw`\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\b(?:\s+the)?(?:\s+(?:issues?|bugs?|for))?\s*:?\s*(` +
    ONE_REF +
    String.raw`(?:\s*(?:,|&|\+|\/|\band\b)?\s*` +
    ONE_REF +
    `)*)`,
  'gi',
);
/**
 * (e2e-1105 F4) A closing verb its own sentence negates — "does not fix #1", "don't close #2", "cannot resolve #3",
 * "does not, in this PR, close #4", "do not under any circumstances close #5" — never closes: the ref stays a mention.
 * The negation is looked for in the verb's sentence or clause only (back to `.` `;` `!` `?` or a blank line), so
 * "It never renders.\n\nFix #6" still closes #6, and "not only fixes #7" closes #7. Erring here leaves an issue open
 * for a person to close (or to say so in a note at the deliver gate); it never closes one the words did not claim.
 */
const NEGATION = /(?:\b(?:not|never|neither|nor|cannot|no longer)\b|n['\u2019]t\b)(?![ \t]+only\b)/i;
/** A clause boundary: `.` `;` `!` `?` before whitespace (not the dot of `e.g.` / `i.e.` / `etc.` / `vs.`), or a blank line. */
const CLAUSE_START = /(?<!\b(?:e\.g|i\.e|etc|vs))[.;!?](?=\s)|\n[ \t]*\n/gi;

/** Whether the clause before `index` in `text` (the closing verb's own) carries a negation. */
function negatedBefore(text: string, index: number): boolean {
  const before = text.slice(0, index);
  let from = 0;
  for (const m of before.matchAll(CLAUSE_START)) from = m.index + m[0].length;
  return NEGATION.test(before.slice(from));
}

/**
 * `text` with what it quotes blanked — fenced code, `>` quote lines, and "…", “…”, `…`, '…' spans, across lines — and
 * the daemon's appended blocks removed: words a note quotes are someone else's, not the note's claim.
 */
function unquoted(text: string): string {
  return intentOnly(text)
    .replace(/(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(\n[ \t]*\2[^\n]*|$)/g, '$1 ')
    // A `>` quote runs to the next blank line (Markdown's lazy continuation); indented code is quoted too.
    .replace(/(^|\n)[ \t]*>[^\n]*(?:\n(?![ \t]*\n)[^\n]*)*/g, '$1 ')
    .replace(/(^|\n)(?: {4}|\t)[^\n]*/g, '$1 ')
    .replace(/"[^"]*"|\u201c[^\u201d]*\u201d|\u2018[^\u2019]*\u2019|`[^`]*`|(?<!\w)'[^']*'(?!\w)/g, ' ');
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * (e2e-1105 F4) `tiny-math issue #1`, `owner/tiny-math bug #1`: an issue of the DELIVERY repository named by its repo
 * and the word `issue` / `bug`, the job-title form studio and chat write ("Fix tiny-math issue #1: sum() …"). It is the
 * same reference as `tiny-math#1` (`owner/tiny-math#1`), so it is rewritten to that before the scan, and from there it
 * is read exactly as that spelling always was: "Fix tiny-math issue #1" closes #1, "Fix owner/tiny-math issue #1"
 * closes `owner/tiny-math#1` as written, and "(tiny-math issue #1)" with no verb stays a mention. Only the delivery
 * repo's own name qualifies: "Fix other-repo issue #1" or "Fix login issue #1" is left as written, so another
 * repository's #1 never becomes this one's `Fixes #1`.
 */
function sameRepoIssueWords(text: string, repoRef: string | null | undefined): string {
  if (repoRef === undefined || repoRef === null || repoRef === '') return text;
  const words = new RegExp(String.raw`(?<![\w./#-])((?:[\w.-]+\/)?${escapeRe(repoRef)})\s+(?:issues?|bugs?)\s*:?\s*(?=#\d)`, 'gi');
  return text.replace(words, '$1');
}

/**
 * Mask only the hash in a complete decimal HTML character reference for issue scans. In `u&#114;l`
 * it is part of a character, even where the ampersand could join a closing list. Preserve the
 * semicolon (a clause boundary), `#1&#2` lists and the original text published with the request.
 */
export function maskIssueEntities(text: string): string {
  return text.replace(/&#(?=\d+;)/g, '& ');
}

/** Any `#N`, `repo#N` or `owner/repo#N` not glued to a word/path (so `a/b#1` is one ref, `#1a` none). */
const ANY_REF = /(?<![\w/#])((?:[\w.-]+\/)?[\w.-]+)?#(\d+)\b/g;
const PARTIAL_ISSUE = new RegExp(String.raw`\bpart[ \t]+of[ \t]+` + ANY_REF.source, 'gi');
const NO_CLOSING_KEYWORDS = /\b(?:no|without(?:\s+(?:a|any))?)\s+closing\s+keywords?\b/i;

/** Does `owner/repo#N` name the delivery repository (`repoRef`, the registered repo id)? */
function sameRepo(ref: string, repoRef: string | null | undefined): boolean {
  if (repoRef === undefined || repoRef === null || repoRef === '') return false;
  const m = /^[\w.-]+\/([\w.-]+)#\d+$/.exec(ref);
  return m !== null && m[1]!.toLowerCase() === repoRef.toLowerCase();
}

/**
 * The issues the intent names, split into the ones it says it fixes and the rest.
 *
 * GitHub links and closes on `#N` (this repo) and `owner/repo#N` only. An OWNER-LESS `repo#N`
 * does neither — so when its repo segment names the delivery repo (`repoRef`, the registered
 * repo id the PR lands in) it is emitted as plain `#N` (review W3-K2: `fixes wicked-studio#214`
 * on a wicked-studio delivery must close #214). Any other owner-less `repo#N` rides verbatim as
 * information; `owner/repo#N` is left exactly as written.
 */
export function issueRefs(rawIntent: string, repoRef?: string | null, notes: readonly string[] = []): IssueRefs {
  // The daemon's linked-issues block (crew#627) is issue TEXT, not the intent: its mentions are
  // never the run's references.
  const intent = sameRepoIssueWords(maskIssueEntities(intentOnly(rawIntent)), repoRef);
  const normalize = (prefix: string | undefined, n: string): string => {
    if (prefix === undefined || prefix === '') return `#${n}`;
    if (!prefix.includes('/') && repoRef !== undefined && repoRef !== null && prefix.toLowerCase() === repoRef.toLowerCase()) return `#${n}`;
    return `${prefix}#${n}`;
  };
  /** The refs `text` says it closes, and the ones it says it does NOT close (a negated verb). */
  const closing = (text: string): { closes: string[]; notCloses: string[] } => {
    const closes: string[] = [];
    const notCloses: string[] = [];
    for (const list of text.matchAll(CLOSING_LIST)) {
      const negated = negatedBefore(text, list.index);
      // Inside a matched list a ref may follow `/` (`#618/#619`), which ANY_REF's guard refuses.
      for (const m of list[1]!.matchAll(/((?:[\w.-]+\/)?[\w.-]+)?#(\d+)\b/g)) {
        const ref = normalize(m[1], m[2]!);
        // crew#635: an `owner/repo#N` in ANOTHER repository stays `Refs:` even under a closing verb —
        // merging this PR must not close an issue whose share of the work lives elsewhere.
        if (ref.includes('/') && !sameRepo(ref, repoRef)) continue;
        const into = negated ? notCloses : closes;
        if (!into.includes(ref)) into.push(ref);
      }
    }
    return { closes, notCloses };
  };
  const said = closing(intent);
  // The generated bug title can say "Fix … issue #N" even when the actual delivery request
  // names partial work or asks for no closing keywords. That delivery request takes precedence.
  const partial = new Set([...intent.matchAll(PARTIAL_ISSUE)].map((m) =>
    normalize(m[1], m[2]!).toLowerCase(),
  ));
  const intentFixes = NO_CLOSING_KEYWORDS.test(intent)
    ? []
    : said.closes.filter((r) => !said.notCloses.includes(r) && !partial.has(r.toLowerCase()));
  const fixes = [...intentFixes];
  const refs: string[] = [];
  const byNote: string[] = [];
  // (e2e-1105 F4c) The person's notes at the deliver gate add to the closing line: a ref a note says this PR closes
  // (not negated, not inside quotes, which are someone else's words) is closed. The person's word, never a seat's: a
  // note is an operator ruling the engine recorded on the deliver unit. A note cannot un-close what the intent closes:
  // the intent is published in the body, where its own words would still close it.
  for (const note of notes) {
    const n = closing(sameRepoIssueWords(maskIssueEntities(unquoted(note)), repoRef));
    for (const ref of n.closes.filter((r) => !n.notCloses.includes(r))) {
      if (!fixes.includes(ref)) fixes.push(ref);
      if (!intentFixes.includes(ref) && !byNote.includes(ref)) byNote.push(ref);
    }
  }
  for (const m of intent.matchAll(ANY_REF)) {
    const ref = normalize(m[1], m[2]!);
    if (!fixes.includes(ref) && !refs.includes(ref)) refs.push(ref);
  }
  // A bare GitHub issue / pull URL names an issue too (DES-L9; the benchmark intents were URLs):
  // it rides as `owner/repo#N` — a link GitHub renders — never as a closing reference (a URL
  // carries no verb).
  for (const m of intent.matchAll(new RegExp(GITHUB_ISSUE_URL.source, 'gi'))) {
    const ref = `${m[1]}/${m[2]}#${m[3]}`;
    if (!fixes.includes(ref) && !refs.includes(ref)) refs.push(ref);
  }
  return byNote.length > 0 ? { fixes, refs, byNote } : { fixes, refs };
}

/**
 * (crew#933) The Azure Boards work items the intent names — `AB#<id>`, the syntax Azure Boards
 * links on (case-insensitive, not glued to a word) — in order, deduplicated. On a GitHub delivery
 * the mention rides the body as written (the Azure Boards app links it); on an Azure DevOps
 * delivery the ids are linked on the pull request itself (`workItemRefs`). The daemon's
 * linked-issues block is issue text, never the run's references.
 */
export function adoWorkItemIds(rawIntent: string): string[] {
  const out: string[] = [];
  for (const m of intentOnly(rawIntent).matchAll(/(?<![\w#])AB#(\d+)\b/gi)) {
    const id = String(Number(m[1]));
    if (id !== '0' && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * How much of the intent the deliver SCRIPT carries in its embedded fallback text. The script is
 * one `bash -lc` argument, and `LaunchSchema.problem` has no length cap, so an unbounded intent
 * could exceed a platform's single-argument limit (Linux: 128 KiB) and fail the phase with E2BIG
 * before it runs (Copilot on #525). The run-derived text the daemon answers is NOT bounded — it
 * travels over HTTP, never through argv.
 */
export const EMBEDDED_INTENT_CAP = 8_000;
const EMBEDDED_INTENT_NOTE =
  '_(the intent is longer than the deliver script embeds — the full text is on the run record)_';

/** `intent` bounded for embedding in the script: whole when it fits, else cut and said so. */
export function boundIntentForEmbedding(intent: string): string {
  if (intent.length <= EMBEDDED_INTENT_CAP) return intent;
  return `${intent.slice(0, EMBEDDED_INTENT_CAP).trimEnd()}\n\n${EMBEDDED_INTENT_NOTE}`;
}

/**
 * The launch-time FALLBACK text the deliver script embeds (crew#524; wave-3 isolation review): the
 * intent rides BOUNDED ({@link boundIntentForEmbedding} — the script is one argv entry) but the
 * issue references are derived from the FULL intent FIRST, so a `fixes #214` that sits past the
 * {@link EMBEDDED_INTENT_CAP} still reaches the body as `Fixes #214` — the line GitHub acts on —
 * when no daemon origin was known (crew#1885: a known daemon that does not answer refuses). The title is the intent's first line either
 * way. The cut copy carries the "longer than the script embeds" note, so the omission is disclosed
 * and the reference is not.
 */
export function composeEmbeddedDeliverText(f: DeliverTextFacts): DeliverText {
  return composeDeliverText({ ...f, intent: boundIntentForEmbedding(f.intent) }, issueRefs(f.intent, f.repoRef, f.deliveryNotes));
}

// ── the body ───────────────────────────────────────────────────────────────────────────────────

/** A markdown table cell: control characters out, pipes escaped, bounded. */
function cell(value: string | number | null | undefined, max = 200): string {
  if (value === null || value === undefined || value === '') return '—';
  const s = String(value).replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function code(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  // One line (a code span cannot span lines); backticks inside a code span would end it early, so
  // they are dropped; pipes are escaped for the table cells this lands in.
  const one = oneLine(value).replace(/`/g, '').replace(/\|/g, '\\|');
  return one === '' ? '—' : `\`${one}\``;
}

function duration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function exitLabel(c: DeliverCheckFact): string {
  if (c.exitCode !== null) return String(c.exitCode);
  if (c.timedOut) return 'timed out';
  if (c.spawnError !== null && c.spawnError !== '') return `spawn error: ${c.spawnError}`;
  return '—';
}

/** The product site — never a repo owner handle (crew bakes no account name into a script). */
const FOOTER_LINK = '[wicked-crew](https://wc.wickedagile.com)';

/** crew#1377: the mark that keeps a quoted closing keyword from closing an issue (U+200B ZERO WIDTH SPACE). */
export const CLOSING_REFERENCE_MARKER = '\u200b';

/**
 * crew#1377: only crew's generated `Fixes <ref>` lines may close issues. Every other closing keyword followed by an
 * issue reference (the quoted intent, seat reports, follow-ups, anything else in the text) gets
 * {@link CLOSING_REFERENCE_MARKER} right after the keyword, so a forge never reads keyword + `:`/whitespace + reference.
 * (crew#2011 P4, coord ruling: this is the ONE list for every forge.) The keywords are GitHub's and GitLab's (close,
 * fix, resolve and implement, each with GitLab's -ing form); the references are `#N`, a path of two or more segments
 * (`owner/repo#N`, GitLab's `group/sub/project#N`), and an issue or work item URL on any host and port (github.com and
 * GitHub Enterprise `<host>/<owner>/<repo>/issues/N`; GitLab `<host>/<path>/-/issues/N`, `/-/work_items/N` and the
 * legacy path without `/-/`), with GitLab's optional `issue` word between.
 * A Markdown code span would not do: this text is also the deliver commit's message, which GitHub reads as plain text
 * (a single-commit squash lands it on the default branch), so code is marked too. The text reads the same; a keyword
 * already followed by the marker no longer matches (idempotent). `generatedLines` are the 0-based line indexes left as
 * written.
 */
export function quoteClosingReferences(text: string, generatedLines: ReadonlySet<number> = new Set()): string {
  const closing =
    /\b(close[sd]?|closing|fix(?:es|ed|ing)?|resolve[sd]?|resolving|implement(?:s|ed|ing)?)(?=(?::\s*|\s+)(?:issues?\s+)?(?:[\w.-]+(?:\/[\w.-]+)+#\d+|#\d+|https?:\/\/[\w.-]+(?::\d+)?(?:\/[\w.-]+)+\/(?:issues|work_items)\/\d+)\b)/gi;
  const mark = (part: string): string => part.replace(closing, `$1${CLOSING_REFERENCE_MARKER}`);
  if (generatedLines.size === 0) return mark(text);
  // A closing clause may span a line break (`Fixes\n#9`), so the text between generated lines is marked as one piece.
  const lines = text.split('\n');
  const out: string[] = [];
  let run: string[] = [];
  lines.forEach((line, index) => {
    if (!generatedLines.has(index)) {
      run.push(line);
      return;
    }
    if (run.length > 0) out.push(mark(run.join('\n')));
    run = [];
    out.push(line);
  });
  if (run.length > 0) out.push(mark(run.join('\n')));
  return out.join('\n');
}

/**
 * The PR title + body (and, through {@link framedDeliverText}, the commit message) for a run.
 * Never empty: every section either carries the recorded facts or says why it does not.
 *
 * `links` defaults to the issue references of `f.intent`; the embedded-fallback path passes the
 * references of the FULL intent while `f.intent` is the bounded copy ({@link composeEmbeddedDeliverText}).
 */
export function composeDeliverText(raw: DeliverTextFacts, links: IssueRefs = issueRefs(intentOnly(raw.intent), raw.repoRef, raw.deliveryNotes)): DeliverText {
  // crew#886: redact the FACTS, not only the text — the title and table cells are cut to a width,
  // and a cut through a home path would no longer match it (codex on crew#887). The output pass
  // below stays as the backstop.
  const f = redactFacts(raw);
  // (crew#2011 P4) Each system's addressed issues as its profile's `link` writes them, in the registry's order: only a
  // ref of the system's own form (`isRef`) is ever written.
  const linked = PROFILES.flatMap((p) => (p.link === undefined ? [] : [{ link: p.link, at: (f.trackerRefs ?? []).filter((t) => t.system === p.system && p.link!.isRef(t.ref)) }]));
  const refsOf = (x: (typeof linked)[number]): string[] => [...new Set(x.at.map((t) => t.ref))];
  const titleKeys = [...new Set(linked.filter((x) => x.link.titleKey).flatMap(refsOf))];
  const bare = deliverTitle(intentOnly(f.intent), f.runId, f.workflowId);
  // A key (Jira's) the title does not already name leads it, so a cut at the title's bound never drops it.
  const missing = titleKeys.filter((k) => !new RegExp(`(?<![\\w-])${escapeRe(k)}(?![\\w-])`).test(bare));
  const title = missing.length === 0 ? bare : boundedTitle(`${missing.join(' ')} ${bare}`);
  // (DES-PM-001 §6 step 3) A bare `#N` the launch resolved through the run repo's linked tracker (GitHub's) is THAT
  // tracker's issue: it links back as `owner/repo#N`, so a tracker in another repository is named, never guessed.
  // Keyed by the reference as the intent spelled it, so `#42` and `owner/other#42` never stand in for each other.
  const viaTracker = new Map(linked.filter((x) => x.link.bareAs).flatMap((x) => x.at.filter((t) => t.asked !== undefined && t.asked.startsWith('#')).map((t) => [t.asked!, t.ref] as const)));
  const canon = (r: string): string => (r.startsWith('#') ? (viaTracker.get(r) ?? r) : r);
  const fixes = links.fixes.map(canon);
  const refs = links.refs.map(canon);
  const intent = intentOnly(f.intent).replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, ' ').trim();
  const out: string[] = [];
  const generatedLines = new Set<number>();

  out.push('## Intent', '', intent === '' ? '_(the run recorded no intent)_' : intent, '');
  if (fixes.length > 0 || refs.length > 0) {
    for (const x of fixes) {
      generatedLines.add(out.join('\n').split('\n').length);
      out.push(`Fixes ${x}`);
    }
    const noted = (links.byNote ?? []).map(canon).filter((x) => fixes.includes(x));
    if (noted.length > 0) out.push('', `_${noted.join(', ')} closed on the word of the person who answered the deliver gate (the intent did not say it)._`);
    if (refs.length > 0) {
      out.push(`Refs: ${refs.join(', ')}`);
      // crew#635: say why a Refs issue stays open, so "a human closes it" is a stated step.
      out.push('', "_Refs are not closed by this PR: the intent did not say it fixes them. Close any this PR resolves by hand._");
    }
    out.push('');
  }
  for (const x of linked) if (x.link.trackLine !== null && x.at.length > 0) out.push(x.link.trackLine(refsOf(x)), '');

  out.push('## Run', '');
  // The label is the same one-line code span as the unlinked form — a caller-supplied id cannot
  // break the line or the Markdown (the URL half is `urlPathSegment`-encoded by `runUrlFor`).
  out.push(f.runUrl !== null ? `- Run: [${code(f.runId)}](${f.runUrl})` : `- Run: ${code(f.runId)}`);
  const where = [
    f.workflowId !== null && f.workflowId !== '' ? `workflow ${code(f.workflowId)}` : null,
    f.repoRef !== null && f.repoRef !== '' ? `repo ${code(f.repoRef)}` : null,
  ].filter((s): s is string => s !== null);
  if (where.length > 0) out.push(`- ${where.join(' · ')}`);
  if (f.revisesPr !== undefined && f.revisesPr !== null) {
    // DES-L9: a revision names the PR it lands on — this text rides that PR as a comment.
    out.push(`- Revises pull request [#${f.revisesPr.number}](${f.revisesPr.url}) — this run's commits were pushed onto its branch; no new PR was opened.`);
  }
  out.push('');

  if (f.assurance !== undefined) out.push(...assuranceSection(f.assurance), '');

  out.push('## Phases', '');
  if (f.source === 'workflow') {
    out.push(
      '_From the workflow definition at launch — the daemon could not be asked for the run record ' +
        'when this PR opened, so seats and gate outcomes are not shown. Every phase before `deliver` ' +
        'had passed its gate for the deliver phase to run._',
      '',
    );
  }
  if (f.phases.length === 0) {
    out.push('_(no phases recorded)_');
  } else {
    out.push('| phase | stage | role | seat | gate | outcome |', '|---|---|---|---|---|---|');
    for (const p of f.phases) {
      out.push(
        `| ${code(p.id)} | ${cell(p.stage)} | ${cell(p.role)} | ${cell(p.seat)} | ${cell(p.gate)} | ${cell(p.outcome)} |`,
      );
    }
  }
  out.push('');
  if (f.ruleSkipsAsked !== undefined && f.ruleSkipsAsked.length > 0) {
    out.push(`Steering rules the person asked to skip at a gate, each with a written reason on the run record: ${f.ruleSkipsAsked.map((id) => code(oneLine(id))).join(', ')}.`, '');
  }

  out.push('## Repo checks', '');
  if (f.source === 'workflow') {
    out.push('_Not available at composition time — the run record has them._');
  } else if (f.checks === null || f.checks.length === 0) {
    // Never "checks ran" over an empty report (wave 6, F-7R2-017): 0 checks were detected, and
    // when the engine said why (`repoChecksEvaluated.detectError` / `sandboxError`, #449), say it.
    out.push(
      f.checksNote !== null
        ? `_0 checks detected — ${f.checksNote}. The run recorded no repo checks._`
        : '_0 checks detected. The run recorded no repo checks (no `typecheck` / `lint` / `test` ' +
            'script was found, or the workflow has no verify phase)._',
    );
  } else {
    // DES-L9: WHICH phase's floor ran the check and the engine's own classification of a non-zero
    // exit (`floor_env_mismatch` — the checks cannot run under the floor's sandbox on this host;
    // `pre_existing_in_sandbox` — the base fails the same way), so "exit 1" is never read as
    // "tests fail" when the engine itself excused it (review-benchmark-prs D3).
    out.push('| phase | check | command | exit | classification | duration |', '|---|---|---|---|---|---|');
    for (const c of f.checks) {
      out.push(
        `| ${code(c.phase)} | ${cell(c.name)} | ${code(c.command)} | ${cell(exitLabel(c))} | ${cell(classificationLabel(c))} | ${duration(c.durationMs)} |`,
      );
    }
  }
  out.push('');

  // DES-L9: the EVALUATOR GATE — what the distinct evaluator seat concluded about the creator's
  // work, as the engine recorded it: `passed its gate` for a clean pass, else the recorded status
  // with the evaluator's own findings (`denial_reason` — the `VERDICT:` line's text) beside it.
  out.push('## Evaluator gate', '');
  if (f.source === 'workflow') {
    out.push('_Not available at composition time — the run record has it._');
  } else if (f.verdicts.length === 0) {
    out.push('_This workflow has no evaluator phase._');
  } else {
    for (const v of f.verdicts) {
      const hasReason = v.reason !== null && v.reason.trim() !== '';
      const passed = !hasReason && /^(done|approved|passed?)$/i.test(v.verdict.trim());
      const outcome = passed ? 'passed its gate' : `**${cell(v.verdict)}**${hasReason ? ` — ${cell(v.reason, 400)}` : ''}`;
      out.push(`- ${code(v.phase)} (${cell(v.seat ?? 'seat unknown')}): ${outcome}`);
    }
  }
  out.push('');

  // crew#860 (S17b F15): the DONE-WHEN EVIDENCE, one row per phase — the deterministic floor's
  // results for that phase (`typecheck 0 · lint 0`), the evaluator verdict recorded for it, and the
  // exit codes the creator PASTED for its own recipe — so a reviewer reads "what proved this" in one
  // table instead of reconstructing it from three sections and the run record.
  if (f.source === 'run') {
    out.push('## Done-when evidence', '');
    out.push(...doneWhenTable(f), '');
  }

  // crew#860 (S17b F15): the FACTS the intent's own done-when asks the PR to state — the creator's
  // "what I did / commands run with exit codes / done-when table" and each evaluator's findings —
  // already exist in the unit outputs; the PR used to carry only "passed its gate" and the operator
  // appended the table by hand. They ride here, bounded, under the seat that wrote them.
  out.push('## Creator report', '');
  const creators = (f.reports ?? []).filter((r) => r.role === 'creator');
  if (f.source === 'workflow') {
    out.push('_Not available at composition time — the run record has it._');
  } else if (f.reports === undefined) {
    out.push("_The creator's output could not be read when this PR opened — the run record has it._");
  } else if (creators.length === 0) {
    out.push('_No creator report was recorded (no creator phase, or its output carried no report)._');
  } else {
    for (const r of creators) out.push(`### ${code(r.phase)} (${cell(r.seat ?? 'seat unknown')})`, '', r.report, '');
  }
  out.push('');

  const evaluations = (f.reports ?? []).filter((r) => r.role === 'evaluator');
  if (evaluations.length > 0) {
    out.push('## Evaluator findings', '');
    for (const r of evaluations) out.push(`### ${code(r.phase)} (${cell(r.seat ?? 'seat unknown')})`, '', r.report, '');
  }

  // crew#550 P-7: what the evaluator said should happen NEXT lands on the PR, not only in its log.
  if (f.followUps !== undefined) {
    out.push('## Follow-ups', '');
    if (f.followUps.length === 0) out.push('_None flagged by the evaluator._');
    else for (const x of f.followUps) out.push(`- ${cell(x, FOLLOW_UP_MAX_CHARS)}`);
    out.push('');
  }

  out.push(
    '---',
    '',
    `Delivered by ${FOOTER_LINK} run ${code(f.runId)}. Merge stays human: the phase opens the PR, never merges it.`,
    '',
    // A git TRAILER (`Token: value`, the message's last paragraph) — the commit this text becomes
    // names the pipeline that authored it (review-benchmark-prs D4), machine-readable.
    `Delivered-By: wicked-crew run ${oneLine(f.runId)}`,
    ...(f.trailers ?? []),
  );
  // Protection adds code units; bound afterward so a keyword and its marker stay together.
  return { title: boundedTitle(quoteClosingReferences(redactHostPaths(title))), body: quoteClosingReferences(redactHostPaths(out.join('\n')), generatedLines) };
}

/** (xreview on #1188) Free text (an operator's reason, a login) as literal Markdown: HTML
 *  metacharacters are entities and Markdown syntax is backslash-escaped, so `<!-- … -->`, a tag or a
 *  link shows as written instead of vanishing or rendering; one line, bounded, pipes escaped. */
function literal(value: string, max = 600): string {
  const s = cell(value, max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\`*_[\]])/g, '\\$1');
  return s;
}

/** The QE decision's reason without the label it already opens with (`QE acceptance skipped by operator: …`). */
function qeReasonBody(reason: string, label: string): string {
  const r = oneLine(reason);
  return r.toLowerCase().startsWith(label.toLowerCase()) ? r.slice(label.length).replace(/^[\s:;,—-]+/, '') : r;
}

/** (crew#1186) The `## Assurance` section: the labels the run carries, as the run and its gates show them. */
function assuranceSection(a: DeliverAssuranceFact): string[] {
  const out = ['## Assurance', ''];
  if (a.mode === 'reduced') {
    out.push('- **Reduced assurance**: the run was launched in reduced-assurance mode, so the distinct evaluator and the judge were waived.');
  } else {
    out.push(`- Assurance mode: ${literal(a.mode)}.`);
  }
  if (a.qe !== null) {
    const status = a.qe.status;
    if (status === 'skipped') {
      // (rig run ea73afc0) The operator JUDGED the QE step (no QE reviewer could run its checks, a
      // judge-unavailable gate) rather than skipping QE: the engine records it as `skipped` with a reason
      // that opens "judged by operator (<who>): …" (wicked-core `qe_acceptance::review::operator_judged`).
      // The label says what happened.
      const judged = /^judged by operator\b/iu.test(a.qe.reason.trim());
      const label = judged ? 'QE acceptance judged by operator' : 'QE acceptance skipped by operator';
      const why = judged ? oneLine(a.qe.reason).replace(/^judged by operator\s*/iu, '') : qeReasonBody(a.qe.reason, label);
      // A judgment's reason already opens with who: "(local (human)): …".
      const sep = judged && why.startsWith('(') ? ' ' : ': ';
      out.push(`- **${label}**${why !== '' ? `${sep}${literal(why, 2000)}` : ''}`);
    } else if (status === 'waived') {
      out.push(`- **QE acceptance waived by score**: ${literal(a.qe.reason)}`);
    } else if (status === 'required' && a.qe.pass !== undefined) {
      // (crew#1192) A required QE that delivery stood on an attributed PASS for reads as passed.
      const p = a.qe.pass;
      const by = p.reviewer !== null ? `, reviewer ${literal(p.reviewer)}` : '';
      out.push(`- **QE acceptance passed**: verdict ${code(p.verdictId)}${by}${a.qe.reason.trim() !== '' ? ` (${literal(a.qe.reason)})` : ''}`);
    } else {
      out.push(`- QE acceptance: ${literal(status)}${a.qe.reason.trim() !== '' ? ` (${literal(a.qe.reason)})` : ''}`);
    }
  }
  if (a.floorOverrides.length > 0) {
    const byLabel = new Map<string, string[]>();
    for (const o of a.floorOverrides) byLabel.set(o.label, [...(byLabel.get(o.label) ?? []), `${code(o.phase)} (${literal(o.by)})`]);
    for (const [label, where] of byLabel) out.push(`- **${cell(label.charAt(0).toUpperCase() + label.slice(1))}**: ${where.join(', ')}`);
  }
  if (a.power !== undefined) out.push(...powerLines(a.power));
  if (a.standIns !== undefined) out.push(...standInLines(a.standIns));
  return out;
}

/** The roles a stand-in fills, in a person's words (DES §6). */
const STAND_IN_ROLE_WORDS: Readonly<Record<string, string>> = {
  evaluator: 'reviewer',
  party_excluded: 'reviewer',
  judge: 'judge',
  qe_reviewer: 'QE reviewer',
  rule_judge: 'rule checker',
  council: 'council member',
  monitor: 'monitor',
};

/** (DES-STANDIN-001 §6, K6) The stand-in line: labelled, never called independent. */
function standInLines(f: DeliverStandInFact): string[] {
  const who = f.roles.map((r) => `${STAND_IN_ROLE_WORDS[r.role] ?? literal(r.role)} (${literal(r.by)}${r.failed ? ', did not answer' : ''})`);
  return [
    `- **${f.mixed ? 'Checked partly by stand-ins' : 'Checked by stand-ins'}**: ${literal(f.reason)}. A stand-in is a fresh session of the same tool `
      + 'that sees the work but none of the builder\'s reasoning; it is not an independent review.'
      + (who.length > 0 ? ` Stood in: ${who.join(', ')}.` : ''),
  ];
}

/** A stand-in's reason (`StandInReason`, tagged by `kind`) in a person's words, as the engine says it
 *  (wicked-core `standin::Reason::words`); `null` for a kind this daemon does not know. (crew#1952, after wicked-core
 *  #1985) The engine counts the launch's own seats and never knew which other helpers are signed in, so the words say
 *  "picked for this job", not "signed in". The `signed_in` field keeps its wire name. */
function standInReasonWords(r: unknown): string | null {
  if (r === null || typeof r !== 'object') return null;
  const o = r as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  switch (o['kind']) {
    case 'only_one_helper': return `only ${str(o['cli'])} was picked for this job`;
    case 'all_parties': return `every helper picked for this job (${(Array.isArray(o['seats']) ? o['seats'] : []).map(str).join(', ')}) built or reviewed this work`;
    case 'helpers_short': {
      const n = num0(o['signed_in']);
      return `${n} helper${n === 1 ? ' is' : 's are'} picked for this job: ${num0(o['have'])} can check this job independently and it needs ${num0(o['need'])}`;
    }
    case 'lost_mid_run': return `${str(o['seat'])} stopped mid-run (${str(o['cause'])})`;
    case 'shares_provider': return `${str(o['seat'])} calls the same provider (${str(o['provider'])}) as the work it would check`;
    default: return null;
  }
}

/** (DES-STANDIN-001 §6, K6) The stand-ins from `session.assurance` (`standIns`, `standInLabel`) and the role records
 *  (`roles`): the session's, and every unit's gate receipt (`unit.assurance.roles`), where the engine writes the
 *  answered roles (the session's list starts empty). Absent when none took part. A stand-in is `failed` when its
 *  binding, or a receipt's record of its seat, says so (codex r1 on b7-standin). An abandoned reservation is left out. */
function standInsOf(a: Record<string, unknown>, units: WorkUnit[] = []): DeliverStandInFact | undefined {
  const bindings = (Array.isArray(a['standIns']) ? a['standIns'] : []) as Array<Record<string, unknown>>;
  // (crew#1966) A reservation its asker let go before anything ran on it (`abandoned: true`, always `failed`; wicked-core
  // #2015) took no part: it is not a stand-in that "did not answer".
  const took = bindings.filter((b) => typeof b['role'] === 'string' && typeof b['key'] === 'string' && b['abandoned'] !== true);
  if (took.length === 0) return undefined;
  const label = typeof a['standInLabel'] === 'string' ? a['standInLabel'].trim() : '';
  const reason = standInReasonWords(took[0]!['reason']) ?? (label !== '' ? label : 'too few helpers were picked for this job');
  const rolesOf = (v: unknown): Array<Record<string, unknown>> =>
    (Array.isArray(v) ? v : []).filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null);
  const records = [
    ...rolesOf(a['roles']),
    ...units.flatMap((u) => rolesOf(((u as { assurance?: { roles?: unknown } | null }).assurance ?? undefined)?.roles)),
  ];
  const mixed = records.some((r) => r['filled'] === 'real');
  return {
    reason,
    mixed,
    roles: took.map((b) => ({
      role: b['role'] as string,
      by: typeof b['display'] === 'string' && b['display'].trim() !== '' ? b['display'].trim() : typeof b['base'] === 'string' ? b['base'] : (b['key'] as string),
      failed: b['state'] === 'failed'
        || records.some((r) => r['seat'] === b['key'] && r['filled'] === 'stand_in' && r['state'] === 'failed'),
    })),
  };
}

/** (crew#1186) The assurance labels from the engine's `session.assurance` (`RunAssurance`); absent on an older engine. */
function assuranceOf(s: SessionView['session'], units: WorkUnit[]): DeliverAssuranceFact | undefined {
  const a = (s as { assurance?: unknown }).assurance as
    | {
        mode?: unknown;
        required?: unknown;
        qe?: { status?: unknown; reason?: unknown } | null;
        floorOverrides?: Array<{ by?: unknown; ord?: unknown; floorOverride?: { ord?: unknown; label?: unknown } }>;
      }
    | null
    | undefined;
  if (a === null || a === undefined || typeof a !== 'object') return undefined;
  // As delivery enforcement reads it (`api/delivery-assurance.ts` `qeDecisionOf`): a QE decision
  // only when the contract requires `qe_acceptance`, and an older engine's contract with no `qe`
  // record still reads as required (xreview on #1188).
  const requiresQe = Array.isArray(a.required) && a.required.includes('qe_acceptance');
  const qe = !requiresQe
    ? null
    : a.qe !== null && a.qe !== undefined && typeof a.qe.status === 'string'
      ? { status: a.qe.status, reason: typeof a.qe.reason === 'string' ? a.qe.reason : '' }
      : { status: 'required', reason: 'required: this engine records no QE decision' };
  const phaseOf = (ord: unknown): string => {
    const u = typeof ord === 'number' ? units.find((x) => x.ord === ord) : undefined;
    return u !== undefined ? phaseIdOf(u) : typeof ord === 'number' ? `unit ${ord}` : 'a phase';
  };
  const floorOverrides = (Array.isArray(a.floorOverrides) ? a.floorOverrides : []).map((o) => ({
    phase: phaseOf(o.floorOverride?.ord ?? o.ord),
    by: typeof o.by === 'string' && o.by.trim() !== '' ? o.by.trim() : 'operator',
    label:
      typeof o.floorOverride?.label === 'string' && o.floorOverride.label.trim() !== ''
        ? o.floorOverride.label.trim()
        : 'floor overridden by operator',
  }));
  const power = powerOf(s);
  const standIns = standInsOf(a as Record<string, unknown>, units);
  return {
    mode: typeof a.mode === 'string' ? a.mode : 'full',
    qe,
    floorOverrides,
    ...(power !== undefined ? { power } : {}),
    ...(standIns !== undefined ? { standIns } : {}),
  };
}

/** (program DES-POWER-MODE) The power record from `session.power` (camelCase), absent on a phased run. */
export function powerOf(s: SessionView['session']): DeliverPowerFact | undefined {
  const p = (s as { power?: unknown }).power as Record<string, unknown> | null | undefined;
  if (p === null || p === undefined || typeof p !== 'object') return undefined;
  // Intake refused power mode (phased required): the run was phased and says nothing about power mode.
  if (p['available'] === false && num0(((p['orchestrator'] ?? {}) as Record<string, unknown>)['turns']) === 0) return undefined;
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const orch = (p['orchestrator'] ?? {}) as Record<string, unknown>;
  const plan = p['plan'] as Record<string, unknown> | null | undefined;
  const handoff = p['handoff'] as Record<string, unknown> | null | undefined;
  const history = (Array.isArray(p['history']) ? p['history'] : []) as Array<Record<string, unknown>>;
  const toggles = (Array.isArray(p['toggles']) ? p['toggles'] : []) as Array<Record<string, unknown>>;
  return {
    on: p['on'] === true,
    cli: str(orch['cli']),
    turns: num(orch['turns']),
    checkpoints: num(p['checkpoints']),
    handoffRound: handoff !== null && handoff !== undefined ? num(handoff['round']) : 0,
    planned: plan !== null && plan !== undefined && str(plan['rigor']) !== null ? { rigor: str(plan['rigor'])!, score: num(plan['score']) } : null,
    rigor: str(p['rigor']),
    history: history.map((r) => ({
      seq: num(r['seq']),
      trigger: str(r['trigger']) ?? 'unknown',
      from: str(r['from']),
      to: str(r['to']),
      actual: num(r['actual']),
      by: str(r['by']) ?? 'engine',
      reason: Array.isArray(r['reasons']) && typeof r['reasons'][0] === 'string' ? (r['reasons'][0] as string) : '',
    })),
    // The launch's own switch is not a flip.
    toggles: toggles.filter((t) => t['by'] !== 'launch').map((t) => ({ on: t['on'] === true, by: str(t['by']) ?? 'unknown', reason: str(t['reason']) })),
  };
}

const num0 = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** (program DES-POWER-MODE) The power lines of `## Assurance`: who built it, how rigor moved, and why. */
function powerLines(p: DeliverPowerFact): string[] {
  const out: string[] = [];
  const who = p.cli !== null ? ` on ${code(p.cli)}` : '';
  out.push(
    `- **Power mode**: one orchestrator session${who}, ${p.turns} turn(s), ${p.checkpoints} checkpoint(s)` +
      (p.handoffRound > 0 ? `, hand-off round ${p.handoffRound}.` : ', no hand-off.') +
      (p.on ? '' : ' Switched off before delivery; the rest of the run was phased.'),
  );
  if (p.planned !== null) {
    out.push(`- Rigor: planned ${literal(p.planned.rigor)} (score ${p.planned.score}) at intake; ${literal(p.rigor ?? p.planned.rigor)} at delivery.`);
  }
  for (const t of p.toggles) out.push(`- Power switched ${t.on ? 'on' : 'off'} by ${literal(t.by)}${t.reason !== null ? `: ${literal(t.reason)}` : ''}.`);
  if (p.history.length > 0) {
    out.push('', '| # | Trigger | Rigor | Score | By | Why |', '|---|---|---|---|---|---|');
    for (const r of p.history.slice(-30)) {
      const move = r.from === r.to ? cell(r.to ?? '-') : `${cell(r.from ?? '-')} → ${cell(r.to ?? '-')}`;
      // Free text (an operator's reason, an actor) is literal: no HTML or Markdown renders in the table.
      out.push(`| ${r.seq} | ${literal(r.trigger, 40)} | ${move} | ${r.actual} | ${literal(r.by, 120)} | ${literal(r.reason, 200)} |`);
    }
    if (p.history.length > 30) out.push('', `_${p.history.length - 30} earlier row(s) are on the run record._`);
  }
  return out;
}

/** (crew#1192) The PASS a `required` QE decision stood on, from the delivery's own QE check: only a
 *  satisfied check of status `required` (or no status: an older check) that names its verdict. The
 *  verdict and its reviewer are the ledger's, exactly as the check selected them; no seat is inferred
 *  from the engine's review record, which can be an older review than the verdict the check read
 *  (xreview on #1194). */
function withQePass(
  a: DeliverAssuranceFact | undefined,
  check: { status?: string; satisfied: boolean; verdictId: string | null; reviewer: string | null } | null,
): DeliverAssuranceFact | undefined {
  if (a === undefined || a.qe === null || a.qe.status !== 'required') return a;
  if (check === null || !check.satisfied || (check.status ?? 'required') !== 'required') return a;
  if (typeof check.verdictId !== 'string' || check.verdictId.trim() === '') return a;
  return {
    ...a,
    qe: {
      ...a.qe,
      pass: {
        verdictId: check.verdictId.trim(),
        reviewer: typeof check.reviewer === 'string' && check.reviewer.trim() !== '' ? check.reviewer.trim() : null,
      },
    },
  };
}

/** Every string in the facts through {@link redactHostPaths} (plain data: strings, arrays, objects). */
function redactFacts<T>(value: T, home: string | null = homePrefix()): T {
  const aliases = hostRoots(home);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redactWith(v, aliases);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** The daemon's home directory, or `null` when it is unusable as a prefix (unset, or `/`). */
function homePrefix(): string | null {
  try {
    const home = homedir().replace(/[\\/]+$/, '');
    return home === '' ? null : home;
  } catch {
    return null;
  }
}

/**
 * crew#886: the PR title, body and commit message leave the machine, and they quote seat reports
 * verbatim — a creator's "Worktree: `<home>/.wicked/repos/<repo>/wicked-worktrees/<run>`" put the
 * operator's home directory on GitHub. Every spelling of the home directory (its realpath and the
 * macOS `/private` twin too) becomes `~`, through the same rewrite crew#618 applies to chat replies
 * (`rewriteHostPaths` + `withRootAliases`): `<home>/x` → `~/x`, a bare `<home>` → `~`, and a longer
 * sibling (`<home>-old/…`) is never touched.
 */
export function redactHostPaths(text: string, home: string | null = homePrefix()): string {
  return redactWith(text, hostRoots(home));
}

/** crew#1499: a directory as a root, or nothing when it is unusable as a prefix (unset, `/`). */
function usableRoot(dir: string | null, name: string): ChatRepoRoot[] {
  const abs = dir === null ? '' : dir.replace(/[\\/]+$/, '');
  return abs === '' ? [] : [{ absRoot: abs, name }];
}

/**
 * crew#1499: every host-local root that must not leave the machine — home → `~`, the temp directory
 * → `<tmp>`, the daemon's state home → `<state-home>` — each with its realpath and `/private` twins.
 * `rewriteHostPaths` matches the longest root first, so a state home under home (or under the temp
 * directory) is `<state-home>`, never `~/…`.
 */
function hostRoots(home: string | null): ChatRepoRoot[] {
  let state: string | null = null;
  try {
    state = crewStateHome();
  } catch {
    state = null;
  }
  const roots = [...usableRoot(home, '~'), ...usableRoot(tmpdir(), '<tmp>'), ...usableRoot(state, '<state-home>')];
  // A Windows root (`C:\\Users\\a`) is also cited with forward slashes (`C:/Users/a`) — as chat paths always were.
  for (const r of [...roots]) if (r.absRoot.includes('\\')) roots.push({ absRoot: r.absRoot.replace(/\\/g, '/'), name: r.name });
  return withRootAliases(roots);
}

/**
 * macOS per-user temp folders and the shared temp directories, whichever host wrote them (a path
 * from another machine, or from evidence whose directory is gone, is no root of this daemon):
 * `[/private]/var/folders[/<xx>[/<hash>[/T|C|0]]]` (the folder itself and anything beneath it) and `[/private]/tmp` → `<tmp>`, at a path boundary —
 * which a `file://` URL's path also is (`file:///private/var/…`).
 */
const TEMP_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:(?<![\w./\\-])|(?<=file:\/\/))(?:\/private)?\/var\/folders(?![\w-])(?!\.[\w-])(?:\/[^/\s'"`)\]}>,;:]+){0,2}(?:\/[TC0](?![\w-])(?!\.[\w-]))?/g,
  /(?:(?<![\w./\\-])|(?<=file:\/\/))(?:\/private)?\/tmp(?![\w-])(?!\.[\w-])/g,
];

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const QE_LEDGER_DIR = [DEFAULT_QE_LEDGER_DIRNAME, LEGACY_QE_LEDGER_DIRNAME].map(escapeRegex).join('|');
const PATH_SEPARATOR = String.raw`[/\\]`;
const PATH_SEGMENT = String.raw`[^/\\\s"\x60\[\]{}<>:,;]+`;

function redactQeEvidencePaths(text: string, aliases: ReadonlyArray<ChatRepoRoot>): string {
  if (!new RegExp(QE_LEDGER_DIR, 'i').test(text)) return text;
  // Allow spaces after an explicit root. Shared temp roots such as /tmp have the same ambiguity
  // as a bare slash: `/tmp/out.txt and evidence at repo/...` is prose between two paths.
  const roots = ['~', '[a-z]:', ...aliases.filter((root) => root.name !== '<tmp>').map((root) => escapeRegex(root.absRoot))];
  const rooted = String.raw`(?:${roots.join('|')})${PATH_SEPARATOR}(?:${PATH_SEGMENT}(?: +${PATH_SEGMENT})*${PATH_SEPARATOR})*`;
  const token = String.raw`/(?:${PATH_SEGMENT}${PATH_SEPARATOR})*`;
  const record = String.raw`(?:${QE_LEDGER_DIR})${PATH_SEPARATOR}evidence${PATH_SEPARATOR}([\w-]+(?:\.[\w-]+)*)`;
  const tail = String.raw`(?:${PATH_SEPARATOR}[^\s'"\x60()\[\]{}<>:,;]*(?<![.!?]))?`;
  const path = new RegExp(String.raw`(?<![\w./\\-])(?:file://(?:/(?=[a-z]:))?)?(?:${rooted}|${token})${record}${tail}`, 'giu');
  return text.replace(path, 'QE evidence record $1');
}

function redactWith(text: string, aliases: ReadonlyArray<ChatRepoRoot>): string {
  // What leaves the machine is stricter than a chat citation (crew#887: compact JSON `"<home>","next"`
  // is a bare root too): a root goes wherever a path starts, followed by anything but a path
  // character (a longer sibling such as `<home>-old` stays). Not `rewriteHostPaths`: its prefix swap
  // has no left boundary, so a `/tmp` root would clip `/srv/tmp/x` (crew#1499). Longest root first,
  // so a state home under home is `<state-home>`.
  let out = redactQeEvidencePaths(text, aliases);
  for (const { absRoot, name } of [...aliases].sort((x, y) => y.absRoot.length - x.absRoot.length)) {
    if (!out.includes(absRoot)) continue;
    const escaped = escapeRegex(absRoot);
    out = out.replace(new RegExp(`(?:(?<![\\w./\\\\-])|(?<=file://))${escaped}(?![\\w-])(?!\\.[\\w-])`, 'g'), () => name);
  }
  for (const pattern of TEMP_PATH_PATTERNS) out = out.replace(pattern, '<tmp>');
  return out;
}

/** At most this many pasted recipe commands per phase in the done-when table. */
export const RECIPE_EXITS_MAX = 12;

/**
 * The done-when evidence table (crew#860): one row per phase that has ANY evidence — a floor
 * result, a recorded verdict, or pasted recipe exit codes. Every cell says what was recorded, or
 * `—` when nothing was; a phase with no evidence at all is left out (the Phases table lists it).
 */
function doneWhenTable(f: DeliverTextFacts): string[] {
  const rows: string[] = [];
  const order: string[] = [];
  for (const p of f.phases) if (!order.includes(p.id)) order.push(p.id);
  for (const x of [...(f.checks ?? []).map((c) => c.phase), ...f.verdicts.map((v) => v.phase), ...(f.reports ?? []).map((r) => r.phase)]) {
    if (!order.includes(x)) order.push(x);
  }
  for (const id of order) {
    const phase = f.phases.find((p) => p.id === id);
    const checks = (f.checks ?? []).filter((c) => c.phase === id);
    const floor = checks.map((c) => `${c.name} ${exitLabel(c)}${c.exitCode !== null && c.exitCode !== 0 && c.classification !== null ? ` (${c.classification})` : ''}`).join(' · ');
    const verdict = f.verdicts.find((v) => v.phase === id);
    const verdictCell = verdict === undefined ? '' : `${verdict.verdict}${verdict.reason !== null && verdict.reason.trim() !== '' ? ` — ${verdict.reason}` : ''}`;
    const exits = (f.reports ?? []).filter((r) => r.phase === id).flatMap((r) => r.exits ?? []).slice(0, RECIPE_EXITS_MAX);
    const recipe = exits.map((e) => `${code(e.command)} → ${e.exit}`).join('<br>');
    if (floor === '' && verdictCell === '' && recipe === '') continue;
    const seat = phase?.seat ?? f.reports?.find((r) => r.phase === id)?.seat ?? verdict?.seat ?? null;
    rows.push(`| ${code(id)} | ${cell(seat)} | ${floor === '' ? '—' : cell(floor, 400)} | ${verdictCell === '' ? '—' : cell(verdictCell, 300)} | ${recipe === '' ? '—' : recipe} |`);
  }
  if (rows.length === 0) {
    return ['_No floor results, evaluator verdicts or pasted recipe exit codes were recorded for this run._'];
  }
  return ['| phase | seat | floor (exit codes) | evaluator verdict | recipe the seat ran (pasted exit codes) |', '|---|---|---|---|---|', ...rows];
}

/** The classification cell: the engine's word for a non-zero exit, `—` for a pass or none. */
function classificationLabel(c: DeliverCheckFact): string {
  if (c.classification !== null && c.classification.trim() !== '') return c.classification;
  return c.exitCode === 0 ? '—' : c.exitCode === null && !c.timedOut && c.spawnError === null ? '—' : 'unclassified';
}

/** The one shape both carriers speak: title, blank line, body, trailing newline. */
export function framedDeliverText(text: DeliverText): string {
  return `${text.title}\n\n${text.body}\n`;
}

/**
 * The inverse of {@link framedDeliverText}, or `null` when the text is not framed that way — a
 * non-empty title line, a blank line 2, and a body with something in it (the same three conditions
 * the deliver script's `_framed` check applies before it accepts a daemon answer).
 */
export function parseFramedDeliverText(framed: string): DeliverText | null {
  const lines = framed.split('\n');
  if (lines.length < 3 || lines[0]!.trim() === '' || lines[1] !== '') return null;
  const body = lines.slice(2).join('\n').replace(/\n$/, '');
  if (body.trim() === '') return null;
  return { title: lines[0]!, body };
}

// ── facts ──────────────────────────────────────────────────────────────────────────────────────

/** A `GateSpec` (or the engine's loose string form) as a short label. */
/** The gate cell with the fallback judge's disclosure beside it, when there is one. */
function withJudgeFallback(gate: string, fallback: string | null): string {
  return fallback === null ? gate : `${gate} · ${fallback}`;
}

/** (operator ruling 2026-10-11) "judged by operator (<who>)" when the operator judged this phase's
 *  gate because no judge could rule (`assurance.operatorJudges`, core-ts ≥ 0.9.7); (operator ruling
 *  2026-10-21) "floor overridden by operator (<who>)" for a judgment that overrode the phase's failed
 *  repo-checks floor (`operatorJudges[].floorOverride`, api-types 0.135.0) — the engine's label,
 *  as-is; both, `; `-joined, when the gate carries both; else `null`. */
export function operatorJudgedLabel(u: { assurance?: unknown }): string | null {
  const judges = (u.assurance as { operatorJudges?: Array<{ by?: unknown; floorOverride?: { label?: unknown } }> } | null | undefined)?.operatorJudges;
  if (!Array.isArray(judges) || judges.length === 0) return null;
  const whoOf = (j: { by?: unknown }): string => (typeof j.by === 'string' && j.by.trim() !== '' ? j.by.trim() : 'operator');
  const overrideLabel = (j: { floorOverride?: { label?: unknown } }): string | null => {
    const o = j.floorOverride;
    if (o === undefined || o === null) return null;
    return typeof o.label === 'string' && o.label.trim() !== '' ? o.label.trim() : 'floor overridden by operator';
  };
  const judged = judges.filter((j) => overrideLabel(j) === null).map(whoOf);
  const overrides = new Map<string, string[]>();
  for (const j of judges) {
    const label = overrideLabel(j);
    if (label !== null) overrides.set(label, [...(overrides.get(label) ?? []), whoOf(j)]);
  }
  const lines = [
    ...[...overrides].map(([label, who]) => `${label} (${who.join(', ')})`),
    ...(judged.length > 0 ? [`judged by operator (${judged.join(', ')})`] : []),
  ];
  return lines.join('; ');
}

/** The gate cell with its steering-rule line beside it, when the gate checked rules. */
function withRules(gate: string, rules: string | null): string {
  return rules === null ? gate : `${gate} · ${rules}`;
}

/** (DES-RULE-CHECK-001 S4) `N rules checked: K kept, B broken, X not applicable` (and the held, disputed and
 *  skipped ones, each skip with its reason, and each council ruling with its vote) for a gate whose receipt carries rule verdicts
 *  (`assurance.rules`, api-types 0.190.0); else `null`. */
export function rulesLabel(u: { assurance?: unknown }): string | null {
  const rows = (u.assurance as { rules?: unknown } | null | undefined)?.rules;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rulesSummaryLine(rows as RuleRowLike[]);
}

/**
 * (e2e-1105 F4c) The rules the person asked to skip at a gate of this run (`rule_skips`, recorded by the gate's
 * `skip_rules` before the step runs again), so a delivery that runs after a skip says so in its own text: the check
 * that records the skip on the receipt runs only after the PR text is written. Rule ids only, every one (listed
 * after the phases table, not in a bounded cell): the written reasons are on the run record and the delivery
 * receipt, never copied here (free text could carry a closing keyword).
 */
export function ruleSkipsAsked(units: readonly WorkUnit[]): string[] {
  const ids: string[] = [];
  for (const u of units) {
    const skips = (u as { rule_skips?: unknown }).rule_skips;
    if (!Array.isArray(skips)) continue;
    for (const x of skips as unknown[]) {
      const id = typeof x === 'object' && x !== null ? (x as { ruleId?: unknown }).ruleId : undefined;
      if (typeof id === 'string' && id.trim() !== '' && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/** A rule row as the summary reads it: the receipt's JSON, every field optional (an older engine sends fewer). */
type RuleRowLike = { ruleId?: unknown; status?: unknown; how?: unknown; reason?: unknown; origin?: unknown; blocking?: unknown; council?: unknown };

/** The summary line over rule rows (one wording for the PR body and the delivery). A process rule
 *  (`blocking: false`, DES-RULE-CHECK-001 rev 2 B.4) never decides the gate, so it is left out of the
 *  "N rules checked" counts and reported after them. */
export function rulesSummaryLine(rows: ReadonlyArray<RuleRowLike>): string {
  const gate = rows.filter((r) => r.blocking !== false);
  const process = rows.filter((r) => r.blocking === false);
  let line = gateRulesLine(gate);
  if (process.length > 0) {
    const n = (s: string) => process.filter((r) => r.status === s).length;
    line += `; ${process.length} process rules reported (do not block): ${n('kept')} kept, ${n('broken')} broken, ${n('n_a')} not applicable`;
    const other = process.length - n('kept') - n('broken') - n('n_a');
    if (other > 0) line += `, ${other} not ruled`;
  }
  return line;
}

/** Statuses the line names after kept / broken / not applicable, in the engine's order (core `summary()`). */
const HELD_WORDS: ReadonlyArray<readonly [string, string]> = [
  ['waived', 'waived by instruction (to confirm)'],
  ['deferred', 'deferred to delivery'],
  ['unchecked', 'unchecked'],
  ['disputed', 'disputed (you decide)'],
];
const NAMED_STATUSES = new Set(['kept', 'broken', 'n_a', 'skipped', ...HELD_WORDS.map(([s]) => s)]);

function gateRulesLine(rows: ReadonlyArray<RuleRowLike>): string {
  const n = (s: string) => rows.filter((r) => r.status === s).length;
  let line = `${rows.length} rules checked: ${n('kept')} kept, ${n('broken')} broken, ${n('n_a')} not applicable`;
  for (const [status, word] of HELD_WORDS) if (n(status) > 0) line += `, ${n(status)} ${word}`;
  // A status this crew does not know yet holds the gate in the engine: counted, never dropped from the line.
  const unknown = rows.filter((r) => !NAMED_STATUSES.has(String(r.status))).length;
  if (unknown > 0) line += `, ${unknown} not ruled`;
  const skipped = rows.filter((r) => r.status === 'skipped');
  if (skipped.length > 0) {
    line += `, ${skipped.length} skipped by operator (${skipped
      // A reason is the person's free text: a `#N` in it is never published as a reference (e2e-1105 F4c).
      .map((r) => `${String(r.ruleId)}: ${typeof r.reason === 'string' ? r.reason.replace(/^skipped by [^:]*:\s*/u, '').replace(/#(?=\d)/g, '# ') : ''}`)
      .join('; ')})`;
  }
  // A ruling a council reached (DES-RULE-CHECK-001 rev 2 A.5): the rule, the ruling and the vote. Engine words
  // only (ids, statuses, counts), never a seat's free text.
  const settled = rows.flatMap((r) => {
    const t = councilRuling(r);
    return t === null ? [] : [`${String(r.ruleId)}: ${t}`];
  });
  if (settled.length > 0) line += `, ${settled.length} settled by council (${settled.join('; ')})`;
  return line;
}

const RULING_WORD: Record<string, string> = { kept: 'kept', broken: 'broken', n_a: 'not applicable', waived: 'waived by instruction' };

/** `broken 2-1` for a row a council ruled on (origin `council`, a ruling it holds); else `null`. The tally is the
 *  engine's (`RuleCouncil::tally`): the counted votes for the ruling (a kept vote counts toward a waiver), then the
 *  rest of the counted votes. */
export function councilRuling(r: RuleRowLike): string | null {
  if (r.origin !== 'council' || typeof r.council !== 'object' || r.council === null) return null;
  const c = r.council as { ruling?: unknown; votes?: unknown };
  if (typeof c.ruling !== 'string' || c.ruling !== r.status || RULING_WORD[c.ruling] === undefined) return null;
  const counted = (Array.isArray(c.votes) ? c.votes : [])
    .filter((v): v is { status?: unknown; counted?: unknown } => typeof v === 'object' && v !== null)
    .filter((v) => v.counted === true && typeof v.status === 'string')
    .map((v) => v.status as string);
  const won = counted.filter((s) => s === c.ruling || (c.ruling === 'waived' && s === 'kept')).length;
  return `${RULING_WORD[c.ruling]!} ${won}-${counted.length - won}`;
}

/** (operator ruling 2026-10-14) The engine's disclosure line — `judge: agy (fallback; codex benched: …)` — when
 *  this phase's gate was judged by a fallback seat (`assurance.judgeFallbacks`, api-types 0.121.0); else `null`. */
export function judgeFallbackLabel(u: { assurance?: unknown }): string | null {
  const fbs = (u.assurance as { judgeFallbacks?: Array<{ label?: unknown }> } | null | undefined)?.judgeFallbacks;
  if (!Array.isArray(fbs)) return null;
  const labels = fbs.flatMap((f) => (typeof f?.label === 'string' && f.label.trim() !== '' ? [f.label.trim()] : []));
  return labels.length > 0 ? labels.join('; ') : null;
}

export function gateLabel(gate: GateSpec | string | undefined): string {
  if (gate === undefined || gate === null) return '—';
  // crew#888: the engine pauses BEFORE a `consent_before` phase runs (core#801).
  if (gate === 'consent_before') return 'human, before it runs';
  if (typeof gate === 'string') return gate;
  if ('human_confirm_if' in gate) return `human if ${gate.human_confirm_if.replace(/_/g, ' ')}`;
  if ('human_confirm' in gate) return gate.human_confirm.unconditional ? 'human' : 'human (conditional)';
  return '—';
}

/** The engine's per-unit `repo_checks` record (snake_case on the wire; not in the api-types yet). */
interface EngineRepoChecks {
  checks?: Array<{
    name?: string;
    argv?: string[];
    exit_code?: number | null;
    duration_ms?: number;
    timed_out?: boolean;
    spawn_error?: string | null;
    classification?: string | null;
  }>;
}

/** `<run id>:<phase>` → `<phase>`; anything else is returned whole. */
function phaseIdOf(unit: WorkUnit): string {
  const prefix = `${unit.session_id}:`;
  return unit.id.startsWith(prefix) ? unit.id.slice(prefix.length) : unit.id;
}

function seatOf(unit: WorkUnit): string | null {
  if (unit.routing?.method === 'tool') return 'tool';
  if (unit.assigned_cli !== null && unit.assigned_cli !== '') return unit.assigned_cli;
  const r = unit.routing;
  if (r !== null && r !== undefined && 'winner' in r) return r.winner;
  return null;
}

/**
 * Why a unit's repo-checks report detected NOTHING (wave 6, wicked-core#449 @ 9e11685): the
 * report's `detect_error` / `sandbox_error` (the persisted snake_case; the camelCase frame spelling
 * is read too until the persisted shape is pinned), with the sandbox level when named. `null` when
 * the report ran checks, or carries no reason.
 */
function checksNoteOf(unit: WorkUnit): string | null {
  const rc = (unit as WorkUnit & { repo_checks?: Record<string, unknown> | null }).repo_checks;
  if (rc === null || rc === undefined || typeof rc !== 'object') return null;
  if (Array.isArray(rc['checks']) && rc['checks'].length > 0) return null;
  const str = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = rc[k];
      if (typeof v === 'string' && v.trim() !== '') return v.trim();
    }
    return null;
  };
  const parts: string[] = [];
  const detect = str('detect_error', 'detectError');
  if (detect !== null) parts.push(detect);
  const sandbox = str('sandbox_error', 'sandboxError');
  if (sandbox !== null) parts.push(`sandbox: ${sandbox}`);
  const level = str('sandbox_level', 'sandboxLevel');
  if (level !== null && parts.length > 0) parts.push(`sandbox level ${level}`);
  return parts.length === 0 ? null : parts.join('; ');
}

function checksOf(unit: WorkUnit): DeliverCheckFact[] {
  const rc = (unit as WorkUnit & { repo_checks?: EngineRepoChecks | null }).repo_checks;
  if (rc === null || rc === undefined || !Array.isArray(rc.checks)) return [];
  const phase = phaseIdOf(unit);
  return rc.checks.map((c) => ({
    phase,
    name: c.name ?? '—',
    command: Array.isArray(c.argv) ? c.argv.join(' ') : '—',
    exitCode: typeof c.exit_code === 'number' ? c.exit_code : null,
    durationMs: typeof c.duration_ms === 'number' ? c.duration_ms : null,
    timedOut: c.timed_out === true,
    spawnError: typeof c.spawn_error === 'string' ? c.spawn_error : null,
    classification: typeof c.classification === 'string' && c.classification !== '' ? c.classification : null,
  }));
}

/**
 * A composed per-run workflow id (`<base>-deliver-<run id>`, `<base>-verified-<run id>`; see
 * `composeDeliverWorkflow` / `composeDeliverableFloor`) reads as its base. The composed id is
 * capped at 128 characters, so for a long caller-supplied run id the marker's tail is CUT — the
 * tail is therefore matched as a prefix of the sanitised run id, not whole.
 */
export function baseWorkflowId(workflowId: string, runId: string): string {
  const safeRunId = runId.replace(/[^a-zA-Z0-9._-]/g, '_');
  let id = workflowId;
  for (const marker of ['-deliver-', '-verified-']) {
    const at = id.indexOf(marker);
    if (at > 0 && safeRunId.startsWith(id.slice(at + marker.length))) id = id.slice(0, at);
  }
  return id;
}

/**
 * The facts from a persisted run view — what the daemon answers on `GET /runs/:id/deliver-text`.
 * The deliver phase itself (running while it asks) is listed as `this PR`.
 *
 * `resolved.workflowId` is the run's preset or workflow NAME the route resolved from the engine's
 * record (`runIdentityOf`, seam X2) — `null` for a user plan or a free-text run, which names no
 * workflow. Absent (`undefined`), the view's id is used (with the per-run composition suffix cut).
 */
export function factsFromRun(
  view: SessionView,
  runUrl: string | null,
  resolved: {
    workflowId?: string | null;
    revisesPr?: { number: number; url: string } | null;
    /** crew#550: the evaluator follow-ups, when the caller read the evaluator units' output. */
    followUps?: string[];
    /** crew#860: the seats' final reports, when the caller read the unit outputs. */
    reports?: DeliverReportFact[];
    /** crew#1192: the run's QE acceptance check as delivery reads it (`qeAcceptanceCheckFor`), when
     *  the caller read it: a satisfied `required` check with a verdict reads "QE acceptance passed". */
    qeAcceptance?: { status?: string; satisfied: boolean; verdictId: string | null; reviewer: string | null } | null;
    /** (DES-PM-001) The issues the run's launch resolved through a registered PM source. */
    trackerRefs?: DeliverTextFacts['trackerRefs'];
  } = {},
): DeliverTextFacts {
  const s = view.session;
  const units = [...view.units].sort((a, b) => a.ord - b.ord);
  const checks = units.flatMap(checksOf);
  const assurance = withQePass(assuranceOf(s, units), resolved.qeAcceptance ?? null);
  return {
    runId: s.id,
    // crew#627: the daemon's linked-issues block is taken back out — the PR names the intent.
    intent: intentOnly(s.problem ?? ''),
    // An explicit `null` is the resolver's answer (a user plan, free text): no workflow line, never
    // the engine's synthetic `wf-<run>` id.
    workflowId: resolved.workflowId !== undefined ? resolved.workflowId : baseWorkflowId(s.workflow_id, s.id),
    repoRef: s.repo_ref,
    runUrl,
    source: 'run',
    phases: units.map((u) => {
      const id = phaseIdOf(u);
      const running = u.status === 'pending' || u.status === 'distributed'; // not yet done: it is asking
      return {
        id,
        stage: u.stage,
        role: u.role ?? 'neutral',
        gate: withRules(withJudgeFallback(operatorJudgedLabel(u) ?? gateLabel(u.gate), judgeFallbackLabel(u)), rulesLabel(u)),
        seat: seatOf(u),
        outcome: id === 'deliver' && running ? 'this PR' : (u.phase_status ?? u.status),
      };
    }),
    checks: checks.length > 0 ? checks : null,
    // The engine's reason for an EMPTY report, when it gave one (the first unit that says why).
    checksNote: checks.length > 0 ? null : (units.map(checksNoteOf).find((n) => n !== null) ?? null),
    verdicts: units
      .filter((u) => u.role === 'evaluator')
      .map((u) => ({
        phase: phaseIdOf(u),
        seat: seatOf(u),
        verdict: u.phase_status ?? u.status,
        reason: u.denial_reason,
      })),
    revisesPr: resolved.revisesPr ?? null,
    trailers: configuredTrailers(),
    ...(resolved.followUps !== undefined ? { followUps: resolved.followUps } : {}),
    ...(resolved.reports !== undefined ? { reports: resolved.reports } : {}),
    ...(assurance !== undefined ? { assurance } : {}),
    ...(resolved.trackerRefs !== undefined && resolved.trackerRefs.length > 0 ? { trackerRefs: resolved.trackerRefs } : {}),
    ...(() => {
      const notes = deliveryNotesOf(units);
      return notes.length > 0 ? { deliveryNotes: notes } : {};
    })(),
    ...(() => {
      const asked = ruleSkipsAsked(units);
      return asked.length > 0 ? { ruleSkipsAsked: asked } : {};
    })(),
  };
}

/**
 * (e2e-1105 F4c) The person's notes at the deliver gate, oldest first: the `amend` rulings the engine recorded on the
 * deliver unit (`operator_rulings`, written only by a person's gate answer). A seat's output never lands there.
 */
export function deliveryNotesOf(units: readonly WorkUnit[]): string[] {
  const amends: Array<{ text: string; at: number }> = [];
  for (const u of units) {
    if (phaseIdOf(u) !== 'deliver' && u.catalog !== 'deliver') continue;
    const rulings: unknown = u.operator_rulings;
    if (!Array.isArray(rulings)) continue;
    for (const r of rulings as unknown[]) {
      if (typeof r !== 'object' || r === null) continue;
      const { action, text, at } = r as { action?: unknown; text?: unknown; at?: unknown };
      if (action === 'amend' && typeof text === 'string' && text.trim() !== '') amends.push({ text, at: typeof at === 'number' ? at : 0 });
    }
  }
  return amends.sort((a, b) => a.at - b.at).map((a) => a.text);
}

/** What is known at LAUNCH, from the workflow definition — the script's embedded fallback. */
export function factsFromWorkflow(input: {
  runId: string;
  intent: string | undefined;
  workflowId: string | null;
  repoRef: string | null;
  phases: PhaseDef[];
  runUrl: string | null;
  revisesPr?: { number: number; url: string } | null;
  /** (crew#1352) The issues the launch resolved through the tracker set: the embedded fallback links them back too. */
  trackerRefs?: DeliverTextFacts['trackerRefs'];
}): DeliverTextFacts {
  return {
    runId: input.runId,
    intent: intentOnly(input.intent ?? ''),
    workflowId: input.workflowId,
    repoRef: input.repoRef,
    runUrl: input.runUrl,
    source: 'workflow',
    phases: input.phases.map((p) => ({
      id: p.id,
      stage: p.kind,
      role: p.role,
      gate: gateLabel(p.gate),
      seat: p.executor?.type === 'tool' ? 'tool' : null,
      outcome: '—',
    })),
    checks: null,
    checksNote: null,
    verdicts: [],
    revisesPr: input.revisesPr ?? null,
    trailers: configuredTrailers(),
    ...(input.trackerRefs !== undefined && input.trackerRefs.length > 0 ? { trackerRefs: input.trackerRefs.map((t) => ({ ...t })) } : {}),
  };
}

/**
 * The environment variable naming extra commit trailers for delivered work (crew#550), one per
 * line — e.g. `Co-Authored-By: Name <address>`. Only well-formed single-line `Token: value`
 * trailers are kept; anything else is dropped rather than breaking the commit's trailer block.
 */
export const DELIVER_TRAILERS_ENV = 'WICKED_CREW_DELIVER_TRAILERS';
export const TRAILER_LINE = /^[A-Za-z][A-Za-z0-9-]*: \S.*$/;

/** The configured trailers, validated; `[]` when none. */
export function configuredTrailers(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[DELIVER_TRAILERS_ENV];
  if (raw === undefined || raw.trim() === '') return [];
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !/[\u0000-\u001f\u007f]/.test(l) && TRAILER_LINE.test(l) && l.length <= 200);
}

/**
 * The environment variable naming the PUBLIC origin a PR's run link may use (crew#550 P-2) — the
 * studio address a reviewer can open (`https://studio.example.com`). Unset, a PR body names the run
 * id and carries no link: the daemon's own loopback address opens only on the daemon's host.
 */
export const PUBLIC_ORIGIN_ENV = 'WICKED_CREW_PUBLIC_ORIGIN';

/** The configured public origin, or `null`. */
export function configuredPublicOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[PUBLIC_ORIGIN_ENV]?.trim();
  return raw === undefined || raw === '' ? null : raw;
}

/**
 * `s` as ONE URL path segment, RFC 3986 strict: everything but unreserved characters is
 * percent-encoded — `encodeURIComponent` alone leaves `!'()*` alone, and `'` in particular must not
 * reach a single-quoted shell literal (the deliver script bakes this in; Copilot on #525).
 */
export function urlPathSegment(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Is `host` (as `URL.hostname` spells it) the local machine — `127.0.0.0/8`, `::1`, `::`, `0.0.0.0`, `localhost` and its subdomains? */
export function isLoopbackHost(host: string): boolean {
  // A trailing dot is the absolute spelling of the same name (`localhost.`); `*.localhost` resolves to
  // loopback too (RFC 6761 §6.3), and 0.0.0.0 / :: reach this machine when dialled.
  const h = host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    h === '::' ||
    h === '0.0.0.0' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
  );
}

/**
 * The run link for a PR body under the configured PUBLIC origin ({@link configuredPublicOrigin}),
 * or null (crew#550 P-2). Never a loopback URL: `http://127.0.0.1:<port>/s/run%3A<id>` opens only on
 * the daemon's own host, so a PR carrying it gave every other reader a dead link. A loopback,
 * unparseable or non-http(s) origin yields no link; the run id itself is always named in the text.
 */
export function runUrlFor(origin: string | null | undefined, runId: string): string | null {
  if (origin === null || origin === undefined || origin === '') return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (isLoopbackHost(url.hostname)) return null;
  // The run's session in studio (`/s/run%3A<id>`): studio removed the `/runs/:id` move (coverage exception X1).
  return `${origin.replace(/\/+$/, '')}/s/${urlPathSegment(`run:${runId}`)}`;
}

// ── evaluator follow-ups (crew#550 P-7) ────────────────────────────────────────────────────────

/** At most this many follow-ups ride a PR body; each is cut to {@link FOLLOW_UP_MAX_CHARS}. */
export const FOLLOW_UPS_MAX = 10;
export const FOLLOW_UP_MAX_CHARS = 300;

/** The heading an evaluator writes its residuals under: `FOLLOW-UPS:`, `Follow-ups:`, `## Follow ups`. */
const FOLLOW_UPS_HEADING = /^\s*(?:#{1,6}\s*)?\**\s*follow[- ]?ups?\s*\**\s*:?\s*\**\s*(.*)$/i;
const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/;
const NONE_WORD = /^(?:none|n\/a|nothing|no follow[- ]?ups?)\.?$/i;

/**
 * The follow-ups an evaluator's output flags (crew#550 P-7): the list under its `FOLLOW-UPS:`
 * heading (or the heading line's own text), ending at the first line that is neither an item nor
 * the continuation of one. `none` / `n/a` yields nothing. Every block in the text is read, in order,
 * de-duplicated, capped at {@link FOLLOW_UPS_MAX}.
 */
export function extractFollowUps(text: string): string[] {
  const out: string[] = [];
  const push = (item: string): void => {
    const t = item.replace(/\s+/g, ' ').trim();
    if (t === '' || NONE_WORD.test(t) || out.includes(t) || out.length >= FOLLOW_UPS_MAX) return;
    out.push(t);
  };
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const head = FOLLOW_UPS_HEADING.exec(lines[i]!);
    if (head === null) continue;
    const inline = head[1]!.trim();
    if (inline !== '') push(inline);
    let current: string | null = null;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j]!;
      const item = LIST_ITEM.exec(line);
      if (item !== null) {
        if (current !== null) push(current);
        current = item[1]!;
      } else if (line.trim() === '') {
        if (current !== null || inline !== '') break; // a blank line after the list ends it
      } else if (current !== null && /^\s{2,}\S/.test(line)) {
        current += ` ${line.trim()}`; // an indented continuation of the item
      } else {
        break;
      }
    }
    if (current !== null) push(current);
    i = j - 1;
  }
  return out;
}

// ── seat reports (crew#860) ────────────────────────────────────────────────────────────────────

/** How much of one seat's report rides a PR body (characters); the run record has the rest. */
export const REPORT_MAX_CHARS = 4_000;
/** At most this many reports ride a PR body (one per creator / evaluator unit, by ord). */
export const REPORTS_MAX = 6;

/**
 * The heading that OPENS a seat's final report — the governed-worker output contract's sections
 * ("What you did", "Commands run", "Counts", "Findings", "Open questions") and the shapes seats
 * actually write them in (`## What I did`, `**Commands run:**`, `Done-when`, `Evidence`, `Summary`).
 */
const REPORT_HEADING = /^\s*(?:#{1,6}\s*|\*\*|\d+[.)]\s*|[-*]\s*)*\s*(?:what (?:you|i|we) did|what (?:was|has been) done|what changed|commands? run|commands? executed|counts?|findings?|done[- ]when|evidence|open questions?|summary|report|verification|results?)\b/i;
/** The evaluator's contract line — stated separately by the composer, never repeated in the report. */
const VERDICT_LINE = /^\s*verdict:\s*(pass|fail)\s*$/i;

/**
 * A seat's final REPORT from its captured output (crew#860): the text from the first report heading
 * ({@link REPORT_HEADING}) to the end — the output contract puts the report LAST, after the work —
 * or, when no heading is found, the tail of the output (its last 40 lines), said so. `VERDICT:`
 * lines are removed (the composer states the recorded verdict beside the phase). Headings are
 * demoted below the body's own `##` / `###` so the report cannot restyle the PR; an unclosed code
 * fence is closed so it cannot swallow the footer; control characters are dropped; the result is
 * cut at a line boundary inside {@link REPORT_MAX_CHARS} and the cut is disclosed. `null` when the
 * output carries nothing reportable (empty, or whitespace only).
 */
export function extractUnitReport(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  const lines = text
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '')
    .split('\n')
    .filter((l) => !VERDICT_LINE.test(l));
  let start = lines.findIndex((l) => REPORT_HEADING.test(l));
  let note: string | null = null;
  if (start < 0) {
    start = Math.max(0, lines.length - 40);
    note = '_(no report headings found in the output — its last lines follow)_';
  }
  let block = lines.slice(start).join('\n').trim();
  if (block === '') return null;
  // Below the body's `### <phase>` heading: `#`/`##`/`###` → `####`.
  block = block.replace(/^#{1,3}(?=\s)/gm, '####');
  let cut = false;
  if (block.length > REPORT_MAX_CHARS) {
    const head = block.slice(0, REPORT_MAX_CHARS);
    const nl = head.lastIndexOf('\n');
    block = (nl > REPORT_MAX_CHARS / 2 ? head.slice(0, nl) : head).trimEnd();
    cut = true;
  }
  // An odd number of fences would leave the rest of the PR body inside a code block.
  if ((block.match(/^\s*```/gm) ?? []).length % 2 === 1) block += '\n```';
  const parts = [block];
  if (cut) parts.push('', '_(cut here — the full report is on the run record)_');
  if (note !== null) parts.unshift(note, '');
  return parts.join('\n');
}

/**
 * The seats' reports for a run (crew#860), one per creator / evaluator unit in ord order, read
 * through `readOutput` (the adapter's `workOutput`, injected so the composer stays pure). A unit
 * whose output cannot be read or carries nothing reportable contributes nothing; the result is
 * `[]` when nothing was reportable, never `undefined` — the caller says "could not read" only when
 * it has no reader at all.
 */
export async function reportsFromOutputs(
  view: SessionView,
  readOutput: (unit: WorkUnit) => Promise<string | null>,
): Promise<DeliverReportFact[]> {
  const units = [...view.units]
    .filter((u) => u.role === 'creator' || u.role === 'evaluator')
    .sort((a, b) => a.ord - b.ord);
  const out: DeliverReportFact[] = [];
  for (const u of units) {
    if (out.length >= REPORTS_MAX) break;
    let text: string | null = null;
    try {
      text = await readOutput(u);
    } catch {
      text = null;
    }
    const report = extractUnitReport(text);
    if (report === null) continue;
    const exits = extractRecipeExits(text);
    out.push({
      phase: phaseIdOf(u),
      seat: seatOf(u),
      role: u.role as 'creator' | 'evaluator',
      report,
      ...(exits.length > 0 ? { exits } : {}),
    });
  }
  return out;
}

/** `exit 0`, `exit code: 1`, `exit=2`, `exited 0`, `(exit 0)` — the exit code a seat pasted. */
const EXIT_WORD = /\bexit(?:ed)?(?:\s*code)?\s*[:=]?\s*(-?\d{1,3})\b/i;
/** `` `cmd` → 0 `` / `` `cmd` -> 0 `` / `` `cmd`: 0 `` — the arrow shapes after a code span. */
const ARROW_EXIT = /^\s*(?:→|->|=>|:|—|–)\s*(-?\d{1,3})\b/;
/** `` | `cmd` | 0 | `` — a table row whose next cell is a bare exit code. */
const TABLE_EXIT = /^\s*\|\s*(-?\d{1,3})\s*\|/;
const CODE_SPAN = /`([^`\n]{2,200})`/;

/**
 * The commands a seat's output says it ran, with the exit code it pasted beside each (crew#860) —
 * the "Commands run (with exit codes)" half of the governed-worker output contract, in the shapes
 * seats write it: `` - `npm run lint` → exit 0 ``, `` | `npx vitest run` | 0 | ``, `typecheck: exit 0`.
 * A line counts only when it names BOTH a command (a code span, else the list item's text before
 * the exit word) and an exit code; deduplicated by command (the LAST report wins — a re-run
 * supersedes), at most {@link RECIPE_EXITS_MAX}. Never throws; `[]` when nothing parses.
 */
export function extractRecipeExits(text: string | null | undefined): DeliverRecipeExit[] {
  if (text === null || text === undefined) return [];
  const found = new Map<string, number>();
  for (const raw of text.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '').split('\n')) {
    const span = CODE_SPAN.exec(raw);
    let command: string | null = null;
    let exit: number | null = null;
    if (span !== null) {
      command = span[1]!.trim();
      const after = raw.slice(span.index + span[0].length);
      const m = EXIT_WORD.exec(after) ?? ARROW_EXIT.exec(after) ?? TABLE_EXIT.exec(after);
      if (m !== null) exit = Number(m[1]);
    } else {
      const m = EXIT_WORD.exec(raw);
      if (m !== null) {
        const head = raw
          .slice(0, m.index)
          .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
          .replace(/[\s(:—–,-]+$/, '')
          .trim();
        if (head !== '' && head.length <= 120 && !/^(?:all|every|each)\b/i.test(head)) {
          command = head;
          exit = Number(m[1]);
        }
      }
    }
    if (command === null || exit === null || command === '' || !Number.isFinite(exit)) continue;
    const key = oneLine(command).slice(0, 120);
    found.delete(key);
    found.set(key, exit);
  }
  return [...found.entries()].slice(-RECIPE_EXITS_MAX).map(([command, exit]) => ({ command, exit }));
}
