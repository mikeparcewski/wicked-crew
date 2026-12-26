/**
 * Opt-in governed answering of wicked-interactive's first-draft generation (task #86 spike,
 * Phase 7c first leg).
 *
 * wicked-interactive's service is model-free: when a doc is created with `kind: "source"` it
 * seeds a placeholder v0 and emits `wicked.interactive.doc.created`, expecting *something with
 * intelligence* to answer with `wicked.interactive.draft.completed` carrying the first draft
 * (the service then instruments `data-wid` anchors, themes it, and lands `_v1.html`). Today
 * that answerer is an ad-hoc `assist` agent session. This module makes a crew-governed run the
 * answerer instead — same bus vocabulary, zero interactive-service changes beyond the additive
 * producer row (`wi-crew`) in interactive's events.js ownership table.
 *
 * Shape: graceful degradation when no engine holds the bus, a tap from the newest row and every emit through the engine that
 * holds the bus (`core/bus.ts`, wicked-core#631) — crew opens no SQLite of its own.
 *
 * Behavioral invariants honored (recon-verified against interactive):
 *  - Heartbeat: the canvas shows a working veil and the browser fires ~20s
 *    `status.requested` heartbeats; a silent answerer reads as a frozen UI. We narrate
 *    `wicked.interactive.status.posted` on every phase transition AND on a ≤15s timer.
 *  - Idempotency: interactive may re-emit (and a replay tool can re-post) a doc, and a replayed
 *    `doc.created` must not produce a duplicate `_v2.html`. A durable per-doc ledger
 *    (JSON file, atomic rename) gates the launch, and the final `draft.completed` emit carries
 *    a deterministic idempotency key (`crew:interactive.draft:<doc>:v1`) so even a double
 *    emit dedupes at the bus (a duplicate key resolves to the existing row).
 *  - INV-2 (`data-wid`): first drafts are whole documents with no pre-existing anchors — the
 *    service instruments fresh ones — so the worker contract explicitly forbids inventing
 *    `data-wid` attributes rather than requiring preservation. The feedback→edit leg (fragment
 *    preservation at scale) is the structural seam next door: edit-events.ts.
 *  - UNFILED DOCS ARE ANSWERED TOO: this seam originally rejected `doc.created` frames without
 *    a `project_id` ("unbound docs are the assist skill's solo business") — superseded by
 *    DES-UX-001 slice U (wicked-studio, §6.2 + §8.4.1 probe 3), which made unfiled docs a
 *    first-class path created through crew's synthesized `default` mount with NO project field.
 *    Nothing else answers those (BRIEF-UX-001 J3 CRITICAL: the doc sat on its placeholder
 *    forever), so the launch simply omits `projectId` — an unfiled governed run (CREW-UX-2).
 */

import { judgeFallbackLabel } from '../core/deliver-text.js';
import { resolveProjectGraphBinding, type ProjectGraphBinding } from '../projects/graph.js';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createBeneath, listBeneath, mkdirBeneath, readBeneath, statBeneath } from '../api/beneath.js';
import { basename, dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { InteractiveHandoffLedger } from './ledger.js';
import { reviewPartitionOf as projectPartitionOf } from './review-ledger.js';
import {
  draftQualityClause,
  logDraftSkillArmLine,
  notesPathOf,
  pageBudgetFor,
  PROCESS_NOTES_WHERE,
  runDraftFloor,
  type DraftFloorIo,
  type PageBudget,
  type SkillHeld,
} from './draft-skill.js';
import { crewStateHome } from '../projects/state-home.js';
import { DEFAULT_PROJECT_ID } from '../projects/default-project.js';
import { runDirInsideRepo, snapshotDigest, snapshotRepo, type SnapshotFailureReason } from './repo-snapshot.js';
import { resolveInteractiveRoot } from './bridge-root.js';
import {
  groundingNarration,
  groundingRecord,
  resolveGroundingRepos,
  snapshotDirName,
  styleContract,
  type DocGroundingStore,
  type GroundingDecision,
  type GroundingRecord,
  type GroundingRepo,
} from './doc-grounding.js';
import type { CoreAdapter } from '../core/adapter.js';
import { draftPresetFor, sourcedDraftRefusal } from '../workflow-catalog/build-v2.js';
import { CATALOG_SEEDS } from '../workflow-catalog/catalog-data.js';
import type { ArtifactProposal, CoreEvent, ProposalShape, SessionView } from '../core/types.js';
import { awaitingHumanLine, describeStep, plannedUnitsOfRun, resyncRunUnits, ResyncGate, RunUnits } from './run-units.js';
import {
  acpFallbackLine,
  ungatedGateNote,
  unitDistributedLine,
  workerToolCallDeniedLine,
} from './council-outcome.js';
import { busSubscriberErrorReporter } from './bus-subscriber-errors.js';
import { emitOnBus, requireEngineBus, tapBus, type BusEvent } from '../core/bus.js';
import type { DocBindingStore } from './doc-binding.js';
import { recordLanding, type LandingRecordStore } from './landing-record.js';
import { chatMount, parseArtifactRef, UNFILED_MOUNT } from '../api/chat-context.js';
import { buildSourcePacket, PACKET_FILE_MAX_BYTES, packetClause, packetDirOf, packetLayout, type SourcePacket } from './source-packet.js';

// ── Vocabulary constants (interactive's, verbatim — src/service/events.js is the truth) ──────

export const INTERACTIVE_DOMAIN = 'wicked-interactive';
export const DOC_CREATED = 'wicked.interactive.doc.created';
export const DRAFT_COMPLETED = 'wicked.interactive.draft.completed';
export const STATUS_POSTED = 'wicked.interactive.status.posted';
/** interactive's announce of a landed version (`{document_id, project_id?, version, parent, kind, run_id?}`). */
export const VERSION_CREATED = 'wicked.interactive.version.created';
/** interactive ≥ the I1 contract: a `draft.completed` whose `expect_head` no longer held landed nothing. */
export const DRAFT_CONFLICT = 'wicked.interactive.draft.conflict';

/** Exact-type filter with a domain guard — no wildcard, one event type is the whole trigger. */
export const INTERACTIVE_BUS_FILTER = `${DOC_CREATED}@${INTERACTIVE_DOMAIN}`;

/** The producer identity stamped on every event crew's interactive seams emit (this module and
 *  edit-events.ts). Must appear in interactive's events.js ownership table for DRAFT_COMPLETED,
 *  EDIT_COMPLETED, and STATUS_POSTED — the additive vocabulary rows that are the only
 *  interactive changes Phase 7c is allowed. */
export const INTERACTIVE_PRODUCER = 'wi-crew';

/** Interactive's doc-name grammar (server.js DOC_NAME) — re-checked before any launch so a
 *  malformed document_id can't name a ledger key or a draft file path. Shared with the
 *  structural-edit seam (edit-events.ts), which guards the same identity. */
export const DOC_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * The doc-identity half of EVERY payload crew's interactive seams emit (acceptance finding F-045):
 * `document_id`, plus `project_id` when the document is project-bound. The bridge stamps
 * `project_id` on its own emits (DES-PROJECT-001 enrichment) and the studio files frames by it —
 * so a crew heartbeat carrying `document_id` alone was filed under the Unfiled mount while the
 * project-bound thread heard nothing and, 90 s later, told the user "the generation service may
 * be down" over a run that was executing. Shared by all four seams (draft/edit/chat/demo); an
 * unfiled doc keeps the field OFF — never a fabricated 'default'.
 */
export function docScope(
  documentId: string,
  projectId?: string | undefined,
): { document_id: string; project_id?: string } {
  return projectId !== undefined ? { document_id: documentId, project_id: projectId } : { document_id: documentId };
}

/** What every seam's `status.posted` payload carries (before `emitInteractive` stamps `ts`) — the
 *  produced side of the published `InteractiveStatusPosted` frame (wire-contract.test.ts). */
export interface SeamStatusPayload {
  document_id: string;
  project_id?: string;
  state: 'processing' | 'working' | 'asking' | 'complete' | 'error';
  message?: string;
  version?: number;
  /** The governed run this narration is about (wave 6, F-4R2-005): a skin keys narration per run
   *  and per unit instead of one undifferentiated thread. Absent on a pre-launch status. */
  run_id?: string;
  /** The unit (ord) the line narrates — the most recent engine frame's `ord`; absent before the
   *  first unit-scoped frame. */
  unit_ord?: number;
  /** crew#512: the document's repository grounding as data — on the ONE frame per draft launch that
   *  carries the "Grounded on …" narration (the published `InteractiveDocGrounding`). */
  grounding?: GroundingRecord;
}

/**
 * The `run_id` / `unit_ord` stamps every seam's narration and heartbeat carry (F-4R2-005): the run
 * the flight launched and the ord of the latest unit-scoped engine frame — so a repeated heartbeat
 * says which unit it is still waiting on, and a skin can render one council at a time.
 */
export function narrationStamps(flight: {
  runId?: string | undefined;
  narrationOrd?: number | undefined;
}): { run_id?: string; unit_ord?: number } {
  return {
    ...(flight.runId !== undefined ? { run_id: flight.runId } : {}),
    ...(flight.narrationOrd !== undefined ? { unit_ord: flight.narrationOrd } : {}),
  };
}

/** How long a seam waits for the proxy to record a document's create-time grounding binding when
 *  a create for the same project is still in flight (doc-grounding.ts `waitFor`): the bridge emits
 *  `doc.created` before it answers the create, so the bus can beat the record by a few ms. */
export const GROUNDING_BINDING_WAIT_MS = 3000;

// ── The workflow (workflows-as-data) ─────────────────────────────────────────────────────────

/**
 * The governed workflow that produces a first draft: the wicked-core built-in preset
 * `interactive-draft` (X-MIG M9, wicked-core#860; crew#935). Its one creator step plans, then
 * writes (crew#621: a separate neutral `outline` phase authored the whole deliverable in its
 * output, so the split was deleted rather than gated), and runs `wicked-garden-draft`, the document
 * quality floor. The engine owns the steps: it puts the PA's RISK rating (`pa-scope`) first, adds
 * its floor (`critique`, and more at higher bands), and judges the launch's declared deliverable on
 * the creator step (`LaunchOptions.deliverables`, written by THIS run). Crew registers no def for
 * it; its narration reads the run's planned units (`run-units.ts`). The preset always requires the
 * draft skill: a snapshot without it fails the run before the document work starts.
 */
export const INTERACTIVE_DRAFT_WORKFLOW = 'interactive-draft';

// ── Pure helpers (unit-tested without a bus or an engine) ─────────────────────────────────────

/** The doc-creation fields this seam acts on. */
export interface SourceDocCreated {
  documentId: string;
  brief: string;
  sourcePaths: string[];
  style: string;
  /** The crew project this doc is bound to. `undefined` = an UNFILED doc — a first-class path
   *  since DES-UX-001 slice U (wicked-studio, §6.2 + §8.4.1 probe 3): the Make→Document picker's
   *  Unfiled option creates through crew's synthesized `default` mount with NO project field,
   *  and this seam is the only answerer of its generation. Never fabricate 'default' here — the
   *  governed run is launched unfiled (CREW-UX-2 made `project_id: null` legitimate on the run
   *  DTO), not filed into a project that is a mount alias, not a membership target. */
  projectId?: string;
}

/**
 * Parse a bus frame into a {@link SourceDocCreated}, or `null` when it is not an actionable
 * `doc.created` (wrong type, non-`source` kind, missing/malformed document_id). `kind: "demo"`
 * and plain html docs are the assist loop's business, not this seam's. A missing `project_id`
 * is NOT a rejection: unfiled docs (DES-UX-001 slice U) are actionable with `projectId`
 * undefined — the earlier "unbound docs are the assist skill's solo business" gate is
 * superseded (nothing else answers a doc created through the default mount; BRIEF-UX-001 J3).
 */
export function parseSourceDocCreated(eventType: string, payload: unknown): SourceDocCreated | null {
  if (eventType !== DOC_CREATED) return null;
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (p['kind'] !== 'source') return null;
  const documentId = typeof p['document_id'] === 'string' ? p['document_id'] : '';
  if (!DOC_NAME.test(documentId)) return null;
  const brief = typeof p['brief'] === 'string' ? p['brief'] : '';
  const sourcePaths = Array.isArray(p['source_paths'])
    ? p['source_paths'].filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];
  const style = typeof p['style'] === 'string' && p['style'].length > 0 ? p['style'] : 'web';
  const projectId =
    typeof p['project_id'] === 'string' && p['project_id'].length > 0 ? p['project_id'] : undefined;
  return { documentId, brief, sourcePaths, style, ...(projectId !== undefined ? { projectId } : {}) };
}

/** Collapse whitespace/newlines to single spaces and cap length — the intent must stay a
 *  single line (the PTY seat runner refuses embedded newlines) and a pasted-novel brief must
 *  not balloon the worker prompt. Shared with the structural-edit seam. */
export function oneLine(text: string, cap: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > cap ? `${flat.slice(0, cap)}…` : flat;
}

/** A project's repo binding, resolved for a governed launch (CREW-UX-8). */
export interface ProjectRepo {
  /** The registered repo id — the verified registry identity behind `rootPath` (diagnostics
   *  only: deliberately NEVER passed to `launchRun` as `repoRef` — see {@link resolveProjectRepo}). */
  repoRef: string;
  /** The repo's root path — the SOURCE the launch-scoped snapshot is cloned/copied from
   *  (v4). Never handed to the worker directly: an unbound worker's boundary denies reads of
   *  it (wicked-core#294) — the grounding clause names the SNAPSHOT inside the inbox instead. */
  rootPath: string;
}

