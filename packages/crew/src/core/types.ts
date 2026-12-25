/**
 * Boundary types for the wicked-core-ts JSON surface.
 *
 * core-ts returns every complex result as a JSON string, which the adapter
 * `JSON.parse`s. The WIRE-SHAPE types — everything that flows on through the
 * daemon's `/api/v1` + `/ws` surface (SessionView, CoreEvent, governance and
 * workflow shapes, …) — live in the shared contract package
 * `wicked-crew-api-types` and are re-exported here verbatim, so the route
 * layer and the studio SPA compile against the SAME definitions and the two
 * can no longer drift (task #84; `tests/wire-contract.test.ts` is the guard).
 *
 * What remains in THIS file is engine-internal: inputs the adapter maps onto
 * the native addon (`LaunchRunInput`) and runtime constants (`DEFAULT_SETTINGS`) — a types-only
 * contract package cannot carry values.
 *
 * ONLY `core/adapter.ts` imports from the native addon itself; the rest of the
 * daemon speaks these daemon-owned shapes, which is what quarantines the
 * FINALIZING core-ts `subscribe` seam to a single file (DES-STUDIO-001 §5.2).
 */

export type * from 'wicked-crew-api-types';

/** Bound identity is read before opening, so queued asks produce no events. */
export interface AskUnit {
  runId: string;
  ord: number;
  attempt: number;
  seat: string;
  timeoutSecs: number;
}

export interface AskTicket extends AskUnit {
  elicitationId: string;
}

export interface AskRequest {
  token: string;
  question: string;
  choices?: string[];
  recommended?: number;
  /** (guided asks) The operator may pick several of `choices` (wicked-core ask `multi`; bounds default 1 and all). */
  multi?: { min?: number; max?: number };
}

export interface AskAdapter {
  askUnit(token: string): Promise<AskUnit>;
  openAsk(request: AskRequest): Promise<AskTicket>;
  closeAsk(id: string, reason: 'timeout' | 'teardown'): Promise<boolean>;
}

export class AskError extends Error {
  constructor(readonly code: 'invalid_token' | 'bad_request' | 'run_ended', message: string) {
    super(message);
    this.name = 'AskError';
  }
}

export class AskUnsupportedError extends Error {
  constructor() {
    super('ask_unsupported');
    this.name = 'AskUnsupportedError';
  }
}

import type { RunTeamResponse, RunTeamUnit, SystemSettings } from 'wicked-crew-api-types';

/** `Core.runTeam`'s JSON (DES-TEAMING-002 P1): the persisted half of `GET /runs/:id/team`, before
 *  crew joins the bus rows and the folded ledger onto it. */
export type RunTeamView = Omit<RunTeamResponse, 'units' | 'rows' | 'teamed' | 'transport'> & {
  transport: NonNullable<RunTeamResponse['transport']>;
  units: Array<Omit<RunTeamUnit, 'rows' | 'ledger'>>;
};

import { DEFAULT_BASE_SKILL_REF, type BaseSkillPolicy } from '../skills/base-skill.js';

