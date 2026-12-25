/**
 * THE STEERING-AUTHOR LANDING (crew#388) — the post-approval write that closes TH-12.
 *
 * ## The defect
 *
 * The `steering-author` workflow's doctrine says "approved rules land via the rules CRUD with
 * `provenance.source: "chat"` — the run itself writes nothing", and the propose phase tells the
 * worker "do not write them yourself". Correct on both counts — evaluator≠creator — but NO
 * component performed the write: the generic `POST /runs/:id/gate` only confirmed the gate, core
 * has no steering-author hook, and the studio's `onRunResolved` only reloads rules. Every
 * chat-authored rule ever approved was silently lost, orphaned as prose in the run's transcript
 * (campaign 2026-09-01, scenario C5, run f3db4335).
 *
 * ## The design
 *
 * The landing is CREW-side, on APPROVE of the propose gate — the run keeps writing nothing to the
 * store. Since #789 the propose phase hands the rules back in its REPLY — one ```json fenced
 * array — and the landing reads them from the propose unit's stored output: that is the designed
 * path. A `<steering inbox>/proposed-rules.json` is still read FIRST when one exists (runs launched
 * before #789 were told to write it; a seat's sandbox refused that write outside its workspace
 * every time, which is why it is no longer asked for), and the cached gate prompt is the last
 * resort (the output is stored only on approval, so a store hiccup there still has the prompt core
 * composed FROM that output).
 *
 * Invariants:
 *  - AUDITABLE — every landed rule records `governance.rule.upserted` with the chat provenance
 *    and the run id, exactly as the doctrine documents; a landing that could not happen records
 *    `governance.steering.landing_failed` with the reason.
 *  - IDEMPOTENT — a durable marker (the run's entry in the state home's `daemon-steering-landed.json`) is written after a full
 *    landing; a replayed approve (daemon restart mid-request, double-driven gate) finds it and
 *    re-lands nothing.
 *  - NEVER OVER ANOTHER RULE (crew#1846) — the store write is an upsert keyed by rule id, so a
 *    drafted id that is already taken (the worker numbers from PAT-001 like everyone else) would
 *    replace a rule nobody chose to replace. The landing reads the ids on the store first (retired
 *    ones too): a taken id lands under the next free id of its prefix, said in `reminted` and on
 *    the rule's audit entry. The one id a landing updates in place is a rule THIS run landed
 *    before (a send-back re-approve, mapped through the marker's `landedAs`), and only while it
 *    still reads as this run left it (its revision); it is named in `replacedIds`. Landings are
 *    serialized in this process, so two approvals never pick the same free id.
 *  - FAIL-LOUD — when no source yields a parseable proposal the approve still succeeds for the
 *    RUN (the gate decision is the operator's and already happened), but the response and the
 *    audit trail carry an explicit `landing.outcome: "failed"` with the reason. A silent no-op
 *    is the bug this module exists to end.
 *  - AMEND-APPROVE — an approve carrying an amend note lands the proposal UNCHANGED: the amend
 *    steers the RUN (core injects it into the run's continuation), not the rule text. An
 *    operator who wants different rules rejects and re-authors; editing rule text inside a gate
 *    note would land words nobody reviewed as JSON nobody saw.
 */

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { dirname, join } from 'node:path';

import type { CoreAdapter } from '../core/adapter.js';
import type { Actor, ConformanceRule, SessionView } from '../core/types.js';
import { runNameOf } from '../core/run-identity.js';
import { RuleChangedError, ruleRevision } from '../governance/rule-revision.js';
import { crewStateHome } from '../projects/state-home.js';
import { coreUnitId } from './evidence.js';
import { STEERING_PROPOSAL_FILENAME, STEERING_TYPES, nextFreeNumberedId, steeringInboxDir } from './governance-steering.js';
export { STEERING_PROPOSAL_FILENAME } from './governance-steering.js';
import type { AuditLog } from './audit.js';

/** The workflow whose propose gate this landing serves. */
export const STEERING_AUTHOR_WORKFLOW = 'steering-author';

/** (crew#1846) Every steering-author run's landing record, one JSON map keyed by run id, in the daemon's state home
 *  (a `daemon-` file, which the state-home fence already classifies and denies to workers). */
export const STEERING_LANDED_FILENAME = 'daemon-steering-landed.json';

/** Where the propose phase is told to write its machine-readable proposal. */
export function steeringProposalPath(runId: string): string {
  return join(steeringInboxDir(runId), STEERING_PROPOSAL_FILENAME);
}