/**
 * Resolve the repo a project is bound to (CREW-UX-8): the project's first `crew.repo` member,
 * verified against the repo registry so a stale membership (repo deleted after attach) never
 * grounds the task in a path the registry no longer vouches for. `undefined` when the project
 * has no repo member, the registry no longer knows the ref, or the adapter cannot answer (old
 * addon, engine hiccup) — every one of those degrades to today's behavior: an ungrounded launch.
 *
 * NO LONGER THE SEAM'S GROUNDING RULE (acceptance finding F-046): "the first member" grounded a
 * brochure about wicked-studio on wicked-core. The draft and demo seams now resolve through
 * `doc-grounding.ts` `resolveGroundingRepos` — the repos NAMED on the create request, else the
 * ones the brief names, else the project's sole repo, else none (narrated). Kept exported for
 * diagnostics and its callers.
 *
 * WHY: a doc created under a repo-backed project used to launch its governed draft/revision
 * run with NO repo context at all, so the worker could not read the project's actual code and
 * generated placeholder content (operator report, wicked-studio project). Shared by the draft
 * and chat seams.
 *
 * WHY the result feeds a SNAPSHOT, never a binding and never a direct read path (the v4
 * design): the launch itself stays UNBOUND (no `repoRef`), even though the project verifiably
 * has one, because on a repoRef-bound run the worker's ACP tool-permission stream closes on
 * the FIRST call that needs a permission prompt, so the session dies before any work lands —
 * no write destination works, not the external inbox, not an in-repo path (wicked-core#293;
 * v2 of this seam tried both and the adversarial verifier killed each with run evidence).
 * v3 then handed the unbound worker the absolute `rootPath` to READ — but that rested on a
 * boundary-context-dependent premise: the "repo reads work" evidence came from BOUND runs,
 * and an UNBOUND worker's governance boundary is {sandbox, extraWriteRoots,
 * ~/.claude/plugins}, so its reads of the live repo root are governance-DENIED
 * (wicked-core#294). What an unbound worker can always read is the inbox the run already
 * writes to (write roots are readable, wicked-core#259) — so v4 grounds via a capped,
 * launch-scoped repo SNAPSHOT cloned into the inbox crew-side BEFORE the launch (see
 * repo-snapshot.ts), and the grounding clause names the snapshot. `rootPath` here is the
 * clone SOURCE only; `projectId` still passes on the launch — filing is unaffected.
 */