/** The daemon's launch-run input (mapped by the adapter onto the addon's `LaunchOptions`). */
export interface LaunchRunInput {
  /**
   * Set ONLY by the Apps turn launcher (`apps/turns.ts`) when the person chose the one-seat turn. `CoreAdapter.launchRun` refuses
   * the `apps-turn-solo` preset without it, so no other launcher (a run, a schedule, a chat job, a proposal) can start it. Never read
   * from a request body.
   */
  appsOneSeat?: true;
  /** Free-text problem, decomposed into ordered work units. */
  problem: string;
  /** Stable run id. */
  sessionId: string;
  /** JSON array of `AgenticCli` seats — the council roster. */
  clisJson: string;
  /** (DES-TEAMING-002 §8.1; core ASK-K1a) The PA the operator chose; omitted ⇒ a random eligible seat. */
  primary?: string;
  /** `shared` (default) | `isolated`. */
  entityMode?: string;
  /** Human-confirm gate policy: `none` (default) | `all` | `before:<ord>`. */
  humanConfirm?: string;
  /**
   * EXPLICIT opt-out of the engine's deliver gate (F-E2E-030). The composed `deliver` Tool phase
   * pauses for a human before it pushes the run branch and opens the PR — whatever `humanConfirm`
   * says — unless this is `true` (wicked-core `LaunchSpec.auto_deliver`). The HTTP boundary sets
   * it ONLY from an explicit `deliverGate: 'auto'` on `POST /runs`; omitted, `false`, and
   * `deliverGate: 'human'` all reach the engine as the gate. Never derived from `humanConfirm`:
   * `none` is that field's default and typo fallback, not a statement about delivery.
   */
  autoDeliver?: boolean;
  /** Id of a registered repo to run within. Omit for a repo-less run. */
  repoRef?: string;
  /**
   * DES-L9 / crew#550 (`revisesPr`): the head BRANCH of the open pull request this run revises,
   * resolved by the HTTP boundary from the PR number via `gh pr view` — the engine bases the run
   * worktree on `origin/<baseRef>` (wicked-core `LaunchSpec.base_ref`, core-ts ≥ 0.7.27) and the
   * composed deliver phase pushes the run's commits onto that branch instead of opening a second
   * PR. Crew-INTERNAL: never on the wire (`LaunchRunBody` carries `revisesPr` only). The adapter
   * fails CLOSED on an addon without the field — an older engine would base on the default branch
   * and push a duplicate PR.
   */
  baseRef?: string;
  /**
   * The pull request `baseRef` was resolved from (DES-L9): number, head branch and URL — carried
   * to the deliver phase so its script pushes `wicked/<run>` onto `refs/heads/<headRef>`, proves
   * the tip, comments the run record on the PR (`gh pr comment`) and prints the PR URL last.
   */
  revisesPr?: { number: number; headRef: string; url: string };
  /**
   * (crew#1352) The issues the launch resolved through the tracker set (`owner/repo#N`, a Jira key, and the reference
   * as the intent spelled it). Crew-INTERNAL, never on the wire: the composed deliver phase's EMBEDDED fallback text
   * links them back, so a delivery whose daemon read fails still names them.
   */
  trackerRefs?: Array<{ system: 'github' | 'jira' | 'gitlab' | 'ado'; ref: string; asked?: string }>;
  /** Workflow def id to drive (e.g. `domain-extraction`). Omit ⇒ free-text planning. */
  workflow?: string;
  /**
   * A USER-COMPOSED plan (DES-TEAMING-002 §8.4, seam T3; `LaunchRunBody.plan`), handed to the
   * engine as `LaunchOptions.planJson`. The engine owns every fact about it (`plan.proposed`, the
   * score, the floor, the approval matrix); crew only forwards the command. Mutually exclusive
   * with `workflow`. The adapter fails CLOSED on an addon without `Core.supportsPlanLaunch` — napi
   * ignores an undeclared field, so an older engine would run the launch unplanned and ungated.
   */
  plan?: import('wicked-crew-api-types').LaunchPlan;
  /**
   * Project to file this run into (DES-PROJECT-001 §2.2). The engine attaches the `crew.run`
   * membership atomically with the launch record; unknown/archived ⇒ the launch fails with no
   * session persisted. Omit ⇒ unfiled (the synthesized `default` project).
   */
  projectId?: string;
  /**
   * ADDITIONAL absolute write roots for the run's deliverables (wicked-core#259 / crew#263) —
   * e.g. the interactive-draft inbox the workflow contract names as the output destination.
   * The engine validates each root at launch (absolute, never the engine config/pin tree) and
   * widens the governed units' filesystem boundary by exactly these roots; an invalid root
   * fails the launch with no session persisted. Omit for runs that deliver inside their workdir.
   */
  extraWriteRoots?: string[];
  /**
   * (DES-DEMO-RECORD-001) A Demo video's demo root, minted by the demo route: handed to the engine as the run's
   * evidence root (its jailed Tools record under it; it is never a write root). Only the demo route sets it.
   */
  demoRoot?: string;
  /**
   * ADDITIONAL absolute READ-ONLY roots for the run (wicked-core#294): reads inside them pass the
   * governed units' boundary, writes stay denied. A chat's ask run declares its scope's
   * repositories here (crew#1034), so a project chat reads its repositories whether or not the
   * project's code graph is built. The engine validates each root at launch; an invalid root
   * fails the launch with no session persisted.
   */
  extraReadRoots?: string[];
  /**
   * wicked-core#1463: the entries of `extraReadRoots` the run can do without. On the container
   * floor, one that does not fit a unit's copy-in caps (512 MiB) is left out of that unit's copy
   * (its directory holds only a note saying so) instead of refusing the unit. It grants no read:
   * the engine refuses the launch if an entry is not in `extraReadRoots`. A chat over every
   * registered repository ("All repos") sets its repositories here; a repo or project scope keeps
   * them required.
   */
  optionalReadRoots?: string[];
  /**
   * The PROJECT's co-located code graph this run's governed workers should query instead of the
   * run repo's own — resolved by `projects/graph.ts::resolveProjectGraphBinding`, which is the ONE
   * thing that knows where a project graph lives and what each repo is labelled inside it.
   *
   * `repoLabel` is optional in the TYPE because a repo-LESS run legitimately has none — there is
   * no own repo to name. It is not optional in MEANING for a repo-bound run: the engine uses it to
   * confirm the co-located graph actually holds this run's repo.
   *
   * TypeScript cannot catch a missing label here — the invariant ties this field to `repoRef`, a
   * sibling field — so `CoreAdapter.launchRun` enforces it at RUNTIME. Two failure modes, and they
   * are NOT the same thing:
   *
   *  - **crew refuses the launch outright.** Passing `projectGraph` without `projectId`, or with
   *    `repoRef` set and no `repoLabel`, THROWS: no session is created and nothing runs. These are
   *    caller bugs with no sensible degraded reading, so they fail before anything is persisted.
   *  - **the ENGINE declines the binding.** A well-formed binding whose graph turns out not to hold
   *    the named label is refused engine-side and the run proceeds against its own repo graph — a
   *    real launch, quietly narrower. That is the fallback; it is not what a missing `repoLabel`
   *    gets you.
   *
   * Omit the whole field for the per-repo behaviour.
   */
  projectGraph?: { dbPath: string; repoLabel?: string };
  /**
   * Delivery mode (crew#293). `"pr"` ⇒ the adapter appends the hardened deliver Tool phase
   * (push the run branch + `gh pr create`, see `core/deliver.ts`) to a PER-RUN copy of the
   * selected workflow def and launches that copy — the shared def is never mutated. Requires
   * `workflow`; a free-text run has no def to append to. Omit ⇒ no delivery phase.
   *
   * NOTE (crew#393): "omit" here is the ADAPTER's spelling of no-delivery — the HTTP boundary
   * is where the wire's `deliver: 'pr' | 'none'` and the DEFAULT (`'pr'` for repo-scoped
   * launches of code-work workflows — defs with an `executes_code` phase — flippable via the
   * `deliverDefault` daemon setting) are resolved; `'none'` and the repo-less/free-text/
   * read-only-workflow defaults all reach this input as an omitted field. See `POST /runs`
   * in api/routes.ts.
   */
  deliver?: 'pr';
  /**
   * THE DELIVERABLE FLOOR (crew#311) — absolute paths this run MUST have produced by the time
   * it finishes. When non-empty (and `workflow` is set), the adapter appends a deterministic
   * verification Tool phase to a PER-RUN copy of the def (see `core/deliverable-floor.ts`)
   * which re-derives "done" from the artifacts: every declared path must exist and carry bytes,
   * or the phase exits non-zero and the RUN FAILS, naming what was expected and what was found.
   *
   * This is the instrument for runs whose deliverable is a FILE in a declared write root rather
   * than a worktree diff — every crew interactive seam. The engine's own two floors do not
   * reach them: the built-in evidence floor re-verifies a git diff and is fail-closed on a
   * repo-less run, and `required_deliverables` is checked only by the wrapped-CLI runner and
   * only against the unit's cwd (an absolute path counts as missing there by construction).
   *
   * Omit for runs whose evidence is the worktree diff — those are the engine's to floor.
   */
  requireDeliverables?: string[];
  /**
   * (EP-K3, wicked-core-ts >= 0.7.35) Seats never to convene as a JUDGE on this run — cli keys or
   * seat instances (`claude#2`). The engine UNIONS them into its own computed exclusion (the work
   * author, the team monitors), so the list can only narrow the judge choice, never widen it. The
   * interactive-review seam fills it with the seats that wrote the document under review (EP-C2).
   */
  excludeSeats?: string[];
  /**
   * (wicked-core#850 EX-01/EX-02, wicked-core-ts >= 0.7.46) The EXPLICIT opt-in to reduced
   * assurance: the creator's seat may evaluate its own work and a gate may pass with its judge
   * skipped for want of a distinct seat, both disclosed on every receipt. Sent only when `true`;
   * crew never sets it on a caller's behalf (`core/assurance.ts`).
   */
  reducedAssurance?: boolean;
  helperGateSeats?: string[];
  rigorProfile?: import('wicked-crew-api-types').RigorProfile;
  /**
   * (DES-STANDIN-001 §3.8, crew K2a) This launcher asked the stand-in question (`core/stand-in.ts`): the engine may
   * seat a stand-in for an independent role, with `standIn` consent, and holds at a `stand_in_needed` gate without
   * it. Never with `reducedAssurance` (the engine refuses the pair). Needs `CoreAdapter.supportsStandIns`.
   */
  standInAware?: boolean;
  /** (DES-STANDIN-001 §3.8) A person's consent to stand-ins, built by the server (`consentFor`). Only with `standInAware`. */
  standIn?: import('wicked-crew-api-types').StandInConsent;
  /** Provider model catalogs captured by Crew for an aware run. */
  standInReviewModels?: Record<string, { defaultModel: string; models: string[] }>;
  /**
   * (program DES-POWER-MODE, wicked-core-ts with `Core.supportsPowerMode`) Run in POWER MODE: the PA's
   * scope step is also the intake QE plan, the `build` step runs as one multi-turn orchestrator session,
   * and a hand-off NOT-PASS goes back to that session on its own. Set by `POST /runs` from the launch's
   * `power` or the `powerModeDefault` setting, for a repo-scoped plan or preset launch only.
   */
  power?: boolean;
  /**
   * (program DES-LEARN §3.3, wicked-core#1216) The person's VOICE BLOCK for a POWER launch: their
   * personality for the run's project (the project's override, else the person's own), which the
   * engine appends to the orchestrator's brief only, behind a governance line (tone and habits, never
   * rigor, gates, checks or permissions). The PA's scope step, reviewers, judges and QE never receive it.
   * Set by `POST /runs` on a power launch when a personality is saved; never on a phased run. An addon
   * without it drops the field, so the orchestrator runs without a voice (tone only, nothing to refuse).
   */
  voice?: string;
  /**
   * (QE-IN-APP-WORKFLOWS, wicked-core-ts >= 0.7.49) The operator's EXPLICIT skip of a required QE
   * acceptance, with this reason (core-ts `skipQeAcceptanceReason`), or its explicit force
   * (`forceQeAcceptance`). Sent only when the caller sent them; crew never sets either.
   */
  skipQeAcceptanceReason?: string;
  forceQeAcceptance?: boolean;
  /**
   * (J6 K1, wicked-core#1922) A `domain-extraction` run's scope as core-ts `scopeJson`:
   * `{"intent", "phrases"?, "scope_hash"?, "description"?}`. Refused on an addon without `supportsDomainScope`.
   */
  domainScopeJson?: string;
}