/** Where landings record what they landed (replay dedupe, and the rules each run owns). In the daemon's state home
 *  (crew#1846), never a run's steering inbox: the inbox is the run's write root, and a worker that could write this
 *  record could claim another author's rule as its own. */
export function steeringLandedRecordPath(): string {
  return join(crewStateHome(), STEERING_LANDED_FILENAME);
}

/** Every run's record; a missing file is empty. Any other read or parse failure throws. */
async function readLandedRecords(): Promise<Record<string, unknown>> {
  const text = await readIfExists(steeringLandedRecordPath());
  if (text === null) return {};
  const parsed = JSON.parse(text) as unknown;
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

/** Replace one run's record, atomically (temp file + rename). Landings are serialized, so read-modify-write is safe. */
async function writeLandedRecord(runId: string, marker: LandedMarker): Promise<void> {
  let all: Record<string, unknown>;
  try {
    all = await readLandedRecords();
  } catch {
    all = {};
  }
  all[runId] = marker;
  const path = steeringLandedRecordPath();
  await fsp.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(all, null, 2), 'utf8');
  await fsp.rename(tmp, path);
}

/**
 * The steering fields a rule write may carry (the merged model's additions) — mirrored by
 * `POST /governance/rules`, which refuses them on a pre-steering engine because the engine
 * would silently DROP them and persist a rule that enforces differently than written. The
 * landing applies the same guard: authored-then-downgraded is a loud landing failure, never
 * a quiet field amputation.
 */
export const STEERING_RULE_FIELDS = [
  'steering_type',
  'applies_to',
  'excludes',
  'weight',
  'effect',
  'trigger',
  'obligations',
  'criteria',
] as const;

/** Where the landed proposal was read from, most-preferred first. */
export type SteeringProposalSource = 'deliverable' | 'transcript' | 'gate-prompt';

/**
 * The `landing` field on the `POST /runs/:id/gate` (and gated `/resume`) 200 body — present
 * ONLY when the approved gate was a steering-author propose gate. Published as
 * `SteeringLandingResult` in wicked-crew-api-types.
 */
export interface SteeringLandingResult {
  /** `landed` = every proposed rule is in the store; `failed` = the RUN still advanced but the
   *  landing (wholly or partly) did not — `error` says why, and the audit trail carries it. */
  outcome: 'landed' | 'failed';
  /** Rule ids actually upserted (all of them on `landed`; the partial set on a partial `failed`). */
  ruleIds: string[];
  /** Where the proposal was read from. Absent when no source yielded one. */
  source?: SteeringProposalSource;
  /** `true` when a replayed approve found the durable marker — nothing was re-landed. */
  alreadyLanded?: boolean;
  /** Present iff `outcome: "failed"` — the loud, operator-readable reason. */
  error?: string;
  /** (program DES-LEARN §3.1) The drafted rules the person did NOT keep (the approve named `keepRules`):
   *  never landed, audited as `governance.steering.declined`. Absent when the approve kept every rule. */
  declinedIds?: string[];
  /** (crew#1846) Drafted ids already taken on the store, landed under a new id instead (`from` → `to`),
   *  so the rule already in force is untouched. Absent when none collided. */
  reminted?: Array<{ from: string; to: string }>;
  /** (crew#1846) Rules this run landed at an earlier approve and this landing updated in place (a
   *  send-back re-approve). Absent when none. */
  replacedIds?: string[];
}

/** True when this run IS a steering-author run — its NAME, as the engine recorded it
 *  (`runNameOf`, seam X2: the preset or the registered workflow, never a phase-sequence guess).
 *  A run with no name (a user plan, free text, a partial stub in tests) is "not steering-author",
 *  and the legacy gate path must not 500 on it. */
export function isSteeringAuthorRun(run: SessionView): boolean {
  return runNameOf(run) === STEERING_AUTHOR_WORKFLOW;
}

/**
 * Recover the default steering type from the author route's own problem-statement preamble
 * (`Author steering rules for the '<type>' steering type …`) so a proposed rule that omitted
 * `steering_type` still lands on the sub-page the operator authored it for. `undefined` when
 * the problem does not carry the preamble (a hand-launched run) — the engine's serde default
 * (`architecture`) then applies, same as any other write.
 */
export function steeringTypeFromProblem(problem: string): string | undefined {
  const m = /^Author steering rules for the '([a-z-]+)' steering type/.exec(problem);
  const type = m?.[1];
  return type !== undefined && STEERING_TYPES.has(type) ? type : undefined;
}