export async function resolveProjectRepo(
  adapter: CoreAdapter,
  projectId: string,
  log?: (message: string) => void,
): Promise<ProjectRepo | undefined> {
  try {
    const members = await adapter.projectMembers(projectId);
    const repoMember = members.find((m) => m.member_kind === 'crew.repo');
    if (repoMember === undefined) return undefined;
    const ref = repoMember.member_ref;
    const repo = (await adapter.listRepos()).find((r) => r.id === ref);
    if (repo === undefined) {
      log?.(
        `[interactive] project ${projectId} has repo member ${ref} but the registry does not — launching without repo context`,
      );
      return undefined;
    }
    return { repoRef: ref, rootPath: repo.root_path };
  } catch (err) {
    log?.(
      `[interactive] could not resolve project ${projectId}'s repo — launching without repo context: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return undefined;
  }
}

/** The longest snapshot path the grounding clause will carry. NOT a truncation cap — the
 *  clause embeds the path VERBATIM or not at all (see {@link groundablePath}): the snapshot
 *  sits at exactly one spelling, so a flattened/truncated path would ground the worker on a
 *  directory that does not exist (Copilot, crew#313). The budget exists for the PTY prompt
 *  length; a dest over it degrades the launch to ungrounded, honestly narrated. */
export const SNAPSHOT_PATH_MAX = 300;

/** `true` when a snapshot path can ride the grounding clause EXACTLY as spelled: single-line
 *  (the PTY seat runner refuses embedded newlines — and `oneLine`'s whitespace collapse would
 *  respell the path, so it is never applied to paths) and within the prompt budget. */
export function groundablePath(path: string): boolean {
  return path.length <= SNAPSHOT_PATH_MAX && !/[\n\r\t]/.test(path);
}

// ── The recall-prior-learnings clause (DES-MEM-FACETED-001 Phase 3) ───────────────────────────
//
// Phases 1+2 gave the worker's (read-only) estate MCP a faceted `memory.recall`: pass an `intent`
// of `{axis:value}` and it returns memories whose facets are a SUBSET of the intent,
// specificity-ranked. This phase makes the interactive workers USE it — a sibling to the grounding
// clause above: before starting, recall prior decisions/patterns for this work and build on them.
// Shared by all three interactive prompt builders (draft/chat/edit), like `oneLine` and `DOC_NAME`.

/** The facet axes a recall intent can carry. Every axis is OPTIONAL and only defined ones ride the
 *  clause — `memory.recall` matches on a subset, so a `{project}`-only intent is legitimate.
 *  `project` is the reliably-available axis threaded today; `cli`/`repo` are Phase 6. */
export interface RecallIntent {
  project?: string;
  cli?: string;
  repo?: string;
}

/** The non-empty subset of DEFINED axes for a recall intent, or `undefined` when no axis is set.
 *  Only defined axes are included, so `JSON.stringify` never emits `undefined`/`null` keys — the
 *  clause carries exactly the facets that were threaded. */
export function recallIntentObject(intent?: RecallIntent): Record<string, string> | undefined {
  if (intent === undefined) return undefined;
  const obj: Record<string, string> = {};
  if (intent.project !== undefined) obj['project'] = intent.project;
  if (intent.cli !== undefined) obj['cli'] = intent.cli;
  if (intent.repo !== undefined) obj['repo'] = intent.repo;
  return Object.keys(obj).length > 0 ? obj : undefined;
}

/** The recall clause (DES-MEM-FACETED-001 Phase 3): instruct the worker to call the read-only
 *  wicked-estate MCP `memory.recall` with the faceted intent BEFORE it starts, then ground its
 *  work in what returns. Empty (no axis) ⇒ `''` — omitted entirely, exactly like the grounding
 *  clause omits the snapshot fallback when there is no snapshot. SINGLE-LINE by contract (the PTY
 *  seat runner refuses embedded newlines; `JSON.stringify` of a flat string map never emits one). */
export function recallClause(intent?: RecallIntent): string {
  const intentObj = recallIntentObject(intent);
  if (intentObj === undefined) return '';
  // Governed seats use Garden's read-only estate client, not a registered estate MCP
  // server. Keep the example static: a project name is data, never shell source.
  return (
    `Before you start, recall relevant prior learnings and decisions for this work: call the ` +
    `wicked-estate MCP memory.recall tool with intent ${JSON.stringify(intentObj)} and a query ` +
    `describing the task. On a governed seat, run the supplied client from your working directory. Do not change to the skills folder. Run ` +
    `wicked-garden run scripts/_estate_client.py --readonly call '{"tool":"memory.recall","arguments":{"query":"task description","intent":{}}}' ` +
    `using the query and intent above as JSON data. Keep the run's store and scope. Ground your work in the result. ` +
    `An empty result is valid. If access is refused, report the refusal separately and stop that lookup. `
  );
}

/** The propose clause (DES-MEM-FACETED-001 write side): instruct the worker to record a reusable
 *  learning by calling the wicked-estate MCP `proposal.submit` tool. This is a SAFE write — the
 *  proposal lands in a review queue, inert (never recalled or applied) until an operator approves
 *  it, so it can never pollute anything. Unconditional (every worker may propose). SINGLE-LINE by
 *  contract (the PTY seat runner refuses embedded newlines). Provenance is stamped by the server
 *  from the run env, so the worker supplies only content/facets. */
export function proposeClause(): string {
  return (
    `For a reusable lesson, call wicked-estate MCP proposal.submit with kind_type "memory", ` +
    `payload {"content":"<the learning>","tier":"procedural"} and only the relevant facets, ` +
    `e.g. {"cli":"codex"} for a Codex quirk. NEVER include secrets, credentials, tokens, API keys, ` +
    `or personal data. This is the only permitted write to the read-only estate MCP. The proposal ` +
    `cannot be recalled, applied or shared as memory until a human approves it. Skip this if there ` +
    `is no lesson. Never fabricate one. `
  );
}

/**
 * The run's problem statement (the engine scopes it per phase and folds each phase's
 * instructions on top). Carries everything doc-specific: identity, brief, sources, style, and
 * the absolute path the finished HTML must land at.
 *
 * PRIMARY grounding (DES-GROUNDING-001 §3.3): every governed worker is now given the
 * wicked-estate MCP tools pointed at a code graph. This draft run is repo-LESS; when the project's
 * graph binding resolves it is passed on the launch and the tools span the project's indexed repos —
 * but for an UNFILED doc, or when `resolveProjectGraphBinding` returns null, the worker instead gets
 * whatever graph the run binds. A draft with a resolved subject researches it through the index
 * or its snapshot. A draft in a project with repositories but no resolved subject researches the
 * project's repositories. Only an unfiled draft, or one in a project without repositories, uses the
 * brief and explicitly supplied sources alone.
 *
 * FALLBACK — the file snapshot: when a launch-scoped repo snapshot was cloned into the inbox
 * (CREW-UX-8 v4), its path is named ONLY as a secondary/offline backup the worker uses if the
 * estate tools are unavailable — no longer the whole grounding mechanism. `snapshotDir` is
 * embedded VERBATIM — never flattened, never truncated (the snapshot exists at exactly this
 * path; Copilot, crew#313). The caller guards it with {@link groundablePath} BEFORE snapshotting
 * and omits it (the estate-tool clause still stands alone) when the path cannot ride.
 *
 * SINGLE-LINE by contract: the PTY seat runner refuses any embedded newline (FINDING-011), so
 * every fragment here stays on one line and the brief is flattened+capped by {@link oneLine}.
 */
export function draftProblem(
  doc: SourceDocCreated,
  outPath: string,
  snapshotDir?: string,
  intent?: RecallIntent,
  grounding?: DraftGrounding,
): string {
  const sources =
    doc.sourcePaths.length > 0
      ? `Source materials to read: ${doc.sourcePaths.join(', ')}.`
      : 'There are no source files — the brief alone is the spec.';
  const brief = doc.brief.length > 0 ? oneLine(doc.brief, 2000) : '(no brief provided)';
  // F-046: the SUBJECT — which repositories the document is about, stated before any tool clause,
  // so the worker never substitutes a sibling repository (the brochure-about-studio-drafted-from-
  // core outcome). Absent for an unfiled doc or a repo-less project.
  const subjects = grounding?.subjects ?? [];
  const subjectClause =
    subjects.length > 0
      ? `This document is ABOUT the ${subjects.length === 1 ? 'repository' : 'repositories'} ` +
        `${subjects.map((s) => s.name).join(', ')} — ground every product claim in ` +
        `${subjects.length === 1 ? 'that repository' : 'those repositories'} (never a sibling repository ` +
        `that happens to share the project), and say ${PROCESS_NOTES_WHERE} when something you need is not in reach. `
      : grounding?.unnamedAmong !== undefined && grounding.unnamedAmong > 1
        ? `The project has ${grounding.unnamedAmong} repositories and none was named for this document — do not ` +
          `present details from an arbitrary one as the subject's; where the brief refers to a specific ` +
          `repository, say ${PROCESS_NOTES_WHERE} that its source was not in reach. `
        : '';
  // The offline fallback: the subjects' snapshots when grounding resolved them (F-046), else the
  // legacy single snapshot dir a caller passed. Paths ride VERBATIM (Copilot, crew#313).
  const snapshots: Array<{ name: string | undefined; dir: string }> = subjects.flatMap((s) =>
    s.snapshotDir !== undefined ? [{ name: s.name, dir: s.snapshotDir }] : [],
  );
  if (snapshots.length === 0 && snapshotDir !== undefined) snapshots.push({ name: undefined, dir: snapshotDir });
  const fallback =
    snapshots.length === 0
      ? ''
      : snapshots.length === 1
        ? `If the estate tools are unavailable, fall back to the offline repository snapshot at ${snapshots[0]!.dir}` +
          `${snapshots[0]!.name !== undefined ? ` (${snapshots[0]!.name})` : ''} instead. `
        : `If the estate tools are unavailable, fall back to the offline repository snapshots at ` +
          `${snapshots.map((s) => `${s.dir} (${s.name})`).join(' and ')} instead. `;
  const hasSubject = subjects.length > 0 || snapshots.length > 0;
  const groundingClause = hasSubject || (grounding?.projectRepos ?? 0) > 0
    ? `Ground every claim in the indexed repositories via the wicked-estate MCP tools: ` +
      `SearchEntity to find relevant code and docs, FetchContent to read them, ContextBundle to gather ` +
      `related material, and RetrieveEntity/TraverseGraph to follow references. Research ${hasSubject ? 'the subject repositories' : 'across all bound repositories'} ` +
      `and use what those tools return, never placeholders. ` +
      fallback
    : 'Use the brief and supplied source materials as the sources. Repository research is out of scope because no subject repository was resolved. Review against the brief and supplied materials. Omit unsupported claims and report any missing evidence in the process notes. ';
  // The recall clause (DES-MEM-FACETED-001 Phase 3) sits right beside grounding; `''` when the
  // intent carries no axis, so an unfiled draft reads exactly as it did before this phase.
  const recall = recallClause(intent);
  const propose = proposeClause();
  return (
    `Produce the first draft of the wicked-interactive document "${doc.documentId}" ` +
    `(requested style: ${doc.style} — ${styleContract(doc.style)}). The user's brief: ${brief} ${sources} ` +
    `${subjectClause}${groundingClause}${recall}${propose}` +
    `The skills folder is read-only. Use the Write tool or an absolute path in Bash for all output. Write the draft to the path below and read it back for the self-check from that same absolute path. ` +
    `The finished draft MUST be written to exactly this absolute file path: ${outPath}`
  );
}

/** The subject-repo grounding a draft launch resolved (F-046): the repositories the document is
 *  about — each with the offline snapshot that landed for it, when one did — or, when the project
 *  has several repos and none was named, how many there were (the worker must not guess). */
export interface DraftGrounding {
  subjects: Array<{ name: string; snapshotDir?: string | undefined }>;
  unnamedAmong?: number | undefined;
  /** How many repositories the project has. With no subject, the worker researches these through the project graph. */
  projectRepos?: number | undefined;
}

/**
 * Deterministic bus idempotency key of ONE attempt's draft: a re-announce of the same run dedupes at the bus, while a
 * second attempt at the same document (a proposal's Try again, DES-CHAT-ARTIFACTS-001 §4.3) announces under its own key.
 * Before A3 the key was per document (`…:v1`), so the bus would have dropped a retry's landing as a duplicate.
 */
export function draftIdempotencyKey(documentId: string, projectId: string | undefined, runId: string): string {
  const partition = projectPartitionOf(projectId);
  // crew#809: the bus resolves a repeated key to the existing row, so a same-slug document in
  // ANOTHER project must announce under its own key or its draft.completed is silently dropped.
  return partition === '_unfiled'
    ? `crew:interactive.draft:${documentId}:${runId}`
    : `crew:interactive.draft:${documentId}:${partition}:${runId}`;
}

/** The handoff-ledger key of a proposal-bound attempt (one per run: a document may have several attempts), with the
 *  project partition like every draft key (crew#809). It starts `<doc>:` like every handoff key, so the doc↔run index
 *  and the delete sweep see it, and {@link isAnotherProjectsDraftKey} keeps another project's. */
export function boundAttemptKey(documentId: string, projectId: string | undefined, runId: string): string {
  return `${documentId}:attempt:${projectPartitionOf(projectId)}:${runId}`;
}

/** The folder of one proposal-bound attempt under the document's run directory: its deliverable, `sources/` and
 *  `records/`. A fresh one per attempt, and an earlier attempt's is removed before a new one starts. */
export function attemptDirName(runId: string): string {
  return `attempt-${runId}`;
}

/** What a proposal-bound launch adds to a draft (DES-CHAT-ARTIFACTS-001 §5.2, slice A3). */
export interface BoundDraft {
  documentId: string;
  /** `undefined` = Unfiled. */
  projectId?: string | undefined;
  brief: string;
  style: string;
  /** The derived run id: the launch's `sessionId`, so a retry can only adopt it. */
  runId: string;
  chatId: string;
  chatInstance: string | null;
  proposalId: string;
  /** Preserve the accepted card so its source-check promise reaches the engine. */
  shape?: ProposalShape;
  artifactRef: string;
  /** The chat's scope repositories it is grounded on — filed or Unfiled. */
  repos: GroundingRepo[];
  /** The stored code-graph binding; `null` = none. */
  graphDb: string | null;
  /** The card's two helpers, as the launch's roster. */
  clisJson: string;
  /** (crew#1751) The card's writer (its first helper): the launch's `primary`, so the creator steps land on it and the
   *  other helper is the distinct checker. */
  primary?: string | undefined;
  packet: SourcePacket;
  /** The document's head when the attempt started: the announce's `expect_head` (an interactive with the I1 contract
   *  lands nothing on a moved head and says `draft.conflict`). */
  base: number;
  actor?: string | undefined;
}

/** How a proposal-bound attempt ended, as the seam saw it. */
export type BoundOutcome = { kind: 'landed'; version: number } | { kind: 'failed'; reason: string };

// ── Per-project identity of a draft (crew#809) ────────────────────────────────────────────────
//
// A document slug is unique within ONE project (the bridge, its docs root and the slug grammar are
// all per project — review-events.ts partitions its rows the same way), so the draft leg's dedupe
// key, its idempotency key and its per-run directory carry the project too. An UNFILED document
// (no project, or the `default` mount alias) keeps the historical bare `<doc>` key and `<doc>/`
// directory — every ledger row written before this release is an unfiled-or-filed `<doc>` row,
// and only the unfiled ones are still consulted by that spelling: the subscription is live-only
// (no backlog replay), and a dead-lettered pre-upgrade frame never had a row to begin with.

/** The dedupe unit of the draft leg: one first draft per document PER PROJECT. `<doc>` when
 *  unfiled (legacy spelling), `<doc>:draft:<partition>` when filed — it starts `<doc>:` like every
 *  handoff key, so the doc↔run index and the delete sweep see it. */
export function draftHandoffKey(documentId: string, projectId?: string): string {
  const partition = projectPartitionOf(projectId);
  return partition === '_unfiled' ? documentId : `${documentId}:draft:${partition}`;
}

/** Is `key` a draft row of the name `documentId` that is NOT this document's — another project's
 *  (`<doc>:draft:<other partition>`), or, when THIS document is filed, the UNFILED document's bare
 *  `<doc>` row? The delete sweep keeps those: deleting one project's document must not make a
 *  same-named document elsewhere forget that it was drafted (the review seam's
 *  `isAnotherProjectsReviewKey`, for drafts; codex on crew#809 for the unfiled row). */
export function isAnotherProjectsDraftKey(key: string, documentId: string, projectId: string | undefined): boolean {
  const own = draftHandoffKey(documentId, projectId);
  if (key === own) return false;
  // A3: a proposal-bound attempt's row is this document's only when its partition is this project's.
  if (key.startsWith(`${documentId}:attempt:`)) return !key.startsWith(`${documentId}:attempt:${projectPartitionOf(projectId)}:`);
  if (key.startsWith(`${documentId}:draft:`)) return true;
  return key === documentId && own !== documentId; // the unfiled document's row, when this one is filed
}

/** The per-document directory under the draft root is `<mount>__<doc>`: the chat's mount, or `_unfiled` for
 *  Unfiled (including project id `default`). Studio's run↔thread binding accepts this grammar since
 *  wicked-studio#1277 (`src/interactive/runBinding.ts`), so same-named documents in different mounts have
 *  separate deliverables and snapshots. Proposal-bound attempts use `attempt-<run>` below that directory. */

/** wicked-studio's brand-learn scratch document (`src/theming/scratchDoc.ts`): a FIXED name, kind
 *  `source`, a FIXED brief, one per project, created so a theme learn has a workspace to land tokens
 *  in. It is never a document a person asked to have drafted — answering its creation with a
 *  governed run spent a council and a worker on a scratch pad (crew#811). Matched on the name AND
 *  the brief's fixed opening (codex: a person may legitimately name a document `brand-learn`). */
export const STUDIO_SCRATCH_DOC_NAME = 'brand-learn';
export const STUDIO_SCRATCH_DOC_BRIEF_PREFIX = 'Scratch document wicked-studio uses to learn brand themes';
export function isStudioScratchDoc(doc: { documentId: string; brief: string }): boolean {
  return doc.documentId === STUDIO_SCRATCH_DOC_NAME && doc.brief.trimStart().startsWith(STUDIO_SCRATCH_DOC_BRIEF_PREFIX);
}

// ── Durable per-doc ledger (replay-dedup across redelivery AND daemon restarts) ──────────────
//
// The ledger implementation now lives in ledger.ts (shared with the structural-edit seam);
// this leg keys it by DOCUMENT ID — one first draft per document lifetime. Re-exported here so
// the seam's public surface stays one module.

export { InteractiveHandoffLedger, type HandoffLedgerEntry } from './ledger.js';

/**
 * A3 (§5.3): give one attempt's inbox crew's copy of its source packet, in a fresh attempt folder. The document's run
 * folder is the trusted root (a writer can write only inside it, never rename it); everything below it, the attempt
 * folder included, is made and opened with A1's `beneath`, following no link at any component.
 */
export function writePacketCopy(runDir: string, attempt: string, packet: SourcePacket): void {
  const root = realpathSync(runDir);
  mkdirBeneath(root, attempt);
  for (const d of ['sources', 'records'] as const) {
    const st = (() => {
      try {
        return statBeneath(root, `${attempt}/${d}`);
      } catch {
        return null;
      }
    })();
    if (st === null) mkdirSync(join(root, attempt, d), { mode: 0o700 });
    if (statBeneath(root, `${attempt}/${d}`)?.isDirectory() !== true) throw new Error(`${attempt}/${d} is not a real folder`);
  }
  for (const f of packet.files) createBeneath(root, `${attempt}/${packetDirOf(f.name)}/${f.name}`, f.bytes, 0o600);
}

/** Remove one entry of the document's run folder (an attempt folder), never through a link: a link a writer put there
 *  is removed itself, never followed. Best effort: a leftover is a disk wart, never a correctness one. */
function removeEntry(runDir: string, name: string): boolean {
  let root: string;
  try {
    root = realpathSync(runDir);
  } catch {
    return true; // no run folder: nothing of the attempt is there
  }
  const p = join(root, name);
  try {
    const st = lstatSync(p);
    rmSync(p, st.isSymbolicLink() || !st.isDirectory() ? { force: true } : { recursive: true, force: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  try {
    lstatSync(p);
    return false; // still there
  } catch {
    return true;
  }
}

/** Remove the named attempts' folders under a document's run directory (A3): only attempts of THIS document's binding,
 *  so a same-named document elsewhere never loses its own. Returns the folders that could NOT be removed. */
export function removeAttemptDirs(runDir: string, runIds: readonly string[]): string[] {
  const left: string[] = [];
  for (const id of runIds) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) continue;
    if (!removeEntry(runDir, attemptDirName(id))) left.push(attemptDirName(id));
  }
  return left;
}

/** Drop an attempt's packet copy (crew keeps the canonical one); its deliverable stays for interactive to read. Best
 *  effort, never through a link (a writer could have replaced the attempt folder). */
export function removePacketCopy(runDir: string, attempt: string): void {
  let root: string;
  try {
    root = realpathSync(runDir);
    const st = lstatSync(join(root, attempt));
    if (st.isSymbolicLink() || !st.isDirectory()) return;
  } catch {
    return;
  }
  // Each folder on its own: one already gone never keeps the other.
  for (const d of ['sources', 'records']) {
    try {
      const p = join(root, attempt, d);
      const sd = lstatSync(p);
      rmSync(p, sd.isSymbolicLink() || !sd.isDirectory() ? { force: true } : { recursive: true, force: true });
    } catch {
      /* absent, or not removable: best effort */
    }
  }
}

/**
 * The first packet file whose bytes no longer match crew's record (missing, a link anywhere below the run folder, not
 * a regular file, not its recorded size), or an entry crew never put there, else `null`. Each read is bounded by the
 * recorded size and never blocks (a FIFO is refused).
 */
export function packetChanged(runDir: string, attempt: string, files: ReadonlyArray<{ name: string; sha256: string; bytes: number }>): string | null {
  let root: string;
  try {
    root = realpathSync(runDir);
  } catch {
    return files[0]?.name ?? null;
  }
  for (const f of files) {
    try {
      const { data } = readBeneath(root, `${attempt}/${packetDirOf(f.name)}/${f.name}`, f.bytes);
      if (data.length !== f.bytes || createHash('sha256').update(data).digest('hex') !== f.sha256) return f.name;
    } catch {
      return f.name;
    }
  }
  // Nothing extra: a file the writer added to records/ would otherwise be a citable "record".
  const want = new Set(files.map((f) => `${packetDirOf(f.name)}/${f.name}`));
  for (const d of ['sources', 'records'] as const) {
    const listed = (() => {
      try {
        return listBeneath(root, `${attempt}/${d}`, 4096);
      } catch {
        return null;
      }
    })();
    if (listed === null || listed.more) return `${d}/`;
    for (const n of listed.names) if (!want.has(`${d}/${n}`)) return `${d}/${n}`;
  }
  return null;
}

// ── The subscriber ────────────────────────────────────────────────────────────────────────────

/** Options for {@link startInteractiveDraftSubscriber}. */
export interface InteractiveDraftOptions {
  /** The bus db the daemon handed its engine (core/bus.ts); without one the seam does not arm. */
  dbPath?: string;
  /** Poll cadence, ms (default 2000; tests shorten it). */
  pollIntervalMs?: number;
  /** Heartbeat narration cadence while a run is in flight, ms (default 15000 — inside the
   *  UI's ~20s `status.requested` window so the canvas never reads frozen). */
  heartbeatMs?: number;
  /** Ledger file (default `~/.wicked-crew/interactive-draft-ledger.json`). */
  ledgerPath?: string;
  /** Root under which each launch gets its own per-run subdirectory (`<draftDir>/<docId>/`)
   *  holding the deliverable and, when grounded, the repo snapshot; only that subdirectory is
   *  declared as the run's extra write root (per-run isolation — Copilot, crew#313).
   *  Default `~/.wicked-crew/interactive-drafts`. */
  draftDir?: string;
  /** Seat roster JSON for the governed run (default: the production council roster).
   *  The functional-test harness passes a deterministic stub seat here. */
  clisJson?: string;
  /** The roster accessor used when `clisJson` is not set — the server wires the daemon's roster
   *  WITH crew's standing (`api/roster-standing.ts`, F-RECON-002/003) so a signed-out seat reaches
   *  the engine benched (`health {usable: false, reason}`) instead of being convened or elected. */
  roster?: () => unknown[];
  /** Does the daemon's PUBLISHED skills snapshot hold (and enable) a skill? Consulted ONCE at arm time
   *  for `wicked-garden-draft` (interactive/draft-skill.ts), only for the arm log line: the preset
   *  always runs the skill, and a snapshot without it fails the run before the document work starts (crew#935).
   *  Default: `() => false` (a caller without a skills runtime has no snapshot to hold anything). */
  skillHeld?: SkillHeld;
  /** crew#1145: the daemon's background skills ladder — the arm line waits for it. Absent = say it now. */
  skillsSettled?: Promise<unknown>;
  /** Repo-snapshot size budget in bytes (CREW-UX-8 v4; default ~200MB — see
   *  {@link snapshotRepo}). A repo over budget degrades the launch to ungrounded, narrated.
   *  Tests shrink it to exercise the degradation path without a 200MB fixture. */
  repoSnapshotMaxBytes?: number;
  /** Called after a launch that FILED the run into a project (doc.created carried
   *  `project_id`). The server wires this to the same post-commit half the launch route
   *  performs: tag the run in the live membership index + emit `wicked.crew.membership.attached`
   *  (the engine already attached the crew.run membership atomically with the launch). */
  onRunFiled?: (runId: string, projectId: string) => void;
  /** Called after every successful `adapter.launchRun()` with the run id and provenance detail
   *  (channel, actor from the create-time grounding binding). The server wires this to
   *  `recordRunLaunched` so subscriber-launched runs appear in the audit trail and run DTOs. */
  onRunLaunched?: (runId: string, detail: Record<string, unknown>) => void;
  /** The create-time doc → subject-repo bindings the proxy recorded (F-046, `doc-grounding.ts` —
   *  a `crew-grounding.json` sidecar beside the doc's `versions.json`); the server wires the
   *  daemon's shared instance. Absent = nothing was ever named on a create request: grounding falls
   *  back to the brief / sole-member rules. */
  groundingStore?: DocGroundingStore;
  /** The docs root a doc's workspace lives under — where the grounding sidecar is READ (F-046).
   *  Default: the shared default docs root under the state home; the server wires the per-project `interactiveRoot` setting through here, like the sibling seams.
   *  Only consulted when a `groundingStore` is wired. */
  resolveDocsRoot?: (projectId: string | undefined) => string;
  /** Injectable IO for the draft floor crew re-derives at finalize (crew#621/#504) — tests
   *  substitute the plugin root and the check's answer; the daemon passes nothing. */
  draftFloorIo?: DraftFloorIo;
  /** DES-CHAT-ARTIFACTS-001 §5.2 (A3): the durable bindings of chat-made documents. A `doc.created` for a bound document
   *  is never answered with a fresh random-id launch: it goes to {@link onBoundDocCreated}. */
  bindings?: DocBindingStore;
  /** Resolve a bound chat instance when its launch is recorded. */
  chatIdOf?: (chatId: string, instance: string | null) => string | null;
  /** A bound document's `doc.created` arrived (the normal path, or late): the daemon hands it to the proposal's one
   *  launcher per run id, which adopts the run its Go already started. */
  onBoundDocCreated?: (artifactRef: string, documentId: string) => Promise<void>;
  /** A bound attempt's outcome was recorded (landed, or failed with the reason). */
  onBoundOutcome?: (artifactRef: string, runId: string, outcome: BoundOutcome) => void;
  /** A6 / G12: where crew records, per run, the floor it measured on the announced file and the writer's notes (served
   *  on the document's checks read). Absent = nothing recorded. */
  landings?: LandingRecordStore;
  /** Diagnostics sink (default: console.error). */
  log?: (message: string) => void;
  /** Error-level logger for connection-fatal subscriber errors (the /diagnostics ring folds it); defaults to `log`. */
  logError?: (message: string) => void;
}

/** Handle for a running subscription. */
export interface InteractiveDraftSubscription {
  stop(): Promise<void> | void;
  /** The durable ledger (diagnostics / tests). */
  ledger: InteractiveHandoffLedger;
  /** Documents with a draft run currently in flight — the chat seam's per-doc serialization
   *  (CREW-UX-5 contract (c)) consults this so an iteration ask never races a first draft. */
  inFlightDocs(): string[];
  /** A3: launch a proposal-bound draft with its derived run id (the caller holds the run id's lock and has checked the
   *  engine). Resolves once the engine accepted the launch; throws when it did not (nothing launched). */
  launchBound(spec: BoundDraft): Promise<void>;
  /** Restore only a terminal observer for an already launched, human-held create, with no dispatch or bus writes. */
  watchHeld(view: SessionView, resolution: ArtifactProposal | null, adopt?: () => Promise<boolean>): Promise<boolean>;
  /** Clean up a held create whose terminal outcome was discovered during boot, while no observer was attached. */
  clearFinishedSnapshots(runId: string): void;
  /** A3: remove earlier attempts' folders of a bound document BEFORE a new attempt reads its base, so an announce of an
   *  earlier attempt still on the bus can no longer land (its file is gone). Throws when one could not be removed: the new
   *  attempt does not start. */
  fenceBound(documentId: string, runIds: readonly string[], mount: string): void;
  /** Read an earlier bound attempt's output without following any path through a link. */
  readBoundDraft(documentId: string, runId: string, mount: string): Buffer | null;
}

interface InFlight {
  documentId: string;
  /** The doc's project binding — stamped on every emit (F-045). Undefined = unfiled. */
  projectId?: string | undefined;
  outPath: string;
  /** The launch-scoped repo snapshots grounding this run (CREW-UX-8 v4; one per subject repo since
   *  F-046): each dest is tracked BEFORE its snapshot materializes (so a shutdown sweep can clear a
   *  half-made clone — Copilot round 2), dropped again when refused/degraded, and every one is
   *  removed on EVERY terminal path. */
  snapshotDirs: string[];
  /** Only a restored flight relies on persisted repository inputs. Recheck them at the point of use. */
  restoredRepos?: { refs: string[]; hash: string };
  /** The most recent real narration line (phase transitions overwrite it; the heartbeat repeats it). */
  narration: string;
  /** The governed run id (the in-flight map key), stamped on narration as `run_id` (F-4R2-005). */
  runId?: string | undefined;
  /** The ord of the latest unit-scoped engine frame, stamped on narration as `unit_ord`. */
  narrationOrd?: number | undefined;
  /** Undefined while the flight is a PRE-LAUNCH placeholder (registered before the snapshot
   *  await so `inFlightDocs()` reports the doc busy — Copilot round 2); set once the launch
   *  resolves. */
  heartbeat?: ReturnType<typeof setInterval> | undefined;
  /** What crew's re-derivation of the draft floor needs at finalize (crew#621/#504): the page
   *  budget the brief implied and the requested style, so the check runs with the same inputs the
   *  worker's clause named. */
  floor?: { budget: PageBudget; style: string } | undefined;
  /** The engine's own reason for the most recent failed unit (`stepFailed.detail`, a bounded
   *  excerpt of the worker/tool output). Carried so the terminal error status names WHY —
   *  crucially, the crew#311 deliverable-floor report, which says exactly which artifact was
   *  expected and what was found instead of "the run failed, inspect it via the API". */
  failureDetail?: string | undefined;
  /** A3: the proposal-bound attempt this flight is (its outcome is recorded on the document's binding), its attempt
   *  folder (the packet copy, checked against crew's hashes at landing), its records folder (a claims source for the
   *  floor) and the head it started from (the announce's `expect_head`). */
  bound?: { ref: string; runDir: string; attempt: string; attemptDir: string; files: Array<{ name: string; sha256: string; bytes: number }>; base: number; struck?: Array<{ token: string; reason: string }> } | undefined;
  /** The handoff-ledger key this flight was launched under (a bound attempt's own; else the document's draft key). */
  ledgerKey?: string | undefined;
}

/** The seam's durable state (handoff ledger + working dirs) follows the daemon's state home —
 *  the `--db` parent when configured, `~/.wicked-crew` otherwise (crew#353): an isolated
 *  daemon's interactive handoffs must not land in the operator's real home. */
function defaultStateDir(): string {
  return crewStateHome();
}

/** The council roster a launch carries when no `clisJson` override is set. F-RECON-002/003: the
 *  server injects `roster` — the daemon's roster WITH standing (`api/roster-standing.ts`), so
 *  `launchRun`'s `engineRosterJson` benches signed-out seats instead of convening (or electing)
 *  them. Without an injected accessor the adapter's own `launchRoster()` is asked (the same
 *  standing when the daemon wired it); the raw registry, resolved lazily through the adapter's
 *  class so this module never imports the native addon at runtime, is the last resort (unit tests
 *  pass `clisJson` and a fake adapter). */
function rosterOf(adapter: CoreAdapter, roster?: () => unknown[]): unknown[] {
  if (roster !== undefined) return roster();
  const own = (adapter as unknown as { launchRoster?: () => unknown[] }).launchRoster;
  if (typeof own === 'function') return own.call(adapter);
  return (adapter.constructor as unknown as { roster(): unknown[] }).roster();
}

/**
 * Arm the seam (it registers nothing: the run is the engine's `interactive-draft` preset), open a durable
 * `wicked.interactive.doc.created` subscription, and answer each `kind: "source"` creation
 * with a governed run that ends in `wicked.interactive.draft.completed`.
 *
 * Graceful degradation mirrors `startQeGateSubscriber`: a missing wicked-bus package or an
 * unopenable db LOGS and returns `null` — the daemon must still boot on a machine whose bus is
 * broken; interactive's assist loop remains the (always-available) fallback answerer.
 */
export async function startInteractiveDraftSubscriber(
  adapter: CoreAdapter,
  opts: InteractiveDraftOptions = {},
): Promise<InteractiveDraftSubscription | null> {
  const log = opts.log ?? ((m: string) => console.error(m));

  // This seam reads and writes the bus through the engine that holds it (wicked-core#631,
  // core/bus.ts). Checked here so a bus no engine holds disables the seam before anything is armed.
  let busDbPath: string;
  try {
    busDbPath = requireEngineBus(opts.dbPath);
  } catch (err) {
    log(
      `[interactive-draft] has no bus${
        opts.dbPath !== undefined ? ` at ${opts.dbPath}` : ''
      } — governed drafting disabled: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }

  // The workflow is the engine's built-in `interactive-draft` preset (crew#935): nothing to
  // register. It always runs the draft skill, so the arm line says whether the published snapshot
  // holds it — without it the engine fails each run before the document work starts, naming the fix.
  logDraftSkillArmLine(INTERACTIVE_DRAFT_WORKFLOW, opts.skillHeld, opts.skillsSettled, log);

  const ledger = new InteractiveHandoffLedger(
    opts.ledgerPath ?? join(defaultStateDir(), 'interactive-draft-ledger.json'),
  );
  const draftDir = opts.draftDir ?? join(defaultStateDir(), 'interactive-drafts');
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const groundingStore = opts.groundingStore;
  const resolveDocsRoot = opts.resolveDocsRoot ?? (() => resolveInteractiveRoot(null));
  const inFlight = new Map<string, InFlight>(); // runId → live state (pre-launch placeholders included)
  // runId → the run's planned units (crew#935). Opened BEFORE the launch: the engine announces the
  // first plan (`unitPlanned`) while `launchRun` is still in flight, before the flight is recorded.
  const unitsByRun = new Map<string, RunUnits>();
  // Documents whose run is terminal but whose FINALIZE is still running — the draft floor's
  // re-derivation and the announce (codex on crew#725). The doc must stay BUSY across that window:
  // `inFlightDocs()` is what serializes the chat seam's asks (CREW-UX-5 contract (c)), and a floor
  // that takes seconds — up to its 120 s bound — would otherwise let an iteration ask launch
  // against the placeholder while the first draft was still being judged.
  // Keyed by the per-project handoff key (crew#809: two projects finalizing the same slug must not
  // clear each other's marker); the VALUE is the document id `inFlightDocs()` reports.
  const finalizing = new Map<string, string>();
  /** A3: runs whose finalize (floor, announce) is under way: a redelivered terminal frame is not an orphan's. */
  const finalizingRuns = new Set<string>();
  const unverifiedHolds = new Set<string>();
  let closed = false; // set by stop(): a handler mid-snapshot must never launch after shutdown

  /** Emit onto interactive's vocabulary as the `wi-crew` producer. Never throws into the
   *  caller: narration/announce failures are logged — a lost status line must not kill the
   *  subscription, and a duplicate draft emit (its key already on the bus) is the idempotency key WORKING. */
  async function emitInteractive(
    type: string,
    payload: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<boolean> {
    try {
      await emitOnBus(busDbPath, {
        event_type: type,
        domain: INTERACTIVE_DOMAIN,
        subdomain: type === DRAFT_COMPLETED ? 'generation' : 'status',
        payload: { ts: new Date().toISOString(), ...payload },
        producer_id: INTERACTIVE_PRODUCER,
        ...(idempotencyKey !== undefined ? { idempotency_key: idempotencyKey } : {}),
      });
      return true;
    } catch (err) {
      log(
        `[interactive-draft] emit ${type} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /** Every `status.posted` this seam emits is typed as the published frame's payload (codex on
   *  crew#506: the wire type at the real boundary, not a detached alias) — `emitInteractive` adds `ts`. */
  function emitStatus(payload: SeamStatusPayload): Promise<boolean> {
    return emitInteractive(STATUS_POSTED, { ...payload });
  }

  function narrate(flight: InFlight, message: string): void {
    flight.narration = message;
    emitStatus({
      ...docScope(flight.documentId, flight.projectId),
      state: 'working',
      message,
      ...narrationStamps(flight),
    });
  }

  function endFlight(runId: string): InFlight | undefined {
    const flight = inFlight.get(runId);
    if (flight) {
      if (flight.heartbeat !== undefined) clearInterval(flight.heartbeat);
      inFlight.delete(runId);
    }
    unitsByRun.delete(runId);
    return flight;
  }

  // Retention is opt-in by proof. An older tree whose two ancestors are shared, writable by others
  // or owned by someone else keeps its ordinary shutdown cleanup. Never change permissions in place.
  function privateSnapshots(runDir: string): boolean {
    try {
      const base = realpathSync(draftDir);
      const run = statBeneath(base, basename(runDir));
      const repos = statBeneath(base, `${basename(runDir)}/repos`);
      const uid = process.getuid?.();
      return !!run?.isDirectory() && !!repos?.isDirectory() && run.uid === uid && repos.uid === uid
        && ((run.mode | repos.mode) & 0o022) === 0 && ((run.mode & 0o077) === 0 || (repos.mode & 0o077) === 0);
    } catch {
      return false;
    }
  }

  // Only this run's snapshots. Never recurse through a swapped repos/ link or delete other entries.
  function clearRepos(ref: string, names: string[]): void {
    const parsed = parseArtifactRef(ref);
    if (!parsed) return;
    const root = `${parsed.mount}__${parsed.doc}`;
    try {
      const base = realpathSync(draftDir);
      if (!statBeneath(base, root)?.isDirectory()) return;
      const repos = join(base, root, 'repos');
      const st = lstatSync(repos);
      if (st.isSymbolicLink()) { rmSync(repos); return; }
      if (!st.isDirectory()) return;
      for (const name of names) rmSync(join(repos, name), { recursive: true, force: true });
      if ((st.mode & 0o077) === 0) rmdirSync(repos); // only if empty
    } catch (err) {
      if (!['ENOENT', 'ENOTEMPTY'].includes((err as NodeJS.ErrnoException).code ?? '')) log('[interactive-draft] could not clear the repository snapshots');
    }
  }

  function clearFinishedSnapshots(runId: string): void {
    const hit = opts.bindings?.attemptOf(runId);
    if (!hit || hit.attempt.op === 'refine' || !hit.attempt.outcome || !hit.binding.repos.length
      || hit.binding.attempts.at(-1)?.runId !== runId || opts.bindings?.busy(hit.binding.ref)
      || [...inFlight.values()].some((f) => f.documentId === hit.binding.doc && f.projectId === (hit.binding.projectId ?? undefined))) return;
    const taken = new Set<string>();
    clearRepos(hit.binding.ref, hit.binding.repos.map((r) => snapshotDirName({ repoRef: r.id, name: r.name, rootPath: r.rootPath }, taken)));
  }

  /** CREW-UX-8 v4: the repo snapshots are launch-scoped — remove them on EVERY terminal path
   *  (success, no-file, emit-failure, run failure/cancel) so the inbox never accretes dead
   *  clones. Best-effort: a leftover snapshot is a disk-space wart, never a correctness one. */
  function removeSnapshots(flight: InFlight): void {
    const dirs = flight.snapshotDirs;
    flight.snapshotDirs = [];
    if (flight.bound && dirs.length) {
      clearRepos(flight.bound.ref, dirs.map((dir) => basename(dir)));
      return;
    }
    const parents = new Set<string>();
    for (const dir of dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
        log(`[interactive-draft] removed repo snapshot ${dir}`);
        parents.add(dirname(dir));
      } catch (err) {
        log(
          `[interactive-draft] could not remove repo snapshot ${dir}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    // The per-run `repos/` parent held nothing but this run's snapshots — it goes too, so the
    // inbox never accretes empty shells.
    for (const parent of parents) {
      if (basename(parent) !== 'repos') continue;
      try {
        rmSync(parent, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  }

  /** A3: record a proposal-bound attempt's outcome on its document's binding (the first outcome counts), then tell the
   *  daemon (release, retry proposal, `landing_failed` on the run). */
  function reportBound(flight: InFlight, runId: string, outcome: BoundOutcome): void {
    if (flight.bound === undefined) return;
    if (opts.bindings?.setOutcome(flight.bound.ref, runId, outcome) !== true) return;
    try {
      opts.onBoundOutcome?.(flight.bound.ref, runId, outcome);
    } catch (err) {
      log(`[interactive-draft] recording the outcome of run ${runId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Terminal-event fold: turn the governed run's own events into interactive narration, and
   *  close the loop with `draft.completed` when the run lands. */
  const foldEvent = (event: CoreEvent): void => {
    const runId = typeof event.session === 'string' ? event.session : undefined;
    if (runId === undefined) return;
    const planned = unitsByRun.get(runId);
    if (planned?.observe(event) === true) return;
    const flight = inFlight.get(runId);
    if (flight === undefined) {
      // A3 (§6.2): a proposal-bound run this process holds no flight for (a restart lost it, and the boot reconcile
      // could not see it end in time) still ends its attempt: released, Try again offered. Never relaunched.
      if ((event.type === 'sessionCompleted' || event.type === 'sessionFailed' || event.type === 'runCancelled') && opts.bindings !== undefined && !finalizingRuns.has(runId)) {
        const hit = opts.bindings.attemptOf(runId);
        // A refine's attempt is the chat seam's (it holds that flight, and settles its own orphan the same way).
        if (hit !== null && hit.attempt.op !== 'refine' && hit.attempt.outcome === undefined && hit.attempt.emittedAt === undefined) {
          const terminal = event.type === 'sessionFailed' ? 'The run failed. ' : event.type === 'runCancelled' ? 'The run was stopped. ' : '';
          // The retry card says what to do next: a chat the restart ended offers no Try again.
          const reason = unverifiedHolds.delete(runId)
            ? terminal + 'The original draft could not be verified after restart'
            : 'interrupted by a restart';
          const outcome: BoundOutcome = { kind: 'failed', reason };
          if (opts.bindings.setOutcome(hit.binding.ref, runId, outcome)) {
            clearFinishedSnapshots(runId);
            try {
              opts.onBoundOutcome?.(hit.binding.ref, runId, outcome);
            } catch (err) {
              log(`[interactive-draft] recording the outcome of run ${runId} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      }
      return;
    }
    // F-4R2-005: every narration line and heartbeat from here carries the run id and the ord of the
    // latest unit-scoped frame (`narrationStamps`), so a skin keys the thread per run and per unit.
    flight.runId ??= runId;
    if (typeof event.ord === 'number') flight.narrationOrd = event.ord;

    // Narration ladder (#user-feedback 2026-08-14): the heartbeat repeats the LATEST line, and
    // the interactive transcript dedups consecutive repeats — so the more the line ADVANCES with
    // the run's real events, the more the thread reads as progress instead of a stuck echo.
    //
    // The steps are the engine's (crew#935): the preset's creator, the PA's `pa-scope` first and
    // the floor's additions, as the run's `unitPlanned` frames announce them. A deterministic tool
    // unit has no seat, so its council and routing frames are not narrated.
    const units = planned ?? new RunUnits();
    const ordOf = (e: CoreEvent): number => (typeof e.ord === 'number' ? e.ord : 0);

    if (event.type === 'councilConvened') {
      const ord = ordOf(event);
      if (units.isTool(ord)) return;
      const seats = Array.isArray(event.clis) ? event.clis.length : 0;
      // "0-seat council" reads like a bug — generic phrasing whenever clis is missing or empty
      // (Copilot, #269).
      const council = seats > 0 ? `a ${seats}-seat council` : 'a council';
      narrate(
        flight,
        units.isWriter(ord)
          ? `Convening ${council} to pick who plans and writes the draft…`
          : `Convening ${council} to pick who runs ${units.idAt(ord)}…`,
      );
      return;
    }

    if (event.type === 'unitDistributed') {
      const ord = ordOf(event);
      if (units.isTool(ord)) return;
      // One helper narrates the frame by `routingMethod` (S5 `teamed` = "Routed …", a recorded
      // council = "Council picked …" honest about its benched seats, F-4R2-007).
      narrate(flight, unitDistributedLine(event, `for ${units.idAt(ord)}`));
      return;
    }

    if (event.type === 'unitDispatched') {
      const ord = ordOf(event);
      const id = units.idAt(ord);
      narrate(
        flight,
        units.isWriter(ord)
          ? `Crew phase ${units.position(ord)}: planning and writing the draft (${id})…`
          : units.isEvaluator(ord)
            ? `Crew phase ${units.position(ord)}: reviewing the draft (${id})…`
            : `Crew phase ${units.position(ord)}: ${describeStep(id)}…`,
      );
      return;
    }

    // A preset run can pause for a person (the plan approval of a high-risk ask, crew#935): say so
    // and where to answer, rather than repeat the last working line. A plan edited at that gate can
    // drop or reorder pending units, so the fold is re-read from the run when it resumes.
    if (event.type === 'awaitingHuman') {
      narrate(flight, awaitingHumanLine(event, runId, units));
      return;
    }
    if (event.type === 'resumed') {
      if (planned !== undefined) resync.hold(runId, resyncRunUnits(adapter, runId, planned));
      return;
    }

    if (event.type === 'toolInvoked') {
      const tools = Array.isArray(event.tools) ? [...new Set(event.tools)].join(', ') : '';
      if (tools) narrate(flight, `Worker is using ${tools} on your document…`);
      return;
    }

    if (event.type === 'unitOutputCaptured') {
      narrate(flight, `${units.idAt(ordOf(event))} finished — the governance gate is reviewing it…`);
      return;
    }

    if (event.type === 'gateDecided' && event.allow === true) {
      const ord = ordOf(event);
      // The gate's approval is not the file check: a plan revised mid-run can move which creator
      // carries the deliverable (codex r7 on #938), so the line claims no verification — crew's
      // finalize re-derives the file before anything lands.
      narrate(
        flight,
        units.isWriter(ord)
          ? 'Gate approved the draft — crew checks the file before it lands…'
          : `Gate approved ${units.idAt(ord)} — moving on…`,
      );
      return;
    }

    // Wave 6 — the honest gate (F-7R2-005): a unit NOTHING gated must read as UNGATED in the thread,
    // never as approved; the engine says so on `gateEvaluated.ungated` and names the missing layers.
    if (event.type === 'gateEvaluated') {
      const ord = typeof event.ord === 'number' ? event.ord : 0;
      const note = ungatedGateNote(event);
      if (note !== null) {
        narrate(flight, `Gate for ${units.idAt(ord)}: ${note}`);
      }
      // (wicked-core judge fallback) A gate judged by a fallback seat says so in the thread, in the engine's words.
      const fallback = judgeFallbackLabel(event as { assurance?: unknown });
      if (fallback !== null) narrate(flight, `Gate for ${units.idAt(ord)}: ${fallback}`);
      return;
    }

    // Wave 6 — the fenced worker (F-7R2-012): a seat that tried to push or open a PR itself was
    // refused; the thread names who, what, and that delivery belongs to the run's deliver phase.
    if (event.type === 'workerToolCallDenied') {
      narrate(flight, workerToolCallDeniedLine(event));
      return;
    }

    if (event.type === 'acpFallback') {
      narrate(flight, acpFallbackLine(event));
      return;
    }

    if (event.type === 'sessionCompleted') {
      endFlight(runId);
      // The doc stays busy until the floor and the announce are done (codex on crew#725).
      finalizing.set(draftHandoffKey(flight.documentId, flight.projectId), flight.documentId);
      finalizingRuns.add(runId);
      // The announce awaits the bus writer; a throw is logged, as a synchronous one was.
      finalize(flight, runId)
        .catch((err: unknown) =>
          log(`[interactive-draft] finalizing run ${runId} failed: ${err instanceof Error ? err.message : String(err)}`),
        )
        .finally(() => {
          finalizing.delete(draftHandoffKey(flight.documentId, flight.projectId));
          finalizingRuns.delete(runId);
        });
      return;
    }

    if (event.type === 'stepFailed') {
      // Remember the engine's own reason (crew#311): the terminal status below reads far better
      // as "the draft file was never written" than as "inspect it via the API".
      const detail = typeof event.detail === 'string' ? event.detail.trim() : '';
      if (detail.length > 0) flight.failureDetail = detail;
      return;
    }

    if (event.type === 'sessionFailed' || event.type === 'runCancelled') {
      endFlight(runId);
      removeSnapshots(flight); // the failure path cleans its snapshots too (CREW-UX-8 v4)
      ledger.recordFailure(flight.ledgerKey ?? draftHandoffKey(flight.documentId, flight.projectId));
      const why =
        flight.failureDetail !== undefined ? ` Reason: ${oneLine(flight.failureDetail, 600)}` : '';
      emitStatus({
        ...docScope(flight.documentId, flight.projectId),
        state: 'error',
        message:
          `The crew run answering this document ${event.type === 'runCancelled' ? 'was cancelled' : 'failed'} ` +
          `(run ${runId}).${why} Inspect it via the crew API (GET /api/v1/runs/${runId}); the assist loop can still take over.`,
      });
      if (flight.bound !== undefined) removePacketCopy(flight.bound.runDir, flight.bound.attempt);
      reportBound(flight, runId, {
        kind: 'failed',
        reason: `${event.type === 'runCancelled' ? 'the run was stopped' : 'the run failed'}${flight.failureDetail !== undefined ? `: ${oneLine(flight.failureDetail, 300)}` : ''}`,
      });
      log(`[interactive-draft] run ${runId} for doc ${flight.documentId} ended: ${event.type}`);
    }
  };
  const resync = new ResyncGate(foldEvent);
  const offCoreEvents = adapter.onEvent((event: CoreEvent) => resync.deliver(event));

  async function finalize(flight: InFlight, runId: string): Promise<void> {
    const { documentId, projectId, outPath } = flight;
    let ok = false;
    try {
      ok = existsSync(outPath) && statSync(outPath).size > 0;
    } catch {
      ok = false;
    }
    if (!ok) {
      // The run is terminal — its grounding snapshots are done serving reads.
      removeSnapshots(flight);
      ledger.recordFailure(flight.ledgerKey ?? draftHandoffKey(documentId, projectId));
      emitStatus({
        ...docScope(documentId, projectId),
        state: 'error',
        message: `The crew run completed but produced no draft file at ${outPath} (run ${runId}).`,
      });
      if (flight.bound !== undefined) removePacketCopy(flight.bound.runDir, flight.bound.attempt);
      reportBound(flight, runId, { kind: 'failed', reason: 'the run finished without writing the draft file' });
      log(`[interactive-draft] run ${runId} completed but ${outPath} is missing/empty`);
      return;
    }
    // A3 (§5.3): the source packet the run was given is checked against the hashes crew holds before anything lands —
    // a changed or missing file fails the landing (the reviewing step was told to check them too).
    if (flight.bound !== undefined) {
      const proof = flight.restoredRepos;
      if (proof && await snapshotDigest(draftDir, runId, proof.refs, flight.snapshotDirs, opts.repoSnapshotMaxBytes) !== proof.hash) {
        const reason = 'The repository snapshot changed after restart';
        removeSnapshots(flight);
        removePacketCopy(flight.bound.runDir, flight.bound.attempt);
        ledger.recordFailure(flight.ledgerKey ?? draftHandoffKey(documentId, projectId));
        emitStatus({ ...docScope(documentId, projectId), state: 'error', message: `${reason}.` });
        reportBound(flight, runId, { kind: 'failed', reason });
        return;
      }
      const changed = packetChanged(flight.bound.runDir, flight.bound.attempt, flight.bound.files);
      if (changed !== null) {
        removeSnapshots(flight);
        ledger.recordFailure(flight.ledgerKey ?? draftHandoffKey(documentId, projectId));
        emitStatus({
          ...docScope(documentId, projectId),
          state: 'error',
          message: `The draft was not landed: its source file ${changed} changed during the run (run ${runId}), so crew cannot vouch for what it was made from.`,
        });
        removePacketCopy(flight.bound.runDir, flight.bound.attempt);
        reportBound(flight, runId, { kind: 'failed', reason: `the source packet changed during the run (${changed})` });
        return;
      }
    }
    let floorRecords: string | null = null;
    if (flight.bound !== undefined && opts.bindings !== undefined) {
      try {
        floorRecords = mkdtempSync(join(tmpdir(), 'crew-floor-records-'));
        for (const f of flight.bound.files) {
          if (packetDirOf(f.name) !== 'records') continue;
          writeFileSync(join(floorRecords, f.name), opts.bindings.packetBytes(flight.bound.ref, f.name), { mode: 0o600, flag: 'wx' });
        }
      } catch (err) {
        log(`[interactive-draft] run ${runId}: crew's copy of the records for the floor failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // THE DRAFT FLOOR (crew#621 / crew#504): the document's own verdict, re-derived by crew from
    // the artifact before it is published — the same `wicked-garden-draft` self-check the worker
    // was told to run, on the same inputs (hence BEFORE the snapshots go: the claims scan traces
    // every number and URL to them). A breach fails the draft naming the rule; a floor that could
    // not run is published with that said, never rounded to a pass. Every run is held to it: the
    // preset always runs the skill, and a snapshot without it fails the run (crew#935).
    const floorVerdict = await runDraftFloor(
      outPath,
      flight.floor?.budget ?? { pages: null, exact: false, source: 'unknown' },
      // A3: the packet's records are a claims source too (the run briefs, documents and attachments a figure may cite),
      // read from crew's OWN copy of exactly the verified files, never the writable inbox.
      [...flight.snapshotDirs, ...(floorRecords !== null ? [floorRecords] : [])],
      // A6: the writer's notes.json beside the draft is required and valid, and the run's own id never in the document.
      { ...(flight.floor !== undefined ? { style: flight.floor.style } : {}), notes: notesPathOf(outPath), runId },
      opts.draftFloorIo ?? {},
    );
    removeSnapshots(flight);
    if (floorRecords !== null) rmSync(floorRecords, { recursive: true, force: true });
    // The packet served its last read: crew keeps the canonical copy, the inbox keeps only the deliverable.
    if (flight.bound !== undefined) removePacketCopy(flight.bound.runDir, flight.bound.attempt);
    log(`[interactive-draft] run ${runId} draft floor: ${floorVerdict.verdict} — ${floorVerdict.summary}`);
    if (floorVerdict.verdict === 'fail') {
      ledger.recordFailure(flight.ledgerKey ?? draftHandoffKey(documentId, projectId));
      emitStatus({
        ...docScope(documentId, projectId),
        state: 'error',
        message:
          `The draft did not meet the document floor, so it was not landed on the canvas (run ${runId}). ` +
          `${floorVerdict.breaches.join(' ')} The file crew checked is at ${outPath}; ask again — ` +
          `the brief's hard constraints are part of the deliverable, not a preference.`,
      });
      reportBound(flight, runId, { kind: 'failed', reason: `the draft did not meet the document floor: ${oneLine(floorVerdict.breaches.join(' '), 300)}` });
      return;
    }
    if (floorVerdict.verdict === 'unverified' || floorVerdict.verdict === 'unavailable') {
      // Disclosed, not silently passed: the reader is told which floor could not be re-derived.
      emitStatus({
        ...docScope(documentId, projectId),
        state: 'working',
        message: `Draft floor: ${floorVerdict.summary}.`,
      });
    }
    // ADR-0019 D5: announce by path — the service reads the file itself, so a large draft
    // never rides the bus payload. The deterministic key makes a re-announce a no-op (the key resolves to the existing row).
    // A3: the bound attempt is announced: from here only a landing (`version.created`) or a refusal ends it. Marked
    // BEFORE the emit, so a restart in between is reconciled against the document's head (`server.ts`).
    // An attempt that already has an outcome (recorded some other way meanwhile) is never announced after it.
    if (flight.bound !== undefined && opts.bindings?.attemptOf(runId)?.attempt.outcome !== undefined) {
      log(`[interactive-draft] run ${runId}: its attempt already has an outcome — not announced`);
      return;
    }
    if (flight.bound !== undefined) opts.bindings?.markEmitted(flight.bound.ref, runId);
    // A6 / G12: what crew checked on exactly this file (the floor, its page count, the writer's notes), by run: the checks
    // read finds it through the version interactive records this run on.
    recordLanding(
      opts.landings,
      {
        ref: flight.bound?.ref ?? `${projectId ?? UNFILED_MOUNT}/${documentId}`,
        runId,
        outPath,
        notesPath: notesPathOf(outPath),
        floor: floorVerdict,
        ...(flight.bound?.struck !== undefined ? { struck: flight.bound.struck } : {}),
      },
      log,
    );
    const emitted = await emitInteractive(
      DRAFT_COMPLETED,
      // `run_id` (DES §12): which attempt this draft is; interactive ≥ the I1 contract records it on the version. A bound
      // attempt also says the head it started from (`expect_head`): that contract lands nothing on a moved head.
      { ...docScope(documentId, projectId), html_path: outPath, run_id: runId, ...(flight.bound !== undefined ? { expect_head: flight.bound.base } : {}) },
      draftIdempotencyKey(documentId, projectId, runId),
    );
    if (!emitted) {
      // The bus refused the announce: the draft exists on disk but never reached
      // the service. Fail HONEST — leaving the ledger row launched-but-never-closed would
      // silently eat every replay of this doc (the launch gate is `ledger.has`).
      ledger.recordFailure(flight.ledgerKey ?? draftHandoffKey(documentId, projectId));
      emitStatus({
        ...docScope(documentId, projectId),
        state: 'error',
        message:
          `Crew finished the draft but could not announce it on the bus (run ${runId}); ` +
          `the draft file is at ${outPath}. Inspect the crew daemon log.`,
      });
      reportBound(flight, runId, { kind: 'failed', reason: 'crew could not announce the draft on the bus' });
      log(`[interactive-draft] draft.completed emit FAILED for doc ${documentId} (run ${runId}) — recorded as failure`);
      return;
    }
    ledger.recordEmitted(flight.ledgerKey ?? draftHandoffKey(documentId, projectId));
    emitStatus({
      ...docScope(documentId, projectId),
      state: 'complete',
      message: 'First draft is in — landing it on the canvas now. Click any block to refine it.',
    });
    log(`[interactive-draft] draft.completed emitted for doc ${documentId} (run ${runId})`);
  }

  async function handleDocCreated(event: BusEvent): Promise<void> {
    const doc = parseSourceDocCreated(event.event_type, event.payload);
    if (doc === null) return;
    const where = doc.projectId !== undefined ? ` (project ${doc.projectId})` : ' (unfiled)';

    // crew#811: studio's theme-learning scratch pad is not a drafting request.
    if (isStudioScratchDoc(doc)) {
      log(
        `[interactive-draft] doc ${doc.documentId}${where} is wicked-studio's brand-learn scratch document — ` +
          `no draft run is launched for it (crew#811)`,
      );
      return;
    }

    // A3: a document a chat proposal made is never answered with a fresh random-id launch. Its Go recorded the binding
    // BEFORE the create, so the trigger finds it and hands the document to the proposal's one launcher per run id,
    // which adopts the run Go already started (or starts the one a lost trigger never did).
    const boundRef = `${chatMount(doc.projectId) ?? UNFILED_MOUNT}/${doc.documentId}`;
    if (opts.bindings?.get(boundRef) != null) {
      log(`[interactive-draft] doc ${doc.documentId}${where} was made by a chat proposal — its launcher answers it`);
      // Not awaited: the launcher waits for Go's own launch (the run id's lock), which must not hold up other documents.
      void (opts.onBoundDocCreated?.(boundRef, doc.documentId) ?? Promise.resolve()).catch((err: unknown) =>
        log(`[interactive-draft] doc ${doc.documentId}${where}: its proposal's launcher failed: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }

    // Replay-dedup: the ledger is the durable gate (redelivery after crash/restart), the
    // in-flight scan the live one (redelivery inside a single process lifetime). Keyed per
    // PROJECT (crew#809): the same slug in another project is another document.
    const key = draftHandoffKey(doc.documentId, doc.projectId);
    if (ledger.has(key)) {
      log(`[interactive-draft] doc ${doc.documentId}${where} already answered (run ${ledger.get(key)?.runId}) — replay ignored`);
      return;
    }
    for (const f of inFlight.values()) {
      if (f.documentId === doc.documentId && f.projectId === doc.projectId) return;
    }
    await launchDraft(doc, randomUUID(), key, undefined);
  }

  /**
   * One draft launch: the plain path (a random run id, the doc's create-time grounding) and a proposal-bound one (A3:
   * the derived run id, the chat's scope repositories and graph, the card's helpers, the source packet). Throws when
   * nothing was launched.
   */
  async function launchDraft(doc: SourceDocCreated, runId: string, key: string, bound: BoundDraft | undefined): Promise<void> {

    // Per-run ISOLATION (Copilot, crew#313): every launch gets its OWN subdirectory holding
    // both the deliverable and (when grounded) the repo snapshot, and declares ONLY that
    // subdirectory as its extra write root below. Declaring the shared draftDir wholesale let
    // any draft worker read/write every other run's deliverable AND every other project's
    // snapshot — cross-project exposure through the governance boundary itself.
    // NOT created here (Copilot round 2): runDir is only mkdir'd after the snapshot helper's
    // containment check has ruled the location safe — see the pre-launch mkdir below.
    const ref = parseArtifactRef(`${chatMount(doc.projectId) ?? UNFILED_MOUNT}/${doc.documentId}`);
    if (ref === null) throw new Error('the draft names an invalid document mount');
    const runDir = join(draftDir, `${ref.mount}__${doc.documentId}`);
    // A3: a proposal-bound attempt works in its own folder: its deliverable and packet never share a name with an
    // earlier attempt's (or a same-named document's in another project, once that attempt ended).
    const attemptDir = bound !== undefined ? join(runDir, attemptDirName(runId)) : runDir;
    const outPath = join(attemptDir, `${doc.documentId}-v1.html`);

    // PRE-LAUNCH placeholder (Copilot round 2): the awaits below (repo resolution, snapshot)
    // open a window in which this doc has no `inFlight` entry — so the chat seam's `isDocBusy`
    // saw it idle (double-launch race) and stop()'s sweep could not find a half-made snapshot.
    // Register the flight FIRST; every exit path below (refusal, shutdown, launch failure)
    // must endFlight() it.
    const flight: InFlight = {
      documentId: doc.documentId,
      projectId: doc.projectId,
      outPath,
      snapshotDirs: [],
      narration: 'Crew run launched — working on your draft…',
      floor: { budget: pageBudgetFor(doc.brief, doc.style), style: doc.style },
      ledgerKey: key,
      ...(bound !== undefined
        ? { bound: { ref: bound.artifactRef, runDir, attempt: attemptDirName(runId), attemptDir, files: bound.packet.files.map((f) => ({ name: f.name, sha256: f.sha256, bytes: f.bytes.length })), base: bound.base, struck: bound.packet.struck } }
        : {}),
    };
    inFlight.set(runId, flight);
    const workflow = draftPresetFor(bound?.shape?.card, bound?.shape?.option);
    // Older engines can default an unknown workflow to plain drafting: refuse before any work or files start.
    if (workflow === 'interactive-draft-sourced') {
      // (crew#1445) The scope's effective preset must be the built-in, or a saved shadow that keeps its checks.
      const reason = await sourcedDraftRefusal(adapter, doc.projectId, workflow);
      if (reason !== null) {
        endFlight(runId);
        emitStatus({ ...docScope(doc.documentId, doc.projectId), state: 'error', message: reason });
        throw new Error(reason);
      }
    }

    // F-046: WHICH repositories is this document about? The create request's `repo_ref(s)` (the
    // proxy recorded them, keyed by this doc — waited for, bounded, when the create is still
    // answering), else the ones the brief names, else the project's sole repo, else NONE. Never
    // the project's first member: that grounded a brochure about wicked-studio on wicked-core.
    // Unbound docs are never repo-grounded (the proxy refuses a repo on an Unfiled create).
    let decision: GroundingDecision | undefined;
    // The sidecar sits beside the doc; a refused partition (bridge-root.ts) throws here and the
    // frame goes unanswered — fail closed, like the sibling seams' docs-root reads. An UNFILED doc
    // reads its binding too (studio#302): the proxy records the create's seat choice and
    // provenance under the default mount, and only the repo grounding is project-only.
    const binding =
      groundingStore !== undefined && bound === undefined
        ? await groundingStore.waitFor(
            resolveDocsRoot(doc.projectId),
            doc.documentId,
            doc.projectId ?? DEFAULT_PROJECT_ID,
            GROUNDING_BINDING_WAIT_MS,
          )
        : undefined;
    const docClisJson = bound?.clisJson ?? binding?.clis_json;
    const docChannel = bound !== undefined ? 'studio' : binding?.channel;
    const docActor = bound?.actor ?? binding?.actor;
    if (bound !== undefined) {
      // DES §5.2: a chat-made document is grounded on the chat's scope repositories, filed OR Unfiled (the accepted
      // record is what lifted the Unfiled rule at the create).
      decision = { repos: bound.repos, source: 'named', missing: [], ambiguous: [], memberCount: bound.repos.length };
    } else if (doc.projectId !== undefined) {
      decision = await resolveGroundingRepos(adapter, doc.projectId, doc.brief, binding?.repo_refs, log);
    }

    emitStatus({
      ...docScope(doc.documentId, doc.projectId),
      state: 'processing',
      message: 'A governed crew picked up your brief — planning the draft…',
    });

    // The snapshots happen crew-side, AFTER the pickup narration (a big clone must not starve
    // the UI's silence budget) and BEFORE launchRun: <runDir>/repos/<name> sits inside the run's
    // OWN declared extra write root, so the unbound worker can read it (write roots are readable,
    // wicked-core#259) even though the live repo root is boundary-denied (wicked-core#294) —
    // and NO OTHER run can (per-run isolation, Copilot crew#313). An unsnapshotable repo (over
    // budget, unreadable, clone+copy failed) degrades HONESTLY: the subject is still NAMED in the
    // task, a visible per-cause note lands on the thread, and the full reason in the log.
    // The inbox must never sit inside ANY registered repository (codex on crew#506): it is the
    // worker's extra write root, so a draft dir configured inside a checkout hands the unbound
    // worker write access to live source whatever the run is about — the per-repo dest-overlap
    // check below covers only the repo being snapshotted. Refuse BEFORE anything is created.
    let inside: string | null;
    try {
      inside = await runDirInsideRepo(adapter, runDir);
    } catch (err) {
      // Unresolvable (EACCES/ELOOP — plain ENOENT is walked past) = unprovable = refused, WITH a
      // user-facing status naming the cause before the frame dead-letters (Copilot on crew#506).
      endFlight(runId);
      const why = err instanceof Error ? err.message : String(err);
      const message =
        `Crew refused to draft this document: the configured draft directory (${draftDir}) could not be verified ` +
        `against the registered repositories (${why}). Fix the path or its permissions, then replay the request.`;
      emitStatus({ ...docScope(doc.documentId, doc.projectId), state: 'error', message });
      log(`[interactive-draft] doc ${doc.documentId}: REFUSING launch — run dir ${runDir} unverifiable: ${why}`);
      throw new Error(message);
    }
    if (inside !== null) {
      endFlight(runId);
      const message =
        `Crew refused to draft this document: the configured draft directory (${draftDir}) overlaps the ` +
        `registered repository ${inside}, so launching would give the worker write access inside live source. ` +
        `Point the crew draft directory outside every registered repository, then replay the request.`;
      emitStatus({ ...docScope(doc.documentId, doc.projectId), state: 'error', message });
      log(`[interactive-draft] doc ${doc.documentId}: REFUSING launch — run dir ${runDir} is inside repo ${inside}`);
      throw new Error(message);
    }

    const snapshotted: GroundingRepo[] = [];
    const subjects: DraftGrounding['subjects'] = [];
    const taken = new Set<string>();
    for (const repo of decision?.repos ?? []) {
      const dest = join(runDir, 'repos', snapshotDirName(repo, taken));
      if (!groundablePath(dest)) {
        // The PATH itself cannot ride the grounding clause (too long for the PTY prompt
        // budget, or multi-line) — and a truncated spelling would name a nonexistent dir, so
        // the snapshot is SKIPPED before any clone happens (Copilot, crew#313).
        emitStatus({
          ...docScope(doc.documentId, doc.projectId),
          state: 'working',
          message: `snapshot path for ${repo.name} too long to hand to the worker — drafting without its snapshot`,
        });
        log(
          `[interactive-draft] doc ${doc.documentId}: snapshot dest ${dest} cannot ride the grounding clause — no snapshot for ${repo.repoRef}`,
        );
        subjects.push({ name: repo.name });
        continue;
      }
      // Track the dest BEFORE the await (Copilot round 2): stop() during the clone must be able
      // to sweep the half-made snapshot through the placeholder flight.
      flight.snapshotDirs.push(dest);
      const snap = await snapshotRepo(repo.rootPath, dest, { maxBytes: opts.repoSnapshotMaxBytes, log, privateDraft: bound !== undefined });
      if (snap.ok) {
        snapshotted.push(repo);
        subjects.push({ name: repo.name, snapshotDir: dest });
        continue;
      }
      flight.snapshotDirs = flight.snapshotDirs.filter((d) => d !== dest); // nothing landed — snapshotRepo cleans its partials
      if (snap.reason === 'dest-overlap') {
        // FAIL CLOSED (Copilot round 2): the configured draft dir places this run's write
        // root inside the live repository (or the repo is registered at the inbox). An
        // "ungrounded" launch would still hand the unbound worker read/write access to
        // live repo content through `extraWriteRoots: [runDir]` — so the launch is REFUSED
        // outright: no mkdir, no run, no ledger row. The status names the CONFIG problem;
        // the thrown error dead-letters the frame, replayable after the config is fixed.
        endFlight(runId);
        removeSnapshots(flight); // whatever sibling subjects already landed
        const message =
          `Crew refused to draft this document: the configured draft directory (${draftDir}) ` +
          `overlaps the project's repository (${repo.rootPath}), so launching would give the ` +
          `worker write access inside the live repo. Point the crew draft directory outside ` +
          `every registered repository, then replay the request.`;
        emitStatus({
          ...docScope(doc.documentId, doc.projectId),
          state: 'error',
          message,
        });
        log(
          `[interactive-draft] doc ${doc.documentId}: REFUSING launch — draft dir ${draftDir} overlaps repo ${repo.rootPath} (dest-overlap)`,
        );
        throw new Error(message);
      }
      // Per-cause operator message (Copilot, crew#313): "too large" was previously
      // claimed for EVERY failure — a deleted repo is not a large one. (`dest-overlap`
      // is handled above: it refuses the launch instead of degrading.)
      const because: Record<Exclude<SnapshotFailureReason, 'dest-overlap'>, string> = {
        'too-large': 'repository too large to snapshot',
        'root-unreadable': 'repository path is missing or unreadable',
        'dest-unclearable': 'a stale snapshot could not be cleared',
        'copy-failed': 'repository snapshot failed (clone and copy both errored)',
      };
      emitStatus({
        ...docScope(doc.documentId, doc.projectId),
        state: 'working',
        message: `${because[snap.reason]} (${repo.name}) — drafting without its snapshot`,
      });
      log(
        `[interactive-draft] doc ${doc.documentId}: repo ${repo.rootPath} could not be snapshotted (${snap.reason}) — no snapshot for ${repo.repoRef}`,
      );
      subjects.push({ name: repo.name });
    }
    // The thread hears WHERE this draft is grounded and WHY (F-046 follow-up) — or, for a
    // multi-repo project whose document named nothing, how to name one next time.
    // crew#512: the same facts as DATA — recorded beside the doc first (a skin that refetches the
    // docs list on this frame finds it there), then on the narration frame itself. The record is
    // written even when there is no line to say (a repo-less project): the list still answers.
    if (decision !== undefined && (doc.projectId !== undefined || bound !== undefined)) {
      const record = groundingRecord(decision, snapshotted);
      if (groundingStore !== undefined && doc.projectId !== undefined) {
        try {
          groundingStore.recordGrounding(resolveDocsRoot(doc.projectId), doc.documentId, doc.projectId, record);
        } catch (err) {
          log(
            `[interactive-draft] doc ${doc.documentId}: grounding record not written beside the doc (${err instanceof Error ? err.message : String(err)}) — the thread still hears it`,
          );
        }
      }
      const line = groundingNarration(decision, snapshotted, 'draft');
      if (line !== null) {
        emitStatus({ ...docScope(doc.documentId, doc.projectId), state: 'working', message: line, grounding: record });
      }
    }

    // The existing private binding gets just the digest. No new snapshot, permission or worker-visible proof.
    const snapshotHash = bound && bound.repos.length > 0
      ? await snapshotDigest(draftDir, runId, bound.repos.map((r) => r.repoRef), flight.snapshotDirs, opts.repoSnapshotMaxBytes)
      : undefined;

    // Shutdown gate (Copilot round 2): stop() may have run during the awaits above — its sweep
    // already dropped the placeholder, but a clone can re-materialize files after that rm, and
    // a launch must never start once the subscriber detached from the engine's events.
    if (closed) {
      endFlight(runId);
      removeSnapshots(flight);
      log(`[interactive-draft] doc ${doc.documentId}: subscriber stopped before launch — abandoned (a replay retries)`);
      // A bound launch reports it: its proposal stays accepting, and Go again resumes the same identity.
      if (bound !== undefined) throw new Error('the daemon is stopping; nothing was launched');
      return;
    }

    // Containment is settled (any repo overlap refused above) — the run's write root may exist.
    mkdirSync(runDir, { recursive: true });
    let packetLine = '';
    if (bound !== undefined) {
      // A3: an earlier attempt's folder goes first (its deliverable can never pass this attempt's floor, and an
      // announce of it still on the bus can no longer land: its file is gone), then this attempt gets crew's copy of its
      // packet, through no link (§5.3).
      try {
        // (CreateLauncher fenced the earlier attempts before it read the base; this repeats it, idempotently, and clears
        // what an earlier try of THIS attempt left if the engine refused it: Go again starts from a fresh folder.)
        const left = removeAttemptDirs(runDir, (opts.bindings?.get(bound.artifactRef)?.attempts ?? []).map((a) => a.runId));
        if (left.length > 0) throw new Error(`an earlier attempt's folder could not be removed (${left.join(', ')})`);
        writePacketCopy(runDir, attemptDirName(runId), bound.packet);
      } catch (err) {
        endFlight(runId);
        removeSnapshots(flight);
        const message = `Crew could not give this draft its sources: ${err instanceof Error ? err.message : String(err)}.`;
        emitStatus({ ...docScope(doc.documentId, doc.projectId), state: 'error', message });
        throw new Error(message);
      }
      packetLine = ' ' + packetClause(attemptDir, bound.packet, PROCESS_NOTES_WHERE);
    }

    // Resolve the project's graph BEFORE the launch, never indexing (a refresh is
    // `wicked-estate index` per member, bounded by its index budget EACH (#1481) — doing that inside a launch turns
    // "start a draft" into an unannounced multi-repo job). Missing or stale degrades to no
    // binding and the run proceeds exactly as before; the graph is a bonus, never a gate.
    //
    // The decision is RECORDED on both outcomes, like the API launch path (`api/routes.ts`).
    // "this draft sees the project" and "this draft sees nothing, because X" are equally facts
    // about what the run could observe, and the second is the one someone needs when a worker
    // reports that a sibling repo does not exist. An unexpected failure degrades the same way,
    // but says so — a silent `catch(() => null)` would make a broken binding indistinguishable
    // from a project that simply has no graph yet.
    let projectGraphBinding: ProjectGraphBinding | null = null;
    if (bound !== undefined) {
      // The stored graph binding (DES §5.2), but only for a document filed into a project (W24): `projectGraph` is the
      // PROJECT's graph and the adapter refuses it on a run filed nowhere. An Unfiled document's binding holds its chat's
      // repo graph, which this repo-less launch cannot take; it drafts from its repository snapshot and packet.
      projectGraphBinding = bound.graphDb !== null && doc.projectId !== undefined ? { dbPath: bound.graphDb } : null;
    } else if (doc.projectId !== undefined) {
      const decision = await resolveProjectGraphBinding(adapter, doc.projectId, undefined).catch(
        (err: unknown) => ({
          binding: null,
          reason:
            `the project graph binding could not be resolved ` +
            `(${err instanceof Error ? err.message : String(err)}). ` +
            `This repo-less run gets no code graph.`,
        }),
      );
      projectGraphBinding = decision.binding;
      log(`run ${runId}: ${decision.reason}`);
    }
    // A6: an earlier run's notes beside this deliverable never stand in for this run's (the floor requires this run's).
    rmSync(notesPathOf(outPath), { force: true });
    if (bound !== undefined) opts.bindings?.markLaunching(bound.artifactRef, runId, snapshotHash, packetLayout(bound.packet));
    try {
      unitsByRun.set(runId, new RunUnits()); // before the launch: its first plan is announced during it
      await adapter.launchRun({
        // DES-MEM-FACETED-001 Phase 3: thread the doc's project as the recall intent's `project`
        // axis (the reliably-available axis on this seam). An unfiled doc leaves it undefined, so
        // the clause is omitted. Phase 6: thread cli/repo (no single cli is in scope here — the
        // launch carries the whole council roster via `clisJson`, not one assigned seat).
        problem:
          draftProblem(
            doc,
            outPath,
            undefined,
            doc.projectId !== undefined ? { project: doc.projectId } : undefined,
            decision !== undefined
              ? {
                  subjects,
                  projectRepos: decision.memberCount,
                  ...(decision.source === 'none' ? { unnamedAmong: decision.memberCount } : {}),
                }
              : undefined,
          ) +
          // The quality floor's inputs (draft-skill.ts): the preset's steps always run the skill.
          ' ' +
          draftQualityClause(
            outPath,
            pageBudgetFor(doc.brief, doc.style),
            [...subjects.flatMap((s) => (s.snapshotDir !== undefined ? [s.snapshotDir] : [])), ...(bound !== undefined ? [join(attemptDir, 'records')] : [])],
            { style: doc.style, notes: notesPathOf(outPath), runId, repoGrounded: subjects.length > 0 || (decision?.memberCount ?? 0) > 0 },
          ) +
          packetLine,
        sessionId: runId,
        clisJson: docClisJson ?? opts.clisJson ?? JSON.stringify(rosterOf(adapter, opts.roster)),
        ...(bound?.primary !== undefined ? { primary: bound.primary } : {}),
        workflow,
        // A project-bound doc's governed draft is FILED (P7 gate DEFECT-1): the engine attaches
        // the crew.run membership atomically with the launch, so the run shows up in the
        // project's activity feed instead of floating unattributed. An UNFILED doc (DES-UX-001
        // slice U — created through the default mount with no project field) launches with the
        // key OMITTED: an unfiled governed run (project_id: null on the DTO, CREW-UX-2) — never
        // a fabricated 'default' membership.
        ...(doc.projectId !== undefined ? { projectId: doc.projectId } : {}),
        // A project-filed run sees the PROJECT's graph, like any other (verification
        // found this seam launching filed but unbound). These launches are repo-LESS,
        // which is exactly the case that gets a graph where it previously got none.
        ...(projectGraphBinding !== null ? { projectGraph: projectGraphBinding } : {}),
        // CREW-UX-8: deliberately NO `repoRef`, even when the project has one — a repoRef-bound
        // run's tool-permission stream closes on the first prompt-needing call, so no write
        // destination works (wicked-core#293) — and NO live-repo path in the task either: the
        // unbound boundary denies those reads (wicked-core#294). The grounding clause in
        // `problem` names the in-inbox snapshot instead; this ONE launch shape serves all docs.
        // The task text names `outPath` (inside runDir) as the deliverable, which sits OUTSIDE
        // the unit's sandbox — on the wrapped-CLI path the boundary denied that exact write and
        // failed the run AFTER the draft was produced (crew#263, run eed69dfa). Declare the
        // run's OWN subdirectory — never the shared draftDir (Copilot, crew#313: the wholesale
        // declaration let one project's worker read another's snapshot and deliverables) — so
        // the engine widens the boundary by exactly this run's inbox (validated launch-side,
        // wicked-core#259).
        extraWriteRoots: [runDir],
        // THE DELIVERABLE FLOOR (crew#311): the draft file IS the deliverable, so the run is
        // not done until it exists. Without this the engine's substance floor is the only
        // check on this unbound run, and it passes a worker whose Write was denied as long as
        // ~200 characters of narration came first — the exact reproducer shape. The floor
        // phase FAILS the run naming this path; `finalize` below stays as the belt-and-braces
        // check for a run that never reaches the floor at all.
        requireDeliverables: [outPath],
      });
    } catch (err) {
      unitsByRun.delete(runId);
      if (bound !== undefined) opts.bindings?.clearLaunching(bound.artifactRef, runId);
      // A launch that never happened keeps no flight and no snapshot (a replayed frame
      // re-registers and re-snapshots fresh).
      endFlight(runId);
      removeSnapshots(flight);
      // The 'processing' status is already on the thread — close it out honestly so the
      // canvas never sits in an in-between state on a launch that went nowhere.
      const reason = err instanceof Error ? err.message : String(err);
      emitStatus({
        ...docScope(doc.documentId, doc.projectId),
        state: 'error',
        message: `Crew could not start a run for this document: ${reason}. The assist loop can still take over.`,
      });
      // DELIBERATELY no ledger write: only an answered doc earns a row, so an operator can
      // replay the dead-lettered doc.created after fixing the daemon and get a real retry.
      // Re-throw so the bus (maxRetries 0) dead-letters the frame — visible, replayable,
      // and incapable of hot-looping.
      throw err;
    }
    // Record AFTER the launch resolved: a failed launch leaves no ledger row, so a replayed
    // delivery retries. The crash window between launch and this write is the reason the
    // draft emit ALSO carries a deterministic idempotency key.
    ledger.recordLaunch(key, runId);
    if (bound !== undefined) opts.bindings?.markLaunched(bound.artifactRef, runId);
    if (closed) {
      // stop() ran while the engine was accepting the launch: its sweep already dropped the
      // placeholder and the snapshot, and the engine's workers die with the daemon — the
      // ledger row above is what keeps a post-restart redelivery from double-launching.
      return;
    }
    if (doc.projectId !== undefined) opts.onRunFiled?.(runId, doc.projectId);
    const launchChatId = bound !== undefined ? opts.chatIdOf!(bound.chatId, bound.chatInstance) : null;
    opts.onRunLaunched?.(runId, {
      deliver: 'none', // crew#762: a document draft publishes a document, it never delivers a PR
      ...(docChannel !== undefined ? { channel: docChannel } : {}),
      ...(docActor !== undefined ? { actor: docActor } : {}),
      // A3 (DES §5.2 "Filing"): the run is filed under the chat, and says which proposal and artifact it is.
      ...(bound !== undefined ? { ...(launchChatId !== null ? { chatId: launchChatId } : {}), proposalId: bound.proposalId, artifactRef: bound.artifactRef } : {}),
    });

    // Upgrade the placeholder to a live flight: the heartbeat starts once the run exists.
    flight.heartbeat = setInterval(() => {
      // Repeat the last real narration so the ~20s status.requested window is always fed,
      // even mid-phase when the engine is quiet.
      emitStatus({
        ...docScope(flight.documentId, flight.projectId),
        state: 'working',
        message: flight.narration,
        ...narrationStamps(flight),
      });
    }, heartbeatMs);
    // Do not keep the daemon alive for narration alone.
    flight.heartbeat.unref?.();
    log(`[interactive-draft] doc ${doc.documentId} → governed run ${runId} (draft → ${outPath})`);
  }

  const sub = await tapBus({
    dbPath: busDbPath,
    filter: INTERACTIVE_BUS_FILTER,
    // Live triggers only: replaying a bus backlog would answer docs whose drafts the assist
    // loop long since produced. History reconciliation belongs to the state plane, not here.
    pollIntervalMs: opts.pollIntervalMs ?? 2000,
    // Our own ledger + idempotency key are the dedupe; a bus-level retry of a failed launch
    // would double-launch precisely because the ledger row is only written on success.
    handler: (event: BusEvent) => handleDocCreated(event),
    onError: busSubscriberErrorReporter({
      describe: (err, event) =>
        `[interactive-draft] handler error on event ${String(event?.event_id ?? '?')}: ${err.message}`,
      log,
      logError: opts.logError,
      pollIntervalMs: opts.pollIntervalMs ?? 2000,
    }),
  });

  // A3 (§6.2): a bound attempt's outcome is its LANDING, not the run's end: interactive's `version.created` for the
  // document after crew's announce (an interactive with the I1 contract also names the run; an older one is matched by
  // the document and its `generated` kind, as only one attempt per document is ever live), or its `draft.conflict`.
  async function handleLanding(event: BusEvent): Promise<void> {
    const bindings = opts.bindings;
    if (bindings === undefined || (event.event_type !== VERSION_CREATED && event.event_type !== DRAFT_CONFLICT)) return;
    const p = (typeof event.payload === 'object' && event.payload !== null ? event.payload : {}) as Record<string, unknown>;
    const documentId = typeof p['document_id'] === 'string' ? p['document_id'] : '';
    if (!DOC_NAME.test(documentId)) return;
    const projectId = typeof p['project_id'] === 'string' && p['project_id'] !== '' ? p['project_id'] : null;
    const runIdP = typeof p['run_id'] === 'string' && p['run_id'] !== '' ? p['run_id'] : null;
    const b = bindings.get(`${projectId ?? UNFILED_MOUNT}/${documentId}`);
    if (b === null) return;
    const version = typeof p['version'] === 'number' ? p['version'] : null;
    const ts = typeof p['ts'] === 'string' ? Date.parse(p['ts']) : NaN;
    const a = b.attempts.find((x) =>
      x.outcome === undefined && x.emittedAt !== undefined &&
      (runIdP !== null
        ? x.runId === runIdP
        // An interactive before the I1 contract names no run: only a generated version past the attempt's base, made
        // after crew announced it (a delayed event from before cannot settle it), is its landing.
        : event.event_type === VERSION_CREATED && p['kind'] === 'generated' && version !== null && version > x.base &&
          !Number.isNaN(ts) && ts >= x.emittedAt));
    if (a === undefined) return;
    const outcome: BoundOutcome = event.event_type === VERSION_CREATED
      ? { kind: 'landed', version: version ?? 0 }
      : { kind: 'failed', reason: `the document changed while it was being drafted (it was at v${String(p['expect_head'] ?? '?')}, now v${String(p['actual_head'] ?? '?')}), so nothing landed` };
    if (!bindings.setOutcome(b.ref, a.runId, outcome)) return;
    log(`[interactive-draft] run ${a.runId} for ${b.ref}: ${outcome.kind === 'landed' ? `landed v${outcome.version}` : outcome.reason}`);
    try {
      opts.onBoundOutcome?.(b.ref, a.runId, outcome);
    } catch (err) {
      log(`[interactive-draft] recording the outcome of run ${a.runId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const landingTap = opts.bindings === undefined
    ? null
    : await tapBus({
        dbPath: busDbPath,
        filter: 'wicked.interactive.**@wicked-interactive',
        pollIntervalMs: opts.pollIntervalMs ?? 2000,
        handler: (event: BusEvent) => handleLanding(event),
        onError: busSubscriberErrorReporter({
          describe: (err, event) => `[interactive-draft] landing handler error on event ${String(event?.event_id ?? '?')}: ${err.message}`,
          log,
          logError: opts.logError,
          pollIntervalMs: opts.pollIntervalMs ?? 2000,
        }),
      }).catch((err: unknown) => {
        log(`[interactive-draft] could not watch landings (bound drafts settle at the next restart): ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });

  // Recreate the exact launch inputs from Crew's durable records only. The worker's inbox (even its
  // MANIFEST) is writable. Never trust it as a source of expected hashes, or refresh a source at boot.
  async function restoreHeld(view: SessionView, resolution: ArtifactProposal | null): Promise<boolean> {
    const { session } = view;
    const runId = session.id;
    const bindings = opts.bindings;
    const hit = bindings?.attemptOf(runId);
    if (closed || landingTap === null || bindings === undefined || !hit || !resolution || resolution.kind !== 'create'
      || session.status !== 'awaiting_human' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) return false;
    const { binding: b, attempt: a } = hit;
    const projectId = b.projectId ?? undefined;
    const key = boundAttemptKey(b.doc, projectId, runId);
    const row = ledger.get(key);
    // A repo snapshot is launch-scoped and may have been swept. Never silently discard it from the floor.
    if (a.op === 'refine' || a.emittedAt !== undefined || a.outcome !== undefined || a.launchedAt === undefined
      || row?.runId !== runId || row.emittedAt !== undefined || row.failedAt !== undefined
      || session.repo_ref != null || session.workdir != null
      || (session.project_id !== undefined && session.project_id !== b.projectId)
      || (session.chat_id !== undefined && session.chat_id !== b.chatId)
      || (session.proposal_id !== undefined && session.proposal_id !== a.pid)
      || (session.artifact_ref !== undefined && session.artifact_ref !== b.ref)
      || resolution.pid !== a.pid || resolution.chatId !== b.chatId || resolution.filedIn.projectId !== b.projectId
      || session.workflow_id !== draftPresetFor(resolution.shape?.card, resolution.shape?.option)
      || b.ref !== `${b.mount}/${b.doc}` || b.mount !== (chatMount(projectId) ?? UNFILED_MOUNT) || !parseArtifactRef(b.ref)
      || b.attempts.filter((x) => x.outcome === undefined).length !== 1
      || !Number.isSafeInteger(a.base) || a.base < 0) return false;
    const unavailable = (): never => { throw new Error('a live source cannot be consulted on recovery'); };
    const prior = `retry-draft:${resolution.sourceRunId}`;
    const packet = await buildSourcePacket({
      runId, chatId: b.chatId, pid: a.pid, cutoffTurnId: b.cutoffTurnId, resolution, records: [],
      held: { tokens: b.tokens, bytes: (name) => bindings.packetBytes(b.ref, name), ...(a.packetLayout ? { layout: a.packetLayout } : {}) },
      ...(resolution.sourceRunId && b.tokens[prior]?.length === 1 ? { priorDraftToken: prior } : {}),
    }, { runs: unavailable, brief: unavailable, docsRoot: unavailable, attachment: unavailable });
    const seed = CATALOG_SEEDS.find((c) => c.id === resolution.what.entry);
    const style = seed?.launch.kind === 'document' ? seed.launch.style : 'web';
    const budget = pageBudgetFor(resolution.brief ?? resolution.what.title, style);
    const root = `${b.mount}__${b.doc}`;
    const runDir = join(draftDir, root);
    const attempt = attemptDirName(runId);
    const attemptDir = join(runDir, attempt);
    const outPath = join(attemptDir, `${b.doc}-v1.html`);
    const files = packet.files.map((f) => ({ name: f.name, sha256: f.sha256, bytes: f.bytes.length }));
    const refs = b.repos.map((r) => r.id);
    if (JSON.stringify(refs) !== JSON.stringify(resolution.repoRefs ?? [])) return false;
    const taken = new Set<string>();
    const dirs = b.repos.map((r) => join(runDir, 'repos', snapshotDirName({ repoRef: r.id, name: r.name, rootPath: r.rootPath }, taken)));
    if (dirs.length > 0) {
      if (!a.snapshotHash || !privateSnapshots(runDir) || await snapshotDigest(draftDir, runId, refs, dirs, opts.repoSnapshotMaxBytes) !== a.snapshotHash) return false;
    } else if (a.snapshotHash !== undefined) return false;
    const floor = draftQualityClause(outPath, budget, [...dirs, join(attemptDir, 'records')], {
      style, notes: notesPathOf(outPath), runId, repoGrounded: dirs.length > 0,
    });
    // Match the original engine task, including its floor, attempt path and every hash. Never infer weaker
    // checks from a changed catalog. Reuse the normal finalizer to verify everything again at completion.
    if (!session.problem.endsWith(` ${floor} ${packetClause(attemptDir, packet, PROCESS_NOTES_WHERE)}`)
      || statBeneath(realpathSync(draftDir), `${root}/${attempt}`)?.isDirectory() !== true
      || packetChanged(runDir, attempt, files) !== null || closed || finalizingRuns.has(runId)
      || !bindings.live(runId) || [...inFlight.values()].some((f) => f.documentId === b.doc && f.projectId === projectId)) return false;
    const units = new RunUnits();
    units.replace(plannedUnitsOfRun(runId, view.units));
    unitsByRun.set(runId, units);
    inFlight.set(runId, {
      runId, documentId: b.doc, projectId, outPath, snapshotDirs: dirs,
      ...(a.snapshotHash ? { restoredRepos: { refs, hash: a.snapshotHash } } : {}),
      ledgerKey: key, floor: { budget, style },
      narration: 'Waiting for your decision.',
      bound: { ref: b.ref, runDir, attempt, attemptDir, files, base: a.base, struck: packet.struck },
    });
    unverifiedHolds.delete(runId);
    return true;
  }

  return {
    ledger,
    clearFinishedSnapshots,
    watchHeld: (view, resolution, adopt) => {
      const id = view.session.id;
      if (inFlight.has(id)) return Promise.resolve(inFlight.get(id)?.bound !== undefined);
      unverifiedHolds.add(id);
      const watch = adopt === undefined ? restoreHeld(view, resolution)
        : adopt().then((confirmed) => confirmed && restoreHeld(view, resolution));
      // A decision may arrive while the canonical packet is being read. Preserve its exact event order.
      resync.hold(id, watch.then(() => undefined));
      return watch;
    },
    inFlightDocs: () => [
      ...new Set([
        ...[...inFlight.values()].map((f) => f.documentId),
        ...finalizing.values(),
        // A3 (§6.2): a proposal-bound document stays busy until its attempt's outcome is recorded (announced and not
        // yet landed, or reconciling at boot), for every seam that serializes on this list.
        ...(opts.bindings?.all() ?? []).filter((b) => b.attempts.some((a) => a.outcome === undefined && (a.launchingAt !== undefined || a.launchedAt !== undefined || a.emittedAt !== undefined))).map((b) => b.doc),
      ]),
    ],
    readBoundDraft: (documentId, runId, mount) => {
      if (parseArtifactRef(`${mount}/${documentId}`) === null || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) {
        throw new Error('the earlier draft has an invalid attempt identity');
      }
      const rel = `${mount}__${documentId}/${attemptDirName(runId)}/${documentId}-v1.html`;
      try {
        return readBeneath(realpathSync(draftDir), rel, PACKET_FILE_MAX_BYTES).data;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    fenceBound: (documentId: string, runIds: readonly string[], mount: string) => {
      // Fence pre-upgrade scratch too; no flight survives a restart.
      const left = [
        ...removeAttemptDirs(join(draftDir, `${mount}__${documentId}`), runIds),
        ...removeAttemptDirs(join(draftDir, documentId), runIds),
      ];
      if (left.length > 0) throw new Error(`an earlier attempt of this document could not be fenced (${left.join(', ')} is still there)`);
    },
    launchBound: async (spec: BoundDraft) => {
      if (opts.chatIdOf === undefined) throw new Error('a bound draft needs its chat instance resolver');
      if (closed) throw new Error('the draft seam is stopping');
      for (const f of inFlight.values()) {
        if (f.documentId === spec.documentId && f.projectId === spec.projectId) {
          throw new Error(`a draft of ${spec.artifactRef} is already running (run ${f.runId ?? 'starting'})`);
        }
      }
      if (finalizing.has(draftHandoffKey(spec.documentId, spec.projectId))) throw new Error(`a draft of ${spec.artifactRef} is still landing`);
      const doc: SourceDocCreated = {
        documentId: spec.documentId,
        brief: spec.brief,
        sourcePaths: [],
        style: spec.style,
        ...(spec.projectId !== undefined ? { projectId: spec.projectId } : {}),
      };
      await launchDraft(doc, spec.runId, boundAttemptKey(spec.documentId, spec.projectId, spec.runId), spec);
    },
    stop: async () => {
      closed = true; // a handler mid-snapshot sees this and never launches (Copilot round 2)
      offCoreEvents();
      for (const runId of [...inFlight.keys()]) {
        const flight = endFlight(runId);
        // Best-effort snapshot sweep (Copilot, crew#313): a graceful shutdown with a run in
        // flight would otherwise strand the clone forever — after restart the ledger's launch
        // row suppresses redelivery, so no later fold ever revisits it. Pre-launch
        // placeholders are in the map too (Copilot round 2), so a snapshot still
        // materializing is swept as well — and the handler's own closed-gate re-sweeps
        // whatever the in-flight clone re-materializes after this rm. The engine's workers
        // die with the daemon, so nothing is still reading the snapshot.
        if (!flight) continue;
        // Only a positively identified held job keeps its existing complete snapshot. Unknown, launching,
        // running and terminal jobs keep the original cleanup behavior.
        if (flight.bound && flight.snapshotDirs.length) {
          const hit = opts.bindings?.attemptOf(runId);
          if (hit?.binding.ref === flight.bound.ref && hit.attempt.launchedAt !== undefined && hit.attempt.snapshotHash
            && !hit.attempt.outcome && hit.attempt.emittedAt === undefined) {
            try {
              const session = (await adapter.runView(runId))?.session;
              if (session?.id === runId && session.status === 'awaiting_human' && privateSnapshots(flight.bound.runDir)) continue;
            } catch { /* no confirmed hold */ }
          }
        }
        removeSnapshots(flight);
      }
      finalizing.clear(); // nothing is finalizing after the subscriber detaches
      await landingTap?.stop();
      await sub.stop();
    },
  };
}