/** Default `workerStallMinutes` (crew#287): silent minutes before the stall watchdog fires. */
export const DEFAULT_WORKER_STALL_MINUTES = 15;

/**
 * Default `workerStallEscalateMinutes` (perf#4): silent minutes before the watchdog ACTS.
 * The escalation ladder is ON BY DEFAULT as of perf#4 — run 616c8661 sat wedged for a full 2h
 * turn ceiling (106 min of output silence) while the detection-only watchdog fired once and
 * watched; the engine's `reassignUnit` supersedes the wedged turn safely (attempt bump + epoch
 * cancel: the stale turn's late output drops, no double-charge), so acting is strictly better
 * than watching. An explicit `workerStallEscalateMinutes: 0` disarms it (the crew#341 opt-out).
 *
 * WHY 30: the trigger clock (silence since the last CoreEvent) is exactly the clock a slow but
 * legitimate first turn rides — the recon's max legitimate time-to-first-output across 68 units
 * was 1,161s ≈ 19.35 min, which leaves only a 3–6% margin at a 20-minute threshold. 30 minutes
 * gives ~55% headroom over that observed worst case while still recovering ~4x faster than the
 * 2h ceiling. The 15-minute detection (notify) rung is unchanged.
 */
export const DEFAULT_WORKER_STALL_ESCALATE_MINUTES = 30;