/** A parsed-but-not-yet-normalized proposal entry. */
type RawRule = Record<string, unknown>;

function isRawRule(v: unknown): v is RawRule {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    typeof (v as RawRule)['id'] === 'string' &&
    ((v as RawRule)['id'] as string).trim().length > 0 &&
    typeof (v as RawRule)['statement'] === 'string' &&
    ((v as RawRule)['statement'] as string).trim().length > 0
  );
}

/** Accept a bare array or a `{ rules: [...] }` wrapper; every entry must look like a rule. */
function rulesFromJson(parsed: unknown): RawRule[] | null {
  const arr = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as RawRule)['rules'])
      ? ((parsed as RawRule)['rules'] as unknown[])
      : null;
  if (arr === null || arr.length === 0) return null;
  return arr.every(isRawRule) ? (arr as RawRule[]) : null;
}

/**
 * Extract the proposed rules from free text — the whole text as JSON first (the deliverable
 * file's shape), then each fenced code block, then every balanced top-level `[...]` in the
 * text (the transcript / gate-prompt shape, where the JSON array is embedded in prose).
 * `null` when nothing parses to a non-empty array of `{id, statement}` objects.
 */
export function extractProposedRules(text: string): RawRule[] | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  // 1. The whole text is the JSON (the deliverable-file contract).
  try {
    const whole = rulesFromJson(JSON.parse(trimmed));
    if (whole !== null) return whole;
  } catch {
    /* fall through to embedded extraction */
  }

  // 2. Fenced code blocks — workers habitually wrap JSON in ```json fences.
  for (const m of trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)) {
    const block = m[1];
    if (block === undefined) continue;
    try {
      const rules = rulesFromJson(JSON.parse(block.trim()));
      if (rules !== null) return rules;
    } catch {
      /* try the next block */
    }
  }

  // 3. Balanced top-level arrays embedded in prose. String-aware bracket walk, so a `]` inside
  //    a statement never closes the array early.
  for (let i = trimmed.indexOf('['); i !== -1; i = trimmed.indexOf('[', i + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < trimmed.length; j++) {
      const ch = trimmed[j];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inString) {
        if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) {
          try {
            const rules = rulesFromJson(JSON.parse(trimmed.slice(i, j + 1)));
            if (rules !== null) return rules;
          } catch {
            /* not JSON — keep scanning from the next '[' */
          }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Stamp the chat provenance and the recovered default steering type onto one proposed rule.
 * `source: "chat"` is FORCED, not defaulted — the landing is the doctrine's one write path for
 * chat-authored rules, and a worker that wrote some other source into its proposal must not be
 * able to disguise where the rule came from. Everything else passes through untouched: the
 * ENGINE's upsert path is the one spelling of what a valid rule is.
 */
export function normalizeProposedRule(
  raw: RawRule,
  defaultType?: string,
  coercions?: string[],
): ConformanceRule {
  const prior =
    typeof raw['provenance'] === 'object' && raw['provenance'] !== null && !Array.isArray(raw['provenance'])
      ? (raw['provenance'] as Record<string, unknown>)
      : {};
  const sourceKinds = Array.isArray(prior['source_kinds']) ? prior['source_kinds'] : [];
  const out: RawRule = {
    ...raw,
    provenance: { ...prior, source: 'chat', source_kinds: sourceKinds },
  };
  const declaredType = raw['steering_type'];
  if (
    (typeof declaredType !== 'string' || !STEERING_TYPES.has(declaredType)) &&
    defaultType !== undefined
  ) {
    out['steering_type'] = defaultType;
  }
  // ── Shape coercion (live re-verify finding, run 3234c023): a REAL worker authors plausible
  // shapes the engine schema refuses — `targets` as a string array (the engine's Targets is a
  // {language, layer, framework} facet object), `trigger` as prose (a struct engine-side), and
  // `criteria` as a list (a string engine-side). The old passthrough failed the WHOLE landing
  // with the engine's parse error; the doctrine's loudness belongs on the parts that are wrong,
  // not on the rule. Each coercion is recorded (the landing audits them) so nothing is silent.
  const note = (msg: string): void => {
    coercions?.push(`${String(out['id'] ?? '?')}: ${msg}`);
  };
  const targets = out['targets'];
  if (targets !== undefined && (typeof targets !== 'object' || targets === null || Array.isArray(targets))) {
    // A facet OBJECT passes through untouched; anything else cannot mean what the engine means
    // by targets — the glob scoping the worker usually intends already lives in applies_to.
    // Coerced to the EMPTY facet object (not deleted): the published ConformanceRule shape has
    // targets required, and readers like GET /governance/rules touch rule.targets.* directly.
    out['targets'] = {};
    note('replaced non-facet targets with {} (the engine Targets is a {language,layer,framework,project} object)');
  }
  const trigger = out['trigger'];
  if (trigger !== undefined && (typeof trigger !== 'object' || trigger === null || Array.isArray(trigger))) {
    delete out['trigger'];
    note('dropped prose trigger (the engine Trigger is a structured condition object)');
  }
  const criteria = out['criteria'];
  if (Array.isArray(criteria)) {
    out['criteria'] = criteria.filter((c) => typeof c === 'string').join('\n');
    note('joined criteria list into the single string the engine stores');
  } else if (criteria !== undefined && typeof criteria !== 'string') {
    delete out['criteria'];
    note('dropped non-string criteria');
  }
  const confidence = out['confidence'];
  if (typeof confidence === 'number' && Number.isFinite(confidence)) {
    if (confidence < 0 || confidence > 1) {
      out['confidence'] = Math.min(1, Math.max(0, confidence));
      note('clamped confidence into [0,1]');
    }
  } else {
    // REQUIRED engine-side (f32, no serde default) — a proposal without one must still land.
    out['confidence'] = 0.8;
    note(confidence === undefined ? 'defaulted missing confidence to 0.8' : 'replaced non-numeric confidence with 0.8');
  }
  return out as unknown as ConformanceRule;
}

/** The adapter surface the landing needs — narrow, so tests stub exactly what runs. */
export type SteeringLandingAdapter = Pick<
  CoreAdapter,
  'workOutput' | 'upsertConformanceRule' | 'steeringSupported' | 'listConformanceRules'
>;

export interface SteeringLandingDeps {
  adapter: SteeringLandingAdapter;
  audit: AuditLog;
  actor: Actor;
}

/** The durable marker's shape. */
interface LandedMarker {
  ruleIds: string[];
  source: SteeringProposalSource;
  at: string;
  /** sha256 of the landed proposal's canonical rules (absent on markers from before core#649 M8). */
  digest?: string;
  /** The drafted rules the person did not keep (DES-LEARN §3.1). */
  declinedIds?: string[];
  /** (crew#1846) What this landing reported, so a replay reports the same. */
  reminted?: Array<{ from: string; to: string }>;
  replacedIds?: string[];
  /** (crew#1846) Drafted id → the id it landed under, for every rule this run has landed (kept across
   *  landings, written after a partial landing too), so a send-back re-approve updates its own rule
   *  instead of minting a second one. */
  landedAs?: Record<string, string>;
  /** (crew#1846) Stored id → its revision as this run left it: an in-place update needs the rule unchanged. */
  revisions?: Record<string, string>;
}

/** (crew#1846) One landing at a time in this daemon: the free-id pick and the writes are one step. */
let landingTail: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = landingTail.then(work, work);
  landingTail = run.catch(() => undefined);
  return run;
}

/** String entries of a stored map, ignoring anything else (the marker is a file). */
function stringMap(v: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return out;
  for (const [k, val] of Object.entries(v)) if (typeof val === 'string') out.set(k, val);
  return out;
}

/**
 * (crew#1846) The next id after `id` that no rule uses: the highest number any taken id of the same
 * prefix carries, plus one, at the drafted id's width (`PAT-001` with PAT-001..PAT-013 taken → `PAT-014`).
 * An id with no trailing number gets `-2`, `-3`, ….
 */
export function nextFreeRuleId(id: string, taken: ReadonlySet<string>): string {
  const m = /^(.*?)(\d+)$/u.exec(id);
  if (m === null) {
    let n = 2;
    while (taken.has(`${id}-${n}`)) n += 1;
    return `${id}-${n}`;
  }
  return nextFreeNumberedId(m[1]!, m[2]!.length, taken, BigInt(m[2]!));
}

/** JSON with every object's keys sorted, so the same rules always hash the same. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** The proposal's identity for the idempotency marker: the parsed rules, canonicalized, hashed. */
function proposalDigest(rules: RawRule[]): string {
  return createHash('sha256').update(canonicalJson(rules)).digest('hex');
}

/** Read a file, mapping ONLY a missing file to null — any other error (EACCES, EIO) throws. */
async function readIfExists(path: string): Promise<string | null> {
  try {
    return await fsp.readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * The drafted rules of a steering-author run, from the same sources the landing reads, in its order:
 * the deliverable file, the propose unit's stored transcript (stored on approval), then the gate
 * prompt core composed from that output. `rules: null` = no source yielded a JSON rule array;
 * `unreadable` = a present deliverable could not be read (never silently skipped).
 */
export async function readSteeringProposal(
  adapter: Pick<CoreAdapter, 'workOutput'>,
  runId: string,
  proposeUnit: SessionView['units'][number],
  gatePrompt: string | undefined,
): Promise<{ rules: RawRule[] | null; source: SteeringProposalSource | undefined } | { unreadable: string }> {
  let rawRules: RawRule[] | null = null;
  let source: SteeringProposalSource | undefined;

  let fileText: string | null = null;
  try {
    fileText = await readIfExists(steeringProposalPath(runId));
  } catch (err) {
    // A present-but-unreadable deliverable (EACCES, EIO) must NOT silently fall back to the
    // transcript — that would mask an operational failure. Fail the landing loudly instead.
    return {
      unreadable: `the run's proposal deliverable exists but could not be read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (fileText !== null) {
    rawRules = extractProposedRules(fileText);
    if (rawRules !== null) source = 'deliverable';
  }

  if (rawRules === null) {
    // The transcript is stored on approval (deny-dominates writes no output for a rejected
    // unit), so post-confirm it is readable. The propose unit was found above.
    {
      try {
        const transcript = await adapter.workOutput(coreUnitId(runId, proposeUnit));
        if (transcript !== null) {
          rawRules = extractProposedRules(transcript);
          if (rawRules !== null) source = 'transcript';
        }
      } catch {
        /* an unreadable transcript falls through to the gate prompt */
      }
    }
  }

  if (rawRules === null && gatePrompt !== undefined) {
    rawRules = extractProposedRules(gatePrompt);
    if (rawRules !== null) source = 'gate-prompt';
  }
  return { rules: rawRules, source };
}

function proposeIndex(run: SessionView): { ordered: SessionView['units']; ix: number } {
  const runId = run.session.id;
  const ordered = [...run.units].sort((a, b) => a.ord - b.ord);
  return { ordered, ix: ordered.findIndex((u) => u.id === `${runId}:propose` || u.id.endsWith(':propose')) };
}

/** The propose unit of a steering-author run, once it has run (`unit_ix` is past it), else null. */
export function proposeUnitOf(run: SessionView): SessionView['units'][number] | null {
  const { ordered, ix } = proposeIndex(run);
  if (ix < 0 || ix >= run.session.unit_ix) return null;
  return ordered[ix]!;
}

/**
 * (program DES-LEARN §3.1) The run waits at its PROPOSE gate: it is awaiting a person and propose is the last
 * unit that ran (the cursor sits right after it). A plan-approval pause before propose, or a floor phase's gate
 * after it, is not — `keepRules` and a ready draft belong to the propose gate only.
 */
export function atProposeGate(run: SessionView): boolean {
  const { ix } = proposeIndex(run);
  return run.session.status === 'awaiting_human' && ix >= 0 && ix === run.session.unit_ix - 1;
}

/** A proposal read before the confirm, handed to the landing so it lands exactly what was validated. */
export interface SteeringProposalSnapshot {
  rules: RawRule[];
  source: SteeringProposalSource;
}

/**
 * (program DES-LEARN §3.1) The drafted rules of a run waiting at its propose gate, normalized exactly as
 * the landing will land them — so the ids a person keeps are the ids `keepRules` names. `null` when the
 * propose step has not run, or nothing parseable was found.
 */
export async function draftedSteeringRules(
  adapter: Pick<CoreAdapter, 'workOutput'>,
  run: SessionView,
  gatePrompt: string | undefined,
): Promise<{ rules: ConformanceRule[]; source: SteeringProposalSource; snapshot: SteeringProposalSnapshot } | { unreadable: string } | null> {
  const unit = proposeUnitOf(run);
  if (unit === null) return null;
  const read = await readSteeringProposal(adapter, run.session.id, unit, gatePrompt);
  if ('unreadable' in read) return read;
  if (read.rules === null || read.source === undefined) return null;
  const defaultType = steeringTypeFromProblem(run.session.problem);
  return {
    rules: read.rules.map((r) => normalizeProposedRule(r, defaultType, [])),
    source: read.source,
    snapshot: { rules: read.rules, source: read.source },
  };
}

/**
 * Perform the landing for an APPROVED steering-author propose gate. Called AFTER
 * `confirmGate` resolved — the gate decision is already durable; this function's only job is
 * the write the doctrine promised. Never throws: every failure is folded into a loud
 * `outcome: "failed"` result (and the audit trail), because a landing error must not turn an
 * already-successful gate approval into an HTTP 500.
 *
 * `gatePrompt` is the cached gate prompt captured BEFORE the confirm (terminal events prune
 * the cache) — the last-resort proposal source.
 */
export function landSteeringProposal(
  deps: SteeringLandingDeps,
  run: SessionView,
  gatePrompt?: string,
  /** (program DES-LEARN §3.1) `keep`: the drafted rule ids the person kept (absent = every drafted rule).
   *  `snapshot`: the proposal the route read and validated `keep` against BEFORE the confirm — landed as is,
   *  never re-read, so what lands is what was checked. */
  opts: { keep?: readonly string[]; snapshot?: SteeringProposalSnapshot } = {},
): Promise<SteeringLandingResult | undefined> {
  return serialized(() => landOnce(deps, run, gatePrompt, opts));
}

async function landOnce(
  deps: SteeringLandingDeps,
  run: SessionView,
  gatePrompt: string | undefined,
  opts: { keep?: readonly string[]; snapshot?: SteeringProposalSnapshot },
): Promise<SteeringLandingResult | undefined> {
  const { keep, snapshot } = opts;
  const runId = run.session.id;
  const { adapter, audit, actor } = deps;

  // ── Only an approve that follows the propose step lands (core#649 M8) ─────────
  // Since `steering-author` is a preset, the run is PA-scoped and floor-filled: it can pause at
  // a plan-approval gate BEFORE propose runs, and floor phases can gate AFTER it. A unit's status
  // cannot tell: the engine marks every unit `distributed` when it assigns seats, before any runs.
  // The run's cursor can: `unit_ix` is the index of the NEXT unit to execute (0-based over the
  // units in ord order), so propose has run exactly when its index is below it. Approving a gate
  // before that approves no proposal: nothing lands and the route sends no `landing`. (`run` is
  // the view taken before the confirm.)
  const proposeUnit = proposeUnitOf(run);
  if (proposeUnit === null) return undefined;

  const failed = (error: string, landedIds: string[] = [], source?: SteeringProposalSource): SteeringLandingResult => {
    audit.record('governance.steering.landing_failed', actor, {
      runId,
      detail: { error, ...(landedIds.length > 0 ? { landedRuleIds: landedIds } : {}) },
    });
    return {
      outcome: 'failed',
      ruleIds: landedIds,
      ...(source !== undefined ? { source } : {}),
      error,
    };
  };

  // ── Read the proposal: deliverable file → stored transcript → cached gate prompt ──
  const read = snapshot ?? await readSteeringProposal(adapter, runId, proposeUnit, gatePrompt);
  if ('unreadable' in read) return failed(read.unreadable);
  const rawRules = read.rules;
  const source = read.source;

  if (rawRules === null || source === undefined) {
    return failed(
      `the approved steering proposal could not be parsed from the run record: no ` +
        `${STEERING_PROPOSAL_FILENAME} in the run's steering inbox, and no JSON array of ` +
        `{id, statement} rule objects in the propose unit's stored transcript or gate prompt. ` +
        `The gate approval stands, but NO rules were landed — re-author via ` +
        `POST /governance/steering/author, or land the transcript's rules by hand through ` +
        `POST /governance/rules.`,
    );
  }

  // ── Idempotency: a replayed approve of the SAME proposal re-lands nothing ─────
  // Keyed by the proposal's digest, not the run: a later gate (a floor phase after propose) can
  // send the run back to propose, and the revised proposal it then approves must land. A marker
  // from before M8 carries no digest, so it cannot prove THIS proposal landed: it is ignored.
  // DES-LEARN §3.1: the decision is the proposal AND the selection: a replay of the same pick re-lands nothing,
  // while a different pick of the same proposal (after a send-back) is a new decision and lands.
  const digest = keep === undefined
    ? proposalDigest(rawRules)
    : createHash('sha256').update(`${proposalDigest(rawRules)}\nkeep:${canonicalJson([...new Set(keep)].sort())}`).digest('hex');
  let prior: LandedMarker | null = null;
  try {
    const marker = (await readLandedRecords())[runId] as LandedMarker | undefined;
    if (typeof marker === 'object' && marker !== null && Array.isArray(marker.ruleIds)) prior = marker;
  } catch {
    /* an unreadable record is treated as absent: a replay then lands the rules again under new ids
       (crew#1846), a duplicate the person can retire, never a lost or overwritten rule */
  }
  if (prior !== null && prior.digest === digest) {
    return {
      outcome: 'landed',
      ruleIds: prior.ruleIds,
      source: prior.source,
      alreadyLanded: true,
      ...(Array.isArray(prior.declinedIds) && prior.declinedIds.length > 0 ? { declinedIds: prior.declinedIds } : {}),
      ...(Array.isArray(prior.reminted) && prior.reminted.length > 0 ? { reminted: prior.reminted } : {}),
      ...(Array.isArray(prior.replacedIds) && prior.replacedIds.length > 0 ? { replacedIds: prior.replacedIds } : {}),
    };
  }
  // (crew#1846) What this run landed before: drafted id → stored id, and each stored id's revision as
  // this run left it. A revised draft may name its rule by either id.
  const priorLandedAs = stringMap(prior?.landedAs);
  const revisions = stringMap(prior?.revisions);
  const ownLanded = new Map(priorLandedAs);
  for (const to of priorLandedAs.values()) if (!ownLanded.has(to)) ownLanded.set(to, to);

  const defaultType = steeringTypeFromProblem(run.session.problem);
  const coercions: string[] = [];
  const drafted = rawRules.map((r) => normalizeProposedRule(r, defaultType, coercions));
  // DES-LEARN §3.1: the person picked which drafted rules to keep; the rest are declined, never landed.
  const keepSet = keep === undefined ? null : new Set(keep);
  const rules = keepSet === null ? drafted : drafted.filter((r) => keepSet.has(r.id));
  const declinedIds = keepSet === null ? [] : drafted.filter((r) => !keepSet.has(r.id)).map((r) => r.id);
  const declined = declinedIds.length > 0 ? { declinedIds } : {};

  // ── The same pre-steering-engine guard as POST /governance/rules ─────────────
  if (!adapter.steeringSupported()) {
    const carrying = rules.filter((r) =>
      STEERING_RULE_FIELDS.some((f) => (r as unknown as RawRule)[f] !== undefined),
    );
    if (carrying.length > 0) {
      return failed(
        `the installed engine predates the steering model and would silently drop the steering ` +
          `fields on ${carrying.length} proposed rule(s) — landing refused so the rules are not ` +
          `persisted enforcing differently than authored. Upgrade wicked-core-ts (>= 0.7.5) and ` +
          `re-author.`,
      );
    }
  }

  // ── Never over a rule nobody chose to replace (crew#1846) ─────────────────────
  // The write is an upsert by id, and the worker's ids are guesses: every id on the store (retired
  // ones too, so a withdrawn rule is never revived under new words) is taken. Unreadable = nothing
  // lands: landing blind could silently replace a rule in force.
  let stored: ConformanceRule[];
  try {
    stored = await adapter.listConformanceRules();
  } catch (err) {
    return failed(
      `the rules already on the store could not be read, so nothing was landed (a drafted rule could ` +
        `have replaced one of them): ${err instanceof Error ? err.message : String(err)}. The gate approval ` +
        `stands; add the drafted rules from the Steering page, or author them again.`,
      [],
      source,
    );
  }
  const taken = new Set(stored.map((r) => r.id));
  // Declined drafts keep their ids too: a kept rule is never re-minted onto an id the result names as declined.
  const claimed = new Set<string>(declinedIds);
  // Two passes: every id that lands as it is (this run's own, or free) is claimed first, so a re-minted
  // id never takes one a later drafted rule holds. This run's own id is updated in place only with the
  // revision it left (`expected`): a rule someone edited or retired since is not this run's to change.
  const firstPass = rules.map((rule): { to: string; expected?: string } | null => {
    const own = ownLanded.get(rule.id);
    if (own !== undefined && !claimed.has(own)) {
      const expected = revisions.get(own);
      if (!taken.has(own)) {
        claimed.add(own);
        return { to: own };
      }
      if (expected !== undefined) {
        claimed.add(own);
        return { to: own, expected };
      }
    }
    if (!taken.has(rule.id) && !claimed.has(rule.id)) {
      claimed.add(rule.id);
      return { to: rule.id };
    }
    return null;
  });
  const remint = (id: string): string => {
    const to = nextFreeRuleId(id, new Set([...taken, ...claimed]));
    claimed.add(to);
    return to;
  };
  const targets = rules.map((rule, i) => {
    const first = firstPass[i] ?? null;
    return first === null ? { drafted: rule.id, rule, to: remint(rule.id) } : { drafted: rule.id, rule, ...first };
  });

  if (declinedIds.length > 0) {
    audit.record('governance.steering.declined', actor, { runId, detail: { ruleIds: declinedIds, via: STEERING_AUTHOR_WORKFLOW } });
  }

  // ── Land, auditing each write exactly as the doctrine documents ──────────────
  const landedIds: string[] = [];
  const landedAs = new Map(priorLandedAs);
  const reminted: Array<{ from: string; to: string }> = [];
  const replacedIds: string[] = [];
  const failures: string[] = [];
  for (const target of targets) {
    const { drafted: draftedId } = target;
    let to = target.to;
    let replaced = target.expected !== undefined;
    try {
      try {
        await adapter.upsertConformanceRule({ ...target.rule, id: to }, target.expected);
      } catch (err) {
        // This run's rule changed since it landed it: leave it as it is, land the revision as a new rule.
        if (!(err instanceof RuleChangedError) || target.expected === undefined) throw err;
        to = remint(draftedId);
        replaced = false;
        await adapter.upsertConformanceRule({ ...target.rule, id: to });
      }
      landedIds.push(to);
      landedAs.set(draftedId, to);
      if (replaced) replacedIds.push(to);
      else if (to !== draftedId && ownLanded.get(draftedId) !== to) reminted.push({ from: draftedId, to });
      audit.record('governance.rule.upserted', actor, {
        runId,
        detail: {
          id: to,
          source: 'chat',
          via: STEERING_AUTHOR_WORKFLOW,
          // crew#1846: the drafted id was taken, so the rule landed under a new one; or it updated the
          // rule this run landed at an earlier approve.
          ...(draftedId !== to ? { draftedId } : {}),
          ...(replaced ? { replaced: true } : {}),
          // Shape coercions this landing applied to THIS rule (see normalizeProposedRule) —
          // audited so a worker-authored field the engine could not store is never silently
          // reshaped. Coercion notes are prefixed with the rule id they belong to.
          ...(() => {
            const own = coercions.filter((c) => c.startsWith(`${draftedId}:`));
            return own.length > 0 ? { coerced: own } : {};
          })(),
        },
      });
    } catch (err) {
      failures.push(`${to}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const changes = {
    ...(reminted.length > 0 ? { reminted } : {}),
    ...(replacedIds.length > 0 ? { replacedIds } : {}),
  };

  // ── Durable marker (best-effort) ─────────────────────────────────────────────
  // Written after a partial landing too (without the digest, so the proposal is not "landed"): the
  // rules that did land stay this run's own. Each landed rule's revision is read back so a later
  // in-place update can prove the rule is still as this run left it; unreadable = no in-place update.
  const writeMarker = async (complete: boolean): Promise<void> => {
    try {
      const nextRevisions = new Map(revisions);
      try {
        const now = new Map((await adapter.listConformanceRules()).map((r) => [r.id, r]));
        for (const id of landedIds) {
          const r = now.get(id);
          if (r !== undefined) nextRevisions.set(id, ruleRevision(r));
          else nextRevisions.delete(id);
        }
      } catch {
        for (const id of landedIds) nextRevisions.delete(id);
      }
      const marker: LandedMarker = {
        ruleIds: landedIds,
        source,
        at: new Date().toISOString(),
        ...(complete ? { digest } : {}),
        landedAs: Object.fromEntries(landedAs),
        revisions: Object.fromEntries(nextRevisions),
        ...declined,
        ...changes,
      };
      await writeLandedRecord(runId, marker);
    } catch {
      /* a missing marker degrades to copies on a later approve, never an overwrite of another rule */
    }
  };

  if (failures.length > 0) {
    if (landedIds.length > 0) await writeMarker(false);
    return {
      ...failed(
        `landing was partial: ${landedIds.length} of ${rules.length} proposed rule(s) landed; ` +
          `the store refused ${failures.join('; ')}`,
        landedIds,
        source,
      ),
      ...changes,
    };
  }

  await writeMarker(true);

  return { outcome: 'landed', ruleIds: landedIds, source, ...declined, ...changes };
}