/**
 * Default `workerSilentTurnMinutes` (crew#972): minutes a seat's turn may stream NO output at all
 * since its dispatch before the armed watchdog acts early (rig run 115fabdb: a codex review sat 30
 * min silent with ~1 s of seat CPU, and pi did it in 2). A busy process tree or seat container
 * still re-arms the clock. `0` turns the rung off.
 */
export const DEFAULT_WORKER_SILENT_TURN_MINUTES = 8;

/**
 * Default `workerStallEscalateAction` (crew#341) when escalation is armed: recycle the wedged
 * cursor unit via the engine's `reassignUnit` — routed to a DIFFERENT seat from the run's pool
 * when one is available (perf#4), in place otherwise.
 */
export const DEFAULT_WORKER_STALL_ESCALATE_ACTION = 'reassign' as const;

/**
 * Default `workerStallMaxEscalations` (crew#341): automatic reassigns per run before the
 * watchdog stops acting and hands the run to a human (`outcome: 'exhausted'`, `needsYou`).
 */
export const DEFAULT_WORKER_STALL_MAX_ESCALATIONS = 2;

/**
 * LOCAL extension of the published `SystemSettings`. The stall-watchdog knobs
 * (`workerStallMinutes`, crew#287; `workerStallEscalateMinutes` /
 * `workerStallEscalateAction` / `workerStallMaxEscalations`, crew#341) live in the published
 * contract as of api-types 0.18.0 and are INHERITED here — what remains local is the
 * `studio.*` restatement below. Note the escalation ladder is ON BY DEFAULT as of perf#4
 * (`workerStallEscalateMinutes` defaults to [`DEFAULT_WORKER_STALL_ESCALATE_MINUTES`]); an
 * explicit `0` disarms it.
 */
export interface CrewSystemSettings extends SystemSettings {
  /**
   * Skin-owned preference blobs, round-tripped verbatim (crew#323). RESTATED here rather than
   * merely inherited from `SystemSettings` so the daemon's own type SAYS the settings store is
   * shared with the experience plane — the fact that used to live only in a comment in the
   * studio's client, which is how `studio.appearance` / `studio.notifications` could be
   * silently dropped by `PUT /settings` without either side's types objecting.
   *
   * The daemon never interprets a value here; it enforces only "JSON-serializable, under the
   * per-key byte cap" at the PUT boundary (`api/routes.ts` `STUDIO_SETTINGS_MAX_BYTES`).
   */
  [key: `studio.${string}`]: unknown;
  /**
   * RESTATED narrow (DES-L4 PR-⑧, D-8b): `'require'` is the only policy this daemon reads or writes.
   * The published wire (`wicked-crew-api-types` 0.38.0 `SystemSettings.baseSkillPolicy`) still spells
   * `'warn' | 'require'` — it predates the deletion; the union loses `'warn'` in the next api-types
   * field list. `PUT /settings` refuses `'warn'` (400) and the settings.json loader refuses it by
   * name, so nothing typed by the wire reaches a reader as `'warn'`. (The one-way wire pins —
   * produced ⊆ published — hold: `'require'` ⊆ `'warn' | 'require'`.)
   */
  baseSkillPolicy?: BaseSkillPolicy;
}

export const DEFAULT_SETTINGS: CrewSystemSettings = {
  graphNodeLimit: 150,
  workerStallMinutes: DEFAULT_WORKER_STALL_MINUTES,
  // perf#4 — the escalation ladder is armed by default: 30 silent minutes → reassign the wedged
  // cursor unit to a different seat. An explicit 0 (via PUT /settings or settings.json) disarms.
  workerStallEscalateMinutes: DEFAULT_WORKER_STALL_ESCALATE_MINUTES,
  // crew#972 — the silent-turn rung: a seat that has streamed nothing for 8 min is reassigned early.
  workerSilentTurnMinutes: DEFAULT_WORKER_SILENT_TURN_MINUTES,
  // crew#393 — repo-scoped CODE-WORK launches (a def with an `executes_code` phase) DELIVER by
  // default: a completed code run ends with a PR, or with the operator's explicit
  // `deliver: 'none'` (or this setting flipped) saying why not.
  deliverDefault: 'pr',
  // api-types 0.120.0 — QE acceptance is required wherever a workflow requires it; 'off' skips it
  // on every such launch, labelled with the setting (core/qe-acceptance-setting.ts).
  qeAcceptance: 'required',
  // crew#552 — a completed onboarding run chains capture-learnings (CAPTURE automatic, PROMOTION
  // human-gated). The F-RC1-045/046 blockers are closed (wicked-core#462/#463, crew#553).
  onboardingAutoCapture: true,
  // program DES-POWER-MODE (operator ruling 2026-10-29) — power mode is the MVP's default way of
  // running: a New job launches in power mode unless the operator switched it off here or on the job.
  powerModeDefault: true,
  // crew#554 (wicked-core#468) / DES-L4 PR-⑧ (D-8, D-8b) — every governed agent unit follows the
  // cross-CLI discipline skill, and `'require'` is the ONLY policy: a published generation that
  // lacks the skill REFUSES every launch at intake (the engine's `BaseSkillRefused`) — never a
  // silently UNGROUNDED run (the deleted `'warn'` rung left every seat with no launcher and no
  // shim, signalled only by a /health warning). `baseSkillRef: ''` is the one OFF switch.
  baseSkillRef: DEFAULT_BASE_SKILL_REF,
  baseSkillPolicy: 'require',
  // crew#549 — the deliver identity is UNSET by default: no login is baked into crew, and an
  // operator who configures none keeps today's behaviour (the phase pushes as whatever login gh
  // holds, and refuses when gh and git's credential disagree with each other).
  deliverIdentityLogin: '',
  // crew#1471: checking both commit emails against the push login is opt in.
  deliverAuthorNoreply: false,
};
